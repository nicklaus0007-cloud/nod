mod system;

use opendm_core::models::{
    DownloadTask, OpenDmConfig, PendingBatch, PendingIntercept, ProbeResult, StartDownloadRequest, ToolStatus,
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

struct BridgeState(std::sync::Arc<Mutex<String>>);

#[tauri::command]
fn bridge_status(state: State<'_, BridgeState>) -> String {
    state.0.lock().unwrap().clone()
}

struct AppState {
    engine: OpenDmEngine,
    /// Captures du navigateur en attente d'affichage, par id de fenêtre « Info sur le fichier ».
    intercepts: Mutex<HashMap<String, PendingIntercept>>,
    /// Un téléchargement est en cours (la fenêtre principale se réduit au lieu de se cacher).
    downloads_active: std::sync::atomic::AtomicBool,
    /// Que faire quand tout est téléchargé (oublié à la fermeture de NOD).
    after_all: Mutex<system::AfterAllState>,
    /// Lancé avec Windows et jamais encore affiché.
    hidden_start: std::sync::atomic::AtomicBool,
    /// Téléchargement déjà suivi par une fenêtre, par nom de fenêtre : elle annonce sa fin.
    followed: Mutex<HashMap<String, Uuid>>,
    /// Fichiers terminés à présenter dans la fenêtre de fin.
    finished: Mutex<Vec<Uuid>>,
}

/// Quitte NOD en gardant la position des fenêtres.
fn quit(app: &tauri::AppHandle) {
    #[cfg(desktop)]
    if let Some(mem) = app.try_state::<WindowMemory>() {
        mem.flush();
    }
    app.exit(0);
}

const MAIN_TITLE: &str = "NOD — New Open Download";

/// Ouvre une adresse web dans le navigateur par défaut.
fn open_in_browser(url: &str) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("Adresse non valide : {url}"));
    }
    #[cfg(target_os = "windows")]
    let r = {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(format!("\"{url}\""))
            .spawn()
    };
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

/// yt-dlp sait-il relire la page lui-même (YouTube, sites reconnus) ? Alors un simple
/// nouvel essai suffit : il obtient un lien neuf. Sinon (flux .m3u8, fichier direct d'un
/// lecteur), il faut rouvrir la page d'origine pour que l'extension capte un nouveau lien.
fn can_retry_directly(t: &DownloadTask) -> bool {
    let u = t.url.to_lowercase();
    t.content_type == opendm_core::models::ContentType::StreamingVideo
        && !u.contains(".m3u8")
        && !u.contains(".mpd")
}

/// Page à rouvrir pour obtenir un nouveau lien.
fn origin_page(t: &DownloadTask) -> Option<String> {
    t.page_url
        .clone()
        .or_else(|| t.referrer.clone())
        .filter(|u| u.starts_with("http"))
}

/// Rafraîchit le lien d'un téléchargement : nouvel essai direct, ou page d'origine ouverte
/// dans le navigateur (l'extension enverra le nouveau lien dès que la vidéo sera relancée).
async fn refresh_link_inner(engine: &OpenDmEngine, id: Uuid) -> Result<String, String> {
    let task = engine.get_task(id).await.ok_or("Tâche introuvable")?;
    if can_retry_directly(&task) {
        engine.resume_task(id).await.map_err(|e| e.to_string())?;
        return Ok("retry".into());
    }
    let page = origin_page(&task).ok_or("Page d'origine inconnue")?;
    open_in_browser(&page)?;
    Ok("opened".into())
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
/// Elle est indépendante de la fenêtre principale : NOD peut rester masqué,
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
    .title("NOD — Informations sur le téléchargement")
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

/// Fenêtre « Téléchargement terminé » : une seule, qui présente les derniers fichiers.
/// Elle reste invisible jusqu'à ce que l'interface soit prête (`show_self`).
#[cfg(desktop)]
fn open_complete_window(app: &tauri::AppHandle) {
    if app.get_webview_window("complete").is_some() {
        return;
    }
    let built = tauri::WebviewWindowBuilder::new(app, "complete", tauri::WebviewUrl::App("index.html".into()))
        .title("NOD — Téléchargement terminé")
        .inner_size(470.0, 282.0)
        .resizable(false)
        .maximizable(false)
        .decorations(false)
        .shadow(true)
        .always_on_top(true)
        .visible(false)
        .focused(false)
        .build();
    if let Ok(win) = built {
        restore_geometry(&win, true);
        let _ = win.set_size(tauri::LogicalSize::new(470.0, 282.0));
    }
}

/// Une fenêtre visible suit-elle déjà ce téléchargement ?
#[cfg(desktop)]
fn is_followed(app: &tauri::AppHandle, id: Uuid) -> bool {
    let labels: Vec<String> = app.state::<AppState>().followed.lock().unwrap()
        .iter().filter(|(_, task)| **task == id).map(|(label, _)| label.clone()).collect();
    labels.iter().any(|label| app.get_webview_window(label).is_some_and(|w|
        w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false)))
}

