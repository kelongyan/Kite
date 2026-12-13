use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use portable_pty::CommandBuilder;

use crate::modules::launch;

#[cfg(windows)]
const BASHRC_SCRIPT: &str = include_str!("scripts/bashrc.bash");
#[cfg(unix)]
const FISH_REINSTALL_PROMPT: &str = "functions -q __kite_install_prompt; and __kite_install_prompt";
const CLAUDE_NATIVE_CURSOR_ENV: &str = "CLAUDE_CODE_NATIVE_CURSOR";

fn claude_native_cursor_value() -> OsString {
    std::env::var_os(CLAUDE_NATIVE_CURSOR_ENV).unwrap_or_else(|| OsString::from("1"))
}

#[cfg(windows)]
fn bashrc_script() -> &'static str {
    BASHRC_SCRIPT
}

// Shared by the unix and windows integration writers. The temp name carries
// the pid and a sequence so two concurrent first-run spawns never race on the
// same temp file; with a fixed name, the loser of the rename failed and
// silently disabled shell integration for that session.
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn write_if_changed(path: &Path, content: &str) -> Result<(), String> {
    if let Ok(existing) = fs::read_to_string(path) {
        if existing == content {
            return Ok(());
        }
    }
    // Atomic replace: a parallel shell startup must never source a half-written file.
    let mut tmp: OsString = path.as_os_str().to_owned();
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tmp.push(format!(".__kite_tmp__{}-{}", std::process::id(), seq));
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, content).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename {} -> {}: {e}", tmp.display(), path.display())
    })
}

pub fn build_command(
    cwd: Option<String>,
    shell: Option<String>,
    theme_mode: Option<String>,
) -> Result<CommandBuilder, String> {
    let shell = sanitize_shell_override(shell);
    let theme_mode = TerminalThemeMode::from_option(theme_mode);
    #[cfg(unix)]
    {
        unix::build(cwd, shell, theme_mode)
    }
    #[cfg(windows)]
    {
        windows::build(cwd, shell, theme_mode)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TerminalThemeMode {
    Light,
    Dark,
}

impl TerminalThemeMode {
    fn from_option(value: Option<String>) -> Self {
        match value.as_deref().map(str::trim) {
            Some(mode) if mode.eq_ignore_ascii_case("light") => Self::Light,
            _ => Self::Dark,
        }
    }

    fn colorfgbg(self) -> &'static str {
        match self {
            Self::Light => "0;15",
            Self::Dark => "15;0",
        }
    }
}

// Honor the override only if it matches an enumerated shell, so a tampered
// setting can't spawn an arbitrary binary across the IPC boundary.
fn sanitize_shell_override(shell: Option<String>) -> Option<String> {
    let candidate = shell
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let target = std::fs::canonicalize(&candidate).ok();
    let allowed = list_shells().into_iter().any(|s| {
        s.path == candidate || (target.is_some() && std::fs::canonicalize(&s.path).ok() == target)
    });
    if allowed {
        Some(candidate)
    } else {
        log::warn!("ignoring non-enumerated shell override '{candidate}'");
        None
    }
}

#[derive(Clone, serde::Serialize)]
pub struct ShellInfo {
    pub name: String,
    pub path: String,
    /// True when Kite injects OSC 7/133 integration for this shell (cwd
    /// tracking and command markers). Others spawn bare.
    pub integrated: bool,
}

// The shell list backs the picker UI and `sanitize_shell_override`. It is
// cached process-wide: enumerating runs `wsl.exe -l -q`, which can hang for
// seconds on a machine with a wedged WSL service, and must never sit on the
// boot or per-spawn path. A result whose WSL part failed is retried after
// WSL_RETRY_TTL; a complete one is final, so a newly installed shell or a
// new WSL distro needs an app restart to appear.
static SHELL_LIST_CACHE: std::sync::RwLock<Option<ShellListCache>> = std::sync::RwLock::new(None);

struct ShellListCache {
    shells: Vec<ShellInfo>,
    at: std::time::Instant,
    complete: bool,
}

const WSL_RETRY_TTL: std::time::Duration = std::time::Duration::from_secs(60);

pub fn list_shells() -> Vec<ShellInfo> {
    {
        let guard = SHELL_LIST_CACHE
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(hit) = shell_cache_hit(guard.as_ref()) {
            return hit;
        }
    }
    let mut guard = SHELL_LIST_CACHE
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    // Another thread may have enumerated while the write lock was awaited.
    if let Some(hit) = shell_cache_hit(guard.as_ref()) {
        return hit;
    }
    let (shells, complete) = enumerate_shells();
    *guard = Some(ShellListCache {
        shells: shells.clone(),
        at: std::time::Instant::now(),
        complete,
    });
    shells
}

fn shell_cache_hit(cache: Option<&ShellListCache>) -> Option<Vec<ShellInfo>> {
    let cache = cache?;
    if cache.complete || cache.at.elapsed() < WSL_RETRY_TTL {
        return Some(cache.shells.clone());
    }
    None
}

fn enumerate_shells() -> (Vec<ShellInfo>, bool) {
    #[cfg(unix)]
    {
        (unix::list_shells(), true)
    }
    #[cfg(windows)]
    {
        windows::list_shells()
    }
}

fn ensure_utf8_locale(cmd: &mut CommandBuilder) {
    let is_utf8 = |v: &str| {
        let up = v.to_ascii_uppercase();
        up.contains("UTF-8") || up.contains("UTF8")
    };
    let already_utf8 = ["LC_ALL", "LC_CTYPE", "LANG"]
        .iter()
        .any(|k| std::env::var(k).ok().as_deref().is_some_and(is_utf8));
    if already_utf8 {
        return;
    }
    #[cfg(target_os = "macos")]
    let fallback = "en_US.UTF-8";
    #[cfg(all(unix, not(target_os = "macos")))]
    let fallback = "C.UTF-8";
    #[cfg(windows)]
    let fallback = "en_US.UTF-8";
    cmd.env("LANG", fallback);
}

fn apply_common(cmd: &mut CommandBuilder, cwd: Option<String>, theme_mode: TerminalThemeMode) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("COLORFGBG", theme_mode.colorfgbg());
    cmd.env("TERM_PROGRAM", "Kite");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    cmd.env("KITE_TERMINAL", "1");
    cmd.env(CLAUDE_NATIVE_CURSOR_ENV, claude_native_cursor_value());
    for (key, value) in launch::appimage_env_overrides() {
        match value {
            Some(v) => {
                cmd.env(key, v);
            }
            None => {
                cmd.env_remove(key);
            }
        }
    }
    ensure_utf8_locale(cmd);

    let resolved_cwd = cwd
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| launch::launch_cwd_snapshot().filter(|p| p.is_dir()))
        .or_else(|| dirs::home_dir().filter(|p| p.is_dir()));
    if let Some(cwd) = resolved_cwd {
        #[cfg(windows)]
        let cwd = PathBuf::from(cwd.to_string_lossy().replace('/', "\\"));
        log::info!("pty cwd: {}", cwd.display());
        cmd.cwd(cwd);
    } else {
        log::warn!("pty cwd: no usable directory, inheriting from process");
    }
}

