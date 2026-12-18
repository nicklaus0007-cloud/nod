//! Disjoint ranges share one data file. Its allocated length never implies progress.
//! Each worker owns a separate file cursor and one 40-byte checkpoint slot.
use crate::downloader::{remove_if_present, SegmentSpec};
use anyhow::{anyhow, ensure, Result};
#[cfg(test)]
use sha2::{Digest, Sha256};
use ring::digest::{Context, SHA256};

pub(crate) fn new_hash() -> Context {
    Context::new(&SHA256)
}

// Mark only newly created, empty data files. If sparse files are unsupported
// the same set_len and disjoint writes work with ordinary allocation.
#[cfg(windows)]
fn enable_sparse(file: &File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::{IO::DeviceIoControl, Ioctl::FSCTL_SET_SPARSE};
    let mut returned = 0u32;
    // SAFETY: the live file owns this synchronous handle for the entire call.
    // SET_SPARSE takes no buffers when enabling. No overlapped IO is requested.
    unsafe {
        let _ = DeviceIoControl(file.as_raw_handle(), FSCTL_SET_SPARSE,
            std::ptr::null(), 0, std::ptr::null_mut(), 0, &mut returned, std::ptr::null_mut());
    }
}
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

const SLOT: usize = 40;

#[derive(Clone)]
pub(crate) struct RangeFile {
    pub data: PathBuf,
    map: PathBuf,
}

impl RangeFile {
    pub fn new(prefix: &Path) -> Self {
        Self { data: prefix.with_extension("ranges"), map: prefix.with_extension("map") }
    }

    pub async fn prepare(&self, stamp: &Path, identity: Option<&str>, total: u64,
                         specs: &[SegmentSpec]) -> Result<()> {
        let old = fs::read_to_string(stamp).await.ok();
        let same = identity.is_some() && old.as_deref() == identity;
        let size = (specs.len() * SLOT) as u64;
        if same && fs::metadata(&self.data).await.is_ok_and(|m| m.len() == total)
            && fs::metadata(&self.map).await.is_ok_and(|m| m.len() == size) {
            return Ok(());
        }
        let legacy = same && !self.data.exists() && !self.map.exists();
        // Invalidate before changing either file. A crash cannot pair an old map
        // with a new representation, even if the two files have the same size.
        remove_if_present(stamp).await?;
        self.clear().await?;
        let mut data = File::options().write(true).create_new(true).open(&self.data).await?;
        #[cfg(windows)]
        if total >= 8 << 20 { enable_sparse(&data); }
        data.set_len(total).await?;
        let map = File::options().write(true).create_new(true).open(&self.map).await?;
        map.set_len(size).await?;
        if legacy {
            // Import unfinished 0.2.x parts once, only for an identical validator and layout.
            for spec in specs {
                let Ok(meta) = fs::metadata(&spec.part_path).await else { continue };
                if meta.len() == 0 || meta.len() > spec.end - spec.start + 1 { continue; }
                let mut old = File::open(&spec.part_path).await?;
                data.seek(SeekFrom::Start(spec.start)).await?;
                let mut hash = new_hash();
                let mut left = meta.len();
                let mut buf = vec![0; 256 * 1024];
                while left > 0 {
                    let n = left.min(buf.len() as u64) as usize;
                    old.read_exact(&mut buf[..n]).await?;
                    hash.update(&buf[..n]);
                    data.write_all(&buf[..n]).await?;
                    left -= n as u64;
                }
                data.flush().await?;
                self.save(spec.index, meta.len(), &hash).await?;
            }
        }
        fs::write(stamp, identity.unwrap_or("")).await?;
        if old.is_some() {
            for spec in specs { let _ = remove_if_present(&spec.part_path).await; }
        }
        Ok(())
    }

    pub async fn clear(&self) -> Result<()> {
        remove_if_present(&self.map).await?;
        remove_if_present(&self.data).await
    }

    pub async fn writer(&self, offset: u64) -> Result<File> {
        let mut file = File::options().write(true).open(&self.data).await?;
        file.seek(SeekFrom::Start(offset)).await?;
        Ok(file)
    }

    pub async fn save(&self, index: u8, count: u64, hash: &Context) -> Result<()> {
        let mut slot = [0u8; SLOT];
        slot[..8].copy_from_slice(&count.to_le_bytes());
        slot[8..].copy_from_slice(hash.clone().finish().as_ref());
        let mut file = File::options().write(true).open(&self.map).await?;
        file.seek(SeekFrom::Start(index as u64 * SLOT as u64)).await?;
        file.write_all(&slot).await?;
        file.flush().await?;
        Ok(())
    }

