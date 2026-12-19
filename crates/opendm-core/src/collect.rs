//! Listes d'adresses : playlists et chaînes (yt-dlp), liens d'une page, aspirateur de site.

use crate::detector;
use crate::models::{LinkItem, OpenDmConfig};
use crate::tools::{self, Tool};
use anyhow::{anyhow, ensure, Result};
use reqwest::{header, Client};
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use url::Url;

const MAX_PLAYLIST: usize = 2000;
const MAX_PAGES: usize = 500;
const MAX_ITEMS: usize = 5000;
const MAX_HTML: usize = 5 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct Collection {
    pub title: String,
    pub items: Vec<LinkItem>,
    /// La liste a été coupée à la limite.
    pub truncated: bool,
}

/// Vidéos d'une playlist ou d'une chaîne, sans analyser chaque vidéo.
pub async fn playlist(url: &str, config: &OpenDmConfig) -> Result<Collection> {
    let parsed = Url::parse(url.trim())?;
    ensure!(matches!(parsed.scheme(), "http" | "https"), "Adresse non valide");
    let bin = tools::resolve(Tool::YtDlp, config.yt_dlp_path.as_deref()).await;
    let mut command = tools::command(&bin);
    command.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1")
        .kill_on_drop(true)
        .args(["--ignore-config", "--no-warnings", "--flat-playlist", "--yes-playlist", "-J", "--playlist-end"])
        .arg((MAX_PLAYLIST + 1).to_string())
        .arg("--").arg(playlist_address(&parsed));
    let output = tokio::time::timeout(Duration::from_secs(180), command.output()).await
        .map_err(|_| anyhow!("La liste met trop de temps à répondre"))?
        .map_err(|e| anyhow!("Impossible de lancer yt-dlp : {e}"))?;
    if !output.status.success() {
        let text = String::from_utf8_lossy(&output.stderr);
        let line = text.lines().rev().find(|l| l.starts_with("ERROR:")).unwrap_or("liste illisible");
        return Err(anyhow!("{}", line.trim_start_matches("ERROR:").trim()));
    }
    let info: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    let mut items = Vec::new();
    flatten(&info, &mut items);
    let mut seen = HashSet::new();
    items.retain(|i| seen.insert(i.url.clone()));
    ensure!(!items.is_empty(), "Aucune vidéo trouvée à cette adresse");
    let truncated = items.len() > MAX_PLAYLIST;
    items.truncate(MAX_PLAYLIST);
    let title = info.get("title").and_then(|v| v.as_str()).unwrap_or("Liste").to_string();
    Ok(Collection { title, items, truncated })
}

/// « watch?v=…&list=… » : on demande la liste elle-même.
fn playlist_address(url: &Url) -> String {
    let youtube = url.host_str().is_some_and(|h| h == "youtu.be" || h == "youtube.com" || h.ends_with(".youtube.com"));
    match url.query_pairs().find(|(k, _)| k == "list") {
        // Les mixes « RD… » n'existent qu'à partir d'une vidéo.
        Some((_, id)) if youtube && !id.starts_with("RD") => {
            format!("https://www.youtube.com/playlist?list={id}")
        }
        _ => url.to_string(),
    }
}

/// Une chaîne contient des onglets (Vidéos, Shorts…), eux-mêmes des listes.
fn flatten(node: &serde_json::Value, out: &mut Vec<LinkItem>) {
    if out.len() > MAX_PLAYLIST {
        return;
    }
    if let Some(entries) = node.get("entries").and_then(|v| v.as_array()) {
        entries.iter().for_each(|e| flatten(e, out));
        return;
    }
    let field = |name: &str| node.get(name).and_then(|v| v.as_str());
    let Some(url) = field("webpage_url").or_else(|| field("url")).filter(|u| u.starts_with("http")) else { return };
    let title = field("title").unwrap_or("Vidéo sans titre");
    if matches!(title, "[Private video]" | "[Deleted video]") {
        return;
    }
    out.push(LinkItem {
        url: url.to_string(),
        title: title.to_string(),
        kind: "stream".into(),
        duration_seconds: node.get("duration").and_then(|v| v.as_f64()),
        // La plus petite image assez large pour la liste.
        thumbnail: node.get("thumbnails").and_then(|v| v.as_array()).and_then(|all| {
            let width = |t: &serde_json::Value| t.get("width").and_then(|w| w.as_u64()).unwrap_or(0);
            all.iter().filter(|t| width(t) >= 160).min_by_key(|t| width(t)).or(all.last())
                .and_then(|t| t.get("url")?.as_str()).map(str::to_string)
        }),
    });
}

