use crate::models::{OpenDmConfig, ToolStatus};
use anyhow::Result;
use std::path::{Path, PathBuf};
use crate::tools::{self, Tool};

pub fn portable_data_dir() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("portable.txt").exists() {
                return Some(dir.join("opendm-data"));
            }
        }
    }
    None
}

impl Default for OpenDmConfig {
    fn default() -> Self {
        let base_dl = if let Some(pdata) = portable_data_dir() {
            pdata.join("Downloads")
        } else {
            dirs::download_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("NOD")
        };
        let temp_dir = if let Some(pdata) = portable_data_dir() {
            pdata.join("temp")
        } else {
            std::env::temp_dir().join("opendm_parts")
        };

        Self {
            download_dir: base_dl.to_string_lossy().to_string(),
            temp_dir: temp_dir.to_string_lossy().to_string(),
            default_segments: 8,
            max_concurrent_downloads: 4,
            bandwidth_limit_kbps: None,
            bridge_port: 45678,
            overlay_position: "top-right".to_string(),
            overlay_remember_position: true,
            intercept_extensions: [
                "3gp", "7z", "aac", "ace", "aif", "arj", "asf", "avi", "bin", "bz2",
                "exe", "gz", "gzip", "img", "iso", "lzh", "m4a", "m4v", "mkv", "mov",
                "mp3", "mp4", "mpa", "mpe", "mpeg", "mpg", "msi", "msu", "ogg", "ogv",
                "pdf", "plj", "pps", "ppt", "qt", "ra", "rar", "rm", "rmvb", "sea",
                "sit", "sitx", "tar", "tif", "tiff", "wav", "wma", "wmv", "z", "zip",
                "webm", "flac", "opus", "apk", "deb", "rpm", "dmg", "torrent",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect(),
            yt_dlp_path: None,
            ffmpeg_path: None,
            category_dirs: Default::default(),
            notify: true,
            auto_update_tools: true,
            subtitle_langs: crate::models::default_subtitle_langs(),
            intercept_min_kb: 0,
            torrent_upload_kbps: crate::models::default_torrent_upload(),
            show_complete: true,
            queues: vec![],
            custom_categories: vec![],
            queue_held: false,
        }
    }
}

/// Stage 1: Initialisation NOD
/// Ensures download and temp directories exist and probes external tools (yt-dlp, ffmpeg).
pub async fn initialize_environment(config: &OpenDmConfig) -> Result<ToolStatus> {
    tokio::fs::create_dir_all(&config.download_dir).await?;
    tokio::fs::create_dir_all(&config.temp_dir).await?;

    let yt_dlp = tools::detect(Tool::YtDlp, config.yt_dlp_path.as_deref()).await;
    let ffmpeg = tools::detect(Tool::Ffmpeg, config.ffmpeg_path.as_deref()).await;

    Ok(ToolStatus {
        yt_dlp_available: yt_dlp.is_some(),
        yt_dlp_version: yt_dlp.as_ref().map(|r| r.version.clone()),
        yt_dlp_resolved_path: yt_dlp.map(|r| r.path.to_string_lossy().to_string()),
        ffmpeg_available: ffmpeg.is_some(),
        ffmpeg_version: ffmpeg.as_ref().map(|r| r.version.clone()),
        ffmpeg_resolved_path: ffmpeg.map(|r| r.path.to_string_lossy().to_string()),
    })
}

pub fn config_file_path() -> PathBuf {
    if let Some(pdata) = portable_data_dir() {
        return pdata.join("config.json");
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("opendm")
        .join("config.json")
}

/// Dossier des données de NOD (réglages, outils gérés, torrents).
pub fn data_dir() -> PathBuf {
    config_file_path().parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."))
}

pub async fn load_or_create_config() -> OpenDmConfig {
    let path = config_file_path();
    if let Ok(bytes) = tokio::fs::read(&path).await {
        if let Ok(mut cfg) = serde_json::from_slice::<OpenDmConfig>(&bytes) {
            // Réglages antérieurs aux torrents : leur type rejoint une seule fois la liste.
            let older = serde_json::from_slice::<serde_json::Value>(&bytes)
                .is_ok_and(|v| v.get("torrent_upload_kbps").is_none());
            if older && !cfg.intercept_extensions.iter().any(|e| e == "torrent") {
                cfg.intercept_extensions.push("torrent".into());
                let _ = save_config(&cfg).await;
            }
            return cfg;
        }
    }
    let default_cfg = OpenDmConfig::default();
    let _ = save_config(&default_cfg).await;
    default_cfg
}

pub async fn save_config(config: &OpenDmConfig) -> Result<()> {
    let path = config_file_path();
    if let Some(parent) = Path::new(&path).parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let json = serde_json::to_string_pretty(config)?;
    tokio::fs::write(path, json).await?;
    Ok(())
}
