use std::mem;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

const COALESCE: Duration = Duration::from_millis(4);
const MAX_PENDING: usize = 4 * 1024 * 1024;
const OVERFLOW_NOTICE: &[u8] = b"\x1bc\x1b[2m[kite: dropped output due to backpressure]\x1b[0m\r\n";

#[cfg(windows)]
const REPAINT_WAIT: Duration = Duration::from_millis(40);

#[derive(Default)]
struct Pending {
    bytes: Vec<u8>,
    finished: bool,
    #[cfg(windows)]
    last_sync_end: Option<std::time::Instant>,
}

#[derive(Default)]
pub(super) struct OutputQueue {
    pending: Mutex<Pending>,
    changed: Condvar,
}

impl OutputQueue {
    /// Returns the number of old bytes dropped, or None after the final drain.
    pub(super) fn push(&self, bytes: &[u8]) -> Option<usize> {
        let mut pending = self.pending.lock().unwrap();
        if pending.finished {
            return None;
        }
        let mut dropped = 0;
        if pending.bytes.len() + bytes.len() > MAX_PENDING {
            dropped = pending.bytes.len();
            pending.bytes.clear();
            pending.bytes.extend_from_slice(OVERFLOW_NOTICE);
        }
        pending.bytes.extend_from_slice(bytes);
        self.changed.notify_one();
        Some(dropped)
    }

    pub(super) fn finish(&self) {
        self.pending.lock().unwrap().finished = true;
        self.changed.notify_all();
    }

    pub(super) fn next(&self) -> Option<Vec<u8>> {
        let pending = self.pending.lock().unwrap();
        let mut pending = self
            .changed
            .wait_while(pending, |p| p.bytes.is_empty() && !p.finished)
            .unwrap();
        if pending.bytes.is_empty() {
            return None;
        }
        if !pending.finished {
            drop(pending);
            std::thread::sleep(COALESCE);
            pending = self.pending.lock().unwrap();
        }
        #[cfg(windows)]
        {
            // ConPTY can emit DECRST 2026 before the cells it redraws. A real
            // Codex repaint delivered EL one or two display frames before the
            // text. The end marker can also land in the preceding IPC batch.
            // Share one IPC write with the following payload if it arrives in
            // time. A query, echo, close, or deadline releases the batch.
            let just_ended = pending
                .last_sync_end
                .is_some_and(|at| at.elapsed() <= REPAINT_WAIT);
            pending = self.wait_for_repaint(pending, just_ended, REPAINT_WAIT);
            pending.last_sync_end = pending
                .bytes
                .ends_with(b"\x1b[?2026l")
                .then(std::time::Instant::now);
        }
        Some(mem::take(&mut pending.bytes))
    }

    #[cfg(any(windows, test))]
    fn wait_for_repaint<'a>(
        &self,
        pending: std::sync::MutexGuard<'a, Pending>,
        just_ended: bool,
        budget: Duration,
    ) -> std::sync::MutexGuard<'a, Pending> {
        if pending.finished || !is_synchronized_erase(&pending.bytes, just_ended) {
            return pending;
        }
        self.changed
            .wait_timeout_while(pending, budget, |p| {
                !p.finished && is_synchronized_erase(&p.bytes, just_ended)
            })
            .unwrap()
            .0
    }
}

#[cfg(any(windows, test))]
fn is_synchronized_erase(mut bytes: &[u8], mut ended: bool) -> bool {
    if bytes.len() > 512 {
        return false;
    }
    let mut erased = false;
    while !bytes.is_empty() {
        let Some(csi) = bytes.strip_prefix(b"\x1b[") else {
            return false;
        };
        let Some(end) = csi.iter().position(|b| (0x40..=0x7e).contains(b)) else {
            return false;
        };
        let params = &csi[..end];
        match (csi[end], params) {
            (b'J' | b'K', b"" | b"0" | b"1" | b"2") => erased = true,
            (b'l', b"?2026") => ended = true,
            (b'h', b"?2026") => ended = false,
            (b'h' | b'l', b"?25") => {}
            (b'H' | b'f' | b'G' | b'A'..=b'D' | b'm', p)
                if p.iter().all(|b| b.is_ascii_digit() || *b == b';') => {}
            _ => return false,
        }
        bytes = &csi[end + 1..];
    }
    erased && ended
}

#[cfg(test)]
mod tests {
    use super::*;

    const ERASE: &[u8] = b"\x1b[24;2H\x1b[K\x1b[32;3H\x1b[?25h\x1b[?2026h\x1b[?2026l";

    #[test]
    fn waits_only_for_control_only_synchronized_erasures() {
        assert!(is_synchronized_erase(ERASE, false));
        assert!(is_synchronized_erase(b"\x1b[?2026l\x1b[H\x1b[2J", false));
        let split = b"\x1b[?25l\x1b[24;2H\x1b[K\x1b[32;3H\x1b[?25h";
        assert!(is_synchronized_erase(split, true));
        assert!(!is_synchronized_erase(split, false));
        for suffix in [
            b"a".as_slice(),
            b"\x1b[6n",
            b"\x1b[c",
            b"\x1b]11;?\x07",
            b"\x1b[?1049l",
            b"\x1b[?2026h",
            b"\x1b[",
        ] {
            assert!(!is_synchronized_erase(&[ERASE, suffix].concat(), true));
        }
        assert!(!is_synchronized_erase(b"\x1b[1D\x1b[K", false));
        assert!(!is_synchronized_erase(b"\x1b[?2026h\x1b[?2026l", false));
        assert!(!is_synchronized_erase(&ERASE.repeat(20), true));
    }

    #[test]
    fn close_drains_the_last_update_once_and_rejects_late_writes() {
        let queue = OutputQueue::default();
        assert_eq!(queue.push(ERASE), Some(0));
        queue.push(b"replacement");
        queue.finish();
        assert_eq!(queue.next().unwrap(), [ERASE, b"replacement"].concat());
        assert_eq!(queue.next(), None);
        assert_eq!(queue.push(b"late"), None);
    }

    #[test]
    fn an_erase_with_no_replacement_still_reaches_the_terminal() {
        let queue = OutputQueue::default();
        queue.push(ERASE);
        assert_eq!(queue.next().as_deref(), Some(ERASE));
        queue.finish();
        assert!(queue.next().is_none());
    }

    #[cfg(windows)]
    #[test]
    fn only_the_immediately_preceding_batch_can_supply_a_sync_end() {
        let queue = OutputQueue::default();
        let end = b"\x1b]0;title\x07\x1b[?2026h\x1b[?2026l";
        queue.push(end);
        assert_eq!(queue.next().as_deref(), Some(end.as_slice()));
        assert!(queue.pending.lock().unwrap().last_sync_end.is_some());
        queue.push(b"echo");
        assert_eq!(queue.next().as_deref(), Some(b"echo".as_slice()));
        assert!(queue.pending.lock().unwrap().last_sync_end.is_none());
        queue.finish();
    }

    #[test]
    fn a_redraw_or_query_wakes_the_held_erase_without_reordering_it() {
        for next in [b"\x1b[24;3Hrestored".as_slice(), b"\x1b[6n", b"k"] {
            let queue = OutputQueue::default();
            queue.push(ERASE);
            std::thread::scope(|scope| {
                let pending = queue.pending.lock().unwrap();
                scope.spawn(|| queue.push(next));
                let ready = queue.wait_for_repaint(pending, false, Duration::from_secs(2));
                assert_eq!(ready.bytes, [ERASE, next].concat());
            });
        }
    }
}
