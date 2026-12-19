//! Intégration à Windows : démarrage automatique, notifications, arrêt du PC, instance unique.

use std::path::{Path, PathBuf};

pub const APP_ID: &str = "org.opendm.app";

#[cfg(windows)]
mod registry {
    use windows_sys::Win32::System::Registry::*;

    pub fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    pub fn set(key: &str, name: &str, value: &str) -> Result<(), String> {
        let (key, name, value) = (wide(key), wide(name), wide(value));
        // SAFETY: les trois chaînes sont terminées par zéro et vivent pendant l'appel.
        let code = unsafe {
            RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ,
                value.as_ptr().cast(), (value.len() * 2) as u32)
        };
        if code == 0 { Ok(()) } else { Err(std::io::Error::from_raw_os_error(code as i32).to_string()) }
    }

    pub fn get(key: &str, name: &str) -> Option<String> {
        let (key, name) = (wide(key), wide(name));
        let mut buffer = vec![0u16; 2048];
        let mut size = (buffer.len() * 2) as u32;
        // SAFETY: `size` décrit exactement le tampon fourni.
        let code = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ,
                std::ptr::null_mut(), buffer.as_mut_ptr().cast(), &mut size)
        };
        (code == 0).then(|| {
            let end = buffer.iter().position(|c| *c == 0).unwrap_or(0);
            String::from_utf16_lossy(&buffer[..end])
        })
    }

    pub fn remove(key: &str, name: &str) {
        let (key, name) = (wide(key), wide(name));
        // SAFETY: chaînes terminées par zéro ; une valeur absente est sans effet.
        unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
    }
}

#[cfg(windows)]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// Commande enregistrée pour l'ouverture de session.
fn startup_command(exe: &Path) -> String {
    format!("\"{}\" --hidden", exe.display())
}

/// NOD se lance-t-il avec Windows, depuis son emplacement actuel ?
pub fn autostart() -> bool {
    #[cfg(windows)]
    {
        let Ok(exe) = std::env::current_exe() else { return false };
        registry::get(RUN_KEY, "NOD").is_some_and(|v| v.eq_ignore_ascii_case(&startup_command(&exe)))
    }
    #[cfg(not(windows))]
    false
}

pub fn set_autostart(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        if !enabled {
            registry::remove(RUN_KEY, "NOD");
            return Ok(());
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        registry::set(RUN_KEY, "NOD", &startup_command(&exe))
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("Réservé à Windows".into())
    }
}

/// Windows n'affiche le nom et l'icône de NOD que si l'application est déclarée.
pub fn register_notifications(data: &Path) {
    #[cfg(windows)]
    {
        let icon = data.join("nod.png");
        if !icon.exists() {
            let _ = std::fs::write(&icon, include_bytes!("../icons/128x128.png"));
        }
        let key = format!(r"Software\Classes\AppUserModelId\{APP_ID}");
        let _ = registry::set(&key, "DisplayName", "NOD");
        let _ = registry::set(&key, "IconUri", &icon.to_string_lossy());
    }
    #[cfg(not(windows))]
    let _ = data;
}

/// Notification Windows ; un clic exécute `on_click`.
pub fn notify(title: &str, text: &str, on_click: impl Fn() + Send + 'static) -> Result<(), String> {
    #[cfg(windows)]
    {
        tauri_winrt_notification::Toast::new(APP_ID)
            .title(title)
            .text1(text)
            .on_activated(move |_| {
                on_click();
                Ok(())
            })
            .show()
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (title, text, on_click);
        Ok(())
    }
}

/// Place libre sur le disque d'un dossier, en octets.
pub fn free_space(dir: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let mut free = 0u64;
        // SAFETY: chaîne terminée par zéro ; les deux pointeurs nuls sont acceptés par l'API.
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
                wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut())
        };
        (ok != 0).then_some(free)
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        None
    }
}

/// Envoie un fichier ou un dossier dans la corbeille de Windows.
pub fn recycle(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::*;
        let path = std::path::absolute(path).map_err(|e| e.to_string())?;
        // La liste de chemins se termine par deux zéros.
        let from: Vec<u16> = path.as_os_str().encode_wide().chain([0, 0]).collect();
        // SAFETY: la structure est faite d'entiers et de pointeurs, pour lesquels zéro est valide.
        let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
        op.wFunc = FO_DELETE;
        op.pFrom = from.as_ptr();
        // Windows prévient si le disque n'a pas de corbeille, au lieu d'effacer sans rien dire.
        op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_WANTNUKEWARNING) as u16;
        // SAFETY: `from` vit pendant tout l'appel.
        let code = unsafe { SHFileOperationW(&mut op) };
        if code != 0 {
            return Err(format!("Suppression du fichier impossible (code {code})"));
        }
        if op.fAnyOperationsAborted != 0 {
            return Err("Suppression du fichier annulée".into());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Réservé à Windows".into())
    }
}

/// Repousse la mise en veille automatique tant que des téléchargements sont en cours.
pub fn keep_awake() {
    #[cfg(windows)]
    // SAFETY: appel sans pointeur ; sans ES_CONTINUOUS, il remet seulement le compteur à zéro.
    unsafe {
        use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_SYSTEM_REQUIRED};
        SetThreadExecutionState(ES_SYSTEM_REQUIRED);
    }
}

/// Action demandée quand tous les téléchargements sont terminés.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AfterAll {
    #[default]
    Nothing,
    Sleep,
    Shutdown,
    Quit,
}

