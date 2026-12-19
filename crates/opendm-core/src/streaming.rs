use crate::detector::sanitize_filename;
use crate::models::{ContentType, FormatOption, OpenDmConfig, ProbeResult};
use anyhow::{anyhow, Result};
use serde_json::Value;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::watch;

/// Probes available formats for a streaming URL (YouTube, HLS, DASH, etc.).
/// On Desktop: uses `yt-dlp -J`.
/// On Android: delegates to the embedded Kotlin `youtubedl-android` + `ffmpeg` bridge on 127.0.0.1:45679.
pub async fn probe_stream(url: &str, config: &OpenDmConfig) -> Result<ProbeResult> {
    probe_stream_with(url, config, None, None).await
}

/// Analyse yt-dlp avec le Referer / User-Agent du navigateur (flux HLS de lecteurs
/// intégrés : le serveur refuse la liste de lecture sans la page d'origine).
pub async fn probe_stream_with(
    url: &str,
    config: &OpenDmConfig,
    referer: Option<&str>,
    user_agent: Option<&str>,
) -> Result<ProbeResult> {
    #[cfg(target_os = "android")]
    {
        let _ = (config, referer, user_agent);
        let client = reqwest::Client::new();
        let resp = client
            .post("http://127.0.0.1:45679/probe")
            .json(&serde_json::json!({ "url": url }))
            .send()
            .await
            .map_err(|e| anyhow!("Pont Android youtubedl-android indisponible: {e}"))?;
        if !resp.status().is_success() {
            return Err(anyhow!("Android probe HTTP {}", resp.status()));
        }
        let info: Value = resp.json().await?;
        return parse_yt_dlp_json(url, &info);
    }

    #[cfg(not(target_os = "android"))]
    {
        let yt_dlp_path =
            crate::tools::resolve(crate::tools::Tool::YtDlp, config.yt_dlp_path.as_deref()).await;

        let mut cmd = crate::tools::command(&yt_dlp_path);
        cmd.args(["--ignore-config", "-J", "--no-playlist", "--no-warnings"]);
        if let Some(r) = referer.filter(|r| !r.is_empty()) {
            cmd.args(["--referer", r]);
        }
        if let Some(ua) = user_agent.filter(|u| !u.is_empty()) {
            cmd.args(["--user-agent", ua]);
        }
        let output = cmd
            .arg("--").arg(url)
            .output()
            .await
            .map_err(|e| anyhow!("Impossible de lancer yt-dlp ({}): {e}", yt_dlp_path.display()))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(anyhow!("yt-dlp probe error: {}", stderr.trim()));
        }

        let info: Value = serde_json::from_slice(&output.stdout)?;
        parse_yt_dlp_json(url, &info)
    }
}

fn parse_yt_dlp_json(url: &str, info: &Value) -> Result<ProbeResult> {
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

    let mut formats: Vec<FormatOption> = Vec::new();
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

    let formats = if formats.is_empty() {
        default_fallback_formats()
    } else {
        curate_formats(&formats)
    };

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
        validator: None,
        title,
        thumbnail,
        duration_seconds,
        formats,
        files: vec![],
        deferred: None,
    })
}

