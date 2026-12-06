use crate::models::SegmentProgress;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use reqwest::header::{COOKIE, RANGE, REFERER, USER_AGENT};
use reqwest::Client;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use tokio::fs::{File, OpenOptions};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;
use tokio::time::{Duration, Instant};

#[derive(Debug, Clone, Default)]
pub struct RequestHeaders {
    pub referrer: Option<String>,
    pub user_agent: Option<String>,
    pub cookies: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SegmentSpec {
    pub index: u8,
    pub start: u64,
    pub end: u64,
    pub part_path: PathBuf,
}

const STATUS_CONNECTING: u8 = 0;
const STATUS_RECEIVING: u8 = 1;
const STATUS_DONE: u8 = 2;

fn status_label(code: u8) -> String {
    match code {
        STATUS_CONNECTING => "Envoi GET...".to_string(),
        STATUS_RECEIVING => "Réception des données...".to_string(),
        STATUS_DONE => "Terminé".to_string(),
        _ => "En attente".to_string(),
    }
}

/// Computes byte ranges for `segments` concurrent connections.
pub fn plan_segments(total_bytes: u64, segments: u8, temp_prefix: &Path) -> Vec<SegmentSpec> {
    let count = segments.max(1) as u64;
    let effective = count.min(total_bytes.max(1)) as u8;
    let chunk_size = total_bytes / (effective as u64);
    let mut specs = Vec::with_capacity(effective as usize);

    for i in 0..effective {
        let start = (i as u64) * chunk_size;
        let end = if i == effective - 1 {
            total_bytes - 1
        } else {
            ((i as u64) + 1) * chunk_size - 1
        };
        let part_path = PathBuf::from(format!("{}.part{i}", temp_prefix.to_string_lossy()));
        specs.push(SegmentSpec {
            index: i,
            start,
            end,
            part_path,
        });
    }
    specs
}

/// Stage 4a: Téléchargement Fichiers
/// Downloads a file using multiple HTTP Range segments (when supported) or a single stream.
/// Reports global progress + per-segment connection progress.
#[allow(clippy::too_many_arguments)]
pub async fn download_standard_file<F>(
    client: &Client,
    url: &str,
    temp_prefix: &Path,
    total_bytes: Option<u64>,
    supports_ranges: bool,
    segments: u8,
    bandwidth_limit_kbps: Option<u64>,
    headers: RequestHeaders,
    cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<Vec<PathBuf>>
where
    F: FnMut(u64, Option<u64>, u64, Vec<SegmentProgress>) + Send + 'static,
{
    let use_multi =
        supports_ranges && total_bytes.map(|b| b > 1024 * 64).unwrap_or(false) && segments > 1;

    if !use_multi {
        let part_path = PathBuf::from(format!("{}.part0", temp_prefix.to_string_lossy()));
        download_single_stream(
            client,
            url,
            &part_path,
            total_bytes,
            bandwidth_limit_kbps,
            headers,
            cancel_rx,
            move |dl, tot, spd| {
                let seg = vec![SegmentProgress {
                    index: 1,
                    start: 0,
                    end: tot.unwrap_or(dl).saturating_sub(1),
                    downloaded: dl,
                    status: if tot.map(|t| dl >= t).unwrap_or(false) {
                        "Terminé".to_string()
                    } else {
                        "Réception des données...".to_string()
                    },
                }];
                on_progress(dl, tot, spd, seg);
            },
        )
        .await?;
        return Ok(vec![part_path]);
    }

    let total = total_bytes.unwrap();
    let specs = plan_segments(total, segments, temp_prefix);
    let active_segments = specs.len().max(1) as u64;
    let per_seg_limit_bps = bandwidth_limit_kbps
        .filter(|&k| k > 0)
        .map(|k| ((k * 1024) / active_segments).max(1024));
    let part_paths: Vec<PathBuf> = specs.iter().map(|s| s.part_path.clone()).collect();
    let downloaded_counter = Arc::new(AtomicU64::new(0));

    let seg_counters: Vec<Arc<AtomicU64>> = specs
        .iter()
        .map(|_| Arc::new(AtomicU64::new(0)))
        .collect();
    let seg_statuses: Vec<Arc<AtomicU8>> = specs
        .iter()
        .map(|_| Arc::new(AtomicU8::new(STATUS_CONNECTING)))
        .collect();

    // Pre-account for existing partial bytes (for resume)
    for (idx, spec) in specs.iter().enumerate() {
        if let Ok(meta) = tokio::fs::metadata(&spec.part_path).await {
            let expected_max = spec.end - spec.start + 1;
            let existing = meta.len().min(expected_max);
            downloaded_counter.fetch_add(existing, Ordering::Relaxed);
            seg_counters[idx].store(existing, Ordering::Relaxed);
            if existing >= expected_max {
                seg_statuses[idx].store(STATUS_DONE, Ordering::Relaxed);
            }
        }
    }

    let mut handles = Vec::with_capacity(specs.len());
    for (idx, spec) in specs.iter().cloned().enumerate() {
        let client = client.clone();
        let url = url.to_string();
        let counter = Arc::clone(&downloaded_counter);
        let seg_counter = Arc::clone(&seg_counters[idx]);
        let seg_status = Arc::clone(&seg_statuses[idx]);
        let hdrs = headers.clone();
        let mut rx = cancel_rx.clone();

        handles.push(tokio::spawn(async move {
            download_segment(
                &client,
                &url,
                &spec,
                counter,
                seg_counter,
                seg_status,
                per_seg_limit_bps,
                hdrs,
                &mut rx,
            )
            .await
        }));
    }

    // Progress reporter loop
    let reporter_counter = Arc::clone(&downloaded_counter);
    let reporter_specs = specs.clone();
    let reporter_seg_counters = seg_counters.clone();
    let reporter_seg_statuses = seg_statuses.clone();
    let mut reporter_rx = cancel_rx.clone();
    let reporter = tokio::spawn(async move {
        let mut last_bytes = reporter_counter.load(Ordering::Relaxed);
        let mut last_tick = Instant::now();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(250)) => {
                    let current = reporter_counter.load(Ordering::Relaxed);
                    let elapsed = last_tick.elapsed().as_secs_f64().max(0.001);
                    let delta = current.saturating_sub(last_bytes);
                    let speed = ((delta as f64) / elapsed) as u64;

                    let seg_snapshot: Vec<SegmentProgress> = reporter_specs
                        .iter()
                        .enumerate()
                        .map(|(i, s)| SegmentProgress {
                            index: s.index + 1,
                            start: s.start,
                            end: s.end,
                            downloaded: reporter_seg_counters[i].load(Ordering::Relaxed),
                            status: status_label(reporter_seg_statuses[i].load(Ordering::Relaxed)),
                        })
                        .collect();

                    on_progress(current, Some(total), speed, seg_snapshot);
                    last_bytes = current;
                    last_tick = Instant::now();
                }
                _ = reporter_rx.changed() => {
                    if *reporter_rx.borrow() {
                        break;
                    }
                }
            }
        }
    });

    let mut first_err: Option<anyhow::Error> = None;
    for h in handles {
        match h.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(anyhow!("Segment task panicked: {e}"));
                }
            }
        }
    }
    reporter.abort();

    if let Some(e) = first_err {
        return Err(e);
    }

    Ok(part_paths)
}

