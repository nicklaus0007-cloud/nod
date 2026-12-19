use crate::models::{OpenDmConfig, StartDownloadRequest};
use crate::OpenDmEngine;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use axum::{extract::Request, middleware::{self, Next}, response::Response};
use axum::http::{header, HeaderMap, Method};
use tower_http::cors::{AllowOrigin, CorsLayer};

use uuid::Uuid;

// The desktop uses Tauri commands. Full HTTP control is opt-in for local automation.
fn controller(headers: &HeaderMap) -> bool {
    if headers.contains_key(header::ORIGIN) { return false; }
    let Ok(key) = std::env::var("NOD_CONTROL_TOKEN") else { return false; };
    key.len() >= 32 && headers.get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok()).and_then(|s| s.strip_prefix("Bearer ")) == Some(key.as_str())
}

fn extension_origin(origin: &str) -> bool {
    origin == "chrome-extension://enlmlckoogogingogokahnidoohokhog" ||
    origin.strip_prefix("moz-extension://")
        .and_then(|id| Uuid::parse_str(id).ok()).is_some()
}

async fn local_only(State(engine): State<OpenDmEngine>, req: Request, next: Next) -> Result<Response, StatusCode> {
    let headers = req.headers();
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    if !host.strip_prefix("127.0.0.1:").is_some_and(|p| p.parse::<u16>().is_ok()) {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        if !extension_origin(origin.to_str().unwrap_or("")) {
            return Err(StatusCode::FORBIDDEN);
        }
    } else if headers.get("sec-fetch-site").is_some_and(|v| v == "cross-site")
        && headers.get("sec-fetch-mode").is_some_and(|v| v == "no-cors" || v == "navigate") {
        return Err(StatusCode::FORBIDDEN);
    }
    let path = req.uri().path();
    let browser_route = matches!(path, "/api/health" | "/api/config" | "/api/probe"
        | "/api/intercept/prompt" | "/api/batch/prompt" | "/api/refresh/wanted")
        || (path.starts_with("/api/downloads/") && path.ends_with("/refresh"));
    if !browser_route && !controller(headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    if browser_route && !controller(headers) {
        engine.browser_seen.store(chrono::Utc::now().timestamp(), std::sync::atomic::Ordering::Relaxed);
    }
    let mut response = next.run(req).await;
    response.headers_mut().insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    Ok(response)
}

#[derive(Debug, Deserialize)]
pub struct ProbeBody {
    pub url: String,
    #[serde(default)]
    pub referrer: Option<String>,
    #[serde(default)]
    pub user_agent: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
}

/// Stage 2: Interception Web (Local HTTP Bridge for Browser Extension & Web UI)
pub fn build_router(engine: OpenDmEngine) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/tools", get(get_tools))
        .route("/api/config", get(get_config).put(put_config))
        .route("/api/probe", post(probe_url))
        .route("/api/downloads", get(list_downloads).post(create_download))
        .route("/api/intercept", post(create_download))
        .route("/api/intercept/prompt", post(prompt_intercept))
        .route("/api/intercept/pending", get(take_pending))
        .route("/api/batch/prompt", post(prompt_batch))
        .route("/api/downloads/:id/pause", post(pause_download))
        .route("/api/downloads/:id/resume", post(resume_download))
        .route("/api/downloads/:id/refresh", post(refresh_download))
        .route("/api/refresh/wanted", get(refresh_wanted))
        .route("/api/downloads/:id", delete(delete_download))
        .layer(CorsLayer::new()
            .allow_origin(AllowOrigin::predicate(|origin, _| extension_origin(origin.to_str().unwrap_or(""))))
            .allow_methods([Method::GET, Method::POST, Method::PUT])
            .allow_headers([header::CONTENT_TYPE]))
        .layer(middleware::from_fn_with_state(engine.clone(), local_only))
        .with_state(engine)
}

pub async fn start_bridge_server(engine: OpenDmEngine, port: u16) -> anyhow::Result<()> {
    serve_with_ready(engine, port, || {}).await
}

