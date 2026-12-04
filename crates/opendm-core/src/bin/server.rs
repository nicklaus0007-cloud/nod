use opendm_core::{bridge, OpenDmEngine};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt::init();
    let engine = OpenDmEngine::new().await?;
    let port = engine.get_config().await.bridge_port;
    bridge::start_bridge_server(engine, port).await?;
    Ok(())
}
