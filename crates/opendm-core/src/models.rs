use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ContentType {
    StandardFile,
    StreamingVideo,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
}