/// Nature d'une adresse d'après son extension.
pub fn kind_of(url: &Url) -> &'static str {
    if crate::torrent::is_torrent_url(url.as_str()) {
        return "torrent";
    }
    let last = url.path_segments().and_then(|mut s| s.next_back()).unwrap_or("").to_ascii_lowercase();
    match last.rsplit_once('.').map(|(_, e)| e).unwrap_or("") {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif" | "svg" | "bmp" | "tif" | "tiff" => "image",
        "mp4" | "mkv" | "webm" | "avi" | "mov" | "flv" | "m4v" | "wmv" | "mpg" | "mpeg" | "3gp" | "ogv" => "video",
        "m3u8" | "mpd" => "stream",
        "mp3" | "m4a" | "aac" | "flac" | "ogg" | "oga" | "wav" | "opus" | "wma" => "audio",
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "epub" | "csv" | "txt"
        | "rtf" => "document",
        "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "xz" | "bz2" | "zst" | "iso" | "img" => "archive",
        "exe" | "msi" | "dmg" | "pkg" | "deb" | "rpm" | "appimage" | "apk" => "program",
        _ if detector::is_streaming_site(url) && url.path().len() > 1 => "stream",
        _ => "page",
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct GrabOptions {
    pub url: String,
    /// 0 : cette page seulement.
    pub depth: u8,
    pub max_pages: usize,
    /// Ne suivre que les pages du même site (les fichiers peuvent venir d'ailleurs).
    #[serde(default = "crate::models::enabled")]
    pub same_site: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct GrabState {
    pub title: String,
    pub visited: usize,
    pub waiting: usize,
    pub done: bool,
    pub error: Option<String>,
    pub items: Vec<LinkItem>,
}

#[derive(Clone, Default)]
pub struct Grab {
    pub state: Arc<Mutex<GrabState>>,
    stop: Arc<AtomicBool>,
}

impl Grab {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }

    /// Parcourt le site page par page, sans jamais le surcharger.
    pub async fn run(self, client: Client, options: GrabOptions) {
        let result = self.crawl(&client, options).await;
        let mut state = self.state.lock().unwrap();
        state.done = true;
        state.waiting = 0;
        state.error = result.err().map(|e| e.to_string());
    }

    async fn crawl(&self, client: &Client, options: GrabOptions) -> Result<()> {
        let start = Url::parse(options.url.trim())?;
        ensure!(matches!(start.scheme(), "http" | "https"), "Adresse non valide");
        let site = start.host_str().unwrap_or("").trim_start_matches("www.").to_string();
        let limit = options.max_pages.clamp(1, MAX_PAGES);
        let depth = options.depth.min(5);
        let mut queue = VecDeque::from([(start.clone(), 0u8)]);
        let mut pages = HashSet::from([page_key(&start)]);
        let mut files = HashSet::new();
        let mut visited = 0;
        while let Some((url, level)) = queue.pop_front() {
            if self.stop.load(Ordering::Relaxed) || visited >= limit {
                break;
            }
            if visited > 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            let page = match read_page(client, &url).await {
                Ok(page) => page,
                // La première page doit répondre ; ensuite une page absente est ignorée.
                Err(e) if visited == 0 => return Err(e),
                Err(_) => None,
            };
            visited += 1;
            let mut found = Vec::new();
            if let Some((base, html)) = page {
                let (title, links) = extract(&base, &html);
                if visited == 1 {
                    self.state.lock().unwrap().title = title;
                }
                for item in links {
                    let Ok(link) = Url::parse(&item.url) else { continue };
                    if item.kind != "page" {
                        if files.len() < MAX_ITEMS && files.insert(item.url.clone()) {
                            found.push(item);
                        }
                        continue;
                    }
                    let local = link.host_str().is_some_and(|h| h.trim_start_matches("www.") == site);
                    if level < depth && (local || !options.same_site) && pages.len() < limit * 20
                        && pages.insert(page_key(&link)) {
                        queue.push_back((link, level + 1));
                    }
                }
            }
            let mut state = self.state.lock().unwrap();
            state.items.extend(found);
            state.visited = visited;
            state.waiting = queue.len();
        }
        Ok(())
    }
}

fn page_key(url: &Url) -> String {
    let mut url = url.clone();
    url.set_fragment(None);
    url.to_string()
}

/// `None` : l'adresse ne contient pas une page HTML.
async fn read_page(client: &Client, url: &Url) -> Result<Option<(Url, String)>> {
    let mut answer = client.get(url.clone()).header(header::ACCEPT, "text/html").send().await?.error_for_status()?;
    let html = answer.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
        .is_none_or(|t| t.contains("html"));
    if !html {
        return Ok(None);
    }
    let base = answer.url().clone();
    let mut body = Vec::new();
    while let Some(chunk) = answer.chunk().await? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_HTML {
            break;
        }
    }
    Ok(Some((base, String::from_utf8_lossy(&body).into_owned())))
}

