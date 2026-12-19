//! Torrents et liens magnet, avec librqbit.
//!
//! NOD ne fait que télécharger : aucun port entrant n'est ouvert, la redirection UPnP et
//! la découverte sur le réseau local sont coupées, et l'envoi s'arrête avec le téléchargement.

use crate::models::{ContentType, ProbeResult, TorrentFile};
use anyhow::{anyhow, ensure, Context, Result};
use librqbit::limits::LimitsConfig;
use librqbit::{AddTorrent, AddTorrentOptions, AddTorrentResponse, DhtSessionConfig, Session, SessionOptions};
use std::num::NonZeroU32;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, OnceCell};

const MAX_TORRENT_FILE: usize = 16 * 1024 * 1024;
const MAGNET_TIMEOUT: Duration = Duration::from_secs(120);

pub fn is_torrent_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("magnet:?")
        || (lower.starts_with("http") && lower.split(['?', '#']).next().unwrap_or("").ends_with(".torrent"))
}

pub struct Limits {
    pub download_bps: u64,
    pub upload_bps: u64,
}

pub struct Torrents {
    /// Copies des fichiers .torrent, pour reprendre sans refaire la recherche.
    dir: PathBuf,
    session: OnceCell<Arc<Session>>,
    #[cfg(test)]
    pub(crate) peers: Vec<std::net::SocketAddr>,
}

struct Meta {
    hash: String,
    name: String,
    single: bool,
    files: Vec<TorrentFile>,
    bytes: Vec<u8>,
}

