use sha2::{Digest, Sha256};
use anyhow::{anyhow, Result};
use std::path::{Path, PathBuf};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufWriter};

/// Stage 5: Assemblage et Muxing
/// Concatenates `.part` files sequentially into `output_path`.
pub async fn assemble_parts(part_paths: &[PathBuf], output_path: &Path) -> Result<String> {
    if let Some(parent) = output_path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }

    let mut hash = Sha256::new();
    let file = File::options().create_new(true).write(true).open(output_path).await?;
    let mut writer = BufWriter::with_capacity(1024 * 256, file);
    let mut buf = vec![0u8; 1024 * 128];

    for part in part_paths {
        let mut reader = File::open(part)
            .await
            .map_err(|e| anyhow!("Impossible d'ouvrir le segment {}: {e}", part.display()))?;
        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
            writer.write_all(&buf[..n]).await?;
        }
    }

    writer.flush().await?;
    writer.get_ref().sync_all().await?;
    Ok(format!("{:x}", hash.finalize()))
}

/// Stage beside the destination so publication never crosses a volume boundary.
/// A single stream on the same filesystem needs no second copy.
pub async fn stage_parts(parts: &[PathBuf], stage: &Path, verified: Option<String>) -> Result<String> {
    if let Some(parent) = stage.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    if let [only] = parts {
        let linked = tokio::fs::hard_link(only, stage).await.is_ok();
        if only.extension().is_some_and(|ext| ext == "ranges") {
            if linked {
                if let Some(hash) = verified { return Ok(hash); }
            }
            if !linked { assemble_parts(parts, stage).await?; }
            return crate::range_file::verify(stage, only).await;
        }
        if linked { return crate::postprocess::compute_sha256(stage).await; }
    }
    assemble_parts(parts, stage).await
}

/// Remuxes or merges separate video and audio streams into a final container using FFmpeg.
pub async fn mux_streams(
    ffmpeg_path: Option<&str>,
    video_path: &Path,
    audio_path: &Path,
    output_path: &Path,
) -> Result<()> {
    let ffmpeg_bin = crate::tools::resolve(crate::tools::Tool::Ffmpeg, ffmpeg_path).await;
    let ffmpeg = ffmpeg_bin.display();
    let status = crate::tools::command(&ffmpeg_bin)
        .args([
            "-y",
            "-i",
            &video_path.to_string_lossy(),
            "-i",
            &audio_path.to_string_lossy(),
            "-c",
            "copy",
            &output_path.to_string_lossy(),
        ])
        .status()
        .await
        .map_err(|e| anyhow!("Impossible de lancer FFmpeg ({ffmpeg}): {e}"))?;

    if !status.success() {
        return Err(anyhow!("FFmpeg muxing a échoué avec le code {status}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn staged_publication_never_replaces_a_competing_file() {
        let dir = tempdir().unwrap();
        let part = dir.path().join("one.part");
        let stage = dir.path().join("one.partial");
        let dest = dir.path().join("one.bin");
        tokio::fs::write(&part, b"ready").await.unwrap();
        stage_parts(&[part.clone()], &stage, None).await.unwrap();
        assert!(!dest.exists());
        tokio::fs::write(&dest, b"mine").await.unwrap();
        let temp = tempfile::TempPath::try_from_path(stage).unwrap();
        assert!(temp.persist_noclobber(&dest).is_err());
        assert_eq!(tokio::fs::read(dest).await.unwrap(), b"mine");
        assert_eq!(tokio::fs::read(part).await.unwrap(), b"ready");
    }

    #[tokio::test]
    async fn test_assemble_parts() {
        let dir = tempdir().unwrap();
        let p0 = dir.path().join("f.part0");
        let p1 = dir.path().join("f.part1");
        let out = dir.path().join("final.bin");

        tokio::fs::write(&p0, b"Hello ").await.unwrap();
        tokio::fs::write(&p1, b"OpenDM!").await.unwrap();

        let sha = assemble_parts(&[p0, p1], &out).await.unwrap();
        assert_eq!(sha, crate::postprocess::compute_sha256(&out).await.unwrap());
        assert!(assemble_parts(&[], &out).await.is_err());
        let content = tokio::fs::read(&out).await.unwrap();
        assert_eq!(content, b"Hello OpenDM!");
    }
}
