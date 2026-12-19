pub mod bridge;
pub mod collect;
pub mod config;
pub mod detector;
pub mod downloader;
pub mod history;
pub mod models;
pub mod muxer;
pub mod postprocess;
mod range_file;
mod queue;
pub mod schedule;
pub mod streaming;
pub mod thumbs;
pub mod tools;
pub mod torrent;
pub mod updates;

use anyhow::{anyhow, Result};
use chrono::Utc;
use history::HistoryStore;
use models::{RefreshRequest, 
    ContentType, DownloadStage, DownloadTask, OpenDmConfig, PendingBatch, PendingIntercept, ProbeResult,
    StartDownloadRequest, ToolStatus,
};
use reqwest::Client;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{watch, RwLock};
use uuid::Uuid;

#[derive(Clone)]
pub struct OpenDmEngine {
    pub client: Client,
    pub config: Arc<RwLock<OpenDmConfig>>,
    pub tool_status: Arc<RwLock<ToolStatus>>,
    pub tasks: Arc<RwLock<HashMap<Uuid, DownloadTask>>>,
    pub cancel_tokens: Arc<RwLock<HashMap<Uuid, watch::Sender<bool>>>>,
    pub pending_intercepts: Arc<RwLock<VecDeque<PendingIntercept>>>,
    pub history: HistoryStore,
    http_budget: Arc<downloader::HttpBudget>,
    video_limits: Arc<RwLock<()>>,
    config_updates: Arc<tokio::sync::Mutex<()>>,
    queue: Arc<queue::Queue>,
    torrents: Arc<torrent::Torrents>,
    grabs: Arc<std::sync::Mutex<HashMap<Uuid, collect::Grab>>>,
    pending_batches: Arc<RwLock<VecDeque<PendingBatch>>>,
    new_batch: Arc<std::sync::atomic::AtomicBool>,
    tool_updates: Arc<tokio::sync::Mutex<()>>,
    thumbs: PathBuf,
    /// Dernier appel d'une extension (secondes Unix, 0 : jamais).
    pub browser_seen: Arc<std::sync::atomic::AtomicI64>,
}

impl OpenDmEngine {
    /// Stage 1: Initialisation NOD (config, tools, SQLite history, queue, scheduler)
    pub async fn new() -> Result<Self> {
        Self::new_with_dirs(None, None).await
    }

