//! Mises à jour vérifiées de yt-dlp, de FFmpeg et de NOD lui-même.

use crate::tools::{self, Tool};
use anyhow::{anyhow, ensure, Context, Result};
use futures_util::StreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

const YT_DLP: &str = "https://github.com/yt-dlp/yt-dlp/releases";
const FFMPEG: &str = "https://www.gyan.dev/ffmpeg/builds";
const APP: &str = "https://github.com/nicklaus0007-cloud/opendm/releases/download/nod-windows";
/// Clé publique Ed25519 des mises à jour de NOD. La clé privée n'est pas dans le dépôt.
const APP_KEY: &str = include_str!("update-key.txt");

/// « 2026.12.12 » ou « ffmpeg version 8.0.1-full » : suite des premiers nombres.
fn numbers(text: &str) -> Vec<u64> {
    let start = text.find(|c: char| c.is_ascii_digit()).unwrap_or(text.len());
    text[start..]
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .next()
        .unwrap_or("")
        .split('.')
        .filter_map(|n| n.parse().ok())
        .collect()
}

pub fn is_newer(candidate: &str, current: &str) -> bool {
    let (mut a, mut b) = (numbers(candidate), numbers(current));
    let len = a.len().max(b.len());
    a.resize(len, 0);
    b.resize(len, 0);
    a > b
}

async fn text(client: &Client, url: &str) -> Result<String> {
    Ok(client.get(url).send().await?.error_for_status()?.text().await?)
}

/// Télécharge dans un fichier et vérifie son empreinte SHA-256.
async fn fetch(client: &Client, url: &str, path: &Path, expected: &str) -> Result<()> {
    let expected = expected.trim().to_ascii_lowercase();
    ensure!(expected.len() == 64, "Empreinte de mise à jour absente");
    let response = client.get(url).send().await?.error_for_status()?;
    let mut file = tokio::fs::File::create(path).await?;
    let mut hash = Sha256::new();
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk?;
        hash.update(&chunk);
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    drop(file);
    if format!("{:x}", hash.finalize()) != expected {
        let _ = tokio::fs::remove_file(path).await;
        return Err(anyhow!("Empreinte incorrecte, mise à jour refusée"));
    }
    Ok(())
}

/// Remplace `target` par `fresh`. Windows autorise le renommage d'un programme en cours,
/// pas son écrasement : l'ancienne version devient « .old » et sert de secours.
fn swap(fresh: &Path, target: &Path) -> Result<PathBuf> {
    let old = target.with_extension("old");
    let _ = std::fs::remove_file(&old);
    if target.exists() {
        std::fs::rename(target, &old).context("Ancienne version verrouillée")?;
    }
    if let Err(e) = std::fs::rename(fresh, target) {
        let _ = std::fs::rename(&old, target);
        return Err(e.into());
    }
    Ok(old)
}

async fn install_tool(tool: Tool, fresh: &Path, target: &Path) -> Result<String> {
    let old = swap(fresh, target)?;
    match tools::probe_version(target, tool).await {
        Some(version) => {
            let _ = std::fs::remove_file(&old); // encore utilisé : retiré la fois suivante
            Ok(version)
        }
        None => {
            let _ = std::fs::remove_file(target);
            let _ = std::fs::rename(&old, target);
            Err(anyhow!("La nouvelle version ne démarre pas, l'ancienne est conservée"))
        }
    }
}

async fn latest_yt_dlp(base: &str) -> Result<String> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()?;
    let answer = client.get(format!("{base}/latest")).send().await?;
    let place = answer.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok())
        .context("Version de yt-dlp introuvable")?;
    let tag = place.rsplit('/').next().unwrap_or("");
    ensure!(
        !tag.is_empty() && tag.bytes().all(|b| b.is_ascii_digit() || b == b'.'),
        "Version de yt-dlp inattendue"
    );
    Ok(tag.to_string())
}

/// Renvoie la version installée, ou `None` si l'outil est déjà à jour.
async fn update_yt_dlp(client: &Client, base: &str, current: Option<&str>, dir: &Path) -> Result<Option<String>> {
    let latest = latest_yt_dlp(base).await?;
    if current.is_some_and(|c| !is_newer(&latest, c)) {
        return Ok(None);
    }
    let sums = text(client, &format!("{base}/download/{latest}/SHA2-256SUMS")).await?;
    let expected = sums.lines()
        .filter_map(|l| l.split_once(char::is_whitespace))
        .find(|(_, name)| name.trim().trim_start_matches('*') == "yt-dlp.exe")
        .map(|(sum, _)| sum.to_string())
        .context("Empreinte de yt-dlp absente")?;
    let fresh = dir.join("yt-dlp.new.exe");
    fetch(client, &format!("{base}/download/{latest}/yt-dlp.exe"), &fresh, &expected).await?;
    install_tool(Tool::YtDlp, &fresh, &dir.join("yt-dlp.exe")).await.map(Some)
}

