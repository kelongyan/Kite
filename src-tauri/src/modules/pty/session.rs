use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
#[cfg(any(windows, test))]
use std::time::Duration;
use std::time::Instant;

use portable_pty::{native_pty_system, ChildKiller, MasterPty, PtySize};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager};

use super::da_filter::DaFilter;
use super::output::OutputQueue;
use super::shell_init;

const READ_BUF: usize = 16 * 1024;

pub struct Session {
    // Field drop order is intentional. Rust drops fields top-to-bottom:
    //   1. `job` — on Windows, closing the Job HANDLE fires
    //      KILL_ON_JOB_CLOSE, terminating the pwsh tree before the master
    //      pipe drops. Without this, ClosePseudoConsole in `master`'s Drop
    //      can block waiting for conhost to drain pending output, freezing
    //      the Tauri worker thread that triggered the close.
    //   2. `killer` — best-effort kill (redundant on Windows once Job
    //      closed, but harmless and required on Unix where there is no Job).
    //   3. `writer` — drops the input sender; the writer thread exits once
    //      the channel closes and releases the master write handle. Bytes
    //      still queued may race the pseudoconsole close and fail with EPIPE;
    //      that is logged and harmless.
    //   4. `master` — last; ClosePseudoConsole on Windows. By now the child
    //      is dead and conhost has nothing left to drain.
    #[cfg(windows)]
    pub job: Option<super::job::PtyJob>,
    /// PID of the shell process. 0 means unknown; callers must skip checks when 0.
    pub shell_pid: u32,
    pub killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Input side of the per-session writer thread. `send` never blocks, so
    /// pty_write cannot freeze IPC even when the ConPTY input buffer is full.
    pub writer: mpsc::Sender<Vec<u8>>,
    pub master: Mutex<Box<dyn MasterPty + Send>>,
    // Set by the waiter once the child exits, so pty_open can reap a shell
    // that died before it was registered.
    pub(super) exited: Arc<AtomicBool>,
    /// Webview label that opened this session; used to reap PTYs when a
    /// secondary window is destroyed while the app keeps running.
    pub owner_label: String,
}

impl Drop for Session {
    fn drop(&mut self) {
        // If the session Arc is dropped without an explicit pty_close (e.g.
        // frontend disconnected, window crashed, dev HMR), the reader/flusher
        // threads would otherwise stay alive forever holding the child. Kill
        // the child here so the reader hits EOF and the threads unwind.
        if let Ok(mut k) = self.killer.lock() {
            let _ = k.kill();
        }
    }
}
// Serializes ConPTY create and close: overlapping pseudoconsole lifecycle
// calls corrupt the new console so its shell never pumps output (issue #356).
// The lock guards an external protocol, not invariants, so a poisoned lock is
// recovered from rather than cascading panics into every later spawn/close.
#[cfg(windows)]
static CONPTY_LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

#[cfg(windows)]
fn conpty_lock() -> std::sync::MutexGuard<'static, ()> {
    CONPTY_LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) fn drop_session(session: Arc<Session>) {
    #[cfg(windows)]
    let _guard = conpty_lock();
    drop(session);
}

struct ChildKillGuard {
    killer: Option<Box<dyn ChildKiller + Send + Sync>>,
}

impl ChildKillGuard {
    fn new(killer: Box<dyn ChildKiller + Send + Sync>) -> Self {
        Self {
            killer: Some(killer),
        }
    }

    fn disarm(&mut self) {
        self.killer = None;
    }
}

impl Drop for ChildKillGuard {
    fn drop(&mut self) {
        if let Some(mut k) = self.killer.take() {
            let _ = k.kill();
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn spawn(
    id: u32,
    app: AppHandle,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    shell: Option<String>,
    theme_mode: Option<String>,
    report_text_measurement: bool,
    on_data: Channel<Response>,
    on_exit: Channel<i32>,
    owner_label: String,
) -> Result<Arc<Session>, String> {
    #[cfg(windows)]
    let _spawn_guard = conpty_lock();

    let pty_system = native_pty_system();
    let size = PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = pty_system.openpty(size).map_err(|e| e.to_string())?;

    // portable-pty selects its process-wide Windows backend on first open.
    // Use the same ordered channel as the bytes, before starting the reader.
    #[cfg(windows)]
    if report_text_measurement {
        let header = format!(
            r#"{{"textMeasurement":"{}"}}"#,
            super::text_width::profile()
        );
        on_data
            .send(Response::new(header.to_owned()))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = report_text_measurement;

    let cmd = shell_init::build_command(cwd, shell, theme_mode)?;
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);

    // Kill the child if any of the pipe/thread setup below fails so the
    // spawned shell can't outlive an aborted pty_open. The guard stays armed
    // until every thread has spawned successfully.
    let mut guard = ChildKillGuard::new(child.clone_killer());
    let killer = child.clone_killer();
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let (writer_tx, writer_rx) = mpsc::channel::<Vec<u8>>();

    let shell_pid = child.process_id().unwrap_or(0);

    #[cfg(windows)]
    let job = match child.process_id() {
        Some(pid) => match super::job::PtyJob::create_for(pid) {
            Ok(j) => Some(j),
            Err(e) => {
                log::warn!("pty job-object setup failed for pid={pid}: {e}");
                None
            }
        },
        None => None,
    };

    let exited = Arc::new(AtomicBool::new(false));

    let session = Arc::new(Session {
        #[cfg(windows)]
        job,
        shell_pid,
        killer: Mutex::new(killer),
        writer: writer_tx.clone(),
        master: Mutex::new(pair.master),
        exited: exited.clone(),
        owner_label,
    });

    let pending = Arc::new(OutputQueue::default());
    let spawn_at = Instant::now();

    // Dedicated input thread. pty_write only queues bytes, so a shell that
    // stops reading stdin (a build, a TUI prompt) stalls this thread instead
    // of the IPC thread every keystroke arrives on.
    let writer_tx_da = writer_tx.clone();
    thread::Builder::new()
        .name("kite-pty-writer".into())
        .spawn(move || {
            for chunk in writer_rx {
                if let Err(e) = writer.write_all(&chunk) {
                    // EPIPE etc. means the child is gone; stop draining so
                    // queued input is dropped, not piled onto a dead pipe.
                    log::debug!("pty writer id={id} exiting: {e}");
                    break;
                }
            }
        })
        .map_err(|e| format!("spawn pty writer thread: {e}"))?;

    let mut first_byte = false;
    let pending_r = pending.clone();
    let reader_thread = thread::Builder::new()
        .name("kite-pty-reader".into())
        .spawn(move || {
            let mut buf = [0u8; READ_BUF];
            let mut filtered: Vec<u8> = Vec::with_capacity(READ_BUF);
            let mut da_filter = DaFilter::new();
            let mut dropped_bytes: u64 = 0;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if !first_byte {
                            first_byte = true;
                            log::debug!(
                                "pty first byte after {}ms",
                                spawn_at.elapsed().as_millis()
                            );
                        }
                        filtered.clear();
                        da_filter.process(&buf[..n], &mut filtered, |reply| {
                            let _ = writer_tx_da.send(reply.to_vec());
                        });
                        if filtered.is_empty() {
                            continue;
                        }
                        let Some(dropped) = pending_r.push(&filtered) else {
                            break;
                        };
                        dropped_bytes += dropped as u64;
                    }
                    Err(e) => {
                        log::debug!("pty reader ended: {e}");
                        break;
                    }
                }
            }
            pending_r.finish();
            if dropped_bytes > 0 {
                log::warn!("pty backpressure: dropped {dropped_bytes} bytes");
            }
        })
        .map_err(|e| format!("spawn pty reader thread: {e}"))?;