    pub async fn new_with_dirs(
        data_dir: Option<PathBuf>,
        download_dir_override: Option<PathBuf>,
    ) -> Result<Self> {
        let mut cfg = config::load_or_create_config().await;
        if let Some(ref dl) = download_dir_override {
            cfg.download_dir = dl.to_string_lossy().to_string();
        }
        if let Some(ref d) = data_dir {
            cfg.temp_dir = d.join("temp").to_string_lossy().to_string();
        }
        let tools = config::initialize_environment(&cfg).await?;
        let history = match data_dir {
            Some(ref d) => {
                std::fs::create_dir_all(d)?;
                HistoryStore::open(&d.join("history.db"))?
            }
            None => HistoryStore::open_default()?,
        };
        let loaded_tasks = history.load_all()?;

        let mut tasks_map = HashMap::new();
        for mut t in loaded_tasks {
            if matches!(t.stage, DownloadStage::Paused | DownloadStage::Scheduled) && t.content_type == ContentType::StandardFile {
                let prefix = PathBuf::from(&cfg.temp_dir).join(t.id.to_string());
                let output = PathBuf::from(&t.output_path);
                // The process may have exited after publication but before the last SQLite update.
                let published = match t.sha256.as_ref() {
                    Some(expected) => postprocess::compute_sha256(&output).await
                        .is_ok_and(|actual| actual == *expected),
                    None => false,
                };
                if published {
                    t.stage = DownloadStage::Completed;
                    t.eta_seconds = Some(0);
                } else {
                    t.sha256 = None;
                    downloader::restore_progress(&mut t, &prefix).await;
                }
                history.upsert(&t)?;
            }
            tasks_map.insert(t.id, t);
        }

        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .read_timeout(std::time::Duration::from_secs(60))
            .user_agent("NOD/0.7.0 (New Open Download)")
            .build()?;

        let queue = Arc::new(queue::Queue::new(cfg.max_concurrent_downloads));
        queue.hold(cfg.queue_held);
        let data = data_dir.unwrap_or_else(config::data_dir);

        let engine = Self {
            client,
            video_limits: Default::default(),
            config_updates: Default::default(),
            http_budget: Arc::new(downloader::HttpBudget::new(cfg.bandwidth_limit_kbps)),
            config: Arc::new(RwLock::new(cfg)),
            tool_status: Arc::new(RwLock::new(tools)),
            tasks: Arc::new(RwLock::new(tasks_map)),
            cancel_tokens: Arc::new(RwLock::new(HashMap::new())),
            pending_intercepts: Arc::new(RwLock::new(VecDeque::new())),
            history,
            queue,
            torrents: Arc::new(torrent::Torrents::new(data.join("torrents"))),
            grabs: Default::default(),
            pending_batches: Default::default(),
            new_batch: Default::default(),
            tool_updates: Default::default(),
            thumbs: data.join("thumbs"),
            browser_seen: Default::default(),
        };

        // Window boundaries must still be enforced while a slow probe is in flight.
        let guard = engine.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                guard.close_windows().await;
            }
        });
        engine.spawn_scheduler();
        // La corbeille se vide seule après 30 jours.
        let old = Utc::now() - chrono::Duration::days(30);
        for task in engine.list_all().await {
            if task.trashed_at.is_some_and(|at| at < old) {
                engine.remove_task(task.id).await?;
            }
        }
        Ok(engine)
    }

    async fn close_windows(&self) {
        let mut tasks = self.tasks.write().await;
        for t in tasks.values_mut() {
            if !(t.stage == DownloadStage::Queued ||
                 (t.stage == DownloadStage::DownloadingFile && t.supports_ranges && t.segments > 1)) {
                continue;
            }
            if !t.window.as_ref().is_some_and(|w| !w.open()) { continue; }
            if let Some(tx) = self.cancel_tokens.read().await.get(&t.id) {
                let _ = tx.send(true);
            }
            t.touch();
            t.stage = DownloadStage::Scheduled;
            t.speed_bps = 0;
            t.eta_seconds = None;
            let _ = self.history.upsert(t);
        }
    }

    fn spawn_scheduler(&self) {
        let engine = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(tokio::time::Duration::from_secs(1)).await;
                let now = Utc::now();
                let due_ids: Vec<Uuid> = {
                    let tasks = engine.tasks.read().await;
                    let mut due: Vec<_> = tasks
                        .values()
                        .filter(|t| {
                            t.stage == DownloadStage::Scheduled
                                && t.window.as_ref().map(|w| w.open()).unwrap_or_else(|| t.scheduled_at.is_some_and(|dt| now >= dt))
                        })
                        .collect();
                    due.sort_by_key(|t| (!t.priority, t.scheduled_at, t.created_at));
                    due.into_iter().map(|t| t.id).collect()
                };

                for id in due_ids {
                    if let Err(e) = engine.resume_task(id).await {
                        // A failed probe must not repeat every second indefinitely.
                        if let Some(task) = engine.tasks.write().await.get_mut(&id) {
                            if task.stage == DownloadStage::Scheduled {
                                task.stage = DownloadStage::Failed;
                                task.error = Some(e.to_string());
                                task.scheduled_at = None;
                                task.updated_at = Utc::now();
                                let _ = engine.history.upsert(task);
                            }
                        }
                    }
                }
            }
        });
    }

    pub async fn get_config(&self) -> OpenDmConfig {
        self.config.read().await.clone()
    }

    pub async fn update_config(&self, new_cfg: OpenDmConfig) -> Result<ToolStatus> {
        let _update = self.config_updates.lock().await;
        let old = self.config.read().await.clone();
        let capped = old.bandwidth_limit_kbps.unwrap_or(0) != 0;
        let changed = old.bandwidth_limit_kbps != new_cfg.bandwidth_limit_kbps ||
            (capped && old.max_concurrent_downloads != new_cfg.max_concurrent_downloads);
        let _guard = if changed {
            Some(self.video_limits.try_write().map_err(|_| anyhow!(
                "Mettez en pause les vidéos en cours avant de changer le débit ou le nombre de transferts."))?)
        } else { None };
        let tools = config::initialize_environment(&new_cfg).await?;
        config::save_config(&new_cfg).await?;
        self.http_budget.set(new_cfg.bandwidth_limit_kbps);
        self.queue.resize(new_cfg.max_concurrent_downloads);
        self.queue.hold(new_cfg.queue_held);
        *self.config.write().await = new_cfg;
        *self.tool_status.write().await = tools.clone();
        Ok(tools)
    }

    /// Change quelques réglages simples, sans relire les outils ni toucher aux autres.
    pub async fn patch_config(&self, patch: serde_json::Map<String, serde_json::Value>) -> Result<OpenDmConfig> {
        const ALLOWED: [&str; 6] = ["show_complete", "queues", "custom_categories", "category_dirs",
            "queue_held", "bandwidth_limit_kbps"];
        let _update = self.config_updates.lock().await;
        let old = self.config.read().await.clone();
        let mut value = serde_json::to_value(&old)?;
        for (key, v) in patch {
            anyhow::ensure!(ALLOWED.contains(&key.as_str()), "Réglage inconnu : {key}");
            value[key] = v;
        }
        let new: OpenDmConfig = serde_json::from_value(value)?;
        for (n, queue) in new.queues.iter().enumerate() {
            queue.validate()?;
            anyhow::ensure!(!new.queues[..n].iter().any(|q| q.name == queue.name), "Ce nom de file existe déjà");
        }
        for (n, c) in new.custom_categories.iter().enumerate() {
            anyhow::ensure!(!c.name.trim().is_empty() && !c.extensions.is_empty(), "Indiquez un nom et des extensions");
            anyhow::ensure!(!new.custom_categories[..n].iter().any(|o| o.name == c.name), "Cette catégorie existe déjà");
        }
        let _guard = if old.bandwidth_limit_kbps != new.bandwidth_limit_kbps {
            Some(self.video_limits.try_write().map_err(|_| anyhow!(
                "Mettez en pause les vidéos en cours avant de changer le débit."))?)
        } else { None };
        config::save_config(&new).await?;
        self.http_budget.set(new.bandwidth_limit_kbps);
        self.queue.hold(new.queue_held);
        *self.config.write().await = new.clone();
        Ok(new)
    }

    pub async fn get_tool_status(&self) -> ToolStatus {
        self.tool_status.read().await.clone()
    }

    /// Stage 3: Type de Contenu (Probe URL before starting)
    pub async fn probe(&self, url: &str) -> Result<ProbeResult> {
        self.analyze(url, None, None, None).await
    }

    /// Analyse commune : torrent, flux vidéo ou fichier ordinaire.
    async fn analyze(
        &self,
        url: &str,
        referer: Option<&str>,
        user_agent: Option<&str>,
        cookies: Option<&str>,
    ) -> Result<ProbeResult> {
        if torrent::is_torrent_url(url) {
            return self.probe_torrent(url, referer, user_agent, cookies).await;
        }
        let cfg = self.config.read().await.clone();
        let probe = detector::probe_url_with(&self.client, url, &cfg, referer, user_agent).await?;
        if probe.mime_type.as_deref() == Some("application/x-bittorrent") {
            return self.probe_torrent(url, referer, user_agent, cookies).await;
        }
        Ok(probe)
    }

    async fn probe_torrent(
        &self,
        url: &str,
        referer: Option<&str>,
        user_agent: Option<&str>,
        cookies: Option<&str>,
    ) -> Result<ProbeResult> {
        use reqwest::header;
        if is_magnet(url) {
            return self.torrents.probe(torrent::TorrentSource::Magnet(url.trim().to_string())).await;
        }
        let mut request = self.client.get(url);
        for (name, value) in [(header::REFERER, referer), (header::USER_AGENT, user_agent), (header::COOKIE, cookies)] {
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                request = request.header(name, value);
            }
        }
        let mut answer = request.send().await?.error_for_status()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = answer.chunk().await? {
            bytes.extend_from_slice(&chunk);
            anyhow::ensure!(bytes.len() <= 16 * 1024 * 1024, "Fichier .torrent trop volumineux");
        }
        self.import_torrent(bytes).await
    }

    /// Contenu d'un fichier .torrent (glissé dans la fenêtre ou ouvert avec NOD).
    pub async fn import_torrent(&self, bytes: Vec<u8>) -> Result<ProbeResult> {
        self.torrents.probe(torrent::TorrentSource::Bytes(bytes)).await
    }

    /// Vidéos d'une playlist ou d'une chaîne.
    pub async fn collect_playlist(&self, url: &str) -> Result<collect::Collection> {
        let cfg = self.config.read().await.clone();
        collect::playlist(url, &cfg).await
    }

    /// Lance l'exploration d'une page ou d'un site, suivie avec `grab_state`.
    pub fn start_grab(&self, options: collect::GrabOptions) -> Uuid {
        let id = Uuid::new_v4();
        let grab = collect::Grab::default();
        let mut grabs = self.grabs.lock().unwrap();
        grabs.retain(|_, g| !g.state.lock().unwrap().done);
        grabs.insert(id, grab.clone());
        tokio::spawn(grab.run(self.client.clone(), options));
        id
    }

    pub fn grab_state(&self, id: Uuid) -> Option<collect::GrabState> {
        let grab = self.grabs.lock().unwrap().get(&id).cloned()?;
        let state = grab.state.lock().unwrap().clone();
        Some(state)
    }

    pub fn stop_grab(&self, id: Uuid) {
        if let Some(grab) = self.grabs.lock().unwrap().get(&id) {
            grab.stop();
        }
    }

    /// Liste envoyée par l'extension (playlist ou liens de la page).
    pub async fn push_batch(&self, mut batch: PendingBatch) -> Result<()> {
        anyhow::ensure!(matches!(batch.kind.as_str(), "playlist" | "links"), "Type de liste inconnu");
        batch.items.retain(|i| ["http://", "https://", "magnet:?"].iter().any(|p| i.url.starts_with(p)));
        batch.items.truncate(5000);
        for item in &mut batch.items {
            if let Ok(url) = url::Url::parse(&item.url) {
                let kind = collect::kind_of(&url);
                if kind != "page" || item.kind.is_empty() {
                    item.kind = kind.into();
                }
            }
        }
        let mut batches = self.pending_batches.write().await;
        batches.truncate(4);
        batches.push_back(batch);
        self.new_batch.store(true, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    /// Vrai une seule fois après l'arrivée d'une liste.
    pub fn has_new_batch(&self) -> bool {
        self.new_batch.swap(false, std::sync::atomic::Ordering::Relaxed)
    }

    pub async fn take_batch(&self) -> Option<PendingBatch> {
        self.pending_batches.write().await.pop_front()
    }

    /// Met à jour yt-dlp et FFmpeg, puis relit leur état.
    pub async fn update_tools(&self) -> updates::ToolUpdate {
        let _one = self.tool_updates.lock().await;
        let cfg = self.config.read().await.clone();
        let status = self.tool_status.read().await.clone();
        let report = updates::update_tools(&self.client, &cfg, &status).await;
        if report.changed {
            if let Ok(tools) = config::initialize_environment(&cfg).await {
                *self.tool_status.write().await = tools;
            }
        }
        report
    }

    /// Analyse avec le Referer / User-Agent du navigateur.
    pub async fn probe_with(
        &self,
        url: &str,
        referer: Option<&str>,
        user_agent: Option<&str>,
    ) -> Result<ProbeResult> {
        self.analyze(url, referer, user_agent, None).await
    }

    /// Queues an intercepted URL from the browser extension so the UI opens Step 2 ("Info sur fichier téléchargé").
    pub async fn enqueue_pending_intercept(
        &self,
        req: StartDownloadRequest,
    ) -> Result<PendingIntercept> {
        // Un lien magnet peut demander une minute de recherche : la fenêtre s'ouvre tout de suite.
        let probe = if is_magnet(&req.url) {
            unprobed(&req.url, ContentType::Torrent, magnet_name(&req.url))
        } else {
            self.analyze(
                &req.url,
                req.referrer.as_deref(),
                req.user_agent.as_deref(),
                req.cookies.as_deref(),
            )
            .await?
        };
        let cookies = streaming::cookies_for_url(&req.url, req.cookies.as_deref());
        let item = PendingIntercept {
            id: Uuid::new_v4(),
            url: req.url,
            // Le nom d'un fichier .torrent n'est pas celui de son contenu.
            filename: req.filename.filter(|_| probe.content_type != ContentType::Torrent)
                .or_else(|| Some(probe.filename.clone())),
            format_id: req.format_id,
            target_container: req.target_container,
            referrer: req.referrer,
            user_agent: req.user_agent,
            cookies,
            probe,
            created_at: Utc::now(),
            page_url: req.page_url,
            download_subtitles: req.download_subtitles,
            embed_chapters: req.embed_chapters,
            sponsorblock: req.sponsorblock,
        };
        self.pending_intercepts.write().await.push_back(item.clone());
        Ok(item)
    }

    pub async fn take_pending_intercept(&self) -> Option<PendingIntercept> {
        self.pending_intercepts.write().await.pop_front()
    }

    /// Téléchargements, sans ceux de la corbeille.
    pub async fn list_tasks(&self) -> Vec<DownloadTask> {
        let mut list = self.list_all().await;
        list.retain(|t| t.trashed_at.is_none());
        list
    }

    pub async fn list_all(&self) -> Vec<DownloadTask> {
        let map = self.tasks.read().await;
        let mut list: Vec<DownloadTask> = map.values().cloned().collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }

    pub async fn get_task(&self, id: Uuid) -> Option<DownloadTask> {
        self.tasks.read().await.get(&id).cloned()
    }

    /// Starts (or schedules/queues) the 6-stage NOD download pipeline.
    pub async fn start_download(&self, req: StartDownloadRequest) -> Result<DownloadTask> {
        if let Some(window) = &req.window {
            window.validate()?;
            anyhow::ensure!(req.scheduled_at.is_none(), "Choisissez un créneau ou une date unique");
        }
        let cfg = self.config.read().await.clone();
        if let Some(mode) = &req.sponsorblock {
            anyhow::ensure!(matches!(mode.as_str(), "mark" | "remove"), "Option SponsorBlock inconnue");
        }
        let probe = if req.deferred {
            url::Url::parse(&req.url)?;
            let kind = req.content_type.clone().unwrap_or_else(|| detector::guess_type(&req.url));
            let mut probe = unprobed(&req.url, kind, detector::filename_from_url(&req.url));
            probe.deferred = Some(models::Deferred { rename: req.filename.is_none() });
            probe
        } else {
            self.analyze(
                &req.url,
                req.referrer.as_deref(),
                req.user_agent.as_deref(),
                req.cookies.as_deref(),
            )
            .await?
        };
        // Un torrent est toujours conservé sous forme de lien magnet.
        let url = if probe.content_type == ContentType::Torrent { probe.url.clone() } else { req.url.clone() };

        let raw_filename = req.filename.unwrap_or_else(|| probe.filename.clone());
        let filename = detector::sanitize_filename(&adjust_extension_if_needed(&raw_filename, req.target_container.as_deref()));
        if filename.trim_matches([' ', '.']).is_empty() {
            return Err(anyhow!("Nom de fichier invalide"));
        }
        let output_dir = req
            .output_dir
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&cfg.download_dir));
        tokio::fs::create_dir_all(&output_dir).await?;

        let quality = req.quality.or_else(|| quality_label(&probe, req.format_id.as_deref(), req.target_container.as_deref()));

        // Reserve a destination while holding the same lock used for insertion.
        let mut tasks = self.tasks.write().await;
        let output_path = postprocess::available_output_path(&output_dir, &filename, |path| {
            tasks.values().any(|t| {
                !matches!(t.stage, DownloadStage::Completed | DownloadStage::Canceled)
                    && t.output_path.eq_ignore_ascii_case(path.to_string_lossy().as_ref())
            })
        });
        let filename = output_path.file_name().and_then(|s| s.to_str())
            .unwrap_or(&filename).to_owned();
        let category = category_of(&filename, &probe);
        let segments = req.segments.unwrap_or(cfg.default_segments).clamp(1, 32);

        let is_scheduled = req.window.as_ref().is_some_and(|w| !w.open()) || req
            .scheduled_at
            .map(|dt| dt > Utc::now())
            .unwrap_or(false);

        let start_paused = req.start_paused && !is_scheduled;
        let initial_stage = if is_scheduled {
            DownloadStage::Scheduled
        } else if start_paused {
            DownloadStage::Paused
        } else {
            DownloadStage::Queued
        };

        let id = Uuid::new_v4();
        let now = Utc::now();
        let task = DownloadTask {
            window: req.window,
            priority: req.priority,
            id,
            url,
            filename,
            output_path: output_path.to_string_lossy().to_string(),
            content_type: probe.content_type.clone(),
            category,
            stage: initial_stage,
            total_bytes: probe.total_bytes,
            downloaded_bytes: 0,
            speed_bps: 0,
            eta_seconds: None,
            segments,
            supports_ranges: probe.supports_ranges,
            segment_progress: vec![],
            selected_format: req.format_id.clone(),
            target_container: req.target_container.clone(),
            scheduled_at: req.scheduled_at,
            sha256: None,
            referrer: req.referrer,
            user_agent: req.user_agent,
            cookies: streaming::cookies_for_url(&req.url, req.cookies.as_deref()),
            download_subtitles: req.download_subtitles,
            error: None,
            created_at: now,
            updated_at: now,
            page_url: req.page_url.clone(),
            needs_refresh: false,
            embed_chapters: req.embed_chapters,
            sponsorblock: req.sponsorblock,
            torrent_files: req.torrent_files,
            thumbnail: probe.thumbnail.clone().or(req.thumbnail),
            duration_seconds: probe.duration_seconds.or(req.duration_seconds),
            quality,
            active_ms: 0,
            trashed_at: None,
            group: req.group.filter(|g| !g.trim().is_empty()),
            category_key: req.category_key,
        };

        tasks.insert(id, task.clone());
        drop(tasks);
        let _ = self.history.upsert(&task);
        self.fetch_thumbnail(&task);

        if !is_scheduled && !start_paused {
            let (cancel_tx, cancel_rx) = watch::channel(false);
            self.cancel_tokens.write().await.insert(id, cancel_tx);

            let engine = self.clone();
            tokio::spawn(async move {
                engine.enqueue_and_run(id, probe, output_path, cancel_rx).await;
            });
        }

        Ok(task)
    }

    async fn enqueue_and_run(
        &self,
        id: Uuid,
        mut probe: ProbeResult,
        mut output_path: PathBuf,
        mut cancel_rx: watch::Receiver<bool>,
    ) {
        let Some(task) = self.get_task(id).await else { return };
        let Some(permit) = self.queue.enter(id, task.priority, &mut cancel_rx).await else { return };

        let canceled = *cancel_rx.borrow();
        if canceled || self.is_paused_or_canceled(id).await {
            drop(permit);
            return;
        }

        // Tâche ajoutée sans analyse : on la fait maintenant, sauf pour une vidéo déjà nommée.
        if let Some(deferred) = probe.deferred {
            if deferred.rename || probe.content_type != ContentType::StreamingVideo {
                self.set_stage(id, DownloadStage::DetectingContent).await;
                let found = tokio::select! {
                    _ = cancel_rx.changed() => return,
                    found = self.analyze(
                        &task.url,
                        task.referrer.as_deref(),
                        task.user_agent.as_deref(),
                        task.cookies.as_deref(),
                    ) => found,
                };
                let applied = match found {
                    Ok(found) => self.apply_probe(id, &found, deferred.rename).await.map(|path| (found, path)),
                    Err(e) => Err(e),
                };
                match applied {
                    Ok((found, path)) => (probe, output_path) = (found, path),
                    Err(e) => {
                        if !self.is_paused_or_canceled(id).await {
                            self.fail_task(id, e.to_string()).await;
                        }
                        return;
                    }
                }
            }
        }

        self.run_pipeline(id, probe, output_path, cancel_rx.clone()).await;
        drop(cancel_rx);
        drop(permit);
    }

    /// Complète une tâche avec son analyse, et corrige son nom s'il venait de l'adresse.
    async fn apply_probe(&self, id: Uuid, probe: &ProbeResult, rename: bool) -> Result<PathBuf> {
        let mut tasks = self.tasks.write().await;
        let task = tasks.get(&id).ok_or_else(|| anyhow!("Tâche supprimée"))?;
        let mut path = PathBuf::from(&task.output_path);
        if rename {
            let wanted = detector::sanitize_filename(
                &adjust_extension_if_needed(&probe.filename, task.target_container.as_deref()));
            let dir = path.parent().map(PathBuf::from).unwrap_or_default();
            if !wanted.trim_matches([' ', '.']).is_empty() && wanted != task.filename {
                path = postprocess::available_output_path(&dir, &wanted, |p| {
                    tasks.values().any(|t| t.id != id
                        && !matches!(t.stage, DownloadStage::Completed | DownloadStage::Canceled)
                        && t.output_path.eq_ignore_ascii_case(p.to_string_lossy().as_ref()))
                });
            }
        }
        let task = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche supprimée"))?;
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            task.filename = name.to_string();
        }
        task.output_path = path.to_string_lossy().to_string();
        if probe.content_type == ContentType::Torrent {
            task.url = probe.url.clone();
        }
        task.content_type = probe.content_type.clone();
        task.category = category_of(&task.filename, probe);
        task.total_bytes = probe.total_bytes;
        task.supports_ranges = probe.supports_ranges;
        if probe.thumbnail.is_some() { task.thumbnail = probe.thumbnail.clone(); }
        task.duration_seconds = probe.duration_seconds.or(task.duration_seconds);
        task.touch();
        let _ = self.history.upsert(task);
        self.fetch_thumbnail(task);
        Ok(path)
    }

    async fn run_pipeline(
        &self,
        id: Uuid,
        probe: ProbeResult,
        output_path: PathBuf,
        cancel_rx: watch::Receiver<bool>,
    ) {
        let cfg = self.config.read().await.clone();
        let task_snapshot = match self.get_task(id).await {
            Some(t) => t,
            None => return,
        };

        match probe.content_type {
            ContentType::StandardFile => {
                self.set_stage(id, DownloadStage::DownloadingFile).await;
                let temp_prefix = PathBuf::from(&cfg.temp_dir).join(id.to_string());
                let req_headers = downloader::RequestHeaders {
                    validator: probe.validator.clone(),
                    referrer: task_snapshot.referrer.clone(),
                    user_agent: task_snapshot.user_agent.clone(),
                    cookies: task_snapshot.cookies.clone(),
                };

                let engine_cb = self.clone();
                let dl_res = downloader::download_standard_file(
                    &self.client,
                    &probe.url,
                    &temp_prefix,
                    probe.total_bytes,
                    probe.supports_ranges,
                    task_snapshot.segments,
                    self.http_budget.clone(),
                    req_headers,
                    cancel_rx,
                    move |downloaded, total, speed, segs| {
                        let engine_inner = engine_cb.clone();
                        tokio::spawn(async move {
                            engine_inner
                                .update_progress(id, downloaded, total, speed, Some(segs))
                                .await;
                        });
                    },
                )
                .await;

                match dl_res {
                    Ok((part_paths, verified)) => {
                        if self.is_paused_or_canceled(id).await { return; }
                        self.set_stage(id, DownloadStage::AssemblingAndMuxing).await;
                        if let Err(e) = self.publish_file(id, &part_paths, &output_path, probe.total_bytes, verified).await {
                            if !self.is_paused_or_canceled(id).await {
                                self.fail_task(id, e.to_string()).await;
                            }
                            return;
                        }
                        let _ = postprocess::finalize_download(&part_paths, &output_path).await;
                        let _ = tokio::fs::remove_file(temp_prefix.with_extension("validator")).await;
                        let _ = tokio::fs::remove_file(temp_prefix.with_extension("map")).await;
                        let _ = tokio::fs::remove_file(temp_prefix.with_extension("ranges")).await;
                    }
                    Err(e) => {
                        if self.is_paused_or_canceled(id).await {
                            return;
                        }
                        self.fail_task(id, e.to_string()).await;
                    }
                }
            }
            ContentType::StreamingVideo => {
                let _guard = self.video_limits.read().await;
                if *cancel_rx.borrow() { return; }
                let cfg = self.config.read().await.clone();
                let share = self.http_budget.video_share(cfg.max_concurrent_downloads);
                self.set_stage(id, DownloadStage::ProcessingStream).await;
                let engine_cb = self.clone();
                let res = streaming::download_stream(
                    &probe.url,
                    &output_path,
                    id,
                    task_snapshot.selected_format.as_deref(),
                    task_snapshot.target_container.as_deref(),
                    task_snapshot.referrer.as_deref(),
                    task_snapshot.user_agent.as_deref(),
                    task_snapshot.cookies.as_deref(),
                    streaming::Extras {
                        subtitles: task_snapshot.download_subtitles.then_some(cfg.subtitle_langs.as_str()),
                        chapters: task_snapshot.embed_chapters,
                        sponsorblock: task_snapshot.sponsorblock.as_deref(),
                    },
                    share.bytes_per_second,
                    &cfg,
                    cancel_rx,
                    move |downloaded, total, speed| {
                        let engine_inner = engine_cb.clone();
                        tokio::spawn(async move {
                            engine_inner
                                .update_progress(id, downloaded, total, speed, None)
                                .await;
                        });
                    },
                )
                .await;

                match res {
                    Ok(()) => {
                        self.set_stage(id, DownloadStage::PostProcessing).await;
                        let final_size = match postprocess::finalize_download(&[], &output_path).await {
                            Ok(size) => size,
                            Err(e) => {
                                self.fail_task(id, e.to_string()).await;
                                return;
                            }
                        };
                        let sha = postprocess::compute_sha256(&output_path).await.ok();
                        self.complete_task(id, final_size, sha).await;
                    }
                    Err(e) => {
                        if self.is_paused_or_canceled(id).await {
                            return;
                        }
                        self.fail_task(id, e.to_string()).await;
                    }
                }
            }
            ContentType::Torrent => {
                self.set_stage(id, DownloadStage::DownloadingFile).await;
                let work = torrent_work_dir(id, &output_path);
                let limits = torrent::Limits {
                    download_bps: cfg.bandwidth_limit_kbps.unwrap_or(0) * 1024,
                    upload_bps: cfg.torrent_upload_kbps * 1024,
                };
                let engine_cb = self.clone();
                let result = self.torrents.download(
                    &task_snapshot.url,
                    &work,
                    &output_path,
                    task_snapshot.torrent_files.clone(),
                    limits,
                    cancel_rx,
                    move |downloaded, total, speed| {
                        let engine = engine_cb.clone();
                        tokio::spawn(async move {
                            engine.update_progress(id, downloaded, Some(total), speed, None).await;
                        });
                    },
                ).await;
                match result {
                    Ok(size) => self.complete_task(id, size, None).await,
                    // Tâche supprimée pendant le transfert : son dossier de travail ne sert plus.
                    Err(_) if self.get_task(id).await.is_none() => {
                        let _ = tokio::fs::remove_dir_all(&work).await;
                    }
                    Err(_) if self.is_paused_or_canceled(id).await => {}
                    Err(e) => self.fail_task(id, e.to_string()).await,
                }
            }
        }
    }

    async fn publish_file(
        &self, id: Uuid, parts: &[PathBuf], output: &std::path::Path, expected: Option<u64>,
        verified: Option<String>,
    ) -> Result<()> {
        let stage = output.with_file_name(format!(".nod-{id}.partial"));
        if stage == output || output.exists() {
            return Err(anyhow!("Un fichier existe déjà à destination. Il a été conservé."));
        }
        // Only this task writes its private staging path. A crashed assembly can be rebuilt.
        downloader::remove_if_present(&stage).await?;
        let temp = tempfile::TempPath::try_from_path(stage.clone())?;
        let sha = muxer::stage_parts(parts, &stage, verified).await?;
        let size = tokio::fs::metadata(&stage).await?.len();
        if size == 0 || expected.is_some_and(|n| n != size) {
            return Err(anyhow!("Taille finale incorrecte ({size} octets)"));
        }
        if let Some(text) = error_body_instead_of_file(&stage, output, size).await {
            return Err(anyhow!("Lien expiré ou refusé par le serveur (réponse « {text} »)."));
        }
        {
            let mut tasks = self.tasks.write().await;
            let t = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche supprimée"))?;
            if t.stage != DownloadStage::AssemblingAndMuxing {
                return Err(anyhow!("Assemblage interrompu"));
            }
            t.stage = DownloadStage::PostProcessing;
            t.sha256 = Some(sha.clone());
            t.downloaded_bytes = size;
            t.total_bytes = Some(size);
            t.speed_bps = 0;
            self.history.upsert(t)?;
            temp.persist_noclobber(output).map_err(|e| e.error)?;
        }
        self.complete_task(id, size, Some(sha)).await;
        Ok(())
    }

    pub async fn pause_task(&self, id: Uuid) -> Result<()> {
        let mut tasks = self.tasks.write().await;
        let task = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche introuvable"))?;
        if matches!(task.stage, DownloadStage::Completed | DownloadStage::PostProcessing
            | DownloadStage::AssemblingAndMuxing) {
            return Err(anyhow!("Finalisation en cours ou terminée"));
        }
        if let Some(tx) = self.cancel_tokens.read().await.get(&id) {
            let _ = tx.send(true);
        }
        task.touch();
        task.stage = DownloadStage::Paused;
        task.speed_bps = 0;
        task.eta_seconds = None;
        let _ = self.history.upsert(task);
        Ok(())
    }

    pub async fn resume_task(&self, id: Uuid) -> Result<DownloadTask> {
        let existing = self
            .get_task(id)
            .await
            .ok_or_else(|| anyhow!("Tâche introuvable"))?;

        anyhow::ensure!(existing.trashed_at.is_none(), "Ce fichier est dans la corbeille");
        if !matches!(existing.stage, DownloadStage::Paused | DownloadStage::Failed | DownloadStage::Scheduled) {
            return Err(anyhow!("Tâche déjà active ou terminée"));
        }
        if existing.window.as_ref().is_some_and(|w| !w.open()) {
            let mut tasks = self.tasks.write().await;
            let task = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche introuvable"))?;
            anyhow::ensure!(task.updated_at == existing.updated_at && task.stage == existing.stage,
                            "La tâche a changé");
            task.stage = DownloadStage::Scheduled;
            task.error = None;
            task.updated_at = Utc::now();
            self.history.upsert(task)?;
            return Ok(task.clone());
        }
        let previous = self.cancel_tokens.read().await.get(&id).cloned();
        if let Some(tx) = previous {
            let canceled = *tx.borrow();
            if canceled { tx.closed().await; }
        }
        let probe = self
            .analyze(
                &existing.url,
                existing.referrer.as_deref(),
                existing.user_agent.as_deref(),
                existing.cookies.as_deref(),
            )
            .await?;
        let output_path = PathBuf::from(&existing.output_path);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let mut tasks = self.tasks.write().await;
            let t = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche introuvable"))?;
            if t.stage != existing.stage || t.updated_at != existing.updated_at {
                return Err(anyhow!("La tâche a changé pendant la reprise"));
            }
            if t.window.as_ref().is_some_and(|w| !w.open()) {
                t.stage = DownloadStage::Scheduled;
                self.history.upsert(t)?;
                return Ok(t.clone());
            }
            self.cancel_tokens.write().await.insert(id, cancel_tx);
            {
                t.total_bytes = probe.total_bytes;
                t.supports_ranges = probe.supports_ranges;
                t.sha256 = None;
                t.error = None;
                t.scheduled_at = None;
                t.stage = DownloadStage::Queued;
                t.updated_at = Utc::now();
                let _ = self.history.upsert(t);
            }
        }

        let engine = self.clone();
        tokio::spawn(async move {
            engine.enqueue_and_run(id, probe, output_path, cancel_rx).await;
        });

        self.get_task(id)
            .await
            .ok_or_else(|| anyhow!("Tâche introuvable après reprise"))
    }

    /// Téléchargements en échec qui attendent un nouveau lien (sans les cookies).
    pub async fn refresh_wanted(&self) -> Vec<DownloadTask> {
        self.tasks
            .read()
            .await
            .values()
            .filter(|t| t.trashed_at.is_none() && t.needs_refresh && t.stage == DownloadStage::Failed)
            .cloned()
            .map(|mut t| {
                t.cookies = None;
                t
            })
            .collect()
    }

    /// Remplace le lien expiré par celui que l'extension vient de capturer, puis reprend.
    pub async fn refresh_task(&self, id: Uuid, req: RefreshRequest) -> Result<DownloadTask> {
        {
            let mut tasks = self.tasks.write().await;
            let t = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche introuvable"))?;
            if t.stage != DownloadStage::Failed || !t.needs_refresh {
                return Err(anyhow!("Cette tâche n'attend plus de nouveau lien"));
            }
            t.cookies = streaming::cookies_for_url(&req.url, req.cookies.as_deref());
            t.url = req.url;
            if req.referrer.is_some() {
                t.referrer = req.referrer;
            }
            if req.user_agent.is_some() {
                t.user_agent = req.user_agent;
            }
            t.needs_refresh = false;
            t.error = None;
            t.updated_at = Utc::now();
            let _ = self.history.upsert(t);
        }
        let result = self.resume_task(id).await;
        if let Err(e) = &result {
            self.fail_task(id, e.to_string()).await;
        }
        result
    }

    /// Met un téléchargement à la corbeille de NOD. Les données reçues sont gardées.
    pub async fn trash_task(&self, id: Uuid) -> Result<()> {
        let stage = self.get_task(id).await.ok_or_else(|| anyhow!("Tâche introuvable"))?.stage;
        if !matches!(stage, DownloadStage::Completed | DownloadStage::Failed | DownloadStage::Canceled
            | DownloadStage::Paused) {
            self.pause_task(id).await?;
        }
        self.edit_task(id, |t| t.trashed_at = Some(Utc::now())).await
    }

    pub async fn restore_task(&self, id: Uuid) -> Result<()> {
        self.edit_task(id, |t| t.trashed_at = None).await
    }

    async fn edit_task(&self, id: Uuid, change: impl FnOnce(&mut DownloadTask)) -> Result<()> {
        let mut tasks = self.tasks.write().await;
        let task = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche introuvable"))?;
        change(task);
        self.history.upsert(task)
    }

    pub async fn set_priority(&self, id: Uuid, priority: bool) -> Result<()> {
        self.edit_task(id, |t| t.priority = priority).await?;
        self.queue.set_priority(id, priority);
        Ok(())
    }

    pub async fn set_category(&self, id: Uuid, key: Option<String>) -> Result<()> {
        self.edit_task(id, |t| t.category_key = key).await
    }

    /// Déplace un fichier vers une file horaire, ou vers la file principale (`None`).
    pub async fn set_window(&self, id: Uuid, window: Option<schedule::WeeklyWindow>) -> Result<()> {
        if let Some(w) = &window { w.validate()?; }
        let start = {
            let mut tasks = self.tasks.write().await;
            let t = tasks.get_mut(&id).ok_or_else(|| anyhow!("Tâche introuvable"))?;
            anyhow::ensure!(t.stage != DownloadStage::Completed, "Ce fichier est déjà téléchargé");
            t.scheduled_at = None;
            t.window = window;
            // Le planificateur lance ou suspend ensuite le fichier selon l'heure.
            let start = t.window.is_none() && t.stage == DownloadStage::Scheduled;
            if t.window.is_some() && matches!(t.stage, DownloadStage::Paused | DownloadStage::Failed) {
                t.touch();
                t.stage = DownloadStage::Scheduled;
                t.error = None;
                t.needs_refresh = false;
            }
            self.history.upsert(t)?;
            start
        };
        if start { self.resume_task(id).await?; }
        Ok(())
    }

    /// Garde une copie locale de l'image annoncée par le site.
    fn fetch_thumbnail(&self, task: &DownloadTask) {
        let Some(url) = task.thumbnail.clone() else { return };
        let (client, path) = (self.client.clone(), thumbs::path(&self.thumbs, task.id));
        if path.exists() { return; }
        tokio::spawn(async move {
            if let Err(e) = thumbs::fetch(&client, &url, &path).await {
                tracing::debug!("Miniature indisponible : {e}");
            }
        });
    }

    /// Image locale d'un téléchargement, sous forme d'adresse « data: ».
    pub async fn thumbnail(&self, id: Uuid) -> Option<String> {
        thumbs::data_url(&thumbs::path(&self.thumbs, id)).await
    }

    /// Supprime définitivement un téléchargement de la liste, avec ses données partielles.
    /// Le fichier terminé reste sur le disque.
    pub async fn remove_task(&self, id: Uuid) -> Result<()> {
        let token = self.cancel_tokens.write().await.remove(&id);
        if let Some(tx) = &token {
            let _ = tx.send(true);
        }
        let removed = self.tasks.write().await.remove(&id);
        let _ = self.history.delete(id);
        let _ = tokio::fs::remove_file(thumbs::path(&self.thumbs, id)).await;
        let temp = PathBuf::from(self.config.read().await.temp_dir.clone());
        tokio::spawn(async move {
            // Les fichiers partiels restent ouverts tant que le transfert n'a pas rendu la main.
            if let Some(tx) = token {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(60), tx.closed()).await;
            }
            remove_parts(&temp, id).await;
        });
        if let Some(task) = removed.filter(|t| t.content_type == ContentType::Torrent) {
            // En cours, les fichiers sont encore ouverts : la fin du transfert s'en charge.
            let _ = tokio::fs::remove_dir_all(torrent_work_dir(id, std::path::Path::new(&task.output_path))).await;
        }
        Ok(())
    }

    async fn is_paused_or_canceled(&self, id: Uuid) -> bool {
        self.tasks
            .read()
            .await
            .get(&id)
            .map(|t| matches!(t.stage, DownloadStage::Paused | DownloadStage::Scheduled | DownloadStage::Canceled))
            .unwrap_or(true)
    }

    async fn set_stage(&self, id: Uuid, stage: DownloadStage) {
        if let Some(t) = self.tasks.write().await.get_mut(&id) {
            if matches!(t.stage, DownloadStage::Paused | DownloadStage::Scheduled | DownloadStage::Canceled) { return; }
            t.touch();
            t.stage = stage;
            let _ = self.history.upsert(t);
        }
    }

    async fn update_progress(
        &self,
        id: Uuid,
        downloaded: u64,
        total: Option<u64>,
        speed_bps: u64,
        segs: Option<Vec<models::SegmentProgress>>,
    ) {
        if let Some(t) = self.tasks.write().await.get_mut(&id) {
            if !matches!(
                t.stage,
                DownloadStage::DownloadingFile | DownloadStage::ProcessingStream
            ) {
                return;
            }
            t.downloaded_bytes = downloaded;
            if let Some(tot) = total {
                t.total_bytes = Some(tot);
            }
            if let Some(s) = segs {
                t.segment_progress = s;
            }
            t.speed_bps = speed_bps;
            t.eta_seconds = match (t.total_bytes, speed_bps) {
                (Some(tot), spd) if spd > 0 && tot > downloaded => Some((tot - downloaded) / spd),
                _ => None,
            };
            t.touch();
        }
    }

    async fn complete_task(&self, id: Uuid, final_size: u64, sha256: Option<String>) {
        let mut finished = None;
        if let Some(t) = self.tasks.write().await.get_mut(&id) {
            t.touch();
            t.stage = DownloadStage::Completed;
            if final_size > 0 {
                // Taille réelle du fichier final (yt-dlp ne rapporte que le dernier flux
                // téléchargé, ex. la piste audio, avant la fusion audio + vidéo).
                t.downloaded_bytes = final_size;
                t.total_bytes = Some(final_size);
            } else if t.total_bytes.is_none() {
                t.total_bytes = Some(t.downloaded_bytes);
            }
            t.sha256 = sha256;
            t.speed_bps = 0;
            t.eta_seconds = Some(0);
            let _ = self.history.upsert(t);
            finished = Some(t.clone());
        }
        self.cancel_tokens.write().await.remove(&id);
        // Vidéo ou image sans image de présentation : NOD en tire une du fichier.
        let path = thumbs::path(&self.thumbs, id);
        if let Some(task) = finished.filter(|t| t.content_type != ContentType::Torrent && !path.exists()) {
            let cfg = self.config.read().await.clone();
            tokio::spawn(async move {
                thumbs::extract(std::path::Path::new(&task.output_path), &path, cfg.ffmpeg_path.as_deref()).await;
            });
        }
    }

    async fn fail_task(&self, id: Uuid, msg: String) {
        if let Some(t) = self.tasks.write().await.get_mut(&id) {
            t.sha256 = None;
            t.needs_refresh = is_link_error(&msg);
            t.touch();
            t.stage = DownloadStage::Failed;
            t.speed_bps = 0;
            t.eta_seconds = None;
            t.error = Some(msg);
            let _ = self.history.upsert(t);
        }
        self.cancel_tokens.write().await.remove(&id);
    }
}

