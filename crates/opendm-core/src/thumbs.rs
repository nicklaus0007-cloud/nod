//! Petites images des téléchargements, gardées dans le dossier de données de NOD.

use crate::tools::{self, Tool};
use anyhow::{ensure, Result};
use std::path::{Path, PathBuf};
use uuid::Uuid;

const MAX: usize = 4 * 1024 * 1024;

pub fn path(dir: &Path, id: Uuid) -> PathBuf {
    dir.join(format!("{id}.img"))
}

fn mime(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

pub async fn fetch(client: &reqwest::Client, url: &str, target: &Path) -> Result<()> {
    ensure!(url.starts_with("http://") || url.starts_with("https://"), "adresse non valide");
    let mut answer = client.get(url).timeout(std::time::Duration::from_secs(30)).send().await?.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = answer.chunk().await? {
        bytes.extend_from_slice(&chunk);
        ensure!(bytes.len() <= MAX, "image trop lourde");
    }
    ensure!(mime(&bytes).is_some(), "format d'image non reconnu");
    if let Some(dir) = target.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    tokio::fs::write(target, bytes).await?;
    Ok(())
}

/// Tire une image d'une vidéo ou d'une photo téléchargée. Sans FFmpeg, rien ne se passe.
pub async fn extract(source: &Path, target: &Path, ffmpeg: Option<&str>) {
    let ext = source.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let video = matches!(ext.as_str(), "mp4" | "mkv" | "webm" | "mov" | "avi" | "m4v" | "ts" | "wmv" | "flv");
    if !video && !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp") {
        return;
    }
    let Some(tool) = tools::detect(Tool::Ffmpeg, ffmpeg).await else { return };
    let Some(dir) = target.parent() else { return };
    if tokio::fs::create_dir_all(dir).await.is_err() { return; }
    // Une vidéo très courte n'a pas d'image à 5 secondes : second essai au début.
    for at in if video { &["5", "0"][..] } else { &["0"][..] } {
        let mut cmd = tools::command(&tool.path);
        cmd.args(["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", "-ss", at, "-i"]).arg(source)
            .args(["-frames:v", "1", "-vf", "scale=320:-2", "-c:v", "mjpeg", "-f", "image2", "-update", "1"]).arg(target)
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null()).kill_on_drop(true);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(30), cmd.status()).await;
        if tokio::fs::metadata(target).await.is_ok_and(|m| m.len() > 0) { return; }
    }
}

pub async fn data_url(path: &Path) -> Option<String> {
    let bytes = tokio::fs::read(path).await.ok()?;
    let mime = mime(&bytes)?;
    Some(format!("data:{mime};base64,{}", base64(&bytes)))
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn base64_matches_known_values() {
        for (text, code) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foobar", "Zm9vYmFy")] {
            assert_eq!(super::base64(text.as_bytes()), code);
        }
    }
}
