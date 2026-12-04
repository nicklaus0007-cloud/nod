use crate::detector::sanitize_filename;
use crate::models::{ContentType, FormatOption, OpenDmConfig, ProbeResult};
use anyhow::{anyhow, Result};
use serde_json::Value;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

/// Probes available formats for a streaming URL (YouTube, HLS, DASH, etc.) using yt-dlp.
pub async fn probe_stream(url: &str, config: &OpenDmConfig) -> Result<ProbeResult> {
    let yt_dlp = config.yt_dlp_path.as_deref().unwrap_or("yt-dlp");

    let output = Command::new(yt_dlp)
        .args(["-J", "--no-playlist", "--no-warnings", url])
        .output()
        .await
        .map_err(|e| anyhow!("Impossible de lancer yt-dlp ({yt_dlp}): {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("yt-dlp probe error: {}", stderr.trim()));
    }

    let info: Value = serde_json::from_slice(&output.stdout)?;
    let title = info
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let ext = info
        .get("ext")
        .and_then(|v| v.as_str())
        .unwrap_or("mp4");
    let thumbnail = info
        .get("thumbnail")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let duration_seconds = info.get("duration").and_then(|v| v.as_f64());

    let mut formats = Vec::new();
    if let Some(arr) = info.get("formats").and_then(|v| v.as_array()) {
        for f in arr {
            let format_id = match f.get("format_id").and_then(|v| v.as_str()) {
                Some(id) => id.to_string(),
                None => continue,
            };
            let f_ext = f
                .get("ext")
                .and_then(|v| v.as_str())
                .unwrap_or("mp4")
                .to_string();
            let vcodec = f
                .get("vcodec")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let acodec = f
                .get("acodec")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let has_video = vcodec.as_deref().map(|v| v != "none").unwrap_or(false);
            let has_audio = acodec.as_deref().map(|a| a != "none").unwrap_or(false);
            if !has_video && !has_audio {
                continue;
            }

            let height = f.get("height").and_then(|v| v.as_u64());
            let width = f.get("width").and_then(|v| v.as_u64());
            let resolution = match (width, height) {
                (Some(w), Some(h)) => Some(format!("{w}x{h}")),
                (_, Some(h)) => Some(format!("{h}p")),
                _ => None,
            };
            let fps = f.get("fps").and_then(|v| v.as_f64());
            let filesize_approx = f
                .get("filesize")
                .or_else(|| f.get("filesize_approx"))
                .and_then(|v| v.as_u64());

            let quality_tag = if has_video && has_audio {
                resolution.clone().unwrap_or_else(|| "Video+Audio".into())
            } else if has_video {
                format!("{} (vidéo seule)", resolution.clone().unwrap_or_default())
            } else {
                format!("Audio ({})", acodec.clone().unwrap_or_default())
            };

            let label = format!("{f_ext} • {quality_tag} [{format_id}]");
            formats.push(FormatOption {
                format_id,
                ext: f_ext,
                resolution,
                fps,
                vcodec,
                acodec,
                filesize_approx,
                has_video,
                has_audio,
                label,
            });
        }
    }

    if formats.is_empty() {
        formats = default_fallback_formats();
    }

    let safe_title = title
        .as_deref()
        .map(sanitize_filename)
        .unwrap_or_else(|| "video".to_string());

    Ok(ProbeResult {
        url: url.to_string(),
        filename: format!("{safe_title}.{ext}"),
        content_type: ContentType::StreamingVideo,
        mime_type: Some(format!("video/{ext}")),
        total_bytes: None,
        supports_ranges: false,
        title,
        thumbnail,
        duration_seconds,
        formats,
    })
}

pub fn default_fallback_formats() -> Vec<FormatOption> {
    vec![
        FormatOption {
            format_id: "bestvideo+bestaudio/best".to_string(),
            ext: "mp4".to_string(),
            resolution: Some("Best".to_string()),
            fps: None,
            vcodec: None,
            acodec: None,
            filesize_approx: None,
            has_video: true,
            has_audio: true,
            label: "Meilleure qualité (MP4/MKV)".to_string(),
        },
        FormatOption {
            format_id: "bestvideo[height<=1080]+bestaudio/best[height<=1080]".to_string(),
            ext: "mp4".to_string(),
            resolution: Some("1080p".to_string()),
            fps: None,
            vcodec: None,
            acodec: None,
            filesize_approx: None,
            has_video: true,
            has_audio: true,
            label: "Full HD 1080p (MP4)".to_string(),
        },
        FormatOption {
            format_id: "bestvideo[height<=720]+bestaudio/best[height<=720]".to_string(),
            ext: "mp4".to_string(),
            resolution: Some("720p".to_string()),
            fps: None,
            vcodec: None,
            acodec: None,
            filesize_approx: None,
            has_video: true,
            has_audio: true,
            label: "HD 720p (MP4)".to_string(),
        },
        FormatOption {
            format_id: "bestaudio/best".to_string(),
            ext: "mp3".to_string(),
            resolution: None,
            fps: None,
            vcodec: None,
            acodec: Some("mp3".to_string()),
            filesize_approx: None,
            has_video: false,
            has_audio: true,
            label: "Audio uniquement (MP3)".to_string(),
        },
    ]
}

/// Stage 4b: Traitement Streaming
/// Downloads a streaming URL using yt-dlp + FFmpeg, reporting progress via callback.
#[allow(clippy::too_many_arguments)]
pub async fn download_stream<F>(
    url: &str,
    output_path: &Path,
    format_id: Option<&str>,
    target_container: Option<&str>,
    referrer: Option<&str>,
    user_agent: Option<&str>,
    cookies: Option<&str>,
    download_subtitles: bool,
    config: &OpenDmConfig,
    mut cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(u64, Option<u64>, u64) + Send,
{
    let yt_dlp = config.yt_dlp_path.as_deref().unwrap_or("yt-dlp");
    let fmt = format_id.unwrap_or("bestvideo+bestaudio/best");

    let mut cmd = Command::new(yt_dlp);
    cmd.args([
        "--newline",
        "--no-playlist",
        "-f",
        fmt,
        "-o",
        &output_path.to_string_lossy(),
    ]);

    if let Some(r) = referrer {
        cmd.args(["--referer", r]);
    }
    if let Some(ua) = user_agent {
        cmd.args(["--user-agent", ua]);
    }
    if let Some(c) = cookies {
        cmd.args(["--add-header", &format!("Cookie:{c}")]);
    }
    if download_subtitles {
        cmd.args(["--write-subs", "--sub-langs", "all", "--embed-subs"]);
    }

    if let Some(ffmpeg) = &config.ffmpeg_path {
        cmd.args(["--ffmpeg-location", ffmpeg]);
    }

    if let Some(container) = target_container {
        match container.to_lowercase().as_str() {
            "mp3" | "m4a" | "opus" | "flac" => {
                cmd.args(["-x", "--audio-format", container]);
            }
            "mp4" | "mkv" | "webm" => {
                cmd.args(["--merge-output-format", container]);
            }
            _ => {}
        }
    }

    cmd.arg(url)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("Échec du lancement de yt-dlp ({yt_dlp}): {e}"))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("Impossible de lire la sortie de yt-dlp"))?;
    let mut reader = BufReader::new(stdout).lines();

    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    let _ = child.kill().await;
                    return Err(anyhow!("Téléchargement annulé ou mis en pause"));
                }
            }
            line = reader.next_line() => {
                match line? {
                    Some(text) => {
                        if let Some((dl, total, speed)) = parse_yt_dlp_progress(&text) {
                            on_progress(dl, total, speed);
                        }
                    }
                    None => break,
                }
            }
        }
    }

    let status = child.wait().await?;
    if !status.success() {
        return Err(anyhow!("yt-dlp a échoué avec le code {status}"));
    }

    Ok(())
}