fn apply_headers(
    mut req: reqwest::RequestBuilder,
    headers: &RequestHeaders,
) -> reqwest::RequestBuilder {
    if let Some(ref r) = headers.referrer {
        req = req.header(REFERER, r);
    }
    if let Some(ref ua) = headers.user_agent {
        req = req.header(USER_AGENT, ua);
    }
    if let Some(ref c) = headers.cookies {
        req = req.header(COOKIE, c);
    }
    req
}

#[allow(clippy::too_many_arguments)]
async fn download_segment(
    client: &Client,
    url: &str,
    spec: &SegmentSpec,
    counter: Arc<AtomicU64>,
    seg_counter: Arc<AtomicU64>,
    seg_status: Arc<AtomicU8>,
    limit_bps: Option<u64>,
    headers: RequestHeaders,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let existing = tokio::fs::metadata(&spec.part_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    let segment_len = spec.end - spec.start + 1;
    if existing >= segment_len {
        seg_status.store(STATUS_DONE, Ordering::Relaxed);
        return Ok(());
    }

    seg_status.store(STATUS_CONNECTING, Ordering::Relaxed);
    let range_start = spec.start + existing;
    let range_header = format!("bytes={range_start}-{}", spec.end);

    let resp = apply_headers(client.get(url).header(RANGE, range_header), &headers)
        .send()
        .await?;

    if !resp.status().is_success() {
        return Err(anyhow!(
            "Segment {} HTTP error: {}",
            spec.index,
            resp.status()
        ));
    }

    seg_status.store(STATUS_RECEIVING, Ordering::Relaxed);
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&spec.part_path)
        .await?;

    let mut stream = resp.bytes_stream();
    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    file.flush().await?;
                    return Err(anyhow!("Téléchargement mis en pause ou annulé"));
                }
            }
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        file.write_all(&bytes).await?;
                        let len = bytes.len() as u64;
                        counter.fetch_add(len, Ordering::Relaxed);
                        seg_counter.fetch_add(len, Ordering::Relaxed);
                        if let Some(bps) = limit_bps {
                            let delay = Duration::from_secs_f64((len as f64) / (bps as f64));
                            tokio::time::sleep(delay).await;
                        }
                    }
                    Some(Err(e)) => return Err(anyhow!("Erreur réseau segment {}: {e}", spec.index)),
                    None => break,
                }
            }
        }
    }

    file.flush().await?;
    seg_status.store(STATUS_DONE, Ordering::Relaxed);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn download_single_stream<F>(
    client: &Client,
    url: &str,
    part_path: &Path,
    total_bytes: Option<u64>,
    bandwidth_limit_kbps: Option<u64>,
    headers: RequestHeaders,
    mut cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(u64, Option<u64>, u64) + Send,
{
    let limit_bps = bandwidth_limit_kbps.filter(|&k| k > 0).map(|k| k * 1024);

    let resp = apply_headers(client.get(url), &headers).send().await?;
    if !resp.status().is_success() {
        return Err(http_status_error(resp.status()));
    }

    let total = total_bytes.or_else(|| resp.content_length());
    let mut file = File::create(part_path).await?;
    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut last_bytes: u64 = 0;
    let mut last_tick = Instant::now();

    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    file.flush().await?;
                    return Err(anyhow!("Téléchargement mis en pause ou annulé"));
                }
            }
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        file.write_all(&bytes).await?;
                        downloaded += bytes.len() as u64;
                        if let Some(bps) = limit_bps {
                            let delay = Duration::from_secs_f64((bytes.len() as f64) / (bps as f64));
                            tokio::time::sleep(delay).await;
                        }
                        let elapsed = last_tick.elapsed().as_secs_f64();
                        if elapsed >= 0.25 {
                            let speed = (((downloaded - last_bytes) as f64) / elapsed) as u64;
                            on_progress(downloaded, total, speed);
                            last_bytes = downloaded;
                            last_tick = Instant::now();
                        }
                    }
                    Some(Err(e)) => return Err(anyhow!("Erreur réseau: {e}")),
                    None => break,
                }
            }
        }
    }

    file.flush().await?;
    on_progress(downloaded, total, 0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_plan_segments_exact_coverage() {
        let specs = plan_segments(1000, 4, Path::new("/tmp/test_dl"));
        assert_eq!(specs.len(), 4);
        assert_eq!(specs[0].start, 0);
        assert_eq!(specs[0].end, 249);
        assert_eq!(specs[3].start, 750);
        assert_eq!(specs[3].end, 999);
    }
}

/// Message d'erreur lisible pour un refus du serveur.
fn http_status_error(status: reqwest::StatusCode) -> anyhow::Error {
    match status.as_u16() {
        403 => anyhow!(
            "Le serveur refuse le téléchargement (HTTP 403). Cette adresse est sans doute une page              de lecteur ou un lien expiré : lancez la lecture puis choisissez le flux du lecteur              dans la barre OpenDM."
        ),
        404 | 410 => anyhow!("Fichier introuvable sur le serveur (HTTP {}).", status.as_u16()),
        _ => anyhow!("HTTP error: {status}"),
    }
}