async fn update_ffmpeg(client: &Client, base: &str, current: Option<&str>, dir: &Path) -> Result<Option<String>> {
    let latest = text(client, &format!("{base}/release-version")).await?;
    ensure!(!numbers(&latest).is_empty(), "Version de FFmpeg inattendue");
    // Une version de développement (« N-12345 », « 2026-11-01-git ») est laissée en place.
    if current.is_some_and(|c| numbers(c).first().is_some_and(|n| *n > 1000) || !is_newer(&latest, c)) {
        return Ok(None);
    }
    let name = "ffmpeg-release-essentials.zip";
    let expected = text(client, &format!("{base}/{name}.sha256")).await?;
    let unpack = tempfile::Builder::new().prefix("ffmpeg-").tempdir_in(dir)?;
    let archive = unpack.path().join(name);
    fetch(client, &format!("{base}/{name}"), &archive, &expected).await?;
    // tar.exe est livré avec Windows 10 et 11, et lit les archives ZIP.
    let tar = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| r"C:\Windows".into())
        .join("System32").join("tar.exe");
    let result = tools::command(tar).arg("-xf").arg(&archive).arg("-C").arg(unpack.path())
        .args(["--strip-components", "2", "*/bin/ffmpeg.exe", "*/bin/ffprobe.exe"]).output().await?;
    ensure!(
        result.status.success(),
        "Extraction de FFmpeg impossible : {}", String::from_utf8_lossy(&result.stderr).trim()
    );
    let version = install_tool(Tool::Ffmpeg, &unpack.path().join("ffmpeg.exe"), &dir.join("ffmpeg.exe")).await?;
    swap(&unpack.path().join("ffprobe.exe"), &dir.join("ffprobe.exe"))?;
    Ok(Some(version))
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ToolUpdate {
    pub messages: Vec<String>,
    pub changed: bool,
    pub failed: bool,
}

/// Met à jour les outils gérés par NOD. Un chemin choisi dans les réglages est respecté.
pub async fn update_tools(
    client: &Client,
    config: &crate::models::OpenDmConfig,
    status: &crate::models::ToolStatus,
) -> ToolUpdate {
    let mut report = ToolUpdate::default();
    if !cfg!(windows) {
        report.messages.push("Mise à jour des outils réservée à Windows.".into());
        return report;
    }
    let dir = tools::managed_dir();
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        report.failed = true;
        report.messages.push(format!("Dossier des outils : {e}"));
        return report;
    }
    let set = |path: &Option<String>| path.as_deref().is_some_and(|p| !p.trim().is_empty());
    for (name, custom, tool) in [
        ("yt-dlp", set(&config.yt_dlp_path), Tool::YtDlp),
        ("FFmpeg", set(&config.ffmpeg_path), Tool::Ffmpeg),
    ] {
        if custom {
            report.messages.push(format!("{name} : chemin choisi dans les réglages, non modifié."));
            continue;
        }
        let result = match tool {
            Tool::YtDlp => update_yt_dlp(client, YT_DLP, status.yt_dlp_version.as_deref(), &dir).await,
            Tool::Ffmpeg => update_ffmpeg(client, FFMPEG, status.ffmpeg_version.as_deref(), &dir).await,
        };
        report.messages.push(match result {
            Ok(None) => format!("{name} : à jour."),
            Ok(Some(version)) => {
                report.changed = true;
                format!("{name} : mis à jour ({version}).")
            }
            Err(e) => {
                report.failed = true;
                format!("{name} : {e}")
            }
        });
    }
    report
}

/// Annonce d'une nouvelle version de NOD, signée hors ligne.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppRelease {
    pub version: String,
    pub sha256: String,
    /// Signature Ed25519 (hexadécimal) de la version et de l'empreinte.
    pub signature: String,
    #[serde(default)]
    pub notes: String,
}

pub fn signed_text(version: &str, sha256: &str) -> String {
    format!("NOD-windows-x64\n{version}\n{}", sha256.to_ascii_lowercase())
}

fn unhex(text: &str) -> Result<Vec<u8>> {
    let text = text.trim();
    ensure!(
        text.len() % 2 == 0 && text.bytes().all(|b| b.is_ascii_hexdigit()),
        "Valeur hexadécimale invalide"
    );
    Ok((0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect())
}

fn verify(release: &AppRelease, key: &str) -> Result<()> {
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, unhex(key)?)
        .verify(signed_text(&release.version, &release.sha256).as_bytes(), &unhex(&release.signature)?)
        .map_err(|_| anyhow!("Signature invalide, mise à jour refusée"))
}

/// Cherche une version plus récente de NOD. `None` : déjà à jour.
pub async fn check_app(client: &Client) -> Result<Option<AppRelease>> {
    check_app_at(client, APP, APP_KEY, env!("CARGO_PKG_VERSION")).await
}

async fn check_app_at(client: &Client, base: &str, key: &str, current: &str) -> Result<Option<AppRelease>> {
    let answer = client.get(format!("{base}/nod-update.json")).send().await?;
    if answer.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None); // aucune version publiée pour l'instant
    }
    let release: AppRelease = answer.error_for_status()?.json().await?;
    verify(&release, key)?;
    Ok(is_newer(&release.version, current).then_some(release))
}

