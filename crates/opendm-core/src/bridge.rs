use crate::models::{OpenDmConfig, StartDownloadRequest};
use crate::OpenDmEngine;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tower_http::cors::CorsLayer;
use uuid::Uuid;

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
        .route("/api/downloads/:id/pause", post(pause_download))
        .route("/api/downloads/:id/resume", post(resume_download))
        .route("/api/downloads/:id/refresh", post(refresh_download))
        .route("/api/refresh/wanted", get(refresh_wanted))
        .route("/api/downloads/:id", delete(delete_download))
        .layer(CorsLayer::permissive())
        .with_state(engine)
}

pub async fn start_bridge_server(engine: OpenDmEngine, port: u16) -> anyhow::Result<()> {
    let addr = format!("127.0.0.1:{port}");
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("OpenDM Web-Interception Bridge listening on http://{addr}");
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

async fn get_config(State(engine): State<OpenDmEngine>) -> Json<OpenDmConfig> {
    Json(engine.get_config().await)
}

async fn put_config(
    State(engine): State<OpenDmEngine>,
    Json(cfg): Json<OpenDmConfig>,
) -> Result<Json<crate::models::ToolStatus>, (StatusCode, String)> {
    engine
        .update_config(cfg)
        .await
        .map(Json)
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
) -> Result<Json<crate::models::PendingIntercept>, (StatusCode, String)> {
    engine
        .enqueue_pending_intercept(req)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn refresh_wanted(
    State(engine): State<OpenDmEngine>,
) -> Json<Vec<crate::models::DownloadTask>> {
    Json(engine.refresh_wanted().await)
}

async fn refresh_download(
    State(engine): State<OpenDmEngine>,
    Path(id): Path<Uuid>,
    Json(req): Json<crate::models::RefreshRequest>,
) -> Result<Json<crate::models::DownloadTask>, (StatusCode, String)> {
    engine
        .refresh_task(id, req)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
}

async fn take_pending(
    State(engine): State<OpenDmEngine>,
) -> Json<Option<crate::models::PendingIntercept>> {
    Json(engine.take_pending_intercept().await)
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