pub async fn serve_with_ready(engine: OpenDmEngine, port: u16, ready: impl FnOnce()) -> anyhow::Result<()> {
    let addr = format!("127.0.0.1:{port}");
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    ready();
    tracing::info!("NOD Web-Interception Bridge listening on http://{addr}");
    axum::serve(listener, build_router(engine)).await?;
    Ok(())
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn get_tools(State(engine): State<OpenDmEngine>) -> Json<crate::models::ToolStatus> {
    Json(engine.get_tool_status().await)
}

async fn get_config(State(engine): State<OpenDmEngine>, headers: HeaderMap) -> Json<serde_json::Value> {
    let cfg = engine.get_config().await;
    if controller(&headers) { return Json(serde_json::json!(cfg)); }
    Json(serde_json::json!({
        "overlay_position": cfg.overlay_position,
        "overlay_remember_position": cfg.overlay_remember_position,
        "intercept_extensions": cfg.intercept_extensions,
        "intercept_min_kb": cfg.intercept_min_kb,
    }))
}

async fn put_config(
    State(engine): State<OpenDmEngine>,
    headers: HeaderMap,
    Json(input): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let cfg: OpenDmConfig = if controller(&headers) {
        serde_json::from_value(input).map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?
    } else {
        let mut current = engine.get_config().await;
        if let Some(pos) = input.get("overlay_position").and_then(|v| v.as_str()) {
            if !matches!(pos, "top-left" | "top-right" | "bottom-left" | "bottom-right" | "custom") {
                return Err((StatusCode::BAD_REQUEST, "Position invalide".into()));
            }
            current.overlay_position = pos.to_string();
        }
        if let Some(remember) = input.get("overlay_remember_position").and_then(|v| v.as_bool()) {
            current.overlay_remember_position = remember;
        }
        current
    };
    engine
        .update_config(cfg)
        .await
        .map(|status| Json(if controller(&headers) {
            serde_json::json!(status)
        } else {
            serde_json::json!({"ok": true})
        }))
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn probe_url(
    State(engine): State<OpenDmEngine>,
    Json(body): Json<ProbeBody>,
) -> Result<Json<crate::models::ProbeResult>, (StatusCode, String)> {
    engine
        .probe_with(&body.url, body.referrer.as_deref(), body.user_agent.as_deref())
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn list_downloads(
    State(engine): State<OpenDmEngine>,
) -> Json<Vec<crate::models::DownloadTask>> {
    Json(engine.list_tasks().await)
}

async fn create_download(
    State(engine): State<OpenDmEngine>,
    Json(req): Json<StartDownloadRequest>,
) -> Result<Json<crate::models::DownloadTask>, (StatusCode, String)> {
    engine
        .start_download(req)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn prompt_intercept(
    State(engine): State<OpenDmEngine>,
    Json(req): Json<StartDownloadRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    engine
        .enqueue_pending_intercept(req)
        .await
        .map(|item| Json(serde_json::json!({ "id": item.id })))
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn prompt_batch(
    State(engine): State<OpenDmEngine>,
    Json(batch): Json<crate::models::PendingBatch>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    engine
        .push_batch(batch)
        .await
        .map(|_| Json(serde_json::json!({ "ok": true })))
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

// Only authentication fields may change without an explicit media choice.
// Keep the original query private, including episode IDs and signed tokens.
fn needs_choice(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else { return true };
    let choice = url.query_pairs().any(|(name, _)| !matches!(
        name.to_ascii_lowercase().as_str(),
        "token" | "access_token" | "expire" | "expires" | "signature" | "sig" |
        "policy" | "key-pair-id" | "hdnts" | "hdnea" | "x-amz-algorithm" |
        "x-amz-credential" | "x-amz-date" | "x-amz-expires" | "x-amz-security-token" |
        "x-amz-signature" | "x-amz-signedheaders"
    ));
    choice || url.fragment().is_some()
}

fn same_media_path(old: &str, new: &str) -> bool {
    let (Ok(a), Ok(b)) = (url::Url::parse(old), url::Url::parse(new)) else { return false };
    matches!(b.scheme(), "http" | "https") && b.username().is_empty() && b.password().is_none()
        && a.origin() == b.origin() && a.path() == b.path()
}

#[test]
fn renewal_preserves_resource_and_requires_choice_for_episode() {
    let old = "https://media.test/file.mp4?token=old";
    assert!(!needs_choice(old));
    assert!(needs_choice("https://media.test/file.mp4?episode=2&sig=old"));
    assert!(same_media_path(old, "https://media.test/file.mp4?token=new"));
    assert!(!same_media_path(old, "https://media.test/other.mp4"));
    assert!(!same_media_path(old, "https://other.test/file.mp4"));
    assert!(!same_media_path(old, "https://user@media.test/file.mp4"));
}

async fn refresh_wanted(
    State(engine): State<OpenDmEngine>,
) -> Json<Vec<serde_json::Value>> {
    Json(engine.refresh_wanted().await.into_iter().map(|t| serde_json::json!({
        "requires_choice": needs_choice(&t.url),
        "id": t.id, "url": t.url.split('?').next(), "page_url": t.page_url, "referrer": t.referrer
    })).collect())
}

async fn refresh_download(
    State(engine): State<OpenDmEngine>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(req): Json<crate::models::RefreshRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    if !controller(&headers) {
        let task = engine.refresh_wanted().await.into_iter().find(|t| t.id == id)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Lien non attendu".to_owned()))?;
        if !same_media_path(&task.url, &req.url) ||
            (!req.confirmed && (needs_choice(&task.url) || needs_choice(&req.url))) {
            return Err((StatusCode::CONFLICT, "Vérifiez la vidéo dans le menu NOD".to_owned()));
        }
    }
    engine
        .refresh_task(id, req)
        .await
        .map(|task| Json(serde_json::json!({ "id": task.id })))
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn take_pending(
    State(engine): State<OpenDmEngine>,
) -> Json<Option<crate::models::PendingIntercept>> {
    Json(engine.take_pending_intercept().await.map(|mut item| { item.cookies = None; item }))
}

async fn pause_download(
    State(engine): State<OpenDmEngine>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, (StatusCode, String)> {
    engine
        .pause_task(id)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))
}

async fn resume_download(
    State(engine): State<OpenDmEngine>,
    Path(id): Path<Uuid>,
) -> Result<Json<crate::models::DownloadTask>, (StatusCode, String)> {
    engine
        .resume_task(id)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))
}

async fn delete_download(
    State(engine): State<OpenDmEngine>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, (StatusCode, String)> {
    engine
        .remove_task(id)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))
}
