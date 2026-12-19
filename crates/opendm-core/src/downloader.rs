use crate::models::SegmentProgress;
use crate::range_file::RangeFile;
use sha2::{Digest, Sha256};
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use reqwest::header::{COOKIE, RANGE, REFERER, USER_AGENT};
use reqwest::Client;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use tokio::fs::File;
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio::sync::{watch, Mutex, Semaphore};
use tokio::time::{Duration, Instant};

// Only add connections after a full wave of successful transfers. After
// throttling, observe two clean waves before probing one extra slot again.
struct Window {
    limit: u8,
    active: u8,
    successes: u16,
    recovering: bool,
    retry_at: Instant,
}

impl Window {
    fn new(limit: u8, blocks: u8) -> Self {
        Self { limit, active: if blocks > limit { limit.min(8) } else { limit },
               successes: 0, recovering: false, retry_at: Instant::now() }
    }

    fn busy(&mut self, delay: Duration) -> bool {
        self.retry_at = self.retry_at.max(Instant::now() + delay);
        self.successes = 0;
        self.recovering = true;
        if self.active <= 1 { return false; }
        self.active -= 1;
        true
    }

    fn success(&mut self) -> usize {
        if self.active == self.limit || Instant::now() < self.retry_at { return 0; }
        self.successes += 1;
        let threshold = u16::from(self.active) * if self.recovering { 2 } else { 1 };
        if self.successes < threshold { return 0; }
        self.successes = 0;
        let increase = if self.recovering { 1 } else { self.active }.min(self.limit - self.active);
        self.active += increase;
        increase as usize
    }
}

/// One fair pacing clock shared by the direct HTTP downloads of an engine.
pub struct HttpBudget {
    kbps: AtomicU64,
    reserved: AtomicU64,
    next: Mutex<Instant>,
}

pub(crate) struct VideoShare<'a> {
    budget: &'a HttpBudget,
    pub bytes_per_second: u64,
}

impl Drop for VideoShare<'_> {
    fn drop(&mut self) {
        self.budget.reserved.fetch_sub(self.bytes_per_second, Ordering::SeqCst);
    }
}

impl HttpBudget {
    // yt-dlp takes a fixed byte rate at launch. HTTP shares the remainder.
    pub(crate) fn video_share(&self, slots: usize) -> VideoShare<'_> {
        let total = self.kbps.load(Ordering::SeqCst).saturating_mul(1024);
        let bytes_per_second = total / slots.clamp(1,16) as u64;
        self.reserved.fetch_add(bytes_per_second, Ordering::SeqCst);
        VideoShare { budget: self, bytes_per_second }
    }

    fn available(&self) -> u64 {
        let total = self.kbps.load(Ordering::SeqCst).saturating_mul(1024);
        if total == 0 { return 0; }
        total.saturating_sub(self.reserved.load(Ordering::SeqCst)).max(1)
    }

    pub fn new(limit: Option<u64>) -> Self {
        Self { reserved: AtomicU64::new(0), kbps: AtomicU64::new(limit.unwrap_or(0)), next: Mutex::new(Instant::now()) }
    }

    pub fn set(&self, limit: Option<u64>) {
        self.kbps.store(limit.unwrap_or(0), Ordering::Relaxed);
    }

    async fn pace(&self, mut bytes: u64, cancel: &mut watch::Receiver<bool>) -> Result<()> {
        while bytes > 0 && self.kbps.load(Ordering::Relaxed) != 0 {
            tokio::select! {
                _ = cancel.changed() => return Err(anyhow!("Téléchargement interrompu")),
                amount = async {
                    let mut next = self.next.lock().await;
                    let rate = self.available();
                    if rate == 0 { return bytes; }
                    let n = bytes.min((rate / 10).max(1));
                    *next = (*next).max(Instant::now()) + Duration::from_secs_f64(n as f64 / rate as f64);
                    // Coalesce short waits to avoid one timer tick per network chunk.
                    if next.saturating_duration_since(Instant::now()) >= Duration::from_millis(10) {
                        tokio::time::sleep_until(*next).await;
                    }
                    n
                } => bytes -= amount,
            }
        }
        Ok(())
    }
}