/// Transforme la liste brute de yt-dlp (souvent des dizaines de flux séparés,
/// pistes audio par langue, etc.) en un menu lisible façon IDM :
/// une entrée par résolution vidéo (vidéo + audio fusionnés en MP4),
/// de la meilleure à la plus basse, puis une entrée « audio seul ».
pub fn curate_formats(raw: &[FormatOption]) -> Vec<FormatOption> {
    fn height_of(f: &FormatOption) -> Option<u64> {
        let r = f.resolution.as_deref()?;
        let h = match r.split_once('x') {
            Some((_, h)) => h,
            None => r.trim_end_matches('p'),
        };
        h.parse().ok()
    }

    let best_audio_size = raw
        .iter()
        .filter(|f| f.has_audio && !f.has_video)
        .filter_map(|f| f.filesize_approx)
        .max();

    let mut heights: Vec<u64> = raw
        .iter()
        .filter(|f| f.has_video)
        .filter_map(height_of)
        .filter(|h| *h >= 100)
        .collect();
    heights.sort_unstable_by(|a, b| b.cmp(a));
    heights.dedup();

    let mut out = Vec::new();
    for h in heights {
        let candidates: Vec<&FormatOption> = raw
            .iter()
            .filter(|f| f.has_video && height_of(f) == Some(h))
            .collect();
        let muxed_in_one = candidates.iter().all(|f| f.has_audio);
        let fps = candidates
            .iter()
            .filter_map(|f| f.fps)
            .fold(None, |acc: Option<f64>, v| Some(acc.map_or(v, |a| a.max(v))));
        // Taille estimée : flux vidéo MP4 le plus lourd de cette hauteur (+ audio si séparé).
        let video_size = candidates
            .iter()
            .filter(|f| f.ext == "mp4")
            .chain(candidates.iter())
            .filter_map(|f| f.filesize_approx)
            .next();
        let size = match (video_size, muxed_in_one) {
            (Some(v), true) => Some(v),
            (Some(v), false) => Some(v + best_audio_size.unwrap_or(0)),
            _ => None,
        };

        let quality = match h {
            h if h >= 2160 => format!("{h}p 4K"),
            h if h >= 1440 => format!("{h}p 2K"),
            h if h >= 1080 => format!("{h}p Full HD"),
            h if h >= 720 => format!("{h}p HD"),
            h => format!("{h}p"),
        };
        let fps_tag = match fps {
            Some(f) if f > 31.0 => format!(" {}fps", f.round() as u64),
            _ => String::new(),
        };
        let size_tag = size.map(|b| format!(" (~{})", human_size(b))).unwrap_or_default();

        out.push(FormatOption {
            format_id: format!(
                "bestvideo[height={h}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height={h}]+bestaudio/best[height={h}]"
            ),
            ext: "mp4".to_string(),
            resolution: Some(format!("{h}p")),
            fps,
            vcodec: None,
            acodec: None,
            filesize_approx: size,
            has_video: true,
            has_audio: true,
            label: format!("MP4 • qualité {quality}{fps_tag}{size_tag}"),
        });
    }

    // Vidéo sans résolution connue (certains sites) : proposer la meilleure qualité.
    if out.is_empty() && raw.iter().any(|f| f.has_video) {
        out.push(FormatOption {
            format_id: "bestvideo+bestaudio/best".to_string(),
            ext: "mp4".to_string(),
            resolution: Some("Best".to_string()),
            fps: None,
            vcodec: None,
            acodec: None,
            filesize_approx: None,
            has_video: true,
            has_audio: true,
            label: "MP4 • meilleure qualité".to_string(),
        });
    }

    if raw.iter().any(|f| f.has_audio) {
        out.push(FormatOption {
            format_id: "bestaudio/best".to_string(),
            ext: "mp3".to_string(),
            resolution: None,
            fps: None,
            vcodec: None,
            acodec: Some("mp3".to_string()),
            filesize_approx: best_audio_size,
            has_video: false,
            has_audio: true,
            label: format!(
                "MP3 • audio seul{}",
                best_audio_size
                    .map(|b| format!(" (~{})", human_size(b)))
                    .unwrap_or_default()
            ),
        });
        out.extend(other_audio_formats());
    }

    if out.is_empty() {
        default_fallback_formats()
    } else {
        out
    }
}

fn human_size(bytes: u64) -> String {
    let mb = bytes as f64 / 1_048_576.0;
    if mb >= 1024.0 {
        format!("{:.1} Go", mb / 1024.0)
    } else {
        format!("{:.0} Mo", mb.max(1.0))
    }
}

/// M4A et Opus reprennent la piste d'origine quand elle existe ; FLAC la convertit.
fn other_audio_formats() -> Vec<FormatOption> {
    [
        ("m4a", "bestaudio[ext=m4a]/bestaudio/best", "M4A • audio seul, sans conversion si possible"),
        ("opus", "bestaudio[acodec^=opus]/bestaudio/best", "Opus • audio seul, sans conversion si possible"),
        ("flac", "bestaudio/best", "FLAC • audio seul, fichier plus lourd"),
    ]
    .map(|(ext, format_id, label)| FormatOption {
        format_id: format_id.to_string(),
        ext: ext.to_string(),
        resolution: None,
        fps: None,
        vcodec: None,
        acodec: Some(ext.to_string()),
        filesize_approx: None,
        has_video: false,
        has_audio: true,
        label: label.to_string(),
    })
    .to_vec()
}

/// Options ajoutées au fichier vidéo final.
#[derive(Debug, Clone, Copy, Default)]
pub struct Extras<'a> {
    /// Langues des sous-titres à intégrer.
    pub subtitles: Option<&'a str>,
    pub chapters: bool,
    /// « mark » ou « remove ».
    pub sponsorblock: Option<&'a str>,
}