/// Dossier privé d'un torrent incomplet, à côté de sa destination.
fn torrent_work_dir(id: Uuid, output: &std::path::Path) -> PathBuf {
    output.with_file_name(format!(".nod-{id}.torrent"))
}

/// Efface les morceaux d'un téléchargement supprimé : leur nom commence par son identifiant.
async fn remove_parts(temp: &std::path::Path, id: Uuid) {
    let prefix = id.to_string();
    let Ok(mut entries) = tokio::fs::read_dir(temp).await else { return };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry.file_name().to_string_lossy().starts_with(&prefix)
            && entry.file_type().await.is_ok_and(|t| t.is_file()) {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
}

/// Qualité choisie, en court : « 1080p », « 720p 60 i/s » ou « Audio ».
fn quality_label(probe: &ProbeResult, format: Option<&str>, container: Option<&str>) -> Option<String> {
    if probe.content_type != ContentType::StreamingVideo { return None; }
    let same: Vec<_> = probe.formats.iter().filter(|f| Some(f.format_id.as_str()) == format).collect();
    let chosen = same.iter().find(|f| Some(f.ext.as_str()) == container).or(same.first())?;
    if !chosen.has_video { return Some("Audio".into()); }
    let size = chosen.resolution.as_deref().filter(|r| *r != "Best")?;
    let size = size.split_once('x').map_or(size.to_string(), |(_, h)| format!("{h}p"));
    Some(match chosen.fps {
        Some(fps) if fps > 31.0 => format!("{size} {} i/s", fps.round()),
        _ => size,
    })
}

fn is_magnet(url: &str) -> bool {
    url.trim().get(..8).is_some_and(|p| p.eq_ignore_ascii_case("magnet:?"))
}

/// Nom annoncé par un lien magnet, avant de connaître son contenu.
fn magnet_name(url: &str) -> String {
    url::Url::parse(url).ok()
        .and_then(|u| u.query_pairs().find(|(k, _)| k == "dn").map(|(_, v)| detector::sanitize_filename(&v)))
        .filter(|n| !n.trim_matches([' ', '.']).is_empty())
        .unwrap_or_else(|| "torrent".into())
}

fn unprobed(url: &str, content_type: ContentType, filename: String) -> ProbeResult {
    ProbeResult {
        url: url.to_string(),
        filename,
        content_type,
        mime_type: None,
        total_bytes: None,
        supports_ranges: false,
        validator: None,
        title: None,
        thumbnail: None,
        duration_seconds: None,
        formats: vec![],
        files: vec![],
        deferred: None,
    }
}

/// Catégorie d'après le nom, ou d'après le plus gros fichier d'un torrent.
fn category_of(filename: &str, probe: &ProbeResult) -> models::FileCategory {
    let main = probe.files.iter().max_by_key(|f| f.size).map(|f| f.path.as_str());
    detector::categorize_filename(main.unwrap_or(filename), &probe.content_type)
}

/// L'erreur vient-elle d'un lien expiré / refusé (à rafraîchir depuis la page d'origine) ?
pub fn is_link_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    [
        "403", "401", "410", "forbidden", "unauthorized", "expir", "wrong_ip", "lien expiré",
        "http error 404", "http 404", "(http 404)",
    ]
    .iter()
    .any(|k| m.contains(k))
}