/// Titre de la page, puis ses liens, images, vidéos et sons.
pub fn extract(page: &Url, html: &str) -> (String, Vec<LinkItem>) {
    let doc = Html::parse_document(html);
    let select = |s: &str| Selector::parse(s).unwrap();
    let clean = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect::<String>();
    let title = doc.select(&select("title")).next()
        .map(|t| clean(&t.text().collect::<String>()))
        .filter(|t| !t.is_empty()).unwrap_or_else(|| page.to_string());
    let base = doc.select(&select("base[href]")).next()
        .and_then(|b| page.join(b.attr("href")?).ok()).unwrap_or_else(|| page.clone());
    let mut items = Vec::new();
    let mut add = |raw: &str, label: String, embedded: Option<&str>| {
        let raw = raw.trim();
        if raw.is_empty() || raw.starts_with('#') || raw.starts_with("data:") {
            return;
        }
        let Ok(mut url) = base.join(raw) else { return };
        if !matches!(url.scheme(), "http" | "https" | "magnet") {
            return;
        }
        if url.scheme() != "magnet" {
            url.set_fragment(None);
        }
        // Une balise <img> ou <video> dit la nature du fichier, même sans extension.
        let kind = match (kind_of(&url), embedded) {
            ("page", Some(kind)) => kind,
            (kind, _) => kind,
        };
        items.push(LinkItem { url: url.to_string(), title: label, kind: kind.into(), duration_seconds: None, thumbnail: None });
    };
    for a in doc.select(&select("a[href], area[href]")) {
        let label = clean(&a.text().collect::<String>());
        let label = if label.is_empty() { clean(a.attr("title").unwrap_or("")) } else { label };
        add(a.attr("href").unwrap_or(""), label, None);
    }
    for img in doc.select(&select("img")) {
        // La plus grande image de srcset, sinon src (ou sa version à chargement différé).
        let src = img.attr("srcset").and_then(largest)
            .or_else(|| img.attr("data-src")).or_else(|| img.attr("src")).unwrap_or("");
        add(src, clean(img.attr("alt").unwrap_or("")), Some("image"));
    }
    for (tag, kind) in [("video", "video"), ("audio", "audio")] {
        for media in doc.select(&select(&format!("{tag}[src], {tag} source[src]"))) {
            add(media.attr("src").unwrap_or(""), String::new(), Some(kind));
        }
    }
    let mut seen = HashSet::new();
    items.retain(|i| seen.insert(i.url.clone()));
    (title, items)
}