impl Extras<'_> {
    fn args(&self, container: &str) -> Vec<String> {
        let mut args = Vec::new();
        // MPEG-TS ne contient ni chapitres ni sous-titres texte.
        if container == "ts" {
            return args;
        }
        let video = matches!(container, "" | "mp4" | "mkv" | "webm");
        if let Some(langs) = self.subtitles.filter(|_| video) {
            let langs: String = langs.chars().filter(|c| !c.is_whitespace()).collect();
            let langs = if langs.is_empty() { "all".into() } else { langs };
            args.push("--embed-subs".into());
            args.push(format!("--sub-langs={langs},-live_chat"));
        }
        if self.chapters {
            args.push("--embed-chapters".into());
        }
        match self.sponsorblock {
            Some("mark") => args.extend(["--sponsorblock-mark=all".into(), "--embed-chapters".into()]),
            Some("remove") => args.push("--sponsorblock-remove=sponsor,selfpromo,interaction".into()),
            _ => {}
        }
        args
    }
}

pub fn default_fallback_formats() -> Vec<FormatOption> {
    let mut formats = vec![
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
    ];
    formats.extend(other_audio_formats());
    formats
}

/// Stage 4b: Traitement Streaming
/// Downloads a streaming URL using yt-dlp + FFmpeg, reporting progress via callback.
#[allow(clippy::too_many_arguments)]
pub async fn download_stream<F>(
    url: &str,
    output_path: &Path,
    task_id: uuid::Uuid,
    format_id: Option<&str>,
    target_container: Option<&str>,
    referrer: Option<&str>,
    user_agent: Option<&str>,
    cookies: Option<&str>,
    extras: Extras<'_>,
    bytes_per_second: u64,
    config: &OpenDmConfig,
    mut cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(u64, Option<u64>, u64) + Send,
{
    #[cfg(target_os = "android")]
    {
        let _ = (config, &mut cancel_rx);
        let client = reqwest::Client::new();
        let resp = client
            .post("http://127.0.0.1:45679/download")
            .json(&serde_json::json!({
                "url": url,
                "output_path": output_path.to_string_lossy(),
                "format_id": format_id,
                "target_container": target_container,
                "referrer": referrer,
                "user_agent": user_agent,
                "cookies": cookies,
                "download_subtitles": extras.subtitles.is_some(),
            }))
            .send()
            .await
            .map_err(|e| anyhow!("Pont Android youtubedl-android indisponible: {e}"))?;

        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("Android stream download error: {txt}"));
        }
        on_progress(1, Some(1), 0);
        return Ok(());
    }

    #[cfg(not(target_os = "android"))]
    {
        let yt_dlp_path =
            crate::tools::resolve(crate::tools::Tool::YtDlp, config.yt_dlp_path.as_deref()).await;
    let fmt = format_id.unwrap_or("bestvideo+bestaudio/best");
    let ffmpeg =
        crate::tools::resolve(crate::tools::Tool::Ffmpeg, config.ffmpeg_path.as_deref()).await;
    let cookies = cookies_for_url(url, cookies);

    let job = YtDlpJob {
        bytes_per_second,
        task_id,
        bin: &yt_dlp_path,
        url,
        output_path,
        fmt,
        target_container,
        referrer,
        user_agent,
        extras,
        ffmpeg: ffmpeg.is_file().then_some(ffmpeg.as_path()),
    };

    let first = job
        .run(cookies.as_deref(), &mut cancel_rx, &mut on_progress)
        .await;
    match first {
        Ok(()) => Ok(()),
        Err(RunError::Canceled) => Err(anyhow!("Téléchargement annulé ou mis en pause")),
        Err(RunError::Other(e)) => Err(e),
        // Les cookies du navigateur peuvent bloquer yt-dlp (ex. session connectée
        // qui exige un défi JavaScript) : nouvel essai sans eux.
        Err(RunError::Failed(msg)) if cookies.is_some() => {
            match job.run(None, &mut cancel_rx, &mut on_progress).await {
                Ok(()) => Ok(()),
                Err(RunError::Canceled) => {
                    Err(anyhow!("Téléchargement annulé ou mis en pause"))
                }
                Err(RunError::Other(e)) => Err(e),
                Err(RunError::Failed(msg2)) => Err(anyhow!(
                    "yt-dlp a échoué : {msg2}\n(avec les cookies du navigateur : {msg})"
                )),
            }
        }
        Err(RunError::Failed(msg)) => Err(anyhow!("yt-dlp a échoué : {msg}")),
    }
    }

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
        .and_then(|s| s.trim_start().trim_start_matches('~').split_whitespace().next())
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