#[cfg(unix)]
mod unix {
    use std::fs;
    use std::path::{Path, PathBuf};

    use portable_pty::CommandBuilder;

    const ZSHENV: &str = include_str!("scripts/zshenv.zsh");
    const ZPROFILE: &str = include_str!("scripts/zprofile.zsh");
    const ZLOGIN: &str = include_str!("scripts/zlogin.zsh");
    const ZSHRC: &str = include_str!("scripts/zshrc.zsh");
    const BASHRC: &str = include_str!("scripts/bashrc.bash");
    const FISH_INIT: &str = include_str!("scripts/init.fish");

    pub enum Shell {
        Zsh,
        Bash,
        Fish,
        Other,
    }

    impl Shell {
        pub fn classify(path: &str) -> Shell {
            match path.rsplit('/').next().unwrap_or("") {
                "zsh" => Shell::Zsh,
                "bash" => Shell::Bash,
                "fish" => Shell::Fish,
                _ => Shell::Other,
            }
        }

        pub fn detect() -> (Shell, String) {
            let path = login_shell()
                .or_else(|| std::env::var("SHELL").ok())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/bin/zsh".into());
            (Self::classify(&path), path)
        }

        // A configured override wins only when it points at a real file;
        // otherwise fall back to the user's login shell.
        pub fn resolve(shell_override: Option<String>) -> (Shell, String) {
            if let Some(path) = shell_override
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                if Path::new(&path).is_file() {
                    return (Self::classify(&path), path);
                }
                log::warn!("configured shell '{path}' not found, using auto-detect");
            }
            Self::detect()
        }
    }

    fn login_shell() -> Option<String> {
        use std::ffi::CStr;
        unsafe {
            let uid = libc::getuid();
            let pw = libc::getpwuid(uid);
            if pw.is_null() {
                return None;
            }
            let shell_ptr = (*pw).pw_shell;
            if shell_ptr.is_null() {
                return None;
            }
            CStr::from_ptr(shell_ptr).to_str().ok().map(String::from)
        }
    }

    pub fn list_shells() -> Vec<super::ShellInfo> {
        use std::collections::HashSet;
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let (_, login) = Shell::detect();
        let mut candidates = vec![login];
        if let Ok(content) = fs::read_to_string("/etc/shells") {
            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                candidates.push(line.to_string());
            }
        }
        for path in candidates {
            if !seen.insert(path.clone()) || !Path::new(&path).is_file() {
                continue;
            }
            let integrated = !matches!(Shell::classify(&path), Shell::Other);
            let name = path.rsplit('/').next().unwrap_or(&path).to_string();
            out.push(super::ShellInfo {
                name,
                path,
                integrated,
            });
        }
        out
    }

    pub fn build(
        cwd: Option<String>,
        shell_override: Option<String>,
        theme_mode: super::TerminalThemeMode,
    ) -> Result<CommandBuilder, String> {
        let (shell, shell_path) = Shell::resolve(shell_override);
        let mut cmd = CommandBuilder::new(&shell_path);
        super::apply_common(&mut cmd, cwd, theme_mode);
        apply_shell_init(&mut cmd, &shell, &shell_path);
        Ok(cmd)
    }

    fn apply_shell_init(cmd: &mut CommandBuilder, shell: &Shell, shell_path: &str) {
        match shell {
            Shell::Zsh => {
                match prepare_zdotdir() {
                    Ok(zdotdir) => {
                        // Guard against Kite-in-Kite :)
                        if let Ok(user_zd) = std::env::var("ZDOTDIR") {
                            if Path::new(&user_zd) != zdotdir.as_path() {
                                cmd.env("KITE_USER_ZDOTDIR", user_zd);
                            }
                        }
                        cmd.env("ZDOTDIR", &zdotdir);
                    }
                    Err(e) => {
                        log::warn!("zsh shell integration disabled: {e}");
                    }
                }
                // Login shell so /etc/zprofile runs path_helper on macOS — without
                // this, GUI-launched apps get a minimal PATH missing Homebrew.
                cmd.arg("-l");
            }
            Shell::Bash => {
                match prepare_bash_rcfile() {
                    Ok(rc) => {
                        cmd.arg("--rcfile");
                        cmd.arg(rc);
                    }
                    Err(e) => {
                        log::warn!("bash shell integration disabled: {e}");
                    }
                }
                // bash ignores --rcfile under -l, so we use -i and source
                // /etc/profile from inside our rcfile to emulate login init.
                cmd.arg("-i");
            }
            Shell::Fish => {
                if let Err(e) = prepare_fish_conf_d() {
                    log::warn!("fish shell integration disabled: {e}");
                }
                // fish 4.0+ writes its own OSC 133 A/B; ours would double it.
                cmd.env("fish_features", "no-mark-prompt");
                cmd.arg("-i");
                // Re-assert our prompt after config.fish (-C runs last), so a
                // framework prompt (starship etc.) loaded there can't override
                // the markers and break cwd tracking.
                cmd.arg("-C");
                cmd.arg(super::FISH_REINSTALL_PROMPT);
            }
            Shell::Other => {
                log::info!(
                    "unsupported shell '{}', spawning without integration",
                    shell_path
                );
            }
        }
    }

    fn integration_root() -> Result<PathBuf, String> {
        let home = dirs::home_dir().ok_or_else(|| "could not resolve home dir".to_string())?;
        let root = home.join(".cache").join("kite").join("shell-integration");
        fs::create_dir_all(&root).map_err(|e| format!("create {}: {e}", root.display()))?;
        Ok(root)
    }

    fn prepare_zdotdir() -> Result<PathBuf, String> {
        let dir = integration_root()?.join("zsh");
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        super::write_if_changed(&dir.join(".zshenv"), ZSHENV)?;
        super::write_if_changed(&dir.join(".zprofile"), ZPROFILE)?;
        super::write_if_changed(&dir.join(".zshrc"), ZSHRC)?;
        super::write_if_changed(&dir.join(".zlogin"), ZLOGIN)?;
        Ok(dir)
    }

    fn prepare_bash_rcfile() -> Result<PathBuf, String> {
        let dir = integration_root()?.join("bash");
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let rc = dir.join("bashrc");
        super::write_if_changed(&rc, BASHRC)?;
        Ok(rc)
    }

    fn prepare_fish_conf_d() -> Result<(), String> {
        let home = dirs::home_dir().ok_or_else(|| "could not resolve home dir".to_string())?;
        let dir = home.join(".config").join("fish").join("conf.d");
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        super::write_if_changed(&dir.join("kite.fish"), FISH_INIT)?;
        remove_legacy_fish_init(&dir.join("terax.fish"));
        Ok(())
    }

    fn remove_legacy_fish_init(path: &Path) {
        let Ok(content) = fs::read_to_string(path) else {
            return;
        };
        if content.starts_with("# terax-shell-integration (fish)") {
            let _ = fs::remove_file(path);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn classify_maps_known_shells() {
            assert!(matches!(Shell::classify("/bin/zsh"), Shell::Zsh));
            assert!(matches!(Shell::classify("/usr/bin/bash"), Shell::Bash));
            assert!(matches!(
                Shell::classify("/opt/homebrew/bin/fish"),
                Shell::Fish
            ));
            assert!(matches!(Shell::classify("/bin/sh"), Shell::Other));
            assert!(matches!(Shell::classify("/usr/bin/nu"), Shell::Other));
        }

        #[test]
        fn resolve_uses_an_existing_override() {
            let exe = std::env::current_exe().unwrap();
            let path = exe.to_string_lossy().into_owned();
            let (_, resolved) = Shell::resolve(Some(path.clone()));
            assert_eq!(resolved, path);
        }

        #[test]
        fn resolve_falls_back_when_override_missing() {
            let (_, path) = Shell::resolve(Some("/no/such/shell/xyz".into()));
            assert!(!path.is_empty());
            assert_ne!(path, "/no/such/shell/xyz");
        }

        #[test]
        fn resolve_falls_back_on_empty_override() {
            let (_, fallback) = Shell::resolve(Some("   ".into()));
            let (_, detected) = Shell::detect();
            assert_eq!(fallback, detected);
        }

        #[test]
        fn builds_unix_fish_launch_with_post_config_rewrap() {
            let mut cmd = CommandBuilder::new("/usr/bin/fish");
            apply_shell_init(&mut cmd, &Shell::Fish, "/usr/bin/fish");
            let argv: Vec<_> = cmd
                .get_argv()
                .iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            assert_eq!(
                argv,
                vec![
                    "/usr/bin/fish".to_string(),
                    "-i".to_string(),
                    "-C".to_string(),
                    super::super::FISH_REINSTALL_PROMPT.to_string(),
                ]
            );
        }
    }
}