    pub async fn counts(&self, total: u64, specs: &[SegmentSpec]) -> Result<Vec<u64>> {
        ensure!(fs::metadata(&self.data).await?.len() == total, "Taille provisoire incorrecte");
        let bytes = fs::read(&self.map).await?;
        ensure!(bytes.len() == specs.len() * SLOT, "Carte des blocs incomplète");
        Ok(specs.iter().zip(bytes.chunks_exact(SLOT)).map(|(spec, slot)| {
            let n = u64::from_le_bytes(slot[..8].try_into().unwrap());
            if n <= spec.end - spec.start + 1 { n } else { 0 }
        }).collect())
    }

    pub async fn resume_hash(&self, spec: &SegmentSpec, count: u64) -> Result<Option<Context>> {
        if count == 0 { return Ok(Some(new_hash())); }
        let mut slot = [0u8; SLOT];
        let mut map = File::open(&self.map).await?;
        map.seek(SeekFrom::Start(spec.index as u64 * SLOT as u64)).await?;
        map.read_exact(&mut slot).await?;
        let mut file = File::open(&self.data).await?;
        file.seek(SeekFrom::Start(spec.start)).await?;
        let mut hash = new_hash();
        let mut left = count;
        let mut buf = vec![0; 256 * 1024];
        while left > 0 {
            let n = left.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..n]).await?;
            hash.update(&buf[..n]);
            left -= n as u64;
        }
        Ok((hash.clone().finish().as_ref()[..] == slot[8..]).then_some(hash))
    }
}

/// Read the staged file once. For large files the sequential SHA-256 runs
/// concurrently with the independent block checks on the same buffers.
pub(crate) async fn verify(stage: &Path, data: &Path) -> Result<String> {
    let map = fs::read(data.with_extension("map")).await?;
    ensure!(!map.is_empty() && map.len() % SLOT == 0 && map.len() <= 128 * SLOT,
        "Carte des blocs invalide");
    let path = stage.to_owned();
    tokio::task::spawn_blocking(move || verify_sync(&path, map, None)).await?
}

// Only finished and flushed ranges become readable. Markers can arrive
// out of order. Dropping every sender interrupts a failed or paused transfer.
pub(crate) fn verify_live(path: &Path, blocks: u8, ready: std::sync::mpsc::Receiver<u8>) -> Result<String> {
    verify_sync(path, vec![0; blocks as usize * SLOT], Some(ready))
}