#[cfg(test)]
mod curate_tests {
    use super::*;

    #[test]
    fn estimated_hls_progress() {
        let p = parse_yt_dlp_progress("[download] 50.0% of    ~ 2.00MiB at 1.00MiB/s ETA 00:01");
        assert_eq!(p, Some((1048576, Some(2097152), 1048576)));
    }

    fn fmt(id: &str, ext: &str, res: Option<&str>, v: bool, a: bool, size: Option<u64>) -> FormatOption {
        FormatOption {
            format_id: id.into(),
            ext: ext.into(),
            resolution: res.map(Into::into),
            fps: Some(25.0),
            vcodec: None,
            acodec: None,
            filesize_approx: size,
            has_video: v,
            has_audio: a,
            label: id.into(),
        }
    }

    #[test]
    fn groups_by_height_best_first_and_drops_language_tracks() {
        let mut raw: Vec<FormatOption> = (0..10)
            .map(|i| fmt(&format!("139-{i}"), "m4a", None, false, true, Some(1_000_000)))
            .collect();
        raw.push(fmt("140", "m4a", None, false, true, Some(3_000_000)));
        raw.push(fmt("134", "mp4", Some("640x360"), true, false, Some(10_000_000)));
        raw.push(fmt("136", "mp4", Some("1280x720"), true, false, Some(40_000_000)));
        raw.push(fmt("247", "webm", Some("1280x720"), true, false, Some(30_000_000)));
        raw.push(fmt("18", "mp4", Some("640x360"), true, true, Some(12_000_000)));

        let out = curate_formats(&raw);
        let labels: Vec<&str> = out.iter().map(|f| f.label.as_str()).collect();
        assert_eq!(out.len(), 6, "{labels:?}");
        assert!(labels[0].starts_with("MP4 • qualité 720p HD"));
        assert!(labels[1].starts_with("MP4 • qualité 360p"));
        assert!(labels[2].starts_with("MP3 • audio seul"));
        assert!(out[0].format_id.contains("height=720"));
        assert_eq!(out[0].filesize_approx, Some(43_000_000));
    }

    #[test]
    fn extras_match_the_container() {
        let all = Extras { subtitles: Some("fr.*, en.*"), chapters: true, sponsorblock: Some("remove") };
        assert_eq!(all.args("mp4"), ["--embed-subs", "--sub-langs=fr.*,en.*,-live_chat", "--embed-chapters",
                                     "--sponsorblock-remove=sponsor,selfpromo,interaction"]);
        assert!(!all.args("mp3").iter().any(|a| a.contains("sub")));
        assert!(all.args("ts").is_empty());
        assert!(Extras::default().args("mp4").is_empty());
    }

    #[test]
    fn falls_back_when_no_heights() {
        let raw = vec![fmt("x", "mp4", None, true, true, None)];
        let out = curate_formats(&raw);
        assert!(out.iter().any(|f| f.has_video));
    }
}

/// Cookies à transmettre à yt-dlp pour cette URL.
///
/// YouTube : jamais. Avec les cookies d'une session connectée, YouTube impose
/// un défi JavaScript que yt-dlp ne résout pas sans runtime (deno) et ne
/// renvoie plus que des miniatures (« Requested format is not available »).
/// Les vidéos publiques se téléchargent très bien sans.
pub fn cookies_for_url(url: &str, cookies: Option<&str>) -> Option<String> {
    let cookies = cookies.map(str::trim).filter(|c| !c.is_empty())?;
    if is_youtube_url(url) {
        return None;
    }
    Some(cookies.to_string())
}

fn is_youtube_url(url: &str) -> bool {
    let host = url
        .split("://")
        .nth(1)
        .unwrap_or(url)
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    ["youtube.com", "youtu.be", "youtube-nocookie.com", "googlevideo.com"]
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

#[cfg(not(target_os = "android"))]
enum RunError {
    Canceled,
    Failed(String),
    Other(anyhow::Error),
}

#[cfg(not(target_os = "android"))]
struct YtDlpJob<'a> {
    bytes_per_second: u64,
    task_id: uuid::Uuid,
    bin: &'a Path,
    url: &'a str,
    output_path: &'a Path,
    fmt: &'a str,
    target_container: Option<&'a str>,
    referrer: Option<&'a str>,
    user_agent: Option<&'a str>,
    extras: Extras<'a>,
    ffmpeg: Option<&'a Path>,
}

