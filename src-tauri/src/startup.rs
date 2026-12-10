//! Start-up helpers for the bundled server (BUG-039): wait for the ready line or an
//! early exit, keep the last lines of stderr, and run a command with a time limit.
//!
//! This file uses only std and serde, never Tauri, so its tests build without the
//! desktop toolchain: `cargo test` in src-tauri, or a scratch crate that includes this
//! file with `#[path]` (see docs/HANDOFF-apollo.md).

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;

pub(crate) const READY_PREFIX: &str = "ORCHEDEV_READY ";
/// Lines of server stderr kept for the start-up error dialog.
pub(crate) const TAIL_LINES: usize = 20;
/// How often `wait_ready_or_exit` checks whether the server has exited.
const EXIT_POLL: Duration = Duration::from_millis(250);
/// How long an error waits for the stderr reader to catch up with a dead server.
const TAIL_GRACE: Duration = Duration::from_secs(1);
/// Used when the login shell gives no PATH and the app's own PATH is empty.
const BASE_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
const EXTRA_PATH: &str = "/opt/homebrew/bin:/usr/local/bin";

#[derive(Deserialize, Debug)]
pub(crate) struct Ready {
    pub port: u16,
    pub token: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StartError {
    Exited { code: Option<i32>, signal: Option<i32> },
    Timeout,
}

/// The `Ready` payload of an `ORCHEDEV_READY {...}` line, or `None` for any other line.
pub(crate) fn parse_ready(line: &str) -> Option<Ready> {
    serde_json::from_str(line.strip_prefix(READY_PREFIX)?).ok()
}

fn exited(status: ExitStatus) -> StartError {
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    };
    #[cfg(not(unix))]
    let signal = None;
    StartError::Exited { code: status.code(), signal }
}

/// Waits for the ready line, but gives up as soon as the server process has exited
/// (checked every 250 ms) instead of sitting out the whole timeout.
pub(crate) fn wait_ready_or_exit(
    rx: &Receiver<Ready>,
    child: &Mutex<Child>,
    timeout: Duration,
) -> Result<Ready, StartError> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(EXIT_POLL.min(left)) {
            Ok(ready) => return Ok(ready),
            // stdout closed: the server is exiting; don't spin while try_wait catches up
            Err(RecvTimeoutError::Disconnected) => std::thread::sleep(EXIT_POLL.min(left)),
            Err(RecvTimeoutError::Timeout) => {}
        }
        if let Ok(Some(status)) = child.lock().unwrap().try_wait() {
            return Err(exited(status));
        }
        if Instant::now() >= deadline {
            return Err(StartError::Timeout);
        }
    }
}

/// Reads `src` line by line on its own thread and hands each line to `on_line`.
/// The returned receiver gets `()` (or disconnects) once the stream has ended.
pub(crate) fn spawn_line_reader<R, F>(src: R, mut on_line: F) -> Receiver<()>
where
    R: Read + Send + 'static,
    F: FnMut(String) + Send + 'static,
{
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(src).lines().map_while(Result::ok) {
            on_line(line);
        }
        let _ = done_tx.send(());
    });
    done_rx
}

pub(crate) fn push_tail(tail: &Mutex<VecDeque<String>>, line: String) {
    let mut q = tail.lock().unwrap();
    while q.len() >= TAIL_LINES {
        q.pop_front();
    }
    q.push_back(line);
}

/// The text for the start-up error dialog (and the log).
pub(crate) fn start_error_message(err: &StartError, tail: &[String], macos: bool) -> String {
    match err {
        StartError::Timeout => "the workbench server did not report ready in time".to_string(),
        StartError::Exited { code, signal } => {
            let how = match (code, signal) {
                (Some(c), Some(s)) => format!("exit code {c} / signal {s}"),
                (Some(c), None) => format!("exit code {c}"),
                (None, Some(s)) => format!("signal {s}"),
                (None, None) => "no exit code".to_string(),
            };
            let last = if tail.is_empty() { "(no output)".to_string() } else { tail.join("\n") };
            let mut msg = format!(
                "The workbench server stopped while starting ({how}).\n\nLast output:\n{last}"
            );
            if macos && *signal == Some(5) {
                msg.push_str(
                    "\n\nThis usually means macOS blocked the bundled Node. See the README's Mac section.",
                );
            }
            msg
        }
    }
}

/// Builds the error message once the stderr reader has caught up: a server that dies
/// at once usually exits before its last stderr lines have been read.
pub(crate) fn finish_start_error(
    err: &StartError,
    stderr_done: &Receiver<()>,
    tail: &Mutex<VecDeque<String>>,
    macos: bool,
) -> String {
    if matches!(err, StartError::Exited { .. }) {
        let _ = stderr_done.recv_timeout(TAIL_GRACE);
    }
    let lines: Vec<String> = tail.lock().unwrap().iter().cloned().collect();
    start_error_message(err, &lines, macos)
}