// More ranges than workers: fast connections take the next range as soon as they finish.
fn layout(total: u64, requested: u8) -> (u8, u8) {
    let workers = requested.clamp(1, 32).min((total / (256 * 1024)).clamp(1, 32) as u8);
    let blocks = ((total / (1024 * 1024)).min(128) as u8).clamp(workers, workers * 4);
    (workers, if total >= 32 << 20 && total < 256 << 20 { blocks.min(workers * 2) } else { blocks })
}

// Preserve the checkpoint geometry of older downloads, including 0.2.x
// imports without a .map. The identity still binds URL, validator and layout.
fn resume_layout(total: u64, requested: u8, prefix: &Path) -> (u8, u8) {
    let (workers, blocks) = layout(total, requested);
    if (32 << 20..256 << 20).contains(&total) && prefix.with_extension("validator").exists() {
        let old = ((total >> 20).min(128) as u8).clamp(workers, workers * 4);
        if std::fs::metadata(prefix.with_extension("map")).map_or(true, |m| m.len() == u64::from(old) * 40) {
            return (workers, old);
        }
    }
    (workers, blocks)
}

#[derive(Debug, Clone, Default)]
pub struct RequestHeaders {
    pub validator: Option<String>,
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

pub(crate) async fn remove_if_present(path: &Path) -> Result<()> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Only count data with a stored representation identity. The next probe
/// must still confirm that identity before any bytes are actually reused.
pub(crate) async fn restore_progress(task: &mut crate::models::DownloadTask, prefix: &Path) {
    task.downloaded_bytes = 0;
    task.segment_progress.clear();
    let Some(total) = task.total_bytes else { return };
    let (workers, blocks) = resume_layout(total, task.segments, prefix);
    if !task.supports_ranges || workers < 2 { return; }
    let Ok(identity) = tokio::fs::read_to_string(prefix.with_extension("validator")).await else { return };
    if identity.len() != 64 || !identity.bytes().all(|b| b.is_ascii_hexdigit()) { return; }
    let specs = plan_segments(total, blocks, prefix);
    let shared = RangeFile::new(prefix);
    let counts = shared.counts(total, &specs).await.ok();
    for spec in specs {
        let len = spec.end - spec.start + 1;
        let downloaded = if let Some(ref counts) = counts {
            counts[spec.index as usize]
        } else {
            tokio::fs::metadata(&spec.part_path).await
                .map(|m| m.len()).ok().filter(|n| *n <= len).unwrap_or(0)
        };
        task.downloaded_bytes += downloaded;
        task.segment_progress.push(SegmentProgress {
            index: spec.index + 1, start: spec.start, end: spec.end, downloaded,
            status: if downloaded == len { status_label(STATUS_DONE) } else { "En pause".into() },
        });
    }
}

/// Computes byte ranges for `segments` concurrent connections.
pub fn plan_segments(total_bytes: u64, segments: u8, temp_prefix: &Path) -> Vec<SegmentSpec> {
    if total_bytes == 0 {
        return Vec::new();
    }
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
        let part_path = PathBuf::from(format!("{}.{total_bytes}.{effective}.part{i}", temp_prefix.to_string_lossy()));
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
    budget: Arc<HttpBudget>,
    headers: RequestHeaders,
    cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<(Vec<PathBuf>, Option<String>)>
where
    F: FnMut(u64, Option<u64>, u64, Vec<SegmentProgress>) + Send + 'static,
{
    let (workers, blocks) = resume_layout(total_bytes.unwrap_or(0), segments, temp_prefix);
    let use_multi =
        supports_ranges && total_bytes.map(|b| b > 1024 * 64).unwrap_or(false) && workers > 1;

    let part_path = PathBuf::from(format!("{}.part0", temp_prefix.to_string_lossy()));
    let single = |mut on_progress: F| {
        let part_path = part_path.clone();
        let headers = headers.clone();
        let budget = budget.clone();
        let cancel_rx = cancel_rx.clone();
        async move {
            download_single_stream(
                client,
                url,
                &part_path,
                total_bytes,
                budget,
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
            Ok::<_, anyhow::Error>((vec![part_path], None))
        }
    };
    if !use_multi {
        return single(on_progress).await;
    }

    let total = total_bytes.unwrap();
    // Do not splice partial bytes from a previous representation into a new one.
    let specs = plan_segments(total, blocks, temp_prefix);
    let stamp = temp_prefix.with_extension("validator");
    let identity = headers.validator.as_ref().map(|value| {
        format!("{:x}", Sha256::digest(format!("{url}\n{value}\n{total}\n{blocks}")))
    });
    let shared = RangeFile::new(temp_prefix);
    shared.prepare(&stamp, identity.as_deref(), total, &specs).await?;
    let window = Window::new(workers, blocks);
    let slots = Arc::new(Semaphore::new(window.active as usize));
    let target = Arc::new(Mutex::new(window));
    let fallback = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let downloaded_counter = Arc::new(AtomicU64::new(0));

    let seg_counters: Vec<Arc<AtomicU64>> = specs
        .iter()
        .map(|_| Arc::new(AtomicU64::new(0)))
        .collect();
    let seg_statuses: Vec<Arc<AtomicU8>> = specs
        .iter()
        .map(|_| Arc::new(AtomicU8::new(STATUS_CONNECTING)))
        .collect();

    // The logical file length includes holes and is never used as progress.
    for (idx, count) in shared.counts(total, &specs).await?.into_iter().enumerate() {
        downloaded_counter.fetch_add(count, Ordering::Relaxed);
        seg_counters[idx].store(count, Ordering::Relaxed);
    }

    let mut handles = Vec::with_capacity(specs.len());
    let (ready, rx_ready) = std::sync::mpsc::channel();
    let data = shared.data.clone();
    let verifier = tokio::task::spawn_blocking(move || crate::range_file::verify_live(&data, blocks, rx_ready));
    let jobs = Arc::new(specs.iter().cloned().zip(seg_counters.iter().cloned())
        .zip(seg_statuses.iter().cloned()).collect::<Vec<_>>());
    let next = Arc::new(AtomicU8::new(0));
    for _ in 0..blocks {
        let jobs = jobs.clone();
        let next = next.clone();
        let ready = ready.clone();
        let client = client.clone();
        let url = url.to_string();
        let counter = Arc::clone(&downloaded_counter);
        let hdrs = headers.clone();
        let mut rx = cancel_rx.clone();

        let shared = shared.clone();
        let slots = slots.clone();
        let target = target.clone();
        let fallback = fallback.clone();
        let budget = budget.clone();
        handles.push(tokio::spawn(async move {
            // Assign in file order after admission, independent of Tokio scheduling.
            let mut job = None;
            for attempt in 0..=3u32 {
                if *rx.borrow() { return Err(anyhow!("Téléchargement interrompu")); }
                let permit = tokio::select! {
                    _ = rx.changed() => return Err(anyhow!("Téléchargement interrompu")),
                    p = slots.clone().acquire_owned() => p?,
                };
                if fallback.load(Ordering::Relaxed) {
                    return Ok(SegmentResult::RangeIgnored);
                }
                loop {
                    let until = target.lock().await.retry_at;
                    if Instant::now() >= until { break; }
                    tokio::select! {
                        _ = rx.changed() => return Err(anyhow!("Téléchargement interrompu")),
                        _ = tokio::time::sleep_until(until) => {}
                    }
                }
                let idx = *job.get_or_insert_with(|| next.fetch_add(1, Ordering::Relaxed) as usize);
                let ((spec, seg_counter), seg_status) = &jobs[idx];
                let before = seg_counter.load(Ordering::Relaxed);
                let result = download_segment(
                    &client, &url, spec, &shared, total, counter.clone(), seg_counter.clone(),
                    seg_status.clone(), &budget, hdrs.clone(), &mut rx,
                ).await;
                let mut delay = Duration::from_millis(350 << attempt);
                match result {
                    Ok(SegmentResult::Done) => {
                        if seg_counter.load(Ordering::Relaxed) > before {
                            let extra = target.lock().await.success();
                            if extra != 0 { slots.add_permits(extra); }
                        }
                        let _ = ready.send(spec.index);
                        return Ok(SegmentResult::Done);
                    }
                    Ok(SegmentResult::RangeIgnored) => {
                        fallback.store(true, Ordering::Relaxed);
                        return Ok(SegmentResult::RangeIgnored);
                    }
                    Ok(SegmentResult::Busy(status, wait)) => {
                        if attempt == 3 || wait > 30 { return Err(http_status_error(status)); }
                        delay = delay.max(Duration::from_secs(wait));
                        // Retire one slot on pressure. Never retire the last worker.
                        if target.lock().await.busy(delay) {
                            permit.forget();
                        } else { drop(permit); }
                    }
                    Err(e) if attempt < 3 && e.downcast_ref::<reqwest::Error>().is_some_and(
                        |e| e.is_timeout() || e.is_connect() || e.is_body() || e.is_decode()
                    ) => {
                        drop(permit);
                        if hdrs.validator.is_none() && seg_counter.load(Ordering::Relaxed) != 0 {
                            shared.save(spec.index, 0, &crate::range_file::new_hash()).await?;
                            counter.fetch_sub(seg_counter.swap(0, Ordering::Relaxed), Ordering::Relaxed);
                        }
                    }
                    other => return other,
                }
                seg_status.store(STATUS_CONNECTING, Ordering::Relaxed);
                tokio::select! {
                    _ = rx.changed() => return Err(anyhow!("Téléchargement interrompu")),
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            unreachable!()
        }));
    }

    drop(ready);
    // Progress reporter loop
    let reporter_counter = Arc::clone(&downloaded_counter);
    let reporter_specs = specs.clone();
    let reporter_seg_counters = seg_counters.clone();
    let reporter_seg_statuses = seg_statuses.clone();
    let mut last_bytes = reporter_counter.load(Ordering::Relaxed);
    let mut last_tick = Instant::now();
    let joined = futures_util::future::join_all(handles);
    tokio::pin!(joined);
    let results = loop {
        tokio::select! {
            results = &mut joined => break results,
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
        }
    };

    // Join even on cancel/fallback so no verifier holds files across a restart.
    let sync = async {
        if results.iter().all(|r| matches!(r, Ok(Ok(SegmentResult::Done)))) {
            shared.writer(0).await?.sync_all().await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    let (verified, synced) = tokio::join!(verifier, sync);
    synced?;
    let mut retry_single = false;
    for result in results {
        if matches!(result??, SegmentResult::RangeIgnored) {
            retry_single = true;
        }
    }
    if retry_single {
        if *cancel_rx.borrow() {
            return Err(anyhow!("Téléchargement mis en pause ou annulé"));
        }
        remove_if_present(&stamp).await?;
        shared.clear().await?;
        return single(on_progress).await;
    }

    Ok((vec![shared.data], Some(verified??)))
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

enum SegmentResult {
    Done,
    RangeIgnored,
    Busy(reqwest::StatusCode, u64),
}

#[allow(clippy::too_many_arguments)]
async fn download_segment(
    client: &Client,
    url: &str,
    spec: &SegmentSpec,
    shared: &RangeFile,
    total: u64,
    counter: Arc<AtomicU64>,
    seg_counter: Arc<AtomicU64>,
    seg_status: Arc<AtomicU8>,
    budget: &HttpBudget,
    headers: RequestHeaders,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<SegmentResult> {
    let segment_len = spec.end - spec.start + 1;
    let mut existing = seg_counter.load(Ordering::Relaxed);
    let mut hash = match shared.resume_hash(spec, existing).await? {
        Some(hash) => hash,
        None => {
            // A torn checkpoint or damaged data invalidates just this block.
            shared.save(spec.index, 0, &crate::range_file::new_hash()).await?;
            counter.fetch_sub(seg_counter.swap(0, Ordering::Relaxed), Ordering::Relaxed);
            existing = 0;
            crate::range_file::new_hash()
        }
    };
    if existing == segment_len {
        seg_status.store(STATUS_DONE, Ordering::Relaxed);
        return Ok(SegmentResult::Done);
    }

    seg_status.store(STATUS_CONNECTING, Ordering::Relaxed);
    let range_start = spec.start + existing;
    let range_header = format!("bytes={range_start}-{}", spec.end);

    let mut request = client.get(url).header(RANGE, range_header);
    if let Some(value) = &headers.validator {
        request = request.header(reqwest::header::IF_RANGE, value);
    }
    let resp = tokio::select! {
        _ = cancel_rx.changed() => return Err(anyhow!("Téléchargement interrompu")),
        result = apply_headers(request, &headers).send() => result.map_err(reqwest::Error::without_url)?,
    };

    if matches!(resp.status().as_u16(), 408 | 429 | 500 | 502 | 503 | 504) {
        let wait = resp.headers().get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(0);
        return Ok(SegmentResult::Busy(resp.status(), wait));
    }
    if !resp.status().is_success() {
        return Err(http_status_error(resp.status()));
    }

    if resp.status() == reqwest::StatusCode::OK {
        return Ok(SegmentResult::RangeIgnored);
    }
    // Some servers ignore If-Range yet still return 206 for a different version.
    if let Some(expected) = &headers.validator {
        let field = if expected.starts_with('"') { reqwest::header::ETAG }
            else { reqwest::header::LAST_MODIFIED };
        if resp.headers().get(field).is_some_and(|v| v.as_bytes() != expected.as_bytes()) {
            return Ok(SegmentResult::RangeIgnored);
        }
    }
    let range = resp.headers().get(reqwest::header::CONTENT_RANGE)
        .and_then(|h| h.to_str().ok()).unwrap_or("");
    let expected = format!("bytes {range_start}-{}/{total}", spec.end);
    if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT || !range.eq_ignore_ascii_case(&expected) {
        return Err(anyhow!("Plage HTTP incorrecte pour le segment {}", spec.index));
    }
    let mut remaining = segment_len - existing;
    seg_status.store(STATUS_RECEIVING, Ordering::Relaxed);
    let file = shared.writer(range_start).await?;
    let mut checkpoint = if existing == 0 { 512 * 1024 } else { existing + 4 * 1024 * 1024 };
    let capacity = if segment_len >= 2 << 20 { 1024 * 1024 } else { 256 * 1024 };
    let mut file = BufWriter::with_capacity(capacity, file);

    let mut stream = resp.bytes_stream();
    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    file.flush().await?;
                    shared.save(spec.index, segment_len - remaining, &hash).await?;
                    return Err(anyhow!("Téléchargement mis en pause ou annulé"));
                }
            }
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        let len = bytes.len() as u64;
                        remaining = remaining.checked_sub(len)
                            .ok_or_else(|| anyhow!("Segment {} trop long", spec.index))?;
                        file.write_all(&bytes).await?;
                        hash.update(&bytes);
                        let received = segment_len - remaining;
                        if remaining != 0 && headers.validator.is_some() && received >= checkpoint {
                            file.flush().await?;
                            shared.save(spec.index, received, &hash).await?;
                            checkpoint = received + 4 * 1024 * 1024;
                        }
                        counter.fetch_add(len, Ordering::Relaxed);
                        seg_counter.fetch_add(len, Ordering::Relaxed);
                        if let Err(e) = budget.pace(len, cancel_rx).await {
                            file.flush().await?;
                            shared.save(spec.index, received, &hash).await?;
                            return Err(e);
                        }
                    }
                    Some(Err(e)) => {
                        file.flush().await?;
                        shared.save(spec.index, segment_len - remaining, &hash).await?;
                        return Err(e.without_url().into());
                    },
                    None => break,
                }
            }
        }
    }

    file.flush().await?;
    shared.save(spec.index, segment_len - remaining, &hash).await?;
    if remaining != 0 {
        return Err(anyhow!("Segment {} incomplet : {remaining} octets manquants", spec.index));
    }
    seg_status.store(STATUS_DONE, Ordering::Relaxed);
    Ok(SegmentResult::Done)
}

#[allow(clippy::too_many_arguments)]
async fn download_single_stream<F>(
    client: &Client,
    url: &str,
    part_path: &Path,
    total_bytes: Option<u64>,
    budget: Arc<HttpBudget>,
    headers: RequestHeaders,
    mut cancel_rx: watch::Receiver<bool>,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(u64, Option<u64>, u64) + Send,
{


    let resp = tokio::select! {
        _ = cancel_rx.changed() => return Err(anyhow!("Téléchargement interrompu")),
        result = apply_headers(client.get(url), &headers).send() => result.map_err(reqwest::Error::without_url)?,
    };
    if !resp.status().is_success() {
        return Err(http_status_error(resp.status()));
    }

    if resp.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(anyhow!("Réponse partielle inattendue pour le fichier entier"));
    }
    let total = total_bytes.or_else(|| resp.content_length());
    // A previous process may have published a hard link to this inode.
    remove_if_present(part_path).await?;
    let file = File::options().create_new(true).write(true).open(part_path).await?;
    let mut file = BufWriter::with_capacity(256 * 1024, file);
    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut last_bytes: u64 = 0;
    let mut last_tick = Instant::now();

    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    file.flush().await?;
                    return Err(anyhow!("Téléchargement mis en pause ou annulé"));
                }
            }
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        file.write_all(&bytes).await?;
                        downloaded += bytes.len() as u64;
                        budget.pace(bytes.len() as u64, &mut cancel_rx).await?;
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
    file.get_ref().sync_all().await?;
    if total.is_some_and(|expected| expected != downloaded) {
        return Err(anyhow!("Taille reçue incorrecte : {downloaded} octets"));
    }
    on_progress(downloaded, total, 0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ignores_ranges_without_duplicating_file() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let app = axum::Router::new().route("/file", axum::routing::get(|| async {
            vec![42u8; 2097152]
        }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let (_tx, rx) = watch::channel(false);
        let (paths, _) = download_standard_file(
            &Client::new(), &url, &dir.path().join("test"), Some(2097152),
            true, 8, Arc::new(HttpBudget::new(None)), RequestHeaders::default(), rx, |_, _, _, _| {},
        ).await.unwrap();
        server.abort();
        assert_eq!(paths.len(), 1);
        assert_eq!(tokio::fs::read(&paths[0]).await.unwrap(), vec![42u8; 2097152]);
    }

    #[test]
    fn video_reservations_release_even_on_early_exit() {
        let budget = HttpBudget::new(Some(300));
        let one = budget.video_share(3);
        assert_eq!(one.bytes_per_second, 102400);
        assert_eq!(budget.available(), 204800);
        {
            let _two = budget.video_share(3);
            assert_eq!(budget.available(), 102400);
        }
        drop(one);
        assert_eq!(budget.available(), 307200);
        budget.set(None);
        assert_eq!(budget.video_share(2).bytes_per_second, 0);
    }

    #[test]
    fn connection_window_probes_and_recovers_without_exceeding_limit() {
        let mut w = Window::new(12, 48);
        assert_eq!(w.active, 8);
        assert_eq!((0..8).map(|_| w.success()).sum::<usize>(), 4);
        assert_eq!(w.active, 12);
        assert!(w.busy(Duration::ZERO));
        assert_eq!((0..21).map(|_| w.success()).sum::<usize>(), 0);
        assert_eq!(w.success(), 1);
        assert_eq!(w.active, 12);
        for _ in 0..20 { w.busy(Duration::from_secs(2)); }
        assert_eq!(w.active, 1);
        assert_eq!(w.success(), 0);
    }

    #[test]
    fn adaptive_layout_bounds_workers_and_ranges() {
        assert_eq!(layout(65536, 32), (1, 1));
        assert_eq!(layout(8 << 20, 8), (8, 8));
        assert_eq!(layout(64 << 20, 8), (8, 16));
        let dir = tempfile::tempdir().unwrap();
        let prefix = dir.path().join("old");
        std::fs::write(prefix.with_extension("validator"), b"stamp").unwrap();
        assert_eq!(resume_layout(64 << 20, 8, &prefix), (8, 32));
        std::fs::write(prefix.with_extension("map"), [0; 16 * 40]).unwrap();
        assert_eq!(resume_layout(64 << 20, 8, &prefix), (8, 16));
        assert_eq!(layout(1 << 30, 255), (32, 128));
    }

    #[tokio::test]
    async fn concurrent_tasks_share_one_budget() {
        let budget = HttpBudget::new(Some(64));
        let (_tx, mut a) = watch::channel(false);
        let mut b = a.clone();
        let start = Instant::now();
        let (one, two) = tokio::join!(budget.pace(16384, &mut a), budget.pace(16384, &mut b));
        one.unwrap();
        two.unwrap();
        assert!(start.elapsed() >= Duration::from_millis(490));
        budget.set(None);
        budget.pace(1024, &mut a).await.unwrap();
    }

    #[test]
    fn empty_and_changed_layout() {
        let prefix = Path::new("test");
        assert!(plan_segments(0, 8, prefix).is_empty());
        let first = &plan_segments(100, 4, prefix)[0].part_path;
        assert_ne!(first, &plan_segments(101, 4, prefix)[0].part_path);
        assert_ne!(first, &plan_segments(100, 8, prefix)[0].part_path);
    }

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
            "Le serveur refuse le téléchargement (HTTP 403). Cette adresse est sans doute une page              de lecteur ou un lien expiré : lancez la lecture puis choisissez le flux du lecteur              dans la barre NOD."
        ),
        404 | 410 => anyhow!("Fichier introuvable sur le serveur (HTTP {}).", status.as_u16()),
        _ => anyhow!("HTTP error: {status}"),
    }
}