#[cfg(not(target_os = "android"))]
impl YtDlpJob<'_> {
    async fn run<F>(
        &self,
        cookies: Option<&str>,
        cancel_rx: &mut watch::Receiver<bool>,
        on_progress: &mut F,
    ) -> std::result::Result<(), RunError>
    where
        F: FnMut(u64, Option<u64>, u64) + Send,
    {
        let mut cmd = crate::tools::command(self.bin);
        // Sortie forcée en UTF-8 (sinon : page de code de la console Windows).
        cmd.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
        cmd.kill_on_drop(true);
        cmd.args(["--ignore-config", "--newline", "--no-playlist", "--encoding", "utf-8",
                  "--continue", "--part", "--fragment-retries", "5", "--retries", "4"]);
        // HLS / DASH : plusieurs morceaux en parallèle au lieu d'un par un.
        if self.bytes_per_second > 0 {
            cmd.arg("--limit-rate").arg(self.bytes_per_second.to_string());
            cmd.args(["--concurrent-fragments", "1"]);
        } else {
            cmd.args(["--concurrent-fragments", "16"]);
        }
        cmd.arg("--abort-on-unavailable-fragments");
        let container = self.target_container.unwrap_or("").to_ascii_lowercase();
        let staged = matches!(container.as_str(), "mp4" | "webm" | "mkv" | "ts" | "mp3" | "m4a" | "opus" | "flac");
        // Never feed fragments from a previous URL or rendition to a new download.
        use sha2::{Digest, Sha256};
        let identity = format!("{:x}", Sha256::digest(format!("{}\n{}\n{}", self.url, self.fmt, container)));
        let work = self.output_path.with_file_name(format!(".opendm-{}-{}", self.task_id, &identity[..24]));
        let template = if staged {
            std::fs::create_dir_all(&work).map_err(|e| RunError::Other(e.into()))?;
            let base = work.to_string_lossy().replace('%', "%%");
            Path::new(&base).join(if container == "ts" { "video.source" } else { "video.%(ext)s" })
        } else {
            self.output_path.to_path_buf()
        };
        cmd.args(["-f", self.fmt, "-o"])
            .arg(template);
        if let Some(r) = self.referrer {
            cmd.args(["--referer", r]);
        }
        if let Some(ua) = self.user_agent {
            cmd.args(["--user-agent", ua]);
        }
        if let Some(c) = cookies {
            cmd.args(["--add-header", &format!("Cookie:{c}")]);
        }
        cmd.args(self.extras.args(&container));
        if let Some(ffmpeg) = self.ffmpeg {
            cmd.arg("--ffmpeg-location").arg(ffmpeg);
        }
        if let Some(container) = self.target_container {
            match container.to_lowercase().as_str() {
                "mp3" | "m4a" | "opus" | "flac" => {
                    cmd.args(["-x", "--audio-format", container]);
                }
                "mp4" | "webm" | "mkv" => {
                    cmd.args(["--merge-output-format", container, "--remux-video", container]);
                }
                // La source HLS peut aussi contenir du MP4 fragmenté.
                "ts" => {
                    cmd.arg("--hls-use-mpegts");
                }
                _ => {}
            }
        }
        cmd.arg("--").arg(self.url)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            RunError::Other(anyhow!(
                "Échec du lancement de yt-dlp ({}): {e}",
                self.bin.display()
            ))
        })?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| RunError::Other(anyhow!("Impossible de lire la sortie de yt-dlp")))?;
        // stderr lu en parallèle (évite un blocage si le tampon se remplit)
        // et conservé pour expliquer l'échec.
        let stderr_task = child.stderr.take().map(|err| {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).split(b'\n');
                let mut kept: Vec<String> = Vec::new();
                while let Ok(Some(raw)) = lines.next_segment().await {
                    let l = String::from_utf8_lossy(&raw).trim().to_string();
                    if l.is_empty() {
                        continue;
                    }
                    kept.push(l);
                    if kept.len() > 40 {
                        kept.remove(0);
                    }
                }
                kept
            })
        });
        // Lecture en octets : un caractère non UTF-8 ne doit jamais interrompre le téléchargement.
        let mut reader = BufReader::new(stdout).split(b'\n');

        loop {
            tokio::select! {
                changed = cancel_rx.changed() => {
                    if changed.is_ok() && *cancel_rx.borrow() {
                        let _ = child.kill().await;
                        return Err(RunError::Canceled);
                    }
                }
                line = reader.next_segment() => {
                    match line.map_err(|e| RunError::Other(e.into()))? {
                        Some(raw) => {
                            let text = String::from_utf8_lossy(&raw);
                            if let Some((dl, total, speed)) = parse_yt_dlp_progress(text.trim()) {
                                on_progress(dl, total, speed);
                            }
                        }
                        None => break,
                    }
                }
            }
        }

        let status = child.wait().await.map_err(|e| RunError::Other(e.into()))?;
        if status.success() {
            if staged {
                let ready = work.join(format!("video.{container}"));
                if container == "ts" {
                    let source = work.join("video.source");
                    let mut export = crate::tools::command(self.ffmpeg.unwrap_or(Path::new("ffmpeg")));
                    export.kill_on_drop(true).args(["-v", "error", "-y", "-i"]).arg(&source)
                        .args(["-map", "0:v", "-map", "0:a?", "-c", "copy", "-f", "mpegts"])
                        .arg(&ready);
                    let result = tokio::select! {
                        _ = cancel_rx.changed() => return Err(RunError::Canceled),
                        r = export.output() => r.map_err(|e| RunError::Other(e.into()))?,
                    };
                    if !result.status.success() {
                        return Err(RunError::Other(anyhow!("Export TS : {}", String::from_utf8_lossy(&result.stderr))));
                    }
                }
                let metadata = tokio::fs::metadata(&ready).await.map_err(|e| RunError::Other(e.into()))?;
                if !metadata.is_file() || metadata.len() == 0 {
                    return Err(RunError::Other(anyhow!("Fichier multimédia absent ou vide")));
                }
                if self.output_path.exists() {
                    return Err(RunError::Other(anyhow!("Le fichier de destination existe déjà")));
                }
                if *cancel_rx.borrow() { return Err(RunError::Canceled); }
                let temp = tempfile::TempPath::try_from_path(ready)
                    .map_err(|e| RunError::Other(e.into()))?;
                temp.persist_noclobber(self.output_path).map_err(|e| RunError::Other(e.error.into()))?;
                if container == "ts" {
                    let _ = tokio::fs::remove_file(work.join("video.source")).await;
                }
                let _ = tokio::fs::remove_dir(&work).await;
            }
            return Ok(());
        }
        let stderr_lines = match stderr_task {
            Some(t) => t.await.unwrap_or_default(),
            None => Vec::new(),
        };
        Err(RunError::Failed(explain_failure(&stderr_lines, &status.to_string())))
    }
}

