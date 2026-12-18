//! Disjoint ranges share one data file. Its allocated length never implies progress.
//! Each worker owns a separate file cursor and one 40-byte checkpoint slot.
use crate::downloader::{remove_if_present, SegmentSpec};
use anyhow::{anyhow, ensure, Result};
use sha2::{Digest, Sha256};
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
                let mut hash = Sha256::new();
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
        for spec in specs { let _ = remove_if_present(&spec.part_path).await; }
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

    pub async fn save(&self, index: u8, count: u64, hash: &Sha256) -> Result<()> {
        let mut slot = [0u8; SLOT];
        slot[..8].copy_from_slice(&count.to_le_bytes());
        slot[8..].copy_from_slice(&hash.clone().finalize());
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

    pub async fn resume_hash(&self, spec: &SegmentSpec, count: u64) -> Result<Option<Sha256>> {
        if count == 0 { return Ok(Some(Sha256::new())); }
        let mut slot = [0u8; SLOT];
        let mut map = File::open(&self.map).await?;
        map.seek(SeekFrom::Start(spec.index as u64 * SLOT as u64)).await?;
        map.read_exact(&mut slot).await?;
        let mut file = File::open(&self.data).await?;
        file.seek(SeekFrom::Start(spec.start)).await?;
        let mut hash = Sha256::new();
        let mut left = count;
        let mut buf = vec![0; 256 * 1024];
        while left > 0 {
            let n = left.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..n]).await?;
            hash.update(&buf[..n]);
            left -= n as u64;
        }
        Ok((hash.clone().finalize()[..] == slot[8..]).then_some(hash))
    }
}

/// Check the received hashes in the same pass that computes the final SHA-256.
pub(crate) async fn verify(stage: &Path, data: &Path) -> Result<String> {
    let map = fs::read(data.with_extension("map")).await?;
    ensure!(!map.is_empty() && map.len() % SLOT == 0 && map.len() <= 128 * SLOT,
        "Carte des blocs invalide");
    let mut file = File::open(stage).await?;
    let size = file.metadata().await?.len();
    let mut whole = Sha256::new();
    let mut buf = vec![0; 512 * 1024];
    let blocks = (map.len() / SLOT) as u64;
    let chunk = size / blocks;
    for (index, slot) in map.chunks_exact(SLOT).enumerate() {
        let mut left = u64::from_le_bytes(slot[..8].try_into().unwrap());
        let expected = if index as u64 + 1 == blocks { size - chunk * (blocks - 1) } else { chunk };
        ensure!(left != 0 && left == expected, "Bloc {} incomplet", index + 1);
        let mut part = Sha256::new();
        while left > 0 {
            let n = left.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..n]).await?;
            part.update(&buf[..n]);
            whole.update(&buf[..n]);
            left -= n as u64;
        }
        if part.finalize()[..] != slot[8..] {
            return Err(anyhow!("Contrôle SHA-256 du bloc {} en échec. Reprenez le téléchargement.", index + 1));
        }
    }
    Ok(format!("{:x}", whole.finalize()))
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
