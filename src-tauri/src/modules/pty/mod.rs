mod da_filter;
#[cfg(windows)]
pub(crate) mod job;
mod output;
mod session;
pub(crate) mod shell_init;
#[cfg(windows)]
mod text_width;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;

use portable_pty::PtySize;
use tauri::ipc::{Channel, Response};

use crate::modules::launch::spawn_cwd_or_home;
use session::Session;

pub struct PtyState {
    sessions: RwLock<HashMap<u32, Arc<Session>>>,
    opening: Mutex<HashMap<u32, String>>,
    // Starts at 1 so freshly-handed-out ids are never 0, which the frontend
    // sometimes treats as "unset". Increments monotonically; never reused.
    next_id: AtomicU32,
}

impl Default for PtyState {
    fn default() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            opening: Mutex::new(HashMap::new()),
            next_id: AtomicU32::new(1),
        }
    }
}

impl PtyState {
    fn begin_open(&self, label: &str) -> u32 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.opening.lock().unwrap().insert(id, label.to_owned());
        id
    }

    pub(super) fn take(&self, id: u32) -> Option<Arc<Session>> {
        self.sessions.write().unwrap().remove(&id)
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pty_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, PtyState>,
    window: tauri::WebviewWindow,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    shell: Option<String>,
    theme_mode: Option<String>,
    report_text_measurement: Option<bool>,
    on_data: Channel<Response>,
    on_exit: Channel<i32>,
) -> Result<u32, String> {
    let id = state.begin_open(window.label());
    let owner_label = window.label().to_string();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let cwd = spawn_cwd_or_home(cwd.as_deref());
        session::spawn(
            id,
            app,
            cols,
            rows,
            cwd,
            shell,
            theme_mode,
            report_text_measurement.unwrap_or(false),
            on_data,
            on_exit,
            owner_label,
        )
    })
    .await;
    // Reaping may have cancelled this open while the native shell was starting.
    // Hold the same lock through insertion so a reap cannot miss both maps.
    let mut opening = state.opening.lock().unwrap();
    let cancelled = opening.remove(&id).is_none();
    let session = result
        .map_err(|e| {
            log::error!("pty_open join failed: {e}");
            e.to_string()
        })?
        .map_err(|e| {
            log::error!("pty_open failed: {e}");
            e
        })?;
    let mut sessions = state.sessions.write().unwrap();
    // The child can exit before registration. Its waiter takes the same write lock.
    if cancelled || session.exited.load(Ordering::Acquire) {
        drop(sessions);
        drop(opening);
        tauri::async_runtime::spawn_blocking(move || session::drop_session(session));
        if cancelled {
            return Err("PTY owner closed while opening".to_string());
        }
    } else {
        sessions.insert(id, session);
    }
    log::info!("pty opened id={id} cols={cols} rows={rows}");
    Ok(id)
}

// Input is the latency-critical path: raw body + id header skips JSON
// serialization of every keystroke on both sides of the IPC boundary. The
// write itself happens on the session's writer thread; `send` never blocks,
// so a shell that stopped reading stdin cannot freeze IPC.
#[tauri::command]
pub fn pty_write(
    state: tauri::State<PtyState>,
    request: tauri::ipc::Request,
) -> Result<(), String> {
    let id: u32 = request
        .headers()
        .get("x-pty-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "pty_write: missing x-pty-id header".to_string())?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("pty_write: expected raw body".to_string());
    };
    let session = state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("pty_write: unknown id={id}");
            "no session".to_string()
        })?;
    session.writer.send(bytes.to_vec()).map_err(|_| {
        // Writer thread exited: the child is dead and the session is on its
        // way out; the frontend will see the exit event.
        log::debug!("pty_write id={id}: writer channel closed");
        "writer closed".to_string()
    })
}

#[tauri::command]
pub fn pty_resize(
    state: tauri::State<PtyState>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let session = state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("pty_resize: unknown id={id}");
            "no session".to_string()
        })?;
    let result = session
        .master
        .lock()
        .unwrap()
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| {
            log::warn!("pty_resize id={id} failed: {e}");
            e.to_string()
        });
    result
}

