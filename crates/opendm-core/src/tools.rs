//! Localisation robuste des outils externes (yt-dlp, FFmpeg).
//!
//! Un simple `Command::new("yt-dlp")` ne suffit pas sous Windows :
//! - le PATH hérité de l'Explorateur peut être périmé (outil installé après l'ouverture de session) ;
//! - le premier `yt-dlp.exe` du PATH peut être un lanceur cassé (ex. venv `uv`/`pipx` dont le Python a disparu) ;
//! - winget, scoop et chocolatey installent dans des dossiers que le PATH ne contient pas toujours.
//!
//! On énumère donc tous les candidats, on garde le premier qui répond réellement à `--version`,
//! et on mémorise son chemin absolu pour les téléchargements.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Outil externe géré par NOD.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Tool {
    YtDlp,
    Ffmpeg,
}

impl Tool {
    fn stem(self) -> &'static str {
        match self {
            Tool::YtDlp => "yt-dlp",
            Tool::Ffmpeg => "ffmpeg",
        }
    }

    fn version_arg(self) -> &'static str {
        match self {
            Tool::YtDlp => "--version",
            Tool::Ffmpeg => "-version",
        }
    }

    fn file_name(self) -> String {
        if cfg!(windows) {
            format!("{}.exe", self.stem())
        } else {
            self.stem().to_string()
        }
    }
}

/// Résultat d'une détection réussie.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub path: PathBuf,
    pub version: String,
}

fn cache() -> &'static Mutex<HashMap<Tool, Resolved>> {
    static CACHE: OnceLock<Mutex<HashMap<Tool, Resolved>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Dossier des outils installés par NOD.
pub fn managed_dir() -> PathBuf {
    crate::config::data_dir().join("tools")
}

/// Crée une commande sans fenêtre console (Windows) pour un exécutable donné.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    cmd.env_remove("NOD_CONTROL_TOKEN");
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Lance `<bin> --version` et renvoie la première ligne si l'exécutable fonctionne.
pub async fn probe_version(bin: &Path, tool: Tool) -> Option<String> {
    let output = command(bin).arg(tool.version_arg()).output().await.ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

/// Détecte l'outil (chemin configuré d'abord, puis PATH et emplacements connus),
/// met à jour le cache et renvoie le premier candidat fonctionnel.
pub async fn detect(tool: Tool, configured: Option<&str>) -> Option<Resolved> {
    for candidate in candidates(tool, configured) {
        if let Some(version) = probe_version(&candidate, tool).await {
            let resolved = Resolved {
                path: candidate,
                version,
            };
            cache().lock().unwrap().insert(tool, resolved.clone());
            return Some(resolved);
        }
    }
    cache().lock().unwrap().remove(&tool);
    None
}

/// Chemin à utiliser pour lancer l'outil : chemin détecté s'il existe,
/// sinon nouvelle détection, sinon le nom nu (laisse l'OS chercher et produire l'erreur).
pub async fn resolve(tool: Tool, configured: Option<&str>) -> PathBuf {
    let cached = cache().lock().unwrap().get(&tool).cloned();
    if let Some(r) = cached {
        let configured_matches = configured
            .filter(|c| !c.trim().is_empty())
            .map(|c| Path::new(c.trim()) == r.path)
            .unwrap_or(true);
        if configured_matches && r.path.is_file() {
            return r.path;
        }
    }
    match detect(tool, configured).await {
        Some(r) => r.path,
        None => PathBuf::from(
            configured
                .filter(|c| !c.trim().is_empty())
                .map(|c| c.trim().to_string())
                .unwrap_or_else(|| tool.stem().to_string()),
        ),
    }
}

/// Liste ordonnée et dédupliquée des emplacements possibles.
fn candidates(tool: Tool, configured: Option<&str>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let file_name = tool.file_name();

    // 1. Chemin saisi dans les paramètres (fichier ou dossier).
    if let Some(c) = configured.map(str::trim).filter(|c| !c.is_empty()) {
        let p = PathBuf::from(c.trim_matches('"'));
        if p.is_dir() {
            out.push(p.join(&file_name));
        } else {
            out.push(p);
        }
    }

    // Version installée et tenue à jour par NOD.
    out.push(managed_dir().join(&file_name));

    // 2. À côté de l'exécutable NOD (mode portable).
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join(&file_name));
            out.push(dir.join("tools").join(&file_name));
        }
    }

    // 3. Toutes les entrées du PATH du processus.
    let mut path_dirs: Vec<PathBuf> = Vec::new();
    if let Some(p) = std::env::var_os("PATH") {
        path_dirs.extend(std::env::split_paths(&p));
    }

    // 4. PATH à jour lu dans le registre (le PATH hérité peut être périmé).
    #[cfg(windows)]
    path_dirs.extend(registry_path_dirs());

    for dir in path_dirs {
        out.push(dir.join(&file_name));
    }

    // 5. Emplacements d'installation connus.
    out.extend(known_locations(tool));

    let mut seen = std::collections::HashSet::new();
    out.into_iter()
        .filter(|p| p.is_file())
        .filter(|p| seen.insert(normalize(p)))
        .collect()
}

