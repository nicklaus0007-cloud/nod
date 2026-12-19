use crate::models::{ContentType, FileCategory, OpenDmConfig, ProbeResult};
use crate::streaming;
use anyhow::Result;
use reqwest::header::{ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE};
use reqwest::Client;
use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

const STREAMING_DOMAINS: &[&str] = &[
    "youtube.com",
    "youtu.be",
    "music.youtube.com",
    "vimeo.com",
    "dailymotion.com",
    "twitch.tv",
    "tiktok.com",
    "soundcloud.com",
    "facebook.com",
    "fb.watch",
    "instagram.com",
    "twitter.com",
    "x.com",
    "reddit.com",
    "bilibili.com",
];

/// Durée de conservation d'une analyse yt-dlp (les formats d'une vidéo ne changent pas).
const PROBE_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const PROBE_CACHE_MAX: usize = 200;

type ProbeCache = HashMap<String, (Instant, ProbeResult)>;

fn probe_cache() -> &'static StdMutex<ProbeCache> {
    static CACHE: OnceLock<StdMutex<ProbeCache>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn probe_lock(key: &str) -> Arc<AsyncMutex<()>> {
    static LOCKS: OnceLock<StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS
        .get_or_init(|| StdMutex::new(HashMap::new()))
        .lock()
        .unwrap();
    if map.len() > PROBE_CACHE_MAX {
        map.retain(|_, l| Arc::strong_count(l) > 1);
    }
    map.entry(key.to_string()).or_default().clone()
}

fn probe_cache_get(key: &str) -> Option<ProbeResult> {
    let mut cache = probe_cache().lock().unwrap();
    match cache.get(key) {
        Some((at, probe)) if at.elapsed() < PROBE_CACHE_TTL => Some(probe.clone()),
        Some(_) => {
            cache.remove(key);
            None
        }
        None => None,
    }
}

fn probe_cache_put(key: String, probe: ProbeResult) {
    let mut cache = probe_cache().lock().unwrap();
    if cache.len() >= PROBE_CACHE_MAX {
        cache.retain(|_, (at, _)| at.elapsed() < PROBE_CACHE_TTL);
        if cache.len() >= PROBE_CACHE_MAX {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest);
            }
        }
    }
    cache.insert(key, (Instant::now(), probe));
}

/// Clé de cache : l'URL sans fragment ; pour YouTube, seulement l'identifiant
/// de la vidéo (les paramètres t=, list=, pp=… ne changent pas les formats).
fn probe_cache_key(url: &Url) -> String {
    let host = url.host_str().unwrap_or("").to_lowercase();
    if host.ends_with("youtube.com") {
        if let Some((_, v)) = url.query_pairs().find(|(k, _)| k == "v") {
            return format!("youtube:{v}");
        }
        if let Some(rest) = url.path().strip_prefix("/shorts/") {
            return format!("youtube:{}", rest.trim_end_matches('/'));
        }
    }
    if host == "youtu.be" {
        return format!("youtube:{}", url.path().trim_start_matches('/'));
    }
    let mut u = url.clone();
    u.set_fragment(None);
    u.to_string()
}

/// Type supposé d'après l'adresse seule, sans requête.
pub fn guess_type(url: &str) -> ContentType {
    if crate::torrent::is_torrent_url(url) {
        return ContentType::Torrent;
    }
    let Ok(parsed) = Url::parse(url) else { return ContentType::StandardFile };
    let path = parsed.path().to_lowercase();
    if path.ends_with(".m3u8") || path.ends_with(".mpd") || is_streaming_site(&parsed) {
        ContentType::StreamingVideo
    } else {
        ContentType::StandardFile
    }
}