/// Secondes laissées pour annuler.
pub const COUNTDOWN: u32 = 60;
/// Calme exigé avant le compte à rebours : un nouvel essai automatique peut encore partir.
const QUIET: u32 = 10;

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub struct AfterAllState {
    pub action: AfterAll,
    /// Secondes restantes, une fois le compte à rebours lancé.
    pub remaining: Option<u32>,
    #[serde(skip)]
    worked: bool,
    #[serde(skip)]
    quiet: u32,
}

impl AfterAllState {
    pub fn choose(&mut self, action: AfterAll) {
        *self = Self { action, ..Default::default() };
    }

    /// Appelé chaque seconde. Renvoie l'action à exécuter, une seule fois.
    pub fn tick(&mut self, pending: bool) -> Option<AfterAll> {
        if self.action == AfterAll::Nothing {
            return None;
        }
        if pending {
            self.worked = true;
            self.quiet = 0;
            self.remaining = None;
            return None;
        }
        if !self.worked {
            return None; // rien n'a encore été téléchargé depuis ce choix
        }
        self.quiet += 1;
        if self.quiet < QUIET {
            return None;
        }
        let left = self.remaining.map_or(COUNTDOWN, |n| n.saturating_sub(1));
        self.remaining = Some(left);
        if left > 0 {
            return None;
        }
        let action = self.action;
        self.choose(AfterAll::Nothing);
        Some(action)
    }
}

pub fn sleep_pc() -> Result<(), String> {
    #[cfg(windows)]
    {
        // SAFETY: appel sans pointeur.
        let done = unsafe { windows_sys::Win32::System::Power::SetSuspendState(false, false, false) };
        if done { Ok(()) } else { Err(std::io::Error::last_os_error().to_string()) }
    }
    #[cfg(not(windows))]
    Err("Réservé à Windows".into())
}

/// Arrêt normal : Windows laisse les autres applications demander d'enregistrer.
pub fn shutdown_pc() -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| r"C:\Windows".into());
        std::process::Command::new(root.join("System32").join("shutdown.exe"))
            .args(["/s", "/t", "0"])
            .creation_flags(0x0800_0000)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    Err("Réservé à Windows".into())
}

/// Une seule instance de NOD par dossier de données. Les copies portables qui ont leur
/// propre dossier restent indépendantes.
pub struct Instance {
    _lock: std::fs::File,
    inbox: PathBuf,
}

impl Instance {
    /// `None` : NOD est déjà ouvert, et a reçu les arguments.
    pub fn acquire(data: &Path, args: &[String], wait: std::time::Duration) -> Option<Self> {
        let _ = std::fs::create_dir_all(data);
        let inbox = data.join("instance.request");
        let start = std::time::Instant::now();
        loop {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(false);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.share_mode(0);
            }
            match options.open(data.join("instance.lock")) {
                Ok(lock) => {
                    let _ = std::fs::remove_file(&inbox);
                    return Some(Self { _lock: lock, inbox });
                }
                Err(_) if start.elapsed() < wait => std::thread::sleep(std::time::Duration::from_millis(200)),
                Err(_) => {
                    let draft = data.join(format!("instance.{}", std::process::id()));
                    let text = serde_json::to_string(args).unwrap_or_else(|_| "[]".into());
                    if std::fs::write(&draft, text).is_ok() {
                        let _ = std::fs::rename(&draft, &inbox);
                    }
                    return None;
                }
            }
        }
    }

    pub fn inbox(&self) -> PathBuf {
        self.inbox.clone()
    }
}

/// Arguments transmis par un second lancement de NOD.
pub fn take_request(inbox: &Path) -> Option<Vec<String>> {
    let text = std::fs::read_to_string(inbox).ok()?;
    let _ = std::fs::remove_file(inbox);
    Some(serde_json::from_str(&text).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn power_action_waits_for_quiet_then_counts_down_once() {
        let mut state = AfterAllState::default();
        assert_eq!(state.tick(false), None);
        state.choose(AfterAll::Shutdown);
        // Choisie sans rien télécharger : le PC ne s'éteint jamais.
        assert!((0..500).all(|_| state.tick(false).is_none()));
        assert!(state.tick(true).is_none());
        assert!((0..QUIET - 1).all(|_| state.tick(false).is_none()));
        assert_eq!(state.remaining, None);
        state.tick(false);
        assert_eq!(state.remaining, Some(COUNTDOWN));
        // Un nouveau téléchargement annule le compte à rebours.
        state.tick(true);
        assert_eq!(state.remaining, None);
        let fired: Vec<_> = (0..500).filter_map(|_| state.tick(false)).collect();
        assert_eq!(fired, [AfterAll::Shutdown]);
        assert_eq!(state.action, AfterAll::Nothing);
    }

    #[test]
    fn second_instance_forwards_its_arguments() {
        let dir = std::env::temp_dir().join(format!("nod-instance-{}", std::process::id()));
        let none = std::time::Duration::ZERO;
        let first = Instance::acquire(&dir, &[], none).unwrap();
        if cfg!(windows) {
            assert!(Instance::acquire(&dir, &["magnet:?xt=a".into()], none).is_none());
            assert_eq!(take_request(&first.inbox()).unwrap(), ["magnet:?xt=a"]);
            assert!(take_request(&first.inbox()).is_none());
        }
        drop(first);
        assert!(Instance::acquire(&dir, &[], none).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_command_is_quoted_and_hidden() {
        assert_eq!(startup_command(Path::new(r"D:\Mes outils\NOD.exe")), r#""D:\Mes outils\NOD.exe" --hidden"#);
    }
}