fn parse_yt_dlp_progress(line: &str) -> Option<(u64, Option<u64>, u64)> {
    // Example: [download]  42.3% of ~  120.50MiB at    4.52MiB/s ETA 00:15
    if !line.contains("[download]") || !line.contains('%') {
        return None;
    }
    let pct_str = line
        .split('%')
        .next()?
        .split_whitespace()
        .last()?
        .parse::<f64>()
        .ok()?;

    let total_bytes = line
        .split(" of ")
        .nth(1)
        .and_then(|s| s.trim_start_matches('~').split_whitespace().next())
        .and_then(parse_human_size);

    let speed_bps = line
        .split(" at ")
        .nth(1)
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.strip_suffix("/s"))
        .and_then(parse_human_size)
        .unwrap_or(0);

    let downloaded = total_bytes
        .map(|t| ((t as f64) * (pct_str / 100.0)) as u64)
        .unwrap_or(0);

    Some((downloaded, total_bytes, speed_bps))
}

fn parse_human_size(s: &str) -> Option<u64> {
    let s = s.trim();
    let units: &[(&str, f64)] = &[
        ("GiB", 1024.0 * 1024.0 * 1024.0),
        ("MiB", 1024.0 * 1024.0),
        ("KiB", 1024.0),
        ("GB", 1_000_000_000.0),
        ("MB", 1_000_000.0),
        ("KB", 1_000.0),
        ("B", 1.0),
    ];
    for (suffix, mult) in units {
        if let Some(num) = s.strip_suffix(suffix) {
            if let Ok(val) = num.trim().parse::<f64>() {
                return Some((val * mult) as u64);
            }
        }
    }
    None
}