#[cfg(windows)]
mod windows {
    use std::fs;
    use std::path::{Path, PathBuf};

    use portable_pty::CommandBuilder;

    const PROFILE_PS1: &str = include_str!("scripts/profile.ps1");
    // wsl.exe forwards only WSLENV-listed variables into the distro; /u means
    // Windows → WSL only.
    const WSLENV_FORWARD: &str = "TERM/u:COLORTERM/u:COLORFGBG/u:TERM_PROGRAM/u:TERM_PROGRAM_VERSION/u:KITE_TERMINAL/u:CLAUDE_CODE_NATIVE_CURSOR/u";

    pub fn build(
        cwd: Option<String>,
        shell: Option<String>,
        theme_mode: super::TerminalThemeMode,
    ) -> Result<CommandBuilder, String> {
        if let Some(distro) = shell.as_deref().and_then(parse_wsl_override) {
            return build_wsl(cwd, distro, theme_mode);
        }
        let shell_path = shell
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .unwrap_or_else(super::windows_shell_path);
        let shell_name = shell_path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let is_powershell = shell_name == "pwsh.exe" || shell_name == "powershell.exe";
        let is_bash = shell_name == "bash.exe";

        let mut cmd = CommandBuilder::new(&shell_path);
        super::apply_common(&mut cmd, cwd, theme_mode);

        if is_powershell {
            match prepare_ps_profile() {
                Ok(profile) => {
                    cmd.arg("-NoLogo");
                    cmd.arg("-NoExit");
                    cmd.arg("-ExecutionPolicy");
                    cmd.arg("Bypass");
                    cmd.arg("-File");
                    cmd.arg(profile);
                }
                Err(e) => {
                    log::warn!("powershell shell integration disabled: {e}");
                }
            }
        } else if is_bash {
            // git-bash's /etc/profile cd's to $HOME unless CHERE_INVOKING is
            // set; keep the cwd we configured in apply_common.
            cmd.env("CHERE_INVOKING", "1");
            // Native git-bash: same OSC 7/133 rcfile as Unix bash, in the
            // forward-slash form MSYS bash accepts.
            match prepare_bash_rcfile() {
                Ok(rc) => {
                    cmd.arg("--rcfile");
                    cmd.arg(rc.to_string_lossy().replace('\\', "/"));
                    cmd.arg("-i");
                }
                Err(e) => {
                    log::warn!("bash shell integration disabled: {e}");
                }
            }
        } else {
            log::info!("spawning {} without shell integration", shell_name);
        }

        log::info!("spawning Windows shell: {}", shell_path.display());
        Ok(cmd)
    }