/// Si le fichier téléchargé est en réalité un court message texte du serveur
/// (« error_wrong_ip », page HTML d'erreur…), renvoie ce message.
async fn error_body_instead_of_file(source: &std::path::Path, path: &std::path::Path, size: u64) -> Option<String> {
    if size == 0 || size > 4096 {
        return None;
    }
    let bytes = tokio::fs::read(source).await.ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let printable = text
        .chars()
        .all(|c| !c.is_control() || c == '\n' || c == '\r' || c == '\t');
    if !printable {
        return None;
    }
    let first = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(80)
        .collect::<String>();
    let media = path.extension().and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase()).unwrap_or_default();
    if !matches!(media.as_str(), "mp4" | "webm" | "mkv" | "ts" | "mov" | "avi"
        | "m4v" | "mp3" | "m4a" | "aac" | "ogg" | "flac" | "wav" | "opus") {
        return None;
    }
    Some(if first.is_empty() { "vide".into() } else { first })
}

fn adjust_extension_if_needed(filename: &str, target_container: Option<&str>) -> String {
    match target_container {
        Some(ext) if !ext.is_empty() => {
            let stem = std::path::Path::new(filename)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(filename);
            format!("{stem}.{ext}")
        }
        _ => filename.to_string(),
    }
}

#[cfg(test)]
mod organize_tests {
    use super::*;