#[tauri::command]
pub fn pty_close(state: tauri::State<PtyState>, id: u32) -> Result<(), String> {
    let session = state.sessions.write().unwrap().remove(&id);
    if let Some(s) = session {
        if let Err(e) = s.killer.lock().unwrap().kill() {
            // Non-fatal: the child may already have exited on its own (e.g. the
            // user ran `exit`). Log so this isn't invisible during debugging.
            log::debug!("pty_close: kill id={id} returned {e}");
        }
        log::info!("pty closed id={id}");
        // Detached: on Windows `ClosePseudoConsole` can block until conhost
        // drains, which would freeze this Tauri worker thread and stall IPC.
        thread::Builder::new()
            .name(format!("kite-pty-drop-{id}"))
            .spawn(move || {
                let t0 = std::time::Instant::now();
                session::drop_session(s);
                log::info!(
                    "pty session id={id} dropped in {}ms",
                    t0.elapsed().as_millis()
                );
            })
            .expect("spawn pty drop thread");
    } else {
        log::debug!("pty_close: unknown id={id}");
    }
    Ok(())
}

#[tauri::command]
pub fn pty_has_foreground_process(state: tauri::State<PtyState>, id: u32) -> Result<bool, String> {
    let sessions = state.sessions.read().unwrap();
    let session = sessions.get(&id).ok_or_else(|| {
        log::warn!("pty_has_foreground_process: unknown session id={id}");
        "no session".to_string()
    })?;
    let shell_pid = session.shell_pid;
    if shell_pid == 0 {
        return Ok(false);
    }
    // The Job Object knows the whole tree: cmd -> node -> npm shows up here,
    // where a direct-children scan misses it.
    #[cfg(windows)]
    return Ok(windows_job_or_children(session));
    #[cfg(unix)]
    Ok(shell_has_children(shell_pid))
}

// Foreground-only check for the renderer hibernation path: true while a job
// owns the tty (tcgetpgrp != shell pgid). Stricter and cheaper than
// pty_has_foreground_process, which counts background children too.
#[tauri::command]
pub fn pty_has_foreground_job(state: tauri::State<PtyState>, id: u32) -> Result<bool, String> {
    let sessions = state.sessions.read().unwrap();
    let session = sessions.get(&id).ok_or_else(|| {
        log::warn!("pty_has_foreground_job: unknown session id={id}");
        "no session".to_string()
    })?;
    let shell_pid = session.shell_pid;
    if shell_pid == 0 {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        let leader = session.master.lock().unwrap().process_group_leader();
        Ok(matches!(leader, Some(pid) if pid > 0 && pid as u32 != shell_pid))
    }
    #[cfg(windows)]
    Ok(windows_job_or_children(session))
}

// On Windows both foreground checks degrade to "does anything besides the
// shell still run in the job": the Job Object count when available, falling
// back to a direct-children scan. There is no tcgetpgrp equivalent.
#[cfg(windows)]
fn windows_job_or_children(session: &Session) -> bool {
    let shell_pid = session.shell_pid;
    if let Some(job) = session.job.as_ref() {
        return match job.process_count() {
            Ok(count) => count > 1,
            Err(e) => {
                log::debug!("job process_count failed pid={shell_pid}: {e}");
                shell_has_children(shell_pid)
            }
        };
    }
    shell_has_children(shell_pid)
}