    /// WSL shells travel as the id `wsl:<distro>` so the frontend can pass the
    /// choice straight back through `pty_open`'s shell argument.
    fn parse_wsl_override(shell: &str) -> Option<&str> {
        let distro = shell.strip_prefix("wsl:")?.trim();
        if distro.is_empty() {
            None
        } else {
            Some(distro)
        }
    }

    fn build_wsl(
        cwd: Option<String>,
        distro: &str,
        theme_mode: super::TerminalThemeMode,
    ) -> Result<CommandBuilder, String> {
        let exe = wsl_exe_path().ok_or_else(|| "wsl.exe not found".to_string())?;
        let mut cmd = CommandBuilder::new(&exe);
        // apply_common sets TERM etc. and resolves the Windows cwd; wsl.exe
        // then maps its own working directory into the distro.
        super::apply_common(&mut cmd, cwd.clone(), theme_mode);
        // wsl.exe forwards only WSLENV-listed variables into the distro, so
        // append ours to whatever the user already configured rather than
        // replacing it (a user-set WSLENV may forward PATH or flags we need).
        let wslenv = match std::env::var("WSLENV") {
            Ok(existing) if !existing.trim().is_empty() => {
                format!("{existing}:{WSLENV_FORWARD}")
            }
            _ => WSLENV_FORWARD.to_string(),
        };
        cmd.env("WSLENV", wslenv);
        // An explicit --cd wins over the inherited directory when both exist.
        if let Some(dir) = cwd.filter(|c| !c.trim().is_empty()) {
            cmd.arg("--cd");
            cmd.arg(dir);
        }
        cmd.arg("-d");
        cmd.arg(distro);
        cmd.arg("--");
        cmd.arg("bash");
        // Same OSC 7/133 rcfile as native git-bash, reached from the distro
        // through the /mnt mount of the Windows filesystem.
        match prepare_bash_rcfile() {
            Ok(rc) => {
                cmd.arg("--rcfile");
                cmd.arg(win_to_wsl_path(&rc));
                cmd.arg("-i");
            }
            Err(e) => {
                log::warn!("wsl bash integration disabled: {e}");
            }
        }
        log::info!("spawning WSL distro: {distro}");
        Ok(cmd)
    }