pub fn is_streaming_site(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").to_lowercase();
    STREAMING_DOMAINS.iter().any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// Nom de fichier tiré de l'adresse, pour une tâche ajoutée sans analyse.
pub fn filename_from_url(url: &str) -> String {
    Url::parse(url).map(|u| infer_filename_from_url(&u, "telechargement"))
        .unwrap_or_else(|_| "telechargement".into())
}

/// Stage 3: Type de Contenu
/// Determines whether a URL is a StandardFile (direct HTTP/HTTPS) or StreamingVideo (HLS/DASH/YouTube/etc.)
pub async fn probe_url(client: &Client, url_str: &str, config: &OpenDmConfig) -> Result<ProbeResult> {
    probe_url_with(client, url_str, config, None, None).await
}

/// Comme `probe_url`, avec le Referer et l'User-Agent du navigateur : beaucoup de
/// serveurs vidéo (lecteurs intégrés, CDN à jeton) refusent la requête sans eux (403).
pub async fn probe_url_with(
    client: &Client,
    url_str: &str,
    config: &OpenDmConfig,
    referer: Option<&str>,
    user_agent: Option<&str>,
) -> Result<ProbeResult> {
    let parsed = Url::parse(url_str)?;
    let path_lower = parsed.path().to_lowercase();

    let is_manifest = path_lower.ends_with(".m3u8") || path_lower.ends_with(".mpd");
    let is_streaming_domain = is_streaming_site(&parsed);

    if is_manifest || is_streaming_domain {
        let key = probe_cache_key(&parsed);
        // Un verrou par URL : une pré-analyse en cours et le clic de l'utilisateur
        // partagent le même appel à yt-dlp au lieu d'en lancer deux.
        let url_lock = probe_lock(&key);
        let _guard = url_lock.lock().await;
        if let Some(cached) = probe_cache_get(&key) {
            return Ok(ProbeResult {
                url: url_str.to_string(),
                ..cached
            });
        }
        if let Ok(mut stream_probe) = streaming::probe_stream_with(url_str, config, referer, user_agent).await {
            stream_probe.content_type = ContentType::StreamingVideo;
            probe_cache_put(key, stream_probe.clone());
            return Ok(stream_probe);
        }
        // Fallback metadata if yt-dlp is not installed or fails
        let fallback_name = infer_filename_from_url(&parsed, "video.mp4");
        return Ok(ProbeResult {
            url: url_str.to_string(),
            filename: fallback_name,
            content_type: ContentType::StreamingVideo,
            mime_type: Some("video/mp4".to_string()),
            total_bytes: None,
            supports_ranges: false,
            validator: None,
            title: None,
            thumbnail: None,
            duration_seconds: None,
            formats: streaming::default_fallback_formats(),
            files: vec![],
            deferred: None,
        });
    }

    // Standard HTTP/HTTPS HEAD probe
    let mut head = client.head(url_str);
    if let Some(r) = referer.filter(|r| !r.is_empty()) {
        head = head.header(reqwest::header::REFERER, r);
    }
    if let Some(ua) = user_agent.filter(|u| !u.is_empty()) {
        head = head.header(reqwest::header::USER_AGENT, ua);
    }
    let resp = head.send().await;
    let headers = match resp {
        Ok(r) if r.status().is_success() => Some(r.headers().clone()),
        _ => None,
    };

    let mime_type = headers
        .as_ref()
        .and_then(|h| h.get(CONTENT_TYPE))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_lowercase());

    // If server returns HTML page for a non-file URL, try yt-dlp as fallback
    if let Some(ref mime) = mime_type {
        if mime == "application/vnd.apple.mpegurl"
            || mime == "application/x-mpegurl"
            || mime == "application/dash+xml"
        {
            if let Ok(stream_probe) = streaming::probe_stream_with(url_str, config, referer, user_agent).await {
                return Ok(stream_probe);
            }
        }
    }

    let total_bytes = headers
        .as_ref()
        .and_then(|h| h.get(CONTENT_LENGTH))
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());

    let supports_ranges = headers
        .as_ref()
        .and_then(|h| h.get(ACCEPT_RANGES))
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("bytes"))
        .unwrap_or(false);

    let cd_filename = headers
        .as_ref()
        .and_then(|h| h.get(CONTENT_DISPOSITION))
        .and_then(|v| v.to_str().ok())
        .and_then(parse_content_disposition_filename);

    let mut filename =
        cd_filename.unwrap_or_else(|| infer_filename_from_url(&parsed, "download.bin"));
    // Flux servi depuis une adresse sans extension (jeton de CDN) : on la déduit du type.
    if let Some(ext) = mime_type.as_deref().and_then(ext_for_media_mime) {
        let has_ext = filename
            .rsplit_once('.')
            .map(|(_, e)| (1..=4).contains(&e.len()) && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or(false);
        if !has_ext || filename.ends_with(".bin") {
            let base = filename.trim_end_matches(".bin").to_string();
            filename = format!("{}.{ext}", if base.is_empty() { "video" } else { &base });
        }
    }

    Ok(ProbeResult {
        url: url_str.to_string(),
        filename,
        content_type: ContentType::StandardFile,
        mime_type,
        total_bytes,
        supports_ranges,
        validator: headers.as_ref().and_then(|h| {
            h.get(reqwest::header::ETAG)
                .filter(|v| v.as_bytes().starts_with(b"\""))
                .or_else(|| h.get(reqwest::header::LAST_MODIFIED))
                .and_then(|v| v.to_str().ok()).map(str::to_owned)
        }),
        title: None,
        thumbnail: None,
        duration_seconds: None,
        formats: vec![],
        files: vec![],
        deferred: None,
    })
}