#[derive(serde::Serialize)]
struct Snapshot {
    /// Tous les téléchargements, corbeille comprise (`trashed_at`).
    tasks: Vec<DownloadTask>,
    after_all: system::AfterAllState,
    bridge: String,
    /// Dernier signe d'une extension, en secondes Unix (0 : aucun depuis l'ouverture).
    browser_seen: i64,
    free_bytes: Option<u64>,
    held: bool,
}

/// État complet de la fenêtre principale, en un seul appel.
#[tauri::command]
async fn snapshot(state: State<'_, AppState>, bridge: State<'_, BridgeState>) -> Result<Snapshot, String> {
    let cfg = state.engine.get_config().await;
    let tasks = state.engine.list_all().await;
    let after_all = *state.after_all.lock().unwrap();
    let bridge = bridge.0.lock().unwrap().clone();
    Ok(Snapshot {
        tasks,
        after_all,
        bridge,
        browser_seen: state.engine.browser_seen.load(std::sync::atomic::Ordering::Relaxed),
        free_bytes: system::free_space(std::path::Path::new(&cfg.download_dir)),
        held: cfg.queue_held,
    })
}

#[tauri::command]
async fn patch_config(
    state: State<'_, AppState>,
    patch: serde_json::Map<String, serde_json::Value>,
) -> Result<OpenDmConfig, String> {
    state.engine.patch_config(patch).await.map_err(|e| e.to_string())
}

