use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ContentType {
    StandardFile,
    StreamingVideo,
    Torrent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStage {
    Initializing,
    Intercepted,
    Queued,
    Scheduled,
    DetectingContent,
    DownloadingFile,
    ProcessingStream,
    AssemblingAndMuxing,
    PostProcessing,
    Completed,
    Paused,
    Failed,
    Canceled,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FileCategory {
    All,
    Videos,
    Music,
    Programs,
    Documents,
    Compressed,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormatOption {
    pub format_id: String,
    pub ext: String,
    pub resolution: Option<String>,
    pub fps: Option<f64>,
    pub vcodec: Option<String>,
    pub acodec: Option<String>,
    pub filesize_approx: Option<u64>,
    pub has_video: bool,
    pub has_audio: bool,
    pub label: String,
}

/// Fichier contenu dans un torrent.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TorrentFile {
    pub index: usize,
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeResult {
    pub url: String,
    pub filename: String,
    pub content_type: ContentType,
    pub mime_type: Option<String>,
    pub total_bytes: Option<u64>,
    pub supports_ranges: bool,
    #[serde(skip)]
    pub validator: Option<String>,
    pub title: Option<String>,
    pub thumbnail: Option<String>,
    pub duration_seconds: Option<f64>,
    pub formats: Vec<FormatOption>,
    /// Contenu d'un torrent. Vide tant que ses métadonnées ne sont pas connues.
    #[serde(default)]
    pub files: Vec<TorrentFile>,
    /// Analyse repoussée au démarrage réel (ajout rapide de longues listes).
    #[serde(skip)]
    pub deferred: Option<Deferred>,
}

#[derive(Debug, Clone, Copy)]
pub struct Deferred {
    /// Le nom vient de l'adresse seule : l'analyse pourra le corriger.
    pub rename: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SegmentProgress {
    pub index: u8,
    pub start: u64,
    pub end: u64,
    pub downloaded: u64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadTask {
    #[serde(default)]
    pub window: Option<crate::schedule::WeeklyWindow>,
    #[serde(default)]
    pub priority: bool,
    pub id: Uuid,
    pub url: String,
    pub filename: String,
    pub output_path: String,
    pub content_type: ContentType,
    pub category: FileCategory,
    pub stage: DownloadStage,
    pub total_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub speed_bps: u64,
    pub eta_seconds: Option<u64>,
    pub segments: u8,
    pub supports_ranges: bool,
    pub segment_progress: Vec<SegmentProgress>,
    pub selected_format: Option<String>,
    pub target_container: Option<String>,
    pub scheduled_at: Option<DateTime<Utc>>,
    pub sha256: Option<String>,
    pub referrer: Option<String>,
    pub user_agent: Option<String>,
    // Session data must never be serialized into task history or public responses.
    #[serde(skip)]
    pub cookies: Option<String>,
    pub download_subtitles: bool,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Page du navigateur d'où vient le téléchargement (onglet), pour la rouvrir
    /// quand le lien a expiré.
    #[serde(default)]
    pub page_url: Option<String>,
    /// Le lien a expiré ou a été refusé : il faut un nouveau lien (page d'origine).
    #[serde(default)]
    pub needs_refresh: bool,
    #[serde(default)]
    pub embed_chapters: bool,
    /// « mark » (chapitres) ou « remove » (passages sponsorisés retirés).
    #[serde(default)]
    pub sponsorblock: Option<String>,
    #[serde(default)]
    pub torrent_files: Option<Vec<usize>>,
    /// Image de présentation annoncée par le site. NOD en garde une copie locale.
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub duration_seconds: Option<f64>,
    /// Qualité choisie, pour l'affichage (« 1080p », « Audio »…).
    #[serde(default)]
    pub quality: Option<String>,
    /// Temps passé à télécharger, pauses et attentes exclues.
    #[serde(default)]
    pub active_ms: u64,
    /// Date de mise à la corbeille de NOD.
    #[serde(default)]
    pub trashed_at: Option<DateTime<Utc>>,
    /// Playlist, page ou site d'où vient le fichier.
    #[serde(default)]
    pub group: Option<String>,
    /// Catégorie choisie par l'utilisateur, prioritaire sur celle du type de fichier.
    #[serde(default)]
    pub category_key: Option<String>,
}

impl DownloadTask {
    /// Date la tâche et compte le temps écoulé si elle travaillait. À appeler avant de
    /// changer d'étape.
    pub(crate) fn touch(&mut self) {
        let now = Utc::now();
        if matches!(self.stage, DownloadStage::DownloadingFile | DownloadStage::ProcessingStream
            | DownloadStage::AssemblingAndMuxing | DownloadStage::PostProcessing) {
            self.active_ms += (now - self.updated_at).num_milliseconds().max(0) as u64;
        }
        self.updated_at = now;
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StartDownloadRequest {
    #[serde(default)]
    pub window: Option<crate::schedule::WeeklyWindow>,
    #[serde(default)]
    pub priority: bool,
    pub url: String,
    pub filename: Option<String>,
    pub output_dir: Option<String>,
    pub segments: Option<u8>,
    pub format_id: Option<String>,
    pub target_container: Option<String>,
    pub referrer: Option<String>,
    pub user_agent: Option<String>,
    pub cookies: Option<String>,
    #[serde(default)]
    pub download_subtitles: bool,
    pub scheduled_at: Option<DateTime<Utc>>,
    /// « Télécharger plus tard » : la tâche est créée en pause.
    #[serde(default)]
    pub start_paused: bool,
    /// Page du navigateur d'où vient le téléchargement.
    #[serde(default)]
    pub page_url: Option<String>,
    #[serde(default)]
    pub embed_chapters: bool,
    #[serde(default)]
    pub sponsorblock: Option<String>,
    #[serde(default)]
    pub torrent_files: Option<Vec<usize>>,
    /// Ajoute la tâche sans analyser l'adresse tout de suite.
    #[serde(default)]
    pub deferred: bool,
    /// Type déjà connu (vidéo d'une playlist), utile seulement avec `deferred`.
    #[serde(default)]
    pub content_type: Option<ContentType>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub category_key: Option<String>,
    /// Présentation déjà connue (playlist), utile seulement avec `deferred`.
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub duration_seconds: Option<f64>,
    #[serde(default)]
    pub quality: Option<String>,
}

/// Catégorie ajoutée par l'utilisateur, reconnue à ses extensions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomCategory {
    pub name: String,
    pub extensions: Vec<String>,
}

/// Nouveau lien fourni par l'extension pour un téléchargement dont le lien a expiré.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefreshRequest {
    #[serde(default)]
    pub confirmed: bool,
    pub url: String,
    #[serde(default)]
    pub referrer: Option<String>,
    #[serde(default)]
    pub user_agent: Option<String>,
    #[serde(default)]
    pub cookies: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenDmConfig {
    pub download_dir: String,
    pub temp_dir: String,
    pub default_segments: u8,
    pub max_concurrent_downloads: usize,
    pub bandwidth_limit_kbps: Option<u64>,
    pub bridge_port: u16,
    pub overlay_position: String,
    pub overlay_remember_position: bool,
    pub intercept_extensions: Vec<String>,
    pub yt_dlp_path: Option<String>,
    pub ffmpeg_path: Option<String>,
    /// Dossier mémorisé par catégorie (« videos », « music », « compressed »…).
    #[serde(default)]
    pub category_dirs: std::collections::HashMap<String, String>,
    /// Notification Windows à la fin d'un téléchargement.
    #[serde(default = "enabled")]
    pub notify: bool,
    /// Mise à jour automatique de yt-dlp et FFmpeg.
    #[serde(default = "enabled")]
    pub auto_update_tools: bool,
    /// Langues des sous-titres, au format de yt-dlp.
    #[serde(default = "default_subtitle_langs")]
    pub subtitle_langs: String,
    /// Taille sous laquelle le navigateur garde le téléchargement (0 : aucune limite).
    #[serde(default)]
    pub intercept_min_kb: u64,
    /// Débit d'envoi maximal des torrents en Kio/s (0 : illimité).
    #[serde(default = "default_torrent_upload")]
    pub torrent_upload_kbps: u64,
    /// Fenêtre « Téléchargement terminé ».
    #[serde(default = "enabled")]
    pub show_complete: bool,
    /// Files horaires proposées dans la fenêtre principale.
    #[serde(default)]
    pub queues: Vec<crate::schedule::WeeklyWindow>,
    #[serde(default)]
    pub custom_categories: Vec<CustomCategory>,
    /// File suspendue : aucun nouveau transfert ne démarre.
    #[serde(default)]
    pub queue_held: bool,
}

pub(crate) fn enabled() -> bool {
    true
}

pub(crate) fn default_subtitle_langs() -> String {
    "fr.*,en.*".into()
}

pub(crate) fn default_torrent_upload() -> u64 {
    200
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolStatus {
    pub yt_dlp_available: bool,
    pub yt_dlp_version: Option<String>,
    #[serde(default)]
    pub yt_dlp_resolved_path: Option<String>,
    pub ffmpeg_available: bool,
    pub ffmpeg_version: Option<String>,
    #[serde(default)]
    pub ffmpeg_resolved_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingIntercept {
    pub id: Uuid,
    pub url: String,
    pub filename: Option<String>,
    pub format_id: Option<String>,
    pub target_container: Option<String>,
    pub referrer: Option<String>,
    pub user_agent: Option<String>,
    pub cookies: Option<String>,
    pub probe: ProbeResult,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub page_url: Option<String>,
    #[serde(default)]
    pub download_subtitles: bool,
    #[serde(default)]
    pub embed_chapters: bool,
    #[serde(default)]
    pub sponsorblock: Option<String>,
}

/// Adresse proposée dans une liste (page web, playlist, site).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkItem {
    pub url: String,
    #[serde(default)]
    pub title: String,
    /// « video », « audio », « image », « document », « archive », « program »,
    /// « stream », « torrent », « page » ou « other ».
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub duration_seconds: Option<f64>,
    #[serde(default)]
    pub thumbnail: Option<String>,
}

/// Liste envoyée par l'extension, à présenter dans la fenêtre principale.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingBatch {
    /// « playlist » ou « links ».
    pub kind: String,
    pub url: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub items: Vec<LinkItem>,
    #[serde(default)]
    pub user_agent: Option<String>,
    /// Cookies du site de la page, réservés aux liens de ce même site.
    #[serde(default)]
    pub cookies: Option<String>,
}