    let pending_f = pending.clone();
    let flusher = thread::Builder::new()
        .name("kite-pty-flusher".into())
        .spawn(move || {
            while let Some(chunk) = pending_f.next() {
                if let Err(e) = on_data.send(Response::new(chunk)) {
                    log::debug!("pty flusher exiting, channel closed: {e}");
                    pending_f.finish();
                    break;
                }
            }
        })
        .map_err(|e| format!("spawn pty flusher thread: {e}"))?;

    let app_waiter = app;
    let exited_w = exited;
    thread::Builder::new()
        .name("kite-pty-waiter".into())
        .spawn(move || {
            let code = match child.wait() {
                Ok(status) => status.exit_code() as i32,
                Err(e) => {
                    log::warn!("pty child wait failed: {e}");
                    -1
                }
            };
            exited_w.store(true, Ordering::Release);
            // Give the reader time to enqueue the console's final output.
            // The deadline only guards a stuck conhost: EOF normally lands
            // within milliseconds of the child exiting.
            #[cfg(windows)]
            {
                let deadline = Instant::now() + Duration::from_millis(300);
                while Instant::now() < deadline && !reader_thread.is_finished() {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            #[cfg(not(windows))]
            if let Err(e) = reader_thread.join() {
                log::error!("pty reader thread panicked: {e:?}");
            }
            pending.finish();
            // Keep the flusher as the sole sender. Exit follows the last data
            // even when the final payload was waiting for a matching repaint.
            if flusher.join().is_err() {
                log::error!("pty flusher thread panicked: {id}");
            }
            if let Err(e) = on_exit.send(code) {
                log::debug!("pty exit send failed (channel closed): {e}");
            }
            if let Some(state) = app_waiter.try_state::<super::PtyState>() {
                if let Some(s) = state.take(id) {
                    drop_session(s);
                }
            }
        })
        .map_err(|e| format!("spawn pty waiter thread: {e}"))?;

    guard.disarm();
    Ok(session)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use portable_pty::CommandBuilder;

    #[test]
    fn drop_kills_child_process() {
        let pty_system = native_pty_system();
        let size = PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = pty_system.openpty(size).expect("openpty");

        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        cmd.arg("sleep 30");
        let mut child = pair.slave.spawn_command(cmd).expect("spawn");
        drop(pair.slave);

        let killer = child.clone_killer();
        let session = Arc::new(Session {
            shell_pid: child.process_id().unwrap_or(0),
            killer: Mutex::new(killer),
            writer: mpsc::channel().0,
            master: Mutex::new(pair.master),
            exited: Arc::new(AtomicBool::new(false)),
            owner_label: "main".to_string(),
        });

        assert!(
            child.try_wait().unwrap().is_none(),
            "child must be alive before drop",
        );

        drop(session);

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut exited = false;
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(exited, "child still running 2s after Session drop");
    }

    #[test]
    fn drop_session_succeeds_after_child_already_exited() {
        let pty_system = native_pty_system();
        let size = PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = pty_system.openpty(size).expect("openpty");

        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        cmd.arg("exit 0");
        let mut child = pair.slave.spawn_command(cmd).expect("spawn");
        drop(pair.slave);
        let _ = child.wait();

        let killer = child.clone_killer();
        let session = Arc::new(Session {
            shell_pid: 0,
            killer: Mutex::new(killer),
            writer: mpsc::channel().0,
            master: Mutex::new(pair.master),
            exited: Arc::new(AtomicBool::new(false)),
            owner_label: "main".to_string(),
        });

        drop_session(session);
    }
}