    #[tokio::test]
    async fn trash_restore_and_purge_clean_the_parts() {
        let dir = tempfile::tempdir().unwrap();
        let engine = OpenDmEngine::new_with_dirs(Some(dir.path().join("data")), Some(dir.path().join("recus"))).await.unwrap();
        let temp = dir.path().join("data").join("temp");
        let task = engine.start_download(StartDownloadRequest {
            url: "https://example.invalid/a.zip".into(), deferred: true, start_paused: true,
            group: Some("Essai".into()), ..Default::default()
        }).await.unwrap();
        tokio::fs::create_dir_all(&temp).await.unwrap();
        let part = temp.join(format!("{}.data", task.id));
        let other = temp.join("autre.data");
        for p in [&part, &other] { tokio::fs::write(p, b"x").await.unwrap(); }

        engine.trash_task(task.id).await.unwrap();
        assert!(engine.list_tasks().await.is_empty());
        assert_eq!(engine.list_all().await[0].group.as_deref(), Some("Essai"));
        assert!(engine.resume_task(task.id).await.is_err());
        engine.restore_task(task.id).await.unwrap();
        assert_eq!(engine.list_tasks().await[0].stage, DownloadStage::Paused);

        // Une file fermée (douze heures plus tard) garde le fichier planifié.
        let now = chrono::Timelike::hour(&chrono::Local::now()) as u16;
        let start = (now + 12) % 24 * 60;
        let night = schedule::WeeklyWindow { name: "Nuit".into(), days: 127, start, end: start + 30 };
        engine.set_window(task.id, Some(night)).await.unwrap();
        assert_eq!(engine.get_task(task.id).await.unwrap().stage, DownloadStage::Scheduled);

        engine.remove_task(task.id).await.unwrap();
        for _ in 0..50 {
            if !part.exists() { break; }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!part.exists() && other.exists());
        assert!(engine.list_all().await.is_empty());
    }

