use opendm_core::models::{
    DownloadTask, OpenDmConfig, ProbeResult, StartDownloadRequest, ToolStatus,
};
use opendm_core::{bridge, OpenDmEngine};
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem};
#[cfg(desktop)]
use tauri::tray::TrayIconBuilder;
#[cfg(desktop)]
use tauri::WindowEvent;
use tauri::{Manager, State};
use uuid::Uuid;

struct AppState {
    engine: OpenDmEngine,
}

#[tauri::command]
async fn get_tool_status(state: State<'_, AppState>) -> Result<ToolStatus, String> {
    Ok(state.engine.get_tool_status().await)
}

#[tauri::command]
async fn get_config(state: State<'_, AppState>) -> Result<OpenDmConfig, String> {
    Ok(state.engine.get_config().await)
}

#[tauri::command]
async fn update_config(
    state: State<'_, AppState>,
    config: OpenDmConfig,
) -> Result<ToolStatus, String> {
    state
        .engine
        .update_config(config)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn probe_url(state: State<'_, AppState>, url: String) -> Result<ProbeResult, String> {
    state.engine.probe(&url).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_downloads(state: State<'_, AppState>) -> Result<Vec<DownloadTask>, String> {
    Ok(state.engine.list_tasks().await)
}

#[tauri::command]
async fn start_download(
    state: State<'_, AppState>,
    request: StartDownloadRequest,
) -> Result<DownloadTask, String> {
    state
        .engine
        .start_download(request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pause_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let uuid = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    state.engine.pause_task(uuid).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn resume_download(state: State<'_, AppState>, id: String) -> Result<DownloadTask, String> {
    let uuid = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    state
        .engine
        .resume_task(uuid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remove_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let uuid = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    state
        .engine
        .remove_task(uuid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn take_pending_intercept(
    state: State<'_, AppState>,
) -> Result<Option<opendm_core::models::PendingIntercept>, String> {
    Ok(state.engine.take_pending_intercept().await)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Runtime vivant pendant toute la durée de l'appli (pont HTTP, tâches de fond).
    let runtime: &'static tokio::runtime::Runtime = Box::leak(Box::new(
        tokio::runtime::Runtime::new().expect("Tokio runtime failed"),
    ));

    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        builder = builder.on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        });
    }

    builder
        .setup(move |app| {
            // Desktop : config, dossier de téléchargement et historique habituels.
            #[cfg(desktop)]
            let engine = {
                let _ = &app;
                runtime
                    .block_on(OpenDmEngine::new())
                    .expect("OpenDM initialization failed")
            };

            // Mobile : dossiers fournis par le système.
            #[cfg(mobile)]
            let engine = {
                let data_dir = app.path().app_data_dir().ok();
                let dl_dir = app.path().download_dir().ok().map(|p| p.join("OpenDM"));
                runtime
                    .block_on(OpenDmEngine::new_with_dirs(data_dir, dl_dir))
                    .expect("OpenDM initialization failed")
            };

            let bridge_engine = engine.clone();
            runtime.spawn(async move {
                let port = bridge_engine.get_config().await.bridge_port;
                let _ = bridge::start_bridge_server(bridge_engine, port).await;
            });

            app.manage(AppState { engine });

            #[cfg(desktop)]
            {
                let show_i = MenuItem::with_id(app, "show", "Ouvrir OpenDM", true, None::<&str>)?;
                let hide_i = MenuItem::with_id(app, "hide", "Masquer", true, None::<&str>)?;
                let quit_i = MenuItem::with_id(app, "quit", "Quitter", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_i, &hide_i, &quit_i])?;

                let mut tray = TrayIconBuilder::new()
                    .menu(&menu)
                    .tooltip("OpenDM — Gestionnaire de téléchargements")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "hide" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.hide();
                            }
                        }
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    });

                if let Some(icon) = app.default_window_icon() {
                    tray = tray.icon(icon.clone());
                }
                let _ = tray.build(app)?;
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_tool_status,
            get_config,
            update_config,
            probe_url,
            list_downloads,
            start_download,
            pause_download,
            resume_download,
            remove_download,
            take_pending_intercept
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