/// Remplace le programme en cours. L'appelant relance ensuite NOD.
pub async fn install_app(client: &Client, release: &AppRelease) -> Result<()> {
    let exe = std::env::current_exe()?;
    install_app_at(client, APP, APP_KEY, env!("CARGO_PKG_VERSION"), release, &exe).await
}

async fn install_app_at(
    client: &Client, base: &str, key: &str, current: &str, release: &AppRelease, exe: &Path,
) -> Result<()> {
    verify(release, key)?;
    ensure!(is_newer(&release.version, current), "Cette version n'est pas plus récente");
    let fresh = exe.with_extension("new");
    fetch(client, &format!("{base}/NOD.exe"), &fresh, &release.sha256).await?;
    swap(&fresh, exe).map(|_| ())
}

/// Efface la version précédente après une mise à jour réussie.
pub fn clean_old_app() {
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::fs::remove_file(exe.with_extension("old"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{response::Redirect, routing::get, Router};
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    async fn serve(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        base
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("2026.12.12", "2026.11.23"));
        assert!(is_newer("9.1", "ffmpeg version 8.0.1-full_build-www.gyan.dev"));
        assert!(is_newer("0.10.0", "0.9.3"));
        assert!(!is_newer("9.1", "ffmpeg version 9.1-essentials"));
        assert!(!is_newer("0.6", "0.6.0"));
    }

    #[tokio::test]
    async fn tool_with_wrong_hash_is_refused_and_old_one_kept() {
        let base = serve(Router::new()
            .route("/latest", get(|| async { Redirect::to("/tag/2099.01.01") }))
            .route("/download/2099.01.01/SHA2-256SUMS", get(|| async { format!("{}  yt-dlp.exe\n", "0".repeat(64)) }))
            .route("/download/2099.01.01/yt-dlp.exe", get(|| async { "faux" }))).await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("yt-dlp.exe"), "ancien").unwrap();
        let client = Client::new();
        let error = update_yt_dlp(&client, &base, Some("2026.11.23"), dir.path()).await.unwrap_err();
        assert!(error.to_string().contains("Empreinte incorrecte"));
        assert_eq!(std::fs::read(dir.path().join("yt-dlp.exe")).unwrap(), b"ancien");
        assert!(update_yt_dlp(&client, &base, Some("2099.01.01"), dir.path()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn broken_tool_is_rolled_back() {
        let dir = tempfile::tempdir().unwrap();
        let (fresh, target) = (dir.path().join("new.exe"), dir.path().join("yt-dlp.exe"));
        std::fs::write(&fresh, "pas un programme").unwrap();
        std::fs::write(&target, "ancien").unwrap();
        assert!(install_tool(Tool::YtDlp, &fresh, &target).await.is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"ancien");
    }

    #[tokio::test]
    async fn only_signed_newer_app_is_offered_and_installed() {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let key = hex(pair.public_key().as_ref());
        let sha = format!("{:x}", Sha256::digest(b"nouveau"));
        let good = AppRelease {
            version: "9.0.0".into(),
            signature: hex(pair.sign(signed_text("9.0.0", &sha).as_bytes()).as_ref()),
            sha256: sha,
            notes: String::new(),
        };
        let forged = AppRelease { version: "9.0.1".into(), ..good.clone() };
        let (a, b) = (serde_json::to_string(&good).unwrap(), serde_json::to_string(&forged).unwrap());
        let base = serve(Router::new()
            .route("/ok/nod-update.json", get(move || async move { a }))
            .route("/ok/NOD.exe", get(|| async { "nouveau" }))
            .route("/faux/nod-update.json", get(move || async move { b }))
            .route("/faux/NOD.exe", get(|| async { "pirate" }))).await;
        let client = Client::new();
        let (ok, faux) = (format!("{base}/ok"), format!("{base}/faux"));
        assert_eq!(check_app_at(&client, &ok, &key, "0.6.0").await.unwrap().unwrap().version, "9.0.0");
        assert!(check_app_at(&client, &ok, &key, "9.0.0").await.unwrap().is_none());
        assert!(check_app_at(&client, &faux, &key, "0.6.0").await.is_err());
        assert!(check_app_at(&client, &format!("{base}/rien"), &key, "0.6.0").await.unwrap().is_none());

        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("NOD.exe");
        std::fs::write(&exe, "ancien").unwrap();
        // Bonne annonce, mais fichier remplacé sur le serveur.
        assert!(install_app_at(&client, &faux, &key, "0.6.0", &good, &exe).await.is_err());
        assert!(install_app_at(&client, &ok, &key, "0.6.0", &forged, &exe).await.is_err());
        assert_eq!(std::fs::read(&exe).unwrap(), b"ancien");
        install_app_at(&client, &ok, &key, "0.6.0", &good, &exe).await.unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"nouveau");
        assert_eq!(std::fs::read(exe.with_extension("old")).unwrap(), b"ancien");
    }
}