    #[test]
    fn working_time_ignores_waiting() {
        let mut t: DownloadTask = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(), "url": "", "filename": "", "output_path": "", "content_type": "standard_file",
            "category": "other", "stage": "queued", "downloaded_bytes": 0, "speed_bps": 0, "segments": 1,
            "supports_ranges": true, "segment_progress": [], "download_subtitles": false,
            "created_at": Utc::now(), "updated_at": Utc::now() - chrono::Duration::seconds(50),
        })).unwrap();
        t.touch();
        assert_eq!(t.active_ms, 0);
        t.stage = DownloadStage::DownloadingFile;
        t.updated_at = Utc::now() - chrono::Duration::seconds(3);
        t.touch();
        assert!((3000..4000).contains(&t.active_ms));
    }
}

#[cfg(test)]
mod link_error_tests {
    use super::is_link_error;

    #[tokio::test]
    async fn small_text_is_valid_except_for_media() {
        let dir = tempfile::tempdir().unwrap();
        for ext in ["txt", "json", "mp4"] {
            let path = dir.path().join(format!("test.{ext}"));
            tokio::fs::write(&path, b"error_wrong_ip").await.unwrap();
            assert_eq!(super::error_body_instead_of_file(&path, &path, 14).await.is_some(), ext == "mp4");
        }
    }

    #[test]
    fn detects_expired_links() {
        assert!(is_link_error("Lien expiré ou refusé par le serveur (réponse « error_wrong_ip »)."));
        assert!(is_link_error("Le serveur refuse le téléchargement (HTTP 403)."));
        assert!(is_link_error("yt-dlp a échoué : HTTP Error 403: Forbidden"));
        assert!(!is_link_error("yt-dlp a échoué : Requested format is not available"));
    }
}