fn verify_sync(path: &Path, mut map: Vec<u8>, ready: Option<std::sync::mpsc::Receiver<u8>>) -> Result<String> {
    use std::io::Seek;
    let mut checkpoints = if ready.is_some() {
        Some(std::fs::File::open(path.with_extension("map"))?)
    } else { None };
    let mut finished = vec![false; map.len() / SLOT];
    use std::io::Read;
    use std::sync::mpsc::sync_channel;
    const BUFFER: usize = 256 * 1024;
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    let blocks = (map.len() / SLOT) as u64;
    let chunk = size / blocks;
    std::thread::scope(move |scope| -> Result<String> {
        // At most two queued buffers, one buffer being read and one being hashed.
        let (send, receive) = sync_channel::<(Vec<u8>, usize)>(2);
        let (recycle, free) = sync_channel::<Vec<u8>>(4);
        let worker = if size >= 8 * 1024 * 1024 {
            std::thread::Builder::new().name("nod-sha256".into()).spawn_scoped(scope, move || {
                let mut hash = new_hash();
                for (bytes, n) in receive {
                    hash.update(&bytes[..n]);
                    let _ = recycle.try_send(bytes);
                }
                hash
            }).ok()
        } else { None };
        let mut whole = new_hash();
        let mut buf = vec![0; BUFFER];
        for (index, slot) in map.chunks_exact_mut(SLOT).enumerate() {
            if let (Some(rx), Some(slots)) = (&ready, &mut checkpoints) {
                while !finished[index] {
                    let i = rx.recv()? as usize;
                    ensure!(i < finished.len() && !finished[i], "Invalid range marker");
                    finished[i] = true;
                }
                slots.seek(SeekFrom::Start((index * SLOT) as u64))?;
                slots.read_exact(slot)?;
            }
            let mut left = u64::from_le_bytes(slot[..8].try_into().unwrap());
            let expected = if index as u64 + 1 == blocks { size - chunk * (blocks - 1) } else { chunk };
            ensure!(left != 0 && left == expected, "Bloc {} incomplet", index + 1);
            let mut part = new_hash();
            while left > 0 {
                let n = left.min(BUFFER as u64) as usize;
                file.read_exact(&mut buf[..n])?;
                part.update(&buf[..n]);
                if worker.is_some() {
                    send.send((buf, n)).map_err(|_| anyhow!("Calcul SHA-256 interrompu"))?;
                    buf = free.try_recv().unwrap_or_else(|_| vec![0; BUFFER]);
                } else {
                    whole.update(&buf[..n]);
                }
                left -= n as u64;
            }
            ensure!(part.finish().as_ref()[..] == slot[8..],
                "Contrôle SHA-256 du bloc {} en échec. Reprenez le téléchargement.", index + 1);
        }
        drop(send);
        if let Some(thread) = worker {
            whole = thread.join().map_err(|_| anyhow!("Calcul SHA-256 interrompu"))?;
        }
        ensure!(file.metadata()?.len() == size, "La taille du fichier a changé pendant le contrôle");
        let digest = whole.finish();
        Ok(digest.as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::downloader::plan_segments;

    #[tokio::test]
    async fn migrate_and_verify_uneven_legacy_ranges() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = dir.path().join("task");
        let stamp = prefix.with_extension("validator");
        let shared = RangeFile::new(&prefix);
        let specs = plan_segments(7, 2, &prefix);
        fs::write(&stamp, "stable").await.unwrap();
        fs::write(&specs[0].part_path, b"abc").await.unwrap();
        fs::write(&specs[1].part_path, b"defg").await.unwrap();
        shared.prepare(&stamp, Some("stable"), 7, &specs).await.unwrap();
        assert_eq!(shared.counts(7, &specs).await.unwrap(), vec![3,4]);
        assert_eq!(fs::read(&shared.data).await.unwrap(), b"abcdefg");
        assert_eq!(verify(&shared.data, &shared.data).await.unwrap(),
                   format!("{:x}", Sha256::digest(b"abcdefg")));
        fs::write(&shared.data, b"abcDefg").await.unwrap();
        assert!(verify(&shared.data, &shared.data).await.is_err());
        assert!(shared.resume_hash(&specs[0], 3).await.unwrap().is_some());
        assert!(shared.resume_hash(&specs[1], 4).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn pipeline_checks_both_uneven_blocks_and_stops_on_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("test.ranges");
        let bytes = vec![97u8; (8 << 20) + 1];
        fs::write(&data, &bytes).await.unwrap();
        let shared = RangeFile::new(&data);
        fs::write(&shared.map, [0; 2*SLOT]).await.unwrap();
        for spec in crate::downloader::plan_segments(bytes.len() as u64, 2, &data) {
            let mut part = new_hash();
            part.update(&bytes[spec.start as usize..=spec.end as usize]);
            shared.save(spec.index, spec.end - spec.start + 1, &part).await.unwrap();
        }
        assert_eq!(verify(&data, &data).await.unwrap(), format!("{:x}", Sha256::digest(&bytes)));
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send(1).unwrap();
        tx.send(0).unwrap();
        assert_eq!(verify_live(&data, 2, rx).unwrap(), format!("{:x}", Sha256::digest(&bytes)));
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send(0).unwrap();
        drop(tx);
        assert!(verify_live(&data, 2, rx).is_err());
        let mut modified = bytes;
        modified[0] = 0;
        fs::write(&data, modified).await.unwrap();
        assert!(verify(&data, &data).await.is_err());
    }

    #[tokio::test]
    async fn holes_and_torn_maps_are_not_progress() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = dir.path().join("task");
        let stamp = prefix.with_extension("validator");
        let shared = RangeFile::new(&prefix);
        let specs = plan_segments(7, 2, &prefix);
        shared.prepare(&stamp, Some("v1"), 7, &specs).await.unwrap();
        assert_eq!(shared.counts(7, &specs).await.unwrap(), vec![0,0]);
        assert!(verify(&shared.data, &shared.data).await.is_err());
        fs::write(&shared.map, b"broken").await.unwrap();
        assert!(shared.counts(7, &specs).await.is_err());
        shared.prepare(&stamp, Some("v1"), 7, &specs).await.unwrap();
        assert_eq!(shared.counts(7, &specs).await.unwrap(), vec![0,0]);
    }
}
