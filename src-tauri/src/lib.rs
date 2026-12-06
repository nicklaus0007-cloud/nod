use opendm_core::models::{
    DownloadTask, OpenDmConfig, PendingIntercept, ProbeResult, StartDownloadRequest, ToolStatus,
};
use std::collections::HashMap;
use std::sync::Mutex;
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
    /// Captures du navigateur en attente d'affichage, par id de fenêtre « Info sur le fichier ».
    intercepts: Mutex<HashMap<String, PendingIntercept>>,
}

const FILEINFO_PREFIX: &str = "fileinfo-";

/// Taille et position mémorisées d'une fenêtre (taille en unités logiques, position en pixels écran).
#[derive(Clone, Copy, Debug, Default, serde::Serialize, serde::Deserialize)]
struct Geom {
    width: f64,
    height: f64,
    x: Option<i32>,
    y: Option<i32>,
    #[serde(default)]
    maximized: bool,
}

/// Géométrie des fenêtres, conservée d'une ouverture à l'autre (window-state.json).
#[derive(Default)]
struct WindowMemory {
    path: Option<std::path::PathBuf>,
    map: Mutex<HashMap<String, Geom>>,
    dirty: std::sync::atomic::AtomicBool,
}

impl WindowMemory {
    fn load(path: Option<std::path::PathBuf>) -> Self {
        let map = path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self {
            path,
            map: Mutex::new(map),
            dirty: Default::default(),
        }
    }

    fn get(&self, key: &str) -> Option<Geom> {
        self.map.lock().unwrap().get(key).copied()
    }

