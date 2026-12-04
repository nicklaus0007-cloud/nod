use crate::models::{OpenDmConfig, ToolStatus};
use anyhow::Result;
use std::path::{Path, PathBuf};
use tokio::process::Command;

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
                .join("OpenDM")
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
                "webm", "flac", "opus", "apk", "deb", "rpm", "dmg",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect(),
            yt_dlp_path: None,
            ffmpeg_path: None,
        }
    }
}

/// Stage 1: Initialisation OpenDM
/// Ensures download and temp directories exist and probes external tools (yt-dlp, ffmpeg).
pub async fn initialize_environment(config: &OpenDmConfig) -> Result<ToolStatus> {
    tokio::fs::create_dir_all(&config.download_dir).await?;
    tokio::fs::create_dir_all(&config.temp_dir).await?;

    let yt_dlp_bin = config.yt_dlp_path.as_deref().unwrap_or("yt-dlp");
    let ffmpeg_bin = config.ffmpeg_path.as_deref().unwrap_or("ffmpeg");

    let yt_dlp_version = probe_binary_version(yt_dlp_bin, &["--version"]).await;
    let ffmpeg_version = probe_binary_version(ffmpeg_bin, &["-version"]).await;

    Ok(ToolStatus {
        yt_dlp_available: yt_dlp_version.is_some(),
        yt_dlp_version,
        ffmpeg_available: ffmpeg_version.is_some(),
        ffmpeg_version,
    })
}

async fn probe_binary_version(bin: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(bin).args(args).output().await.ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout.lines().next().map(|s| s.trim().to_string())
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

pub async fn load_or_create_config() -> OpenDmConfig {
    let path = config_file_path();
    if let Ok(bytes) = tokio::fs::read(&path).await {
        if let Ok(cfg) = serde_json::from_slice::<OpenDmConfig>(&bytes) {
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