impl Torrents {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            session: OnceCell::new(),
            #[cfg(test)]
            peers: vec![],
        }
    }

    /// Démarrée au premier torrent seulement.
    async fn session(&self) -> Result<Arc<Session>> {
        self.session
            .get_or_try_init(|| async {
                tokio::fs::create_dir_all(&self.dir).await?;
                Session::new_with_opts(
                    self.dir.clone(),
                    SessionOptions {
                        dht: if cfg!(test) {
                            None
                        } else {
                            Some(DhtSessionConfig { persistence: None, ..Default::default() })
                        },
                        listen: None,
                        persistence: None,
                        disable_local_service_discovery: true,
                        ..Default::default()
                    },
                )
                .await
            })
            .await
            .cloned()
            .context("Module torrent indisponible")
    }

    fn saved(&self, hash: &str) -> PathBuf {
        self.dir.join(format!("{hash}.torrent"))
    }

    async fn inspect(&self, source: AddTorrent<'_>) -> Result<Meta> {
        let session = self.session().await?;
        let options = AddTorrentOptions { list_only: true, ..Default::default() };
        let answer = tokio::time::timeout(MAGNET_TIMEOUT, session.add_torrent(source, Some(options)))
            .await
            .map_err(|_| anyhow!("Aucun pair ne répond pour ce lien magnet. Réessayez plus tard."))?
            .context("Torrent illisible")?;
        let AddTorrentResponse::ListOnly(found) = answer else {
            return Err(anyhow!("Réponse inattendue du module torrent"));
        };
        let mut files = Vec::new();
        for (index, file) in found.info.iter_file_details().enumerate() {
            let path = file.filename.to_pathbuf();
            ensure!(
                path.components().all(|c| matches!(c, Component::Normal(_))),
                "Ce torrent contient un chemin dangereux"
            );
            if file.attrs().padding {
                continue;
            }
            files.push(TorrentFile { index, path: path.to_string_lossy().replace('\\', "/"), size: file.len });
        }
        ensure!(!files.is_empty(), "Ce torrent ne contient aucun fichier");
        let single = found.info.info().files.is_none();
        let name = found.info.name().map(|n| n.to_string()).unwrap_or_else(|| "torrent".into());
        Ok(Meta { hash: found.info_hash.as_string(), name, single, files, bytes: found.torrent_bytes.to_vec() })
    }

    async fn remember(&self, meta: &Meta) -> Result<()> {
        let path = self.saved(&meta.hash);
        if !path.exists() {
            tokio::fs::write(path, &meta.bytes).await?;
        }
        Ok(())
    }

    /// Analyse un lien magnet ou le contenu d'un fichier .torrent.
    /// L'adresse renvoyée est toujours un lien magnet, sans les traqueurs (ils peuvent
    /// contenir une clé personnelle) : ils restent dans la copie locale.
    pub async fn probe(&self, source: TorrentSource) -> Result<ProbeResult> {
        let meta = match source {
            TorrentSource::Bytes(bytes) => {
                ensure!(bytes.len() <= MAX_TORRENT_FILE, "Fichier .torrent trop volumineux");
                self.inspect(AddTorrent::from_bytes(bytes)).await?
            }
            TorrentSource::Magnet(link) => {
                let known = magnet_hash(&link).map(|h| self.saved(&h)).filter(|p| p.is_file());
                match known {
                    Some(path) => self.inspect(AddTorrent::from_bytes(tokio::fs::read(path).await?)).await?,
                    None => self.inspect(AddTorrent::from_url(link)).await?,
                }
            }
        };
        self.remember(&meta).await?;
        let label: String = url::form_urlencoded::byte_serialize(meta.name.as_bytes()).collect();
        Ok(ProbeResult {
            url: format!("magnet:?xt=urn:btih:{}&dn={}", meta.hash, label.replace('+', "%20")),
            filename: crate::detector::sanitize_filename(&meta.name),
            content_type: ContentType::Torrent,
            mime_type: Some("application/x-bittorrent".into()),
            total_bytes: Some(meta.files.iter().map(|f| f.size).sum()),
            supports_ranges: true,
            validator: None,
            title: Some(meta.name),
            thumbnail: None,
            duration_seconds: None,
            formats: vec![],
            files: meta.files,
            deferred: None,
        })
    }

    /// Télécharge dans `work`, puis place le résultat à `output`.
    #[allow(clippy::too_many_arguments)]
    pub async fn download(
        &self,
        magnet: &str,
        work: &Path,
        output: &Path,
        selected: Option<Vec<usize>>,
        limits: Limits,
        mut cancel: watch::Receiver<bool>,
        mut progress: impl FnMut(u64, u64, u64) + Send,
    ) -> Result<u64> {
        let hash = magnet_hash(magnet).ok_or_else(|| anyhow!("Lien magnet invalide"))?;
        let source = match tokio::fs::read(self.saved(&hash)).await {
            Ok(bytes) => TorrentSource::Bytes(bytes),
            Err(_) => TorrentSource::Magnet(magnet.to_string()),
        };
        let meta = tokio::select! {
            _ = canceled(&mut cancel) => return Err(anyhow!("Téléchargement en pause")),
            found = self.inspect(source.into()) => found?,
        };
        self.remember(&meta).await?;
        let wanted: Vec<usize> = match selected {
            Some(list) if !list.is_empty() => {
                meta.files.iter().map(|f| f.index).filter(|i| list.contains(i)).collect()
            }
            _ => meta.files.iter().map(|f| f.index).collect(),
        };
        ensure!(!wanted.is_empty(), "Aucun fichier choisi dans ce torrent");
        tokio::fs::create_dir_all(work).await?;

        let session = self.session().await?;
        let cap = |n: u64| NonZeroU32::new(n.min(u32::MAX as u64) as u32);
        let options = AddTorrentOptions {
            only_files: Some(wanted.clone()),
            overwrite: true,
            output_folder: Some(work.to_string_lossy().into_owned()),
            ratelimits: LimitsConfig { upload_bps: cap(limits.upload_bps), download_bps: cap(limits.download_bps) },
            #[cfg(test)]
            initial_peers: Some(self.peers.clone()),
            ..Default::default()
        };
        let handle = match session.add_torrent(AddTorrent::from_bytes(meta.bytes.clone()), Some(options)).await? {
            AddTorrentResponse::Added(_, handle) => handle,
            _ => return Err(anyhow!("Ce torrent est déjà en cours de téléchargement")),
        };

        let outcome = loop {
            let stats = handle.stats();
            if let Some(error) = stats.error {
                break Err(anyhow!("Torrent : {error}"));
            }
            let speed = stats.live.as_ref()
                .map(|l| (l.download_speed.mbps * 1_048_576.0) as u64).unwrap_or(0);
            progress(stats.progress_bytes, stats.total_bytes, speed);
            if stats.finished {
                break Ok(());
            }
            tokio::select! {
                _ = canceled(&mut cancel) => break Err(anyhow!("Téléchargement en pause")),
                _ = tokio::time::sleep(Duration::from_millis(700)) => {}
            }
        };
        // Les fichiers doivent être refermés avant tout déplacement.
        let _ = session.delete(handle.id().into(), false).await;
        drop(handle);
        outcome?;
        finish(&meta, &wanted, work, output).await
    }
}

/// Retire les fichiers non choisis (créés pour les morceaux partagés) puis publie le reste.
async fn finish(meta: &Meta, wanted: &[usize], work: &Path, output: &Path) -> Result<u64> {
    ensure!(!output.exists(), "Un fichier existe déjà à destination. Il a été conservé.");
    let mut size = 0;
    for file in &meta.files {
        let path = work.join(&file.path);
        if wanted.contains(&file.index) {
            let real = tokio::fs::metadata(&path).await
                .with_context(|| format!("Fichier absent : {}", file.path))?.len();
            ensure!(real == file.size, "Taille incorrecte : {}", file.path);
            size += real;
        } else {
            let _ = tokio::fs::remove_file(&path).await;
        }
    }
    let source = if meta.single { work.join(&meta.files[0].path) } else { work.to_path_buf() };
    let mut tries = 0;
    while let Err(e) = tokio::fs::rename(&source, output).await {
        tries += 1;
        if tries > 40 {
            return Err(anyhow!("Impossible de placer le résultat : {e}"));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    if meta.single {
        let _ = tokio::fs::remove_dir_all(work).await;
    } else {
        remove_empty_dirs(output);
    }
    Ok(size)
}

fn remove_empty_dirs(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            remove_empty_dirs(&entry.path());
            let _ = std::fs::remove_dir(entry.path()); // refusé s'il reste un fichier
        }
    }
}