    fn update(&self, key: &str, f: impl FnOnce(&mut Geom)) {
        let mut map = self.map.lock().unwrap();
        f(map.entry(key.to_string()).or_default());
        self.dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    fn flush(&self) {
        if !self.dirty.swap(false, std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let Some(path) = &self.path else { return };
        let json = serde_json::to_string_pretty(&*self.map.lock().unwrap()).unwrap_or_default();
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(path, json);
    }
}

/// Toutes les fenêtres « Info sur le fichier » partagent la même taille mémorisée.
fn geom_key(label: &str) -> &str {
    if label.starts_with(FILEINFO_PREFIX) {
        "fileinfo"
    } else {
        label
    }
}

/// Le point (x, y) est-il visible sur un des écrans actuels ?
#[cfg(desktop)]
fn on_screen(app: &tauri::AppHandle, x: i32, y: i32) -> bool {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .any(|m| {
            let p = m.position();
            let s = m.size();
            x >= p.x - 50
                && y >= p.y - 10
                && x < p.x + s.width as i32 - 100
                && y < p.y + s.height as i32 - 60
        })
}

/// Applique la taille / position mémorisée à une fenêtre (sans l'afficher).
#[cfg(desktop)]
fn restore_geometry(win: &tauri::WebviewWindow, center_if_unknown: bool) {
    let app = win.app_handle();
    let geom = app
        .try_state::<WindowMemory>()
        .and_then(|m| m.get(geom_key(win.label())));
    let Some(g) = geom else {
        if center_if_unknown {
            let _ = win.center();
        }
        return;
    };
    if g.width >= 200.0 && g.height >= 150.0 {
        let _ = win.set_size(tauri::LogicalSize::new(g.width, g.height));
    }
    match (g.x, g.y) {
        (Some(x), Some(y)) if on_screen(app, x, y) => {
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
        _ => {
            let _ = win.center();
        }
    }
    if g.maximized {
        let _ = win.maximize();
    }
}

/// Mémorise la taille / position quand l'utilisateur redimensionne ou déplace une fenêtre.
#[cfg(desktop)]
fn remember_geometry(window: &tauri::Window, event: &WindowEvent) {
    let Some(mem) = window.app_handle().try_state::<WindowMemory>() else {
        return;
    };
    let key = geom_key(window.label());
    // Fenêtre réduite dans la barre des tâches : rien à mémoriser.
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    match event {
        WindowEvent::Resized(size) => {
            if size.width < 50 || size.height < 50 {
                return;
            }
            let scale = window.scale_factor().unwrap_or(1.0);
            mem.update(key, |g| {
                g.maximized = maximized;
                if !maximized {
                    g.width = size.width as f64 / scale;
                    g.height = size.height as f64 / scale;
                }
            });
        }
        WindowEvent::Moved(pos) => {
            if maximized || pos.x <= -30000 || pos.y <= -30000 {
                return;
            }
            mem.update(key, |g| {
                g.x = Some(pos.x);
                g.y = Some(pos.y);
            });
        }
        _ => {}
    }
}

/// Ouvre une fenêtre « Info sur le fichier téléchargé » au premier plan (façon IDM).
///
/// Elle est indépendante de la fenêtre principale : OpenDM peut rester masqué,
/// réduit ou en arrière-plan, seule cette fenêtre passe devant les autres.
#[cfg(desktop)]
fn open_fileinfo_window(app: &tauri::AppHandle, intercept: PendingIntercept) {
    let id = intercept.id.to_string();
    let label = format!("{FILEINFO_PREFIX}{id}");
    if let Some(state) = app.try_state::<AppState>() {
        state.intercepts.lock().unwrap().insert(id, intercept);
    }
    let built = tauri::WebviewWindowBuilder::new(
        app,
        &label,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("Info sur le fichier téléchargé")
    .inner_size(620.0, 340.0)
    .min_inner_size(420.0, 250.0)
    .resizable(true)
    .maximizable(true)
    .minimizable(true)
    .always_on_top(true)
    .skip_taskbar(false)
    .visible(false)
    .focused(false)
    .build();
    if let Ok(win) = built {
        restore_geometry(&win, true);
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn get_intercept(state: State<'_, AppState>, id: String) -> Option<PendingIntercept> {
    state.intercepts.lock().unwrap().get(&id).cloned()
}

#[tauri::command]
fn forget_intercept(state: State<'_, AppState>, id: String) {
    state.intercepts.lock().unwrap().remove(&id);
}

/// Sélecteur de dossier natif.
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle, start: Option<String>) -> Option<String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut dialog = app
            .dialog()
            .file()
            .set_title("Choisir le dossier de téléchargement");
        if let Some(dir) = start.filter(|d| std::path::Path::new(d).is_dir()) {
            dialog = dialog.set_directory(dir);
        }
        dialog.pick_folder(move |picked| {
            let _ = tx.send(picked);
        });
        rx.await
            .ok()
            .flatten()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, start);
        None
    }
}

/// Ouvre le fichier téléchargé avec l'application par défaut.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("Introuvable : {path}"));
    }
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("explorer").arg(p).spawn();
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(p).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(p).spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

/// Ouvre le dossier et sélectionne le fichier.
#[tauri::command]
fn reveal_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    #[cfg(target_os = "windows")]
    let r = {
        use std::os::windows::process::CommandExt;
        // L'Explorateur lit sa ligne de commande lui-même : « /select,"chemin" » doit être
        // passé tel quel. Via .arg(), Rust entoure tout l'argument de guillemets et
        // l'Explorateur, qui ne le comprend plus, ouvre « Documents ».
        if p.is_file() {
            std::process::Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", p.display()))
                .spawn()
        } else {
            let dir = if p.is_dir() {
                p
            } else {
                p.parent().unwrap_or(p)
            };
            std::process::Command::new("explorer")
                .raw_arg(format!("\"{}\"", dir.display()))
                .spawn()
        }
    };
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg("-R").arg(p).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open")
        .arg(p.parent().unwrap_or(p))
        .spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

/// Redimensionne la fenêtre appelante (passage Info → Progression → Terminé).
#[tauri::command]
fn resize_self(window: tauri::WebviewWindow, width: f64, height: f64) {
    let _ = window.set_size(tauri::LogicalSize::new(width, height));
}

#[tauri::command]
fn close_self(window: tauri::WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn show_main(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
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
        builder = builder.plugin(tauri_plugin_dialog::init());
    }

    #[cfg(desktop)]
    {
        builder = builder.on_window_event(|window, event| {
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    // Seule la fenêtre principale se cache dans la zone de notification ;
                    // les fenêtres « Info sur le fichier » se ferment vraiment.
                    if window.label() == "main" {
                        let _ = window.hide();
                        api.prevent_close();
                    }
                    if let Some(mem) = window.app_handle().try_state::<WindowMemory>() {
                        mem.flush();
                    }
                }
                WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                    remember_geometry(window, event);
                }
                _ => {}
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

            let watch_engine = engine.clone();
            app.manage(AppState {
                engine,
                intercepts: Mutex::new(HashMap::new()),
            });

            // Taille / position des fenêtres mémorisées d'une ouverture à l'autre.
            #[cfg(desktop)]
            {
                let path = app
                    .path()
                    .app_config_dir()
                    .ok()
                    .map(|d| d.join("window-state.json"));
                app.manage(WindowMemory::load(path));
                if let Some(main) = app.get_webview_window("main") {
                    restore_geometry(&main, false);
                    let _ = main.show();
                }
                let handle = app.handle().clone();
                runtime.spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                        if let Some(mem) = handle.try_state::<WindowMemory>() {
                            mem.flush();
                        }
                    }
                });
            }

            // Chaque capture envoyée par l'extension ouvre sa fenêtre « Info sur le fichier ».
            #[cfg(desktop)]
            {
                let handle = app.handle().clone();
                runtime.spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        while let Some(intercept) = watch_engine.take_pending_intercept().await {
                            open_fileinfo_window(&handle, intercept);
                        }
                    }
                });
            }
            #[cfg(mobile)]
            let _ = watch_engine;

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
                            if let Some(mem) = app.try_state::<WindowMemory>() {
                                mem.flush();
                            }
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
            take_pending_intercept,
            get_intercept,
            forget_intercept,
            pick_folder,
            open_path,
            reveal_path,
            resize_self,
            close_self,
            show_main
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