fn normalize(p: &Path) -> OsString {
    let s = p.as_os_str().to_string_lossy();
    if cfg!(windows) {
        OsString::from(s.to_lowercase())
    } else {
        OsString::from(s.into_owned())
    }
}

#[cfg(windows)]
fn registry_path_dirs() -> Vec<PathBuf> {
    let keys = [
        r"HKCU\Environment",
        r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
    ];
    let mut dirs = Vec::new();
    for key in keys {
        use std::os::windows::process::CommandExt;
        let Ok(out) = std::process::Command::new("reg")
            .args(["query", key, "/v", "Path"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            continue;
        };
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let line = line.trim();
            if !line.to_ascii_lowercase().starts_with("path") {
                continue;
            }
            let value = line
                .split_once("REG_EXPAND_SZ")
                .or_else(|| line.split_once("REG_SZ"))
                .map(|(_, v)| v.trim());
            if let Some(v) = value {
                for part in v.split(';').filter(|s| !s.trim().is_empty()) {
                    dirs.push(PathBuf::from(expand_env(part.trim())));
                }
            }
        }
    }
    dirs
}

/// Développe les `%VAR%` d'une valeur REG_EXPAND_SZ.
#[cfg(windows)]
fn expand_env(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => {
                let name = &after[..end];
                match std::env::var(name) {
                    Ok(v) => out.push_str(&v),
                    Err(_) => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &after[end + 1..];
            }
            None => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn known_locations(tool: Tool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let file_name = tool.file_name();

    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let profile = std::env::var_os("USERPROFILE").map(PathBuf::from);
        let program_data = std::env::var_os("ProgramData").map(PathBuf::from);

        if let Some(local) = &local {
            let winget = local.join("Microsoft").join("WinGet");
            out.push(winget.join("Links").join(&file_name));
            // Paquets winget portables : WinGet\Packages\<Id>_<source>\...\<outil>.exe
            if let Ok(entries) = std::fs::read_dir(winget.join("Packages")) {
                for e in entries.flatten() {
                    let name = e.file_name().to_string_lossy().to_lowercase();
                    let relevant = match tool {
                        Tool::YtDlp => name.contains("yt-dlp"),
                        Tool::Ffmpeg => name.contains("ffmpeg"),
                    };
                    if relevant {
                        find_file(&e.path(), &file_name, 4, &mut out);
                    }
                }
            }
            out.push(local.join("Programs").join("yt-dlp").join(&file_name));
        }
        if let Some(profile) = &profile {
            out.push(profile.join("scoop").join("shims").join(&file_name));
            out.push(profile.join(".local").join("bin").join(&file_name));
        }
        if let Some(pd) = &program_data {
            out.push(pd.join("chocolatey").join("bin").join(&file_name));
        }
        out.push(PathBuf::from(r"C:\ffmpeg\bin").join(&file_name));
    }

    #[cfg(not(windows))]
    {
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/snap/bin"] {
            out.push(Path::new(dir).join(&file_name));
        }
        if let Some(home) = dirs::home_dir() {
            out.push(home.join(".local").join("bin").join(&file_name));
        }
    }

    out
}

/// Recherche récursive bornée d'un fichier (pour les dossiers de paquets winget).
#[cfg_attr(not(windows), allow(dead_code))]
fn find_file(dir: &Path, file_name: &str, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            subdirs.push(p);
        } else if p
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case(file_name))
            .unwrap_or(false)
        {
            out.push(p);
        }
    }
    if depth > 0 {
        for d in subdirs {
            find_file(&d, file_name, depth - 1, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_dir_points_to_binary() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(Tool::YtDlp.file_name());
        std::fs::write(&bin, b"").unwrap();
        let c = candidates(Tool::YtDlp, Some(dir.path().to_str().unwrap()));
        assert_eq!(c.first(), Some(&bin));
    }

    #[test]
    fn missing_configured_path_is_skipped() {
        let c = candidates(Tool::YtDlp, Some("Z:/nope/yt-dlp.exe"));
        assert!(c.iter().all(|p| p.is_file()));
    }

    #[cfg(windows)]
    #[test]
    fn expands_env_vars() {
        std::env::set_var("OPENDM_TEST_VAR", "abc");
        assert_eq!(expand_env(r"%OPENDM_TEST_VAR%\bin"), r"abc\bin");
        assert_eq!(expand_env("%UNSET_OPENDM_X%"), "%UNSET_OPENDM_X%");
    }
}
