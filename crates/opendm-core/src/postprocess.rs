use anyhow::{anyhow, Result};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;

/// Stage 6: Post-traitement -> Fichier Final
/// Removes temporary `.part` files and verifies the final output file is valid and non-empty.
pub async fn finalize_download(part_paths: &[PathBuf], final_path: &Path) -> Result<u64> {
    let meta = tokio::fs::metadata(final_path)
        .await
        .map_err(|e| anyhow!("Fichier final introuvable ({}): {e}", final_path.display()))?;

    if meta.len() == 0 {
        return Err(anyhow!("Le fichier final est vide: {}", final_path.display()));
    }

    for part in part_paths {
        let _ = tokio::fs::remove_file(part).await;
    }
    Ok(meta.len())
}

/// Computes the lowercase hex SHA-256 digest of a file for integrity verification.
pub async fn compute_sha256(path: &Path) -> Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 128];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

/// Ensures we do not silently overwrite an existing file by appending ` (1)`, ` (2)`, etc.
pub fn unique_output_path(dir: &Path, filename: &str) -> PathBuf {
    available_output_path(dir, filename, |_| false)
}

pub fn available_output_path(dir: &Path, filename: &str, reserved: impl Fn(&Path) -> bool) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() && !reserved(&candidate) {
        return candidate;
    }

    let path = Path::new(filename);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = path.extension().and_then(|s| s.to_str());

    for idx in 1..1000 {
        let numbered = match ext {
            Some(e) => format!("{stem} ({idx}).{e}"),
            None => format!("{stem} ({idx})"),
        };
        let next = dir.join(numbered);
        if !next.exists() && !reserved(&next) {
            return next;
        }
    }
    dir.join(format!("{}-{filename}", uuid::Uuid::new_v4()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn queued_names_and_existing_files_are_reserved() {
        let dir = tempdir().unwrap();
        let original = dir.path().join("film.mkv");
        std::fs::write(&original, b"existing").unwrap();
        let queued = dir.path().join("film (1).mkv");
        let next = available_output_path(dir.path(), "film.mkv", |p| p == queued.as_path());
        assert_eq!(next, dir.path().join("film (2).mkv"));
    }

    #[tokio::test]
    async fn test_compute_sha256() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("sample.txt");
        tokio::fs::write(&file_path, b"abc").await.unwrap();
        let hash = compute_sha256(&file_path).await.unwrap();
        assert_eq!(
            hash,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