    fn wsl_exe_path() -> Option<PathBuf> {
        if let Some(p) = super::which_in_path("wsl.exe") {
            return Some(p);
        }
        std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .map(|root| root.join("System32").join("wsl.exe"))
            .filter(|p| p.is_file())
    }

    /// `C:\Users\a b` → `/mnt/c/Users/a b` — enough path mapping for the
    /// rcfile location; exotic roots (UNC) are not WSL-launch directories.
    fn win_to_wsl_path(path: &Path) -> String {
        let s = path.to_string_lossy();
        let bytes = s.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' {
            let drive = bytes[0].to_ascii_lowercase() as char;
            // A bare "X:" drive path has no subpath after the separator.
            let rest = s.get(3..).unwrap_or_default().replace('\\', "/");
            format!("/mnt/{drive}/{rest}")
        } else {
            s.replace('\\', "/")
        }
    }

    /// Outcome of one WSL enumeration attempt. `NotInstalled` and `Ready`
    /// are stable answers and cached for the process lifetime; `Failed`
    /// (spawn error or timeout, e.g. a wedged WSL service) is retried after
    /// `WSL_RETRY_TTL` in the caller's cache.
    enum WslQuery {
        NotInstalled,
        Ready(Vec<String>),
        Failed,
    }

    /// `wsl.exe -l -q` prints UTF-16LE (with or without BOM) or UTF-8;
    /// decode either, one distro per line. Runs synchronously, so the child
    /// is killed after a short timeout: a wedged WSL service would otherwise
    /// hang the caller for good.
    fn query_wsl_distros() -> WslQuery {
        let Some(exe) = wsl_exe_path() else {
            return WslQuery::NotInstalled;
        };
        let Some(output) = run_with_timeout(&exe, WSL_LIST_TIMEOUT) else {
            return WslQuery::Failed;
        };
        if !output.status.success() {
            return WslQuery::Failed;
        }
        let text = decode_wsl_output(&output.stdout);
        let distros = text
            .lines()
            .map(|line| {
                line.trim()
                    .trim_matches('\u{feff}')
                    .trim_matches('\0')
                    .to_string()
            })
            .filter(|line| !line.is_empty())
            .collect();
        WslQuery::Ready(distros)
    }

    /// Cached wrapper around `query_wsl_distros`. Ready results live forever;
    /// a failed attempt answers empty and is retried after `WSL_RETRY_TTL`.
    fn list_wsl_distros() -> (Vec<String>, bool) {
        {
            let guard = WSL_DISTRO_CACHE
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(hit) = wsl_cache_hit(guard.as_ref()) {
                return hit;
            }
        }
        let mut guard = WSL_DISTRO_CACHE
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(hit) = wsl_cache_hit(guard.as_ref()) {
            return hit;
        }
        let entry = match query_wsl_distros() {
            WslQuery::NotInstalled => WslCache {
                at: std::time::Instant::now(),
                ready: true,
                distros: Vec::new(),
            },
            WslQuery::Ready(distros) => WslCache {
                at: std::time::Instant::now(),
                ready: true,
                distros,
            },
            WslQuery::Failed => WslCache {
                at: std::time::Instant::now(),
                ready: false,
                distros: Vec::new(),
            },
        };
        let hit = (entry.distros.clone(), entry.ready);
        *guard = Some(entry);
        hit
    }

    struct WslCache {
        at: std::time::Instant,
        ready: bool,
        distros: Vec<String>,
    }

    static WSL_DISTRO_CACHE: std::sync::RwLock<Option<WslCache>> = std::sync::RwLock::new(None);

    const WSL_RETRY_TTL: std::time::Duration = std::time::Duration::from_secs(60);

    fn wsl_cache_hit(cache: Option<&WslCache>) -> Option<(Vec<String>, bool)> {
        let cache = cache?;
        if cache.ready || cache.at.elapsed() < WSL_RETRY_TTL {
            return Some((cache.distros.clone(), cache.ready));
        }
        None
    }

    const WSL_LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

    fn run_with_timeout(exe: &Path, timeout: std::time::Duration) -> Option<std::process::Output> {
        use std::io::Read;
        use std::process::Stdio;
        let mut child = std::process::Command::new(exe)
            .arg("-l")
            .arg("-q")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .spawn()
            .ok()?;
        let deadline = std::time::Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if std::time::Instant::now() >= deadline => break None,
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(10)),
                Err(_) => break None,
            }
        };
        let Some(status) = status else {
            let _ = child.kill();
            let _ = child.wait();
            log::warn!("wsl.exe -l -q timed out after {timeout:?}");
            return None;
        };
        let mut stdout = Vec::new();
        if let Some(mut pipe) = child.stdout.take() {
            let _ = pipe.read_to_end(&mut stdout);
        }
        Some(std::process::Output {
            status,
            stdout,
            stderr: Vec::new(),
        })
    }

    fn decode_wsl_output(bytes: &[u8]) -> String {
        if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
            let units: Vec<u16> = bytes
                .strip_prefix(&[0xff, 0xfe])
                .unwrap_or(bytes)
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| u16::from_le_bytes(*c))
                .collect();
            return String::from_utf16(&units).unwrap_or_default();
        }
        String::from_utf8_lossy(bytes).into_owned()
    }

    fn normalize_script(content: &str) -> String {
        content.replace("\r\n", "\n")
    }

    fn integration_root() -> Result<PathBuf, String> {
        let home = dirs::home_dir().ok_or_else(|| "could not resolve home dir".to_string())?;
        let root = home.join(".cache").join("kite").join("shell-integration");
        fs::create_dir_all(&root).map_err(|e| format!("create {}: {e}", root.display()))?;
        Ok(root)
    }

    fn prepare_ps_profile() -> Result<PathBuf, String> {
        let dir = integration_root()?.join("powershell");
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let file = dir.join("profile.ps1");
        super::write_if_changed(&file, PROFILE_PS1)?;
        Ok(file)
    }

    fn prepare_bash_rcfile() -> Result<PathBuf, String> {
        let dir = integration_root()?.join("bash");
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        let rc = dir.join("bashrc");
        super::write_if_changed(&rc, &normalize_script(super::bashrc_script()))?;
        Ok(rc)
    }

    /// Returns the shell list plus whether the WSL part is a settled answer
    /// (installed or confirmed absent). A timed-out WSL probe marks the list
    /// incomplete so the caller's cache retries after `WSL_RETRY_TTL`.
    pub fn list_shells() -> (Vec<super::ShellInfo>, bool) {
        fn add(out: &mut Vec<super::ShellInfo>, name: &str, path: PathBuf, integrated: bool) {
            if path.is_file() {
                out.push(super::ShellInfo {
                    name: name.to_string(),
                    path: path.to_string_lossy().into_owned(),
                    integrated,
                });
            }
        }

        let mut out = Vec::new();
        if let Some(p) = super::which_in_path("pwsh.exe") {
            add(&mut out, "PowerShell", p, true);
        } else if let Some(pf) = std::env::var_os("ProgramFiles").map(PathBuf::from) {
            add(
                &mut out,
                "PowerShell",
                pf.join("PowerShell").join("7").join("pwsh.exe"),
                true,
            );
        }
        let system32 = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join("System32");
        add(
            &mut out,
            "Windows PowerShell",
            system32
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe"),
            true,
        );
        add(&mut out, "Command Prompt", system32.join("cmd.exe"), false);
        if let Some(p) = git_bash_path() {
            add(&mut out, "Git Bash", p, true);
        }
        let (distros, wsl_ready) = list_wsl_distros();
        for distro in distros {
            out.push(super::ShellInfo {
                name: format!("{distro} (WSL)"),
                path: format!("wsl:{distro}"),
                integrated: true,
            });
        }
        (out, wsl_ready)
    }

    fn git_bash_path() -> Option<PathBuf> {
        // Git for Windows install locations only. A bash.exe on PATH may come
        // from another install, so it is not treated as Git Bash.
        for var in ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"] {
            if let Some(base) = std::env::var_os(var).map(PathBuf::from) {
                for rel in [
                    r"Git\bin\bash.exe",
                    r"Git\usr\bin\bash.exe",
                    r"Programs\Git\bin\bash.exe",
                ] {
                    let candidate = base.join(rel);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
        None
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn parse_wsl_override_requires_distro() {
            assert_eq!(parse_wsl_override("wsl:Ubuntu"), Some("Ubuntu"));
            assert_eq!(parse_wsl_override("wsl:Ubuntu-22.04"), Some("Ubuntu-22.04"));
            assert_eq!(parse_wsl_override("wsl:"), None);
            assert_eq!(parse_wsl_override("wsl:   "), None);
            assert_eq!(parse_wsl_override("C:/pwsh.exe"), None);
        }

        #[test]
        fn win_paths_map_to_wsl_mounts() {
            assert_eq!(
                win_to_wsl_path(Path::new(r"C:\Users\Admin\.cache\kite\rc")),
                "/mnt/c/Users/Admin/.cache/kite/rc"
            );
            // UNC and relative paths degrade to a forward-slash pass-through.
            assert_eq!(
                win_to_wsl_path(Path::new(r"\\server\share")),
                "//server/share"
            );
        }

        #[test]
        fn wsl_output_decodes_utf16_and_utf8() {
            let utf16: Vec<u8> = [0xFF, 0xFE]
                .into_iter()
                .chain(
                    "Ubuntu\r\nDebian\r\n"
                        .encode_utf16()
                        .flat_map(|u| u.to_le_bytes().into_iter()),
                )
                .collect();
            assert_eq!(decode_wsl_output(&utf16), "Ubuntu\r\nDebian\r\n");
            assert_eq!(decode_wsl_output(&utf16[2..]), "Ubuntu\r\nDebian\r\n");
            assert_eq!(decode_wsl_output(b"Ubuntu\n"), "Ubuntu\n");
        }

        #[test]
        fn powershell_profile_preserves_user_command_lookup_and_reports_status() {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

            let dir = tempfile::tempdir().unwrap();
            fs::write(dir.path().join("profile.ps1"), PROFILE_PS1).unwrap();
            let script = r#"
$ErrorActionPreference = 'Stop'
$global:lookupSeen = $false
function Test-KiteLookup {}
$lookup = [EventHandler[System.Management.Automation.CommandLookupEventArgs]] {
    param($sender, $eventArgs)
    if ($eventArgs.CommandName -eq 'Test-KiteLookup') { $global:lookupSeen = $true }
}
$ExecutionContext.InvokeCommand.PreCommandLookupAction = $lookup
. .\profile.ps1
Test-KiteLookup
if (-not $global:lookupSeen) { exit 1 }
if (-not [object]::ReferenceEquals($lookup, $ExecutionContext.InvokeCommand.PreCommandLookupAction)) { exit 2 }
$global:LASTEXITCODE = 7
Get-Location | Out-Null
$successPrompt = prompt
if ($successPrompt -notmatch '133;D;0\x1b' -or $LASTEXITCODE -ne 7) { exit 3 }
$global:LASTEXITCODE = 0
Get-Item -LiteralPath .\absent -ErrorAction SilentlyContinue
$failurePrompt = prompt
if ($failurePrompt -notmatch '133;D;1\x1b' -or $LASTEXITCODE -ne 0) { exit 4 }
& "$env:SystemRoot\System32\cmd.exe" /d /c exit 7
$nativePrompt = prompt
if ($nativePrompt -notmatch '133;D;7\x1b' -or $LASTEXITCODE -ne 7) { exit 5 }
exit 0
"#;
            let status = std::process::Command::new(super::super::windows_shell_path())
                .current_dir(dir.path())
                .creation_flags(CREATE_NO_WINDOW)
                .env_clear()
                .env("SystemRoot", std::env::var_os("SystemRoot").unwrap())
                .env("PATHEXT", ".EXE")
                .env("USERPROFILE", dir.path())
                .env("TEMP", dir.path())
                .env("POWERSHELL_TELEMETRY_OPTOUT", "1")
                .env("COLORFGBG", "0;15")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    script,
                ])
                .status()
                .unwrap();
            assert!(
                status.success(),
                "PowerShell profile check returned {status}"
            );
        }
    }
}