/// Résume l'échec de yt-dlp : la dernière ligne « ERROR: », sinon la dernière ligne.
fn explain_failure(stderr_lines: &[String], status: &str) -> String {
    stderr_lines
        .iter()
        .rev()
        .find(|l| l.starts_with("ERROR:"))
        .or_else(|| stderr_lines.last())
        .map(|l| l.trim_start_matches("ERROR:").trim().to_string())
        .unwrap_or_else(|| format!("code de sortie {status}"))
}

#[cfg(test)]
mod cookie_tests {
    use super::*;

    #[test]
    fn youtube_cookies_are_dropped() {
        assert_eq!(cookies_for_url("https://www.youtube.com/watch?v=x", Some("a=b")), None);
        assert_eq!(cookies_for_url("https://youtu.be/x", Some("a=b")), None);
        assert_eq!(cookies_for_url("https://m.youtube.com/shorts/x", Some("a=b")), None);
    }

    #[test]
    fn other_sites_keep_cookies() {
        assert_eq!(
            cookies_for_url("https://vimeo.com/1", Some("a=b")).as_deref(),
            Some("a=b")
        );
        assert_eq!(cookies_for_url("https://notyoutube.com/x", Some("a=b")).as_deref(), Some("a=b"));
        assert_eq!(cookies_for_url("https://vimeo.com/1", Some("  ")), None);
    }

    #[test]
    fn failure_message_uses_error_line() {
        let lines = vec![
            "WARNING: something".to_string(),
            "ERROR: [youtube] x: Requested format is not available".to_string(),
        ];
        assert_eq!(
            explain_failure(&lines, "exit code: 1"),
            "[youtube] x: Requested format is not available"
        );
        assert_eq!(explain_failure(&[], "exit code: 1"), "code de sortie exit code: 1");
    }
}