/// Met à la corbeille de NOD. `with_file` envoie aussi le fichier terminé à celle de Windows.
#[tauri::command]
async fn trash_download(state: State<'_, AppState>, id: Uuid, with_file: bool) -> Result<(), String> {
    if with_file {
        let task = state.engine.get_task(id).await.ok_or("Tâche introuvable")?;
        let path = std::path::PathBuf::from(&task.output_path);
        // Un fichier inachevé n'est pas encore à cette adresse : rien à effacer.
        if task.stage == opendm_core::models::DownloadStage::Completed && path.exists() {
            tokio::task::spawn_blocking(move || system::recycle(&path)).await.map_err(|e| e.to_string())??;
        }
    }
    state.engine.trash_task(id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn restore_download(state: State<'_, AppState>, id: Uuid) -> Result<(), String> {
    state.engine.restore_task(id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_task_queue(
    state: State<'_, AppState>,
    id: Uuid,
    window: Option<opendm_core::schedule::WeeklyWindow>,
) -> Result<(), String> {
    state.engine.set_window(id, window).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_task_priority(state: State<'_, AppState>, id: Uuid, priority: bool) -> Result<(), String> {
    state.engine.set_priority(id, priority).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_task_category(state: State<'_, AppState>, id: Uuid, key: Option<String>) -> Result<(), String> {
    state.engine.set_category(id, key).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn thumbnail(state: State<'_, AppState>, id: Uuid) -> Result<Option<String>, String> {
    Ok(state.engine.thumbnail(id).await)
}

/// La fenêtre appelante suit ce téléchargement, ou n'en suit plus.
#[tauri::command]
fn follow_task(window: tauri::WebviewWindow, state: State<'_, AppState>, id: Option<Uuid>) {
    let mut followed = state.followed.lock().unwrap();
    match id {
        Some(id) => { followed.insert(window.label().to_string(), id); }
        None => { followed.remove(window.label()); }
    }
}

#[tauri::command]
async fn finished_tasks(state: State<'_, AppState>) -> Result<Vec<DownloadTask>, String> {
    let ids = state.finished.lock().unwrap().clone();
    let tasks = state.engine.list_tasks().await;
    Ok(ids.iter().filter_map(|id| tasks.iter().find(|t| t.id == *id).cloned()).collect())
}

/// Page d'origine ou adresse d'un téléchargement, dans le navigateur.
#[tauri::command]
async fn open_source_page(state: State<'_, AppState>, id: Uuid) -> Result<(), String> {
    let task = state.engine.get_task(id).await.ok_or("Tâche introuvable")?;
    open_in_browser(&origin_page(&task).unwrap_or(task.url))
}

#[tauri::command]
fn show_self(window: tauri::WebviewWindow) {
    let _ = window.show();
}

/// Déplace une fenêtre sans barre de titre.
#[tauri::command]
fn drag_self(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_autostart() -> bool {
    system::autostart()
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<(), String> {
    system::set_autostart(enabled)
}

#[tauri::command]
fn get_after_all(state: State<'_, AppState>) -> system::AfterAllState {
    *state.after_all.lock().unwrap()
}

#[tauri::command]
fn set_after_all(state: State<'_, AppState>, action: system::AfterAll) {
    state.after_all.lock().unwrap().choose(action);
}

#[tauri::command]
async fn update_tools(state: State<'_, AppState>) -> Result<opendm_core::updates::ToolUpdate, String> {
    Ok(state.engine.update_tools().await)
}

#[tauri::command]
async fn check_app_update(
    state: State<'_, AppState>,
) -> Result<Option<opendm_core::updates::AppRelease>, String> {
    opendm_core::updates::check_app(&state.engine.client).await.map_err(|e| e.to_string())
}

/// Installe la nouvelle version, puis relance NOD.
#[tauri::command]
async fn install_app_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    release: opendm_core::updates::AppRelease,
) -> Result<(), String> {
    if state.downloads_active.load(std::sync::atomic::Ordering::Relaxed) {
        return Err("Attendez la fin des téléchargements, ou mettez-les en pause.".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    opendm_core::updates::install_app(&state.engine.client, &release).await.map_err(|e| e.to_string())?;
    std::process::Command::new(exe).arg("--after-update").spawn().map_err(|e| e.to_string())?;
    quit(&app);
    Ok(())
}

#[tauri::command]
async fn collect_playlist(
    state: State<'_, AppState>,
    url: String,
) -> Result<opendm_core::collect::Collection, String> {
    state.engine.collect_playlist(&url).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_grab(
    state: State<'_, AppState>,
    options: opendm_core::collect::GrabOptions,
) -> Result<Uuid, String> {
    Ok(state.engine.start_grab(options))
}

#[tauri::command]
fn grab_state(state: State<'_, AppState>, id: Uuid) -> Option<opendm_core::collect::GrabState> {
    state.engine.grab_state(id)
}

#[tauri::command]
fn stop_grab(state: State<'_, AppState>, id: Uuid) {
    state.engine.stop_grab(id);
}

#[tauri::command]
async fn take_batch(state: State<'_, AppState>) -> Result<Option<PendingBatch>, String> {
    Ok(state.engine.take_batch().await)
}

/// Fichier .torrent glissé dans la fenêtre : même fenêtre d'information que les autres.
#[tauri::command]
async fn import_torrent(state: State<'_, AppState>, bytes: Vec<u8>) -> Result<(), String> {
    let probe = state.engine.import_torrent(bytes).await.map_err(|e| e.to_string())?;
    open_address(&state.engine, &probe.url).await
}

/// Présente une adresse dans une fenêtre « Info sur le fichier ».
async fn open_address(engine: &OpenDmEngine, url: &str) -> Result<(), String> {
    let request = StartDownloadRequest { url: url.to_string(), ..Default::default() };
    engine.enqueue_pending_intercept(request).await.map(|_| ()).map_err(|e| e.to_string())
}

/// Adresse, lien magnet ou fichier .torrent passé à NOD.exe.
async fn open_argument(engine: &OpenDmEngine, argument: &str) -> Result<(), String> {
    let lower = argument.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("magnet:?") {
        return open_address(engine, argument).await;
    }
    if lower.ends_with(".torrent") {
        let bytes = tokio::fs::read(argument).await.map_err(|e| e.to_string())?;
        let probe = engine.import_torrent(bytes).await.map_err(|e| e.to_string())?;
        return open_address(engine, &probe.url).await;
    }
    Ok(())
}

/// Téléchargements terminés ou en échec depuis le dernier passage : une seule notification.
#[cfg(desktop)]
fn announce(app: &tauri::AppHandle, done: &[&DownloadTask], failed: &[&DownloadTask]) {
    let (title, text, target) = match (done, failed) {
        ([], []) => return,
        ([one], []) => ("Téléchargement terminé", one.filename.clone(), Some(one.output_path.clone())),
        ([], [one]) => ("Échec du téléchargement", one.filename.clone(), None),
        _ => {
            let mut text = format!("{} terminé(s)", done.len());
            if !failed.is_empty() {
                text.push_str(&format!(", {} en échec", failed.len()));
            }
            ("Téléchargements NOD", text, None)
        }
    };
    let app = app.clone();
    let result = system::notify(title, &text, move || match &target {
        // Le fichier est montré dans son dossier, jamais exécuté.
        Some(path) => {
            let _ = reveal_path(path.clone());
        }
        None => show_main(app.clone()),
    });
    if let Err(e) = result {
        eprintln!("Notification impossible : {e}");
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
        // Lancé caché : la position (et l'agrandissement, qui affiche la fenêtre) attendait ici.
        #[cfg(desktop)]
        if app.state::<AppState>().hidden_start.swap(false, std::sync::atomic::Ordering::Relaxed) {
            restore_geometry(&win, false);
        }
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
async fn refresh_link(state: State<'_, AppState>, id: String) -> Result<String, String> {
    let uuid = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    refresh_link_inner(&state.engine, uuid).await
}

#[tauri::command]
async fn take_pending_intercept(
    state: State<'_, AppState>,
) -> Result<Option<opendm_core::models::PendingIntercept>, String> {
    Ok(state.engine.take_pending_intercept().await)
}

#[tauri::command]
async fn show_monitor(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let win = match app.get_webview_window("monitor") {
            Some(win) => win,
            None => {
                let win = tauri::WebviewWindowBuilder::new(
                    &app, "monitor", tauri::WebviewUrl::App("index.html".into()))
                    .title("NOD — Mini-fenêtre")
                    .inner_size(360.0, 190.0).min_inner_size(280.0, 90.0)
                    .decorations(false).shadow(true)
                    .always_on_top(true).visible(false)
                    .build().map_err(|e| e.to_string())?;
                restore_geometry(&win, true);
                win
            }
        };
        win.show().map_err(|e| e.to_string())?;
        win.unminimize().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let hidden = args.iter().any(|a| a == "--hidden");
    let updated = args.iter().any(|a| a == "--after-update");
    let opened: Vec<String> = args
        .into_iter()
        .filter(|a| !a.starts_with("--"))
        // Un fichier est lu plus tard, depuis un autre dossier courant.
        .map(|a| std::fs::canonicalize(&a).map(|p| p.to_string_lossy().into_owned()).unwrap_or(a))
        .collect();
    let data = opendm_core::config::data_dir();
    // Après une mise à jour, l'ancienne version peut mettre quelques secondes à se fermer.
    let wait = std::time::Duration::from_secs(if updated { 20 } else { 0 });
    let Some(instance) = system::Instance::acquire(&data, &opened, wait) else { return };
    opendm_core::updates::clean_old_app();
    system::register_notifications(&data);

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
                        // Téléchargement en cours : réduite (reste dans la barre des tâches
                        // avec sa jauge de progression) ; sinon cachée dans la zone de notification.
                        let active = window
                            .app_handle()
                            .try_state::<AppState>()
                            .map(|s| s.downloads_active.load(std::sync::atomic::Ordering::Relaxed))
                            .unwrap_or(false);
                        if active {
                            let _ = window.minimize();
                        } else {
                            let _ = window.hide();
                        }
                        api.prevent_close();
                    }
                    if let Some(mem) = window.app_handle().try_state::<WindowMemory>() {
                        mem.flush();
                    }
                }
                WindowEvent::Destroyed => {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        state.followed.lock().unwrap().remove(window.label());
                        if window.label() == "complete" {
                            state.finished.lock().unwrap().clear();
                        }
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
                    .expect("NOD initialization failed")
            };

            // Mobile : dossiers fournis par le système.
            #[cfg(mobile)]
            let engine = {
                let data_dir = app.path().app_data_dir().ok();
                let dl_dir = app.path().download_dir().ok().map(|p| p.join("NOD"));
                runtime
                    .block_on(OpenDmEngine::new_with_dirs(data_dir, dl_dir))
                    .expect("NOD initialization failed")
            };

            let bridge_engine = engine.clone();
            let status = std::sync::Arc::new(Mutex::new("Connexion au navigateur…".to_string()));
            app.manage(BridgeState(status.clone()));
            runtime.spawn(async move {
                let port = bridge_engine.get_config().await.bridge_port;
                loop {
                    let result = bridge::serve_with_ready(bridge_engine.clone(), port, || {
                        *status.lock().unwrap() = if port == 45678 {
                            format!("Navigateur prêt · port {port}")
                        } else {
                            format!("Port {port} actif · extension sur 45678")
                        };
                    }).await;
                    let occupied = result.as_ref().err()
                        .and_then(|e| e.downcast_ref::<std::io::Error>())
                        .is_some_and(|e| e.kind() == std::io::ErrorKind::AddrInUse);
                    *status.lock().unwrap() = if occupied {
                        format!("Port {port} occupé. Quittez les autres NOD. Nouvel essai automatique.")
                    } else {
                        format!("Port {port} indisponible. Nouvel essai automatique.")
                    };
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                }
            });

            let watch_engine = engine.clone();
            app.manage(AppState {
                engine,
                intercepts: Mutex::new(HashMap::new()),
                downloads_active: Default::default(),
                after_all: Default::default(),
                hidden_start: hidden.into(),
                followed: Default::default(),
                finished: Default::default(),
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
                    // Lancé avec Windows : NOD attend dans la zone de notification.
                    if !hidden {
                        restore_geometry(&main, false);
                        let _ = main.show();
                    }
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
                        // Une liste se choisit dans la fenêtre principale.
                        if watch_engine.has_new_batch() {
                            show_main(handle.clone());
                        }
                    }
                });

                // Second lancement de NOD : la fenêtre ouverte passe devant et reçoit ses liens.
                let handle = app.handle().clone();
                let engine_args = app.state::<AppState>().engine.clone();
                runtime.spawn(async move {
                    let inbox = instance.inbox();
                    let _instance = instance; // verrou gardé jusqu'à la fermeture
                    let mut pending = opened;
                    loop {
                        for argument in pending.drain(..) {
                            let engine = engine_args.clone();
                            let app = handle.clone();
                            tokio::spawn(async move {
                                if let Err(e) = open_argument(&engine, &argument).await {
                                    let _ = system::notify("Ouverture impossible", &e, move || show_main(app.clone()));
                                }
                            });
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                        if let Some(received) = system::take_request(&inbox) {
                            if received.is_empty() {
                                show_main(handle.clone());
                            }
                            pending = received;
                        }
                    }
                });

                // yt-dlp et FFmpeg : vérifiés après le démarrage, puis deux fois par jour.
                let engine_tools = app.state::<AppState>().engine.clone();
                runtime.spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(45)).await;
                    loop {
                        if engine_tools.get_config().await.auto_update_tools {
                            engine_tools.update_tools().await;
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(12 * 3600)).await;
                    }
                });

                // Toutes les secondes : jauge de la barre des tâches, % dans le titre,
                // et rafraîchissement automatique des liens expirés.
                let handle = app.handle().clone();
                let engine_watch = app.state::<AppState>().engine.clone();
                runtime.spawn(async move {
                    use opendm_core::models::DownloadStage as St;
                    use tauri::window::{ProgressBarState, ProgressBarStatus};
                    // Échecs déjà présents au lancement : on ne rouvre pas leurs pages.
                    // Clé (id, date de l'échec) : chaque nouvel échec est traité une fois,
                    // au plus 3 fois par téléchargement (pas de boucle sans fin).
                    let mut handled: std::collections::HashSet<(Uuid, String)> = engine_watch
                        .list_tasks()
                        .await
                        .into_iter()
                        .filter(|t| t.stage == St::Failed)
                        .map(|t| (t.id, t.updated_at.to_rfc3339()))
                        .collect();
                    let mut attempts: HashMap<Uuid, u8> = HashMap::new();
                    let mut last: Option<(Option<u64>, bool)> = None;
                    // Fins déjà connues au lancement : elles ne sont pas annoncées.
                    let ended = |t: &DownloadTask| matches!(t.stage, St::Completed | St::Failed);
                    let mut known: HashMap<Uuid, bool> = engine_watch
                        .list_all().await.iter().map(|t| (t.id, ended(t))).collect();
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                        let mut tasks = engine_watch.list_all().await;
                        let before = std::mem::take(&mut known);
                        known = tasks.iter().map(|t| (t.id, ended(t))).collect();
                        tasks.retain(|t| t.trashed_at.is_none());
                        let cfg = engine_watch.get_config().await;

                        // Un lien expiré est d'abord réessayé tout seul : pas d'alerte.
                        let (mut done, failed): (Vec<&DownloadTask>, Vec<&DownloadTask>) = tasks.iter()
                            .filter(|t| ended(t) && !before.get(&t.id).copied().unwrap_or(false))
                            .filter(|t| t.stage == St::Completed || !t.needs_refresh)
                            .partition(|t| t.stage == St::Completed);
                        if cfg.show_complete {
                            // Les fichiers d'une liste n'ouvrent pas chacun leur fenêtre.
                            let shown: Vec<Uuid> = done.iter()
                                .filter(|t| t.group.is_none()).map(|t| t.id).collect();
                            done.retain(|t| t.group.is_some());
                            let fresh: Vec<Uuid> = shown.into_iter().filter(|id| !is_followed(&handle, *id)).collect();
                            if !fresh.is_empty() {
                                handle.state::<AppState>().finished.lock().unwrap().extend(fresh);
                                open_complete_window(&handle);
                            }
                        }
                        if cfg.notify {
                            announce(&handle, &done, &failed);
                        }

                        let running: Vec<&DownloadTask> = tasks
                            .iter()
                            .filter(|t| {
                                matches!(
                                    t.stage,
                                    St::Initializing
                                        | St::DetectingContent
                                        | St::DownloadingFile
                                        | St::ProcessingStream
                                        | St::AssemblingAndMuxing
                                        | St::PostProcessing
                                        | St::Queued
                                )
                            })
                            .collect();
                        // File suspendue : les fichiers en attente ne comptent pas comme un travail en cours.
                        let waiting = !running.is_empty();
                        let active = if cfg.queue_held { running.iter().any(|t| t.stage != St::Queued) } else { waiting };
                        if let Some(s) = handle.try_state::<AppState>() {
                            s.downloads_active
                                .store(active, std::sync::atomic::Ordering::Relaxed);
                            // Un téléchargement planifié compte comme restant à faire.
                            let pending = waiting || tasks.iter().any(|t| t.stage == St::Scheduled);
                            let (act, starting) = {
                                let mut after = s.after_all.lock().unwrap();
                                let act = after.tick(pending);
                                (act, after.remaining == Some(system::COUNTDOWN))
                            };
                            if starting {
                                show_main(handle.clone());
                            }
                            let failed = match act {
                                Some(system::AfterAll::Sleep) => system::sleep_pc().err(),
                                Some(system::AfterAll::Shutdown) => system::shutdown_pc().err(),
                                Some(system::AfterAll::Quit) => {
                                    quit(&handle);
                                    None
                                }
                                _ => None,
                            };
                            if let Some(e) = failed {
                                let app = handle.clone();
                                let _ = system::notify("Action impossible", &e, move || show_main(app.clone()));
                            }
                        }
                        if active {
                            system::keep_awake();
                        }
                        let (done, total) = running
                            .iter()
                            .filter_map(|t| t.total_bytes.filter(|&b| b > 0).map(|b| (t.downloaded_bytes.min(b), b)))
                            .fold((0u64, 0u64), |(d, s), (a, b)| (d + a, s + b));
                        let pct = (total > 0).then(|| done * 100 / total);
                        let state = (pct, active);
                        if last != Some(state) {
                            if let Some(main) = handle.get_webview_window("main") {
                                let bar = if !active {
                                    ProgressBarState { status: Some(ProgressBarStatus::None), progress: None }
                                } else if let Some(p) = pct {
                                    ProgressBarState { status: Some(ProgressBarStatus::Normal), progress: Some(p) }
                                } else {
                                    ProgressBarState { status: Some(ProgressBarStatus::Indeterminate), progress: None }
                                };
                                let bar_updated = main.set_progress_bar(bar).is_ok();
                                let title = match (active, pct) {
                                    (true, Some(p)) => format!("{p} % – {MAIN_TITLE}"),
                                    (true, None) => format!("Téléchargement… – {MAIN_TITLE}"),
                                    _ => MAIN_TITLE.to_string(),
                                };
                                if main.set_title(&title).is_ok() && bar_updated {
                                    last = Some(state);
                                } else {
                                    last = None;
                                }
                            }
                        }

                        // Lien expiré : nouvel essai direct, sinon page d'origine rouverte une fois.
                        for t in tasks.iter().filter(|t| t.stage == St::Failed && t.needs_refresh) {
                            if !handled.insert((t.id, t.updated_at.to_rfc3339())) {
                                continue;
                            }
                            let n = attempts.entry(t.id).or_insert(0);
                            if *n >= 3 {
                                continue;
                            }
                            *n += 1;
                            let _ = refresh_link_inner(&engine_watch, t.id).await;
                        }
                    }
                });
            }
            #[cfg(mobile)]
            let _ = (watch_engine, instance, opened, hidden);

            #[cfg(desktop)]
            {
                let show_i = MenuItem::with_id(app, "show", "Ouvrir NOD", true, None::<&str>)?;
                let hide_i = MenuItem::with_id(app, "hide", "Masquer", true, None::<&str>)?;
                let quit_i = MenuItem::with_id(app, "quit", "Quitter", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_i, &hide_i, &quit_i])?;

                let mut tray = TrayIconBuilder::new()
                    .menu(&menu)
                    .tooltip("NOD — New Open Download")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => show_main(app.clone()),
                        "hide" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.hide();
                            }
                        }
                        "quit" => quit(app),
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
            bridge_status,
            show_monitor,
            snapshot,
            patch_config,
            trash_download,
            restore_download,
            set_task_queue,
            set_task_priority,
            set_task_category,
            thumbnail,
            follow_task,
            finished_tasks,
            open_source_page,
            show_self,
            drag_self,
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
            show_main,
            refresh_link,
            get_autostart,
            set_autostart,
            get_after_all,
            set_after_all,
            update_tools,
            check_app_update,
            install_app_update,
            collect_playlist,
            start_grab,
            grab_state,
            stop_grab,
            take_batch,
            import_torrent
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