#[cfg(windows)]
pub fn windows_shell_path() -> PathBuf {
    if let Some(p) = which_in_path("pwsh.exe") {
        return p;
    }

    if let Some(pf) = std::env::var_os("ProgramFiles").map(PathBuf::from) {
        let candidate = pf.join("PowerShell").join("7").join("pwsh.exe");
        if candidate.is_file() {
            return candidate;
        }
    }

    let system32 = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32");
    let ps5 = system32
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    if ps5.is_file() {
        return ps5;
    }

    system32.join("cmd.exe")
}

#[cfg(windows)]
fn which_in_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{
        apply_common, sanitize_shell_override, TerminalThemeMode, CLAUDE_NATIVE_CURSOR_ENV,
    };
    use portable_pty::CommandBuilder;

    #[test]
    fn rejects_non_enumerated_override() {
        let exe = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(sanitize_shell_override(Some(exe)), None);
    }

    #[test]
    fn empty_or_missing_override_is_none() {
        assert_eq!(sanitize_shell_override(Some("   ".into())), None);
        assert_eq!(sanitize_shell_override(None), None);
    }

    #[test]
    fn common_env_marks_light_terminal_background() {
        let mut cmd = CommandBuilder::new("test-shell");
        apply_common(&mut cmd, None, TerminalThemeMode::Light);

        assert_eq!(
            cmd.get_env("COLORFGBG").and_then(|v| v.to_str()),
            Some("0;15")
        );
        assert_eq!(
            cmd.get_env("TERM_PROGRAM").and_then(|v| v.to_str()),
            Some("Kite")
        );
        assert_eq!(
            cmd.get_env("TERM_PROGRAM_VERSION").and_then(|v| v.to_str()),
            Some(env!("CARGO_PKG_VERSION"))
        );
        let expected = std::env::var_os(CLAUDE_NATIVE_CURSOR_ENV)
            .unwrap_or_else(|| std::ffi::OsString::from("1"));
        assert_eq!(
            cmd.get_env(CLAUDE_NATIVE_CURSOR_ENV),
            Some(expected.as_os_str())
        );
    }

    #[test]
    fn common_env_marks_dark_terminal_background() {
        let mut cmd = CommandBuilder::new("test-shell");
        apply_common(&mut cmd, None, TerminalThemeMode::Dark);

        assert_eq!(
            cmd.get_env("COLORFGBG").and_then(|v| v.to_str()),
            Some("15;0")
        );
    }
}