fn largest(srcset: &str) -> Option<&str> {
    srcset.split(", ").filter_map(|part| {
        let mut words = part.split_whitespace();
        let url = words.next()?;
        let size = words.next()
            .and_then(|w| w.trim_end_matches(['w', 'x', ',']).parse::<f64>().ok()).unwrap_or(1.0);
        Some((url, size))
    }).max_by(|a, b| a.1.total_cmp(&b.1)).map(|(url, _)| url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{response::Html as Page, routing::get, Router};

    #[test]
    fn extracts_links_and_media() {
        let page = Url::parse("https://site.test/dir/index.html").unwrap();
        let (title, items) = extract(&page, r##"<title> Ma
            page </title><a href="a.zip">Archive</a><a href="a.zip#x">Double</a><a href="/suite">Suite</a>
            <a href="javascript:x()">non</a><a href="#haut">non</a><a href="magnet:?xt=urn:btih:aa">Torrent</a>
            <img src="p.jpg" srcset="p-1.jpg 100w, p-2.jpg 900w" alt="Photo"><img src="data:image/png;base64,AA">
            <video><source src="/flux?id=1"></video><a href="https://youtu.be/abc">Vidéo</a>"##);
        assert_eq!(title, "Ma page");
        let got: Vec<_> = items.iter().map(|i| (i.url.as_str(), i.kind.as_str(), i.title.as_str())).collect();
        assert_eq!(got, [
            ("https://site.test/dir/a.zip", "archive", "Archive"),
            ("https://site.test/suite", "page", "Suite"),
            ("magnet:?xt=urn:btih:aa", "torrent", "Torrent"),
            ("https://youtu.be/abc", "stream", "Vidéo"),
            ("https://site.test/dir/p-2.jpg", "image", "Photo"),
            ("https://site.test/flux?id=1", "video", ""),
        ]);
    }

    #[test]
    fn playlists_are_flattened() {
        let mut out = vec![];
        flatten(&serde_json::json!({"entries":[{"entries":[
            {"url":"https://www.youtube.com/watch?v=1","title":"Un","duration":12.0},
            {"url":"https://www.youtube.com/watch?v=2","title":"[Private video]"}]},
            {"url":"https://www.youtube.com/shorts/3","title":"Trois"}]}), &mut out);
        assert_eq!(out.iter().map(|i| i.title.as_str()).collect::<Vec<_>>(), ["Un", "Trois"]);
        let address = |s: &str| playlist_address(&Url::parse(s).unwrap());
        assert_eq!(address("https://www.youtube.com/watch?v=a&list=PL1&index=2"),
                   "https://www.youtube.com/playlist?list=PL1");
        assert!(address("https://www.youtube.com/watch?v=a&list=RDa").contains("watch?v=a"));
    }

    #[tokio::test]
    async fn crawl_stays_on_site_and_respects_depth() {
        let router = Router::new()
            .route("/", get(|| async { Page(r#"<title>Accueil</title><a href="/un">1</a>
                <a href="https://ailleurs.invalid/">x</a><a href="/z.zip">z</a>"#) }))
            .route("/un", get(|| async { Page(r#"<a href="/deux">2</a><a href="/z.zip">z</a><a href="/un.pdf">p</a>"#) }))
            .route("/deux", get(|| async { Page(r#"<a href="/trop-loin.pdf">p</a>"#) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let run = |depth| {
            let (grab, url) = (Grab::default(), url.clone());
            async move {
                grab.clone().run(Client::new(), GrabOptions { url, depth, max_pages: 50, same_site: true }).await;
                let state = grab.state.lock().unwrap().clone();
                state
            }
        };
        let one = run(1).await;
        assert!(one.done && one.error.is_none());
        assert_eq!((one.title.as_str(), one.visited), ("Accueil", 2));
        let names: Vec<_> = one.items.iter().map(|i| i.url.rsplit('/').next().unwrap()).collect();
        assert_eq!(names, ["z.zip", "un.pdf"]);
        assert_eq!(run(0).await.items.len(), 1);
        assert_eq!(run(2).await.items.len(), 3);
    }
}