// pgrep -P exits 0 when shell_pid has at least one child, 1 when none.
#[cfg(unix)]
fn shell_has_children(shell_pid: u32) -> bool {
    std::process::Command::new("pgrep")
        .args(["-P", &shell_pid.to_string()])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn shell_has_children(shell_pid: u32) -> bool {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32First, Process32Next, PROCESSENTRY32, TH32CS_SNAPPROCESS,
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut entry: PROCESSENTRY32 = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32>() as u32;
        let mut found = false;
        if Process32First(snapshot, &mut entry) != 0 {
            loop {
                if entry.th32ParentProcessID == shell_pid {
                    found = true;
                    break;
                }
                if Process32Next(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
        found
    }
}

// A fresh webview load orphans the previous frontend's sessions in this still
// running process; reap them on boot before any new tab spawns.
//
// The label comes from the injected window rather than from a parameter: this
// command exists so a reloading page can clean up after itself, and a window
// must never be able to reap another window's shells. Secondary windows share
// one app-wide `PtyState`, so a label that the caller controls would let any
// webview kill every terminal in the process.
#[tauri::command]
pub fn pty_reap_for_label(
    state: tauri::State<PtyState>,
    window: tauri::WebviewWindow,
) -> Result<usize, String> {
    Ok(reap_for_label(state.inner(), window.label()))
}

/// Drain every session owned by `owner_label` out of `sessions`.
///
/// Split out from [`reap_for_label`] so the ownership filter is testable
/// without a live PTY: the whole point of the command is that it never touches
/// another window's sessions.
fn drain_owned_by<T>(
    sessions: &mut HashMap<u32, T>,
    owner_label: impl Fn(&T) -> &str,
    label: &str,
) -> Vec<(u32, T)> {
    sessions
        .extract_if(|_, session| owner_label(session) == label)
        .collect()
}

/// Kill every session owned by `label`.
///
/// Shared with the window-destroyed hook in `lib.rs`, where the webview is
/// already gone and no command can be invoked.
pub(crate) fn reap_for_label(state: &PtyState, label: &str) -> usize {
    let mut opening = state.opening.lock().unwrap();
    opening.retain(|_, owner| owner != label);
    let drained = drain_owned_by(
        &mut state.sessions.write().unwrap(),
        |session| session.owner_label.as_str(),
        label,
    );
    drop(opening);
    let count = drained.len();
    for (id, s) in drained {
        if let Err(e) = s.killer.lock().unwrap().kill() {
            log::debug!("pty_reap_for_label: kill id={id} returned {e}");
        }
        thread::Builder::new()
            .name(format!("kite-pty-drop-{id}"))
            .spawn(move || session::drop_session(s))
            .expect("spawn pty drop thread");
    }
    if count > 0 {
        log::info!("pty_reap_for_label({label}): reaped {count} session(s)");
    }
    count
}

// Async so a first, uncached enumeration (which may wait on a slow or
// wedged wsl.exe) occupies a blocking worker instead of the UI/IPC thread.
#[tauri::command]
pub async fn pty_list_shells() -> Vec<shell_init::ShellInfo> {
    tauri::async_runtime::spawn_blocking(shell_init::list_shells)
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{drain_owned_by, reap_for_label, PtyState};

    #[test]
    fn reaping_cancels_only_in_flight_opens_from_the_old_window() {
        let state = PtyState::default();
        let old = state.begin_open("main");
        let other = state.begin_open("main-2");
        reap_for_label(&state, "main");
        let fresh = state.begin_open("main");
        let opening = state.opening.lock().unwrap();
        assert!(!opening.contains_key(&old));
        assert!(opening.contains_key(&other));
        assert!(opening.contains_key(&fresh));
    }

    /// Stand-in for a session: only the owner label matters to the filter.
    fn sessions(pairs: &[(u32, &'static str)]) -> std::collections::HashMap<u32, String> {
        pairs
            .iter()
            .map(|(id, label)| (*id, (*label).to_string()))
            .collect()
    }

    #[test]
    fn reaps_only_sessions_owned_by_the_given_label() {
        let mut map = sessions(&[(1, "main"), (2, "main-2"), (3, "main")]);
        let drained = drain_owned_by(&mut map, |label| label.as_str(), "main-2");

        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].0, 2);
        // The other window's shells must survive: this is the whole point of
        // scoping the command to the calling window instead of draining all.
        assert_eq!(map.len(), 2);
        assert!(map.contains_key(&1));
        assert!(map.contains_key(&3));
    }

    #[test]
    fn reaping_an_unknown_label_removes_nothing() {
        let mut map = sessions(&[(1, "main"), (2, "main-2")]);
        assert_eq!(
            drain_owned_by(&mut map, |label| label.as_str(), "main-9").len(),
            0
        );
        assert_eq!(map.len(), 2);
    }

    #[test]
    fn reaping_is_not_a_prefix_match() {
        // "main-2" must not take down "main-20" or "main".
        let mut map = sessions(&[(1, "main"), (2, "main-2"), (3, "main-20")]);
        let drained = drain_owned_by(&mut map, |label| label.as_str(), "main-2");

        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].0, 2);
        assert!(map.contains_key(&1));
        assert!(map.contains_key(&3));
    }
}