async fn canceled(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow_and_update() {
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

pub enum TorrentSource {
    Magnet(String),
    Bytes(Vec<u8>),
}

impl From<TorrentSource> for AddTorrent<'static> {
    fn from(source: TorrentSource) -> Self {
        match source {
            TorrentSource::Magnet(link) => AddTorrent::from_url(link),
            TorrentSource::Bytes(bytes) => AddTorrent::from_bytes(bytes),
        }
    }
}

/// Empreinte hexadécimale d'un lien magnet (les liens en base32 passent par la recherche).
fn magnet_hash(link: &str) -> Option<String> {
    let url = url::Url::parse(link).ok()?;
    let (_, topic) = url.query_pairs().find(|(k, v)| k == "xt" && v.starts_with("urn:btih:"))?;
    let hash = topic["urn:btih:".len()..].to_ascii_lowercase();
    (hash.len() == 40 && hash.bytes().all(|b| b.is_ascii_hexdigit())).then_some(hash)
}

#[cfg(test)]
mod tests {
    use super::*;
    use librqbit::{create_torrent, spawn_utils::BlockingSpawner, CreateTorrentOptions, ListenerOptions};

    #[test]
    fn recognizes_torrent_addresses() {
        assert!(is_torrent_url("magnet:?xt=urn:btih:aa"));
        assert!(is_torrent_url("https://site.test/a.TORRENT?key=1"));
        assert!(!is_torrent_url("https://site.test/torrent"));
        let hash = "0123456789abcdef0123456789ABCDEF01234567";
        assert_eq!(magnet_hash(&format!("magnet:?dn=a&xt=urn:btih:{hash}")), Some(hash.to_lowercase()));
        assert_eq!(magnet_hash("magnet:?xt=urn:btih:../../x"), None);
    }

    /// Un émetteur local, sans internet : choix d'un fichier, pause, reprise, résultat exact.
    #[tokio::test(flavor = "multi_thread")]
    async fn downloads_selected_files_from_a_local_seed() {
        let root = tempfile::tempdir().unwrap();
        let seed_dir = root.path().join("collection");
        std::fs::create_dir_all(seed_dir.join("bonus")).unwrap();
        let film: Vec<u8> = (0..9_000_000u32).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8).collect();
        std::fs::write(seed_dir.join("film.mkv"), &film).unwrap();
        std::fs::write(seed_dir.join("bonus/notes.txt"), b"a ignorer").unwrap();
        let made = create_torrent(&seed_dir, CreateTorrentOptions::default(), &BlockingSpawner::new(1))
            .await.unwrap();
        let bytes = made.as_bytes().unwrap();

        let seeder = Session::new_with_opts(root.path().into(), SessionOptions {
            dht: None,
            disable_local_service_discovery: true,
            listen: Some(ListenerOptions { listen_addr: "127.0.0.1:0".parse().unwrap(), ..Default::default() }),
            ..Default::default()
        }).await.unwrap();
        seeder.add_torrent(AddTorrent::from_bytes(bytes.clone()), Some(AddTorrentOptions {
            overwrite: true,
            output_folder: Some(seed_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })).await.unwrap().into_handle().unwrap().wait_until_completed().await.unwrap();

        let mut torrents = Torrents::new(root.path().join("data"));
        torrents.peers = vec![seeder.listen_addr().unwrap()];
        let probe = torrents.probe(TorrentSource::Bytes(bytes.to_vec())).await.unwrap();
        assert_eq!(probe.filename, "collection");
        assert_eq!(probe.files.len(), 2);
        let film_index = probe.files.iter().find(|f| f.path == "film.mkv").unwrap().index;

        let work = root.path().join(".travail");
        let output = root.path().join("resultat");
        let no_limit = || Limits { download_bps: 0, upload_bps: 0 };
        let (tx, rx) = watch::channel(false);
        tx.send(true).unwrap();
        assert!(torrents.download(&probe.url, &work, &output, Some(vec![film_index]), no_limit(), rx, |_, _, _| {})
            .await.is_err());
        assert!(!output.exists());

        let (_tx, rx) = watch::channel(false);
        let size = tokio::time::timeout(Duration::from_secs(60),
            torrents.download(&probe.url, &work, &output, Some(vec![film_index]), no_limit(), rx, |_, _, _| {}))
            .await.unwrap().unwrap();
        assert_eq!(size, film.len() as u64);
        assert!(std::fs::read(output.join("film.mkv")).unwrap() == film);
        assert!(!output.join("bonus").exists());
        assert!(!work.exists());
    }
}