/// Runs `cmd` with stdout (and stderr, unless the caller set it) captured, for at most
/// `timeout`. On timeout the child is killed and `None` is returned.
pub(crate) fn run_with_timeout(mut cmd: Command, timeout: Duration) -> Option<Output> {
    cmd.stdout(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    wait_with_timeout(&mut child, timeout)
}

/// `run_with_timeout` for a child that is already running. The pipes are read on
/// their own threads, so a child that writes a lot can't fill a pipe and stall.
pub(crate) fn wait_with_timeout(child: &mut Child, timeout: Duration) -> Option<Output> {
    let deadline = Instant::now() + timeout;
    let stdout = child.stdout.take().map(read_all_on_thread);
    let stderr = child.stderr.take().map(read_all_on_thread);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // a grandchild may still hold the pipe open: don't wait for it for long
                let grace = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(200));
                let collect = |rx: Option<Receiver<Vec<u8>>>| {
                    rx.and_then(|rx| rx.recv_timeout(grace).ok()).unwrap_or_default()
                };
                return Some(Output { status, stdout: collect(stdout), stderr: collect(stderr) });
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn read_all_on_thread<R: Read + Send + 'static>(mut src: R) -> Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = src.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    rx
}

/// The PATH for the server on macOS: the login shell's, or, when that timed out or
/// printed nothing, the app's own PATH plus the Homebrew folders. Never starts with an
/// empty entry (an empty entry means "the current folder").
pub(crate) fn pick_path(login_shell: Option<&Output>, own_path: &str) -> String {
    if let Some(out) = login_shell {
        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !p.is_empty() {
            return p;
        }
    }
    let own = own_path.trim_matches(':');
    let base = if own.is_empty() { BASE_PATH } else { own };
    format!("{base}:{EXTRA_PATH}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;
    use std::sync::Arc;

    fn node(script: &str) -> Command {
        let mut c = Command::new("node");
        c.args(["-e", script]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        c
    }

    fn kill(child: &Mutex<Child>) {
        let mut g = child.lock().unwrap();
        let _ = g.kill();
        let _ = g.wait();
    }

    // T1: a server that exits at once is reported within 2 s, with its exit code,
    // even though the timeout is much longer.
    #[test]
    fn t1_early_exit_is_reported_quickly() {
        let child = Mutex::new(node("process.exit(3)").spawn().expect("spawn node"));
        let (_tx, rx) = mpsc::channel::<Ready>();
        let t = Instant::now();
        let res = wait_ready_or_exit(&rx, &child, Duration::from_secs(10));
        assert_eq!(res.unwrap_err(), StartError::Exited { code: Some(3), signal: None });
        assert!(t.elapsed() < Duration::from_secs(2), "took {:?}", t.elapsed());
    }

    // T2: a server that never gets ready and doesn't exit times out.
    #[test]
    fn t2_sleeping_server_times_out() {
        let child = Mutex::new(node("setTimeout(()=>{},60000)").spawn().expect("spawn node"));
        let (_tx, rx) = mpsc::channel::<Ready>();
        let t = Instant::now();
        let res = wait_ready_or_exit(&rx, &child, Duration::from_secs(1));
        kill(&child);
        assert_eq!(res.unwrap_err(), StartError::Timeout);
        assert!(t.elapsed() >= Duration::from_secs(1) && t.elapsed() < Duration::from_secs(3));
    }

    // T3: a real READY line, read by the shipped reader and parser, gives Ready.
    #[test]
    fn t3_ready_line_gives_ready() {
        let mut c = node(r#"console.log('starting'); console.log('ORCHEDEV_READY {"port":1,"token":"t"}'); setTimeout(()=>{},60000)"#);
        c.stdout(Stdio::piped());
        let mut proc = c.spawn().expect("spawn node");
        let stdout = proc.stdout.take().unwrap();
        let child = Mutex::new(proc);
        let (tx, rx) = mpsc::channel();
        let _done = spawn_line_reader(stdout, move |line| {
            if let Some(r) = parse_ready(&line) {
                let _ = tx.send(r);
            }
        });
        let res = wait_ready_or_exit(&rx, &child, Duration::from_secs(10));
        kill(&child);
        let ready = res.expect("expected Ready");
        assert_eq!((ready.port, ready.token.as_str()), (1, "t"));
    }

    #[test]
    fn t3b_parse_ready_rejects_other_lines() {
        assert!(parse_ready("starting").is_none());
        assert!(parse_ready("ORCHEDEV_READY not-json").is_none());
        assert!(parse_ready(r#"ORCHEDEV_NOTIFY {"port":1,"token":"t"}"#).is_none());
    }

    // T4: a command that hangs is killed at the time limit.
    #[test]
    fn t4_run_with_timeout_kills_a_hung_child() {
        let mut child = node("setTimeout(()=>{},60000)").stdout(Stdio::piped()).spawn().expect("spawn node");
        let t = Instant::now();
        assert!(wait_with_timeout(&mut child, Duration::from_millis(500)).is_none());
        assert!(t.elapsed() < Duration::from_secs(5), "took {:?}: child not killed", t.elapsed());
        assert!(child.try_wait().expect("try_wait").is_some(), "child still running");
    }

    // T4b: a quick command returns its output.
    #[test]
    fn t4b_run_with_timeout_returns_output() {
        let out = run_with_timeout(node("process.stdout.write('/usr/bin:/bin')"), Duration::from_secs(10))
            .expect("finished in time");
        assert!(out.status.success());
        assert_eq!(out.stdout, b"/usr/bin:/bin");
    }

    // T4c: a command that writes more than a pipe holds still finishes (pipes drained).
    #[test]
    fn t4c_run_with_timeout_drains_big_output() {
        let out = run_with_timeout(node("process.stdout.write('x'.repeat(300000))"), Duration::from_secs(10))
            .expect("finished in time");
        assert_eq!(out.stdout.len(), 300000);
    }

    // T5: the tail keeps the last 20 of 30 lines.
    #[test]
    fn t5_tail_keeps_last_20_lines() {
        let tail = Mutex::new(VecDeque::new());
        for i in 1..=30 {
            push_tail(&tail, format!("line {i}"));
        }
        let q = tail.lock().unwrap();
        assert_eq!(q.len(), 20);
        assert_eq!(q.front().unwrap(), "line 11");
        assert_eq!(q.back().unwrap(), "line 30");
    }

    /// A stderr pipe that delivers its text only after a delay, like a reader thread
    /// that hasn't caught up with a server that already exited.
    struct SlowReader {
        data: io::Cursor<Vec<u8>>,
        delay: Option<Duration>,
    }
    impl Read for SlowReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if let Some(d) = self.delay.take() {
                std::thread::sleep(d);
            }
            self.data.read(buf)
        }
    }

    // T6: the dialog shows the server's last stderr lines even when they arrive after
    // the exit was noticed.
    #[test]
    fn t6_error_waits_for_the_stderr_tail() {
        let child = Mutex::new(node("process.exit(1)").spawn().expect("spawn node"));
        let (_tx, rx) = mpsc::channel::<Ready>();
        let err = wait_ready_or_exit(&rx, &child, Duration::from_secs(10)).unwrap_err();
        // the exit is known; the stderr lines only arrive 300 ms later
        let tail = Arc::new(Mutex::new(VecDeque::new()));
        let t2 = tail.clone();
        let src = SlowReader {
            data: io::Cursor::new(b"Error: Cannot find module 'x'\n    at load (launcher.js:1)\n".to_vec()),
            delay: Some(Duration::from_millis(300)),
        };
        let done = spawn_line_reader(src, move |l| push_tail(&t2, l));
        let msg = finish_start_error(&err, &done, &tail, false);
        assert!(msg.starts_with("The workbench server stopped while starting (exit code 1)."), "{msg}");
        assert!(msg.contains("Last output:\nError: Cannot find module 'x'\n    at load (launcher.js:1)"), "{msg}");
    }

    #[test]
    fn t7_messages() {
        let sig5 = StartError::Exited { code: None, signal: Some(5) };
        let hint = "macOS blocked the bundled Node";
        assert!(start_error_message(&sig5, &[], true).contains(hint));
        assert!(start_error_message(&sig5, &[], true).contains("(signal 5)"));
        assert!(start_error_message(&sig5, &[], true).contains("Last output:\n(no output)"));
        assert!(!start_error_message(&sig5, &[], false).contains(hint));
        let sig9 = StartError::Exited { code: None, signal: Some(9) };
        assert!(!start_error_message(&sig9, &[], true).contains(hint));
        assert_eq!(
            start_error_message(&StartError::Timeout, &["x".into()], true),
            "the workbench server did not report ready in time"
        );
    }

    #[test]
    fn t8_pick_path() {
        let out = |s: &str| run_with_timeout(node(&format!("process.stdout.write({s:?})")), Duration::from_secs(10)).unwrap();
        assert_eq!(pick_path(Some(&out("  /a/bin:/b  ")), "/own"), "/a/bin:/b");
        assert_eq!(pick_path(Some(&out("")), "/own"), "/own:/opt/homebrew/bin:/usr/local/bin");
        assert_eq!(pick_path(None, "/own:"), "/own:/opt/homebrew/bin:/usr/local/bin");
        assert_eq!(pick_path(None, ""), "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin");
    }
}