pub fn categorize_filename(filename: &str, content_type: &ContentType) -> FileCategory {
    if *content_type == ContentType::StreamingVideo {
        let lower = filename.to_lowercase();
        if lower.ends_with(".mp3")
            || lower.ends_with(".m4a")
            || lower.ends_with(".opus")
            || lower.ends_with(".flac")
            || lower.ends_with(".wav")
        {
            return FileCategory::Music;
        }
        return FileCategory::Videos;
    }

    let ext = filename
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_lowercase();

    match ext.as_str() {
        "mp4" | "mkv" | "webm" | "avi" | "mov" | "flv" | "ts" => FileCategory::Videos,
        "mp3" | "m4a" | "aac" | "flac" | "ogg" | "wav" | "opus" => FileCategory::Music,
        "exe" | "msi" | "dmg" | "pkg" | "deb" | "rpm" | "appimage" | "apk" => FileCategory::Programs,
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "txt" | "md" | "epub" => {
            FileCategory::Documents
        }
        "zip" | "rar" | "7z" | "tar" | "gz" | "xz" | "bz2" | "zst" | "iso" => FileCategory::Compressed,
        _ => FileCategory::Other,
    }
}

fn parse_content_disposition_filename(header: &str) -> Option<String> {
    for part in header.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed.strip_prefix("filename=") {
            let cleaned = rest.trim_matches('"').trim_matches('\'').trim();
            if !cleaned.is_empty() {
                return Some(sanitize_filename(cleaned));
            }
        }
    }
    None
}

fn infer_filename_from_url(url: &Url, default_name: &str) -> String {
    if let Some(mut segments) = url.path_segments() {
        if let Some(last) = segments.next_back() {
            let clean = last.trim();
            if !clean.is_empty() && clean != "/" {
                return sanitize_filename(clean);
            }
        }
    }
    default_name.to_string()
}

pub fn sanitize_filename(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_categorize_filename() {
        assert_eq!(
            categorize_filename("movie.mkv", &ContentType::StandardFile),
            FileCategory::Videos
        );
        assert_eq!(
            categorize_filename("archive.tar.gz", &ContentType::StandardFile),
            FileCategory::Compressed
        );
        assert_eq!(
            categorize_filename("song.mp3", &ContentType::StreamingVideo),
            FileCategory::Music
        );
    }

    #[test]
    fn test_content_disposition_parse() {
        let name = parse_content_disposition_filename("attachment; filename=\"ubuntu-24.04.iso\"");
        assert_eq!(name.as_deref(), Some("ubuntu-24.04.iso"));
    }
}

#[cfg(test)]
mod probe_cache_tests {
    use super::*;

    #[test]
    fn youtube_key_ignores_extra_params() {
        let a = Url::parse("https://www.youtube.com/watch?v=abc123&t=42s&list=PL1").unwrap();
        let b = Url::parse("https://m.youtube.com/watch?v=abc123").unwrap();
        let c = Url::parse("https://youtu.be/abc123").unwrap();
        assert_eq!(probe_cache_key(&a), "youtube:abc123");
        assert_eq!(probe_cache_key(&b), "youtube:abc123");
        assert_eq!(probe_cache_key(&c), "youtube:abc123");
    }

    #[test]
    fn other_sites_keep_url_without_fragment() {
        let u = Url::parse("https://vimeo.com/123#t=5").unwrap();
        assert_eq!(probe_cache_key(&u), "https://vimeo.com/123");
    }
}

/// Extension de fichier d'un type MIME audio / vidéo courant.
fn ext_for_media_mime(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/x-matroska" => "mkv",
        "video/quicktime" => "mov",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/mp4" | "audio/x-m4a" => "m4a",
        "audio/aac" => "aac",
        "audio/ogg" => "ogg",
        "audio/opus" => "opus",
        "audio/flac" => "flac",
        "audio/wav" | "audio/x-wav" => "wav",
        _ => return None,
    })
}
