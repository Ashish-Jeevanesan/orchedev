//! Starts, watches and stops the bundled Node.js workbench server.

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::startup::{
    finish_start_error, parse_ready, pick_path, push_tail, run_with_timeout, spawn_line_reader, wait_ready_or_exit,
    Ready,
};
use crate::AppState;

const NOTIFY_PREFIX: &str = "ORCHEDEV_NOTIFY ";
const READY_TIMEOUT: Duration = Duration::from_secs(45);
/// macOS before the first successful start: Gatekeeper scans the bundled Node (BUG-039).
const FIRST_START_TIMEOUT_MAC: Duration = Duration::from_secs(120);
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(5);
/// Written after the first successful start; until then macOS gets the longer timeout.
const STARTED_OK_MARKER: &str = ".started_ok";
const STOP_TIMEOUT: Duration = Duration::from_secs(8);

pub struct ServerHandle {
    child: Arc<Mutex<Child>>,
    port: Option<u16>,
    token: Option<String>,
}

#[derive(Deserialize)]
struct NotifyPayload {
    #[allow(dead_code)]
    tag: Option<String>,
    title: Option<String>,
    body: Option<String>,
}

/// Where OrcheDev keeps its state (queue database, profiles, logs) and the default
/// project folder. `ORCHEDEV_HOME` overrides it.
pub fn data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(p) = std::env::var("ORCHEDEV_HOME") {
        if !p.trim().is_empty() {
            return plain_path(PathBuf::from(p));
        }
    }
    let home = app
        .path()
        .home_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    plain_path(home).join("OrcheDev")
}

/// Windows APIs (and Tauri's resource_dir) can return "verbatim" paths such as
/// `\\?\C:\Users\...`. Node.js cannot start a script from such a path (it fails with
/// `EISDIR: illegal operation on a directory, lstat 'C:'`), so turn them back into
/// ordinary paths before handing them to the server.
pub fn plain_path(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        let b = rest.as_bytes();
        if b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
            return PathBuf::from(rest);
        }
    }
    p
}

fn node_binary() -> PathBuf {
    // Tauri places `externalBin` sidecars next to the main executable.
    let exe = std::env::current_exe().unwrap_or_default();
    let dir = plain_path(exe.parent().map(Path::to_path_buf).unwrap_or_default());
    if cfg!(windows) {
        dir.join("node.exe")
    } else {
        dir.join("node")
    }
}

fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("ORCHEDEV_APP_DIR") {
        // Development override: run the server straight from a source checkout.
        return Ok(plain_path(PathBuf::from(p)));
    }
    let res = app
        .path()
        .resource_dir()
        .map_err(|e| format!("resource folder not found: {e}"))?;
    Ok(plain_path(res).join("app"))
}

/// GUI apps on macOS start with a minimal PATH; borrow the login shell's so the agent
/// CLIs (claude, gemini, codex) installed via Homebrew or npm are found. A shell that
/// hangs (a slow profile, a prompt) gets 5 s; then the app's PATH plus Homebrew is used.
fn login_shell_path(log: &Arc<Mutex<LogState>>) -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let start = Instant::now();
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = Command::new(&shell);
    cmd.args(["-ilc", "printf '%s' \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    let out = run_with_timeout(cmd, LOGIN_SHELL_TIMEOUT);
    let path = pick_path(out.as_ref(), &std::env::var("PATH").unwrap_or_default());
    write_log(
        log,
        "",
        &format!(
            "login shell PATH ({shell}): {} ms, timed out: {}, used: {path}",
            start.elapsed().as_millis(),
            out.is_none()
        ),
    );
    Some(path)
}

fn write_start_header(
    log: &Arc<Mutex<LogState>>,
    version: &str,
    os: &str,
    arch: &str,
    node: &Path,
    app_dir: &Path,
    data: &Path,
) {
    let header = format!(
        "=== OrcheDev {} starting: os={} arch={} node={} app={} data={} ===",
        version,
        os,
        arch,
        node.display(),
        app_dir.display(),
        data.display()
    );
    write_log(log, "", &header);
}

struct LogState {
    file: Option<File>,
    dir: PathBuf,
    bytes_written: u64,
}

fn open_log_state(data: &Path) -> LogState {
    let dir = data.join("logs");
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("desktop.log");
    // Keep the log from growing without bound. Rotate desktop.log.1 -> desktop.log.2
    // first so the previous session's log is preserved rather than overwritten.
    if fs::metadata(&path).map(|m| m.len() > 5 * 1024 * 1024).unwrap_or(false) {
        let log1 = dir.join("desktop.log.1");
        if log1.exists() {
            let _ = fs::rename(&log1, dir.join("desktop.log.2"));
        }
        let _ = fs::rename(&path, &log1);
    }
    let file = OpenOptions::new().create(true).append(true).open(&path).ok();
    let bytes_written = file.as_ref().and_then(|f| f.metadata().ok()).map(|m| m.len()).unwrap_or(0);
    LogState { file, dir, bytes_written }
}

fn fail(app: &AppHandle, message: String) {
    // every start error goes into the log too, whatever step failed
    let data = data_dir(app);
    write_log(&Arc::new(Mutex::new(open_log_state(&data))), "", &format!("start failed: {message}"));
    let log = data.join("logs").join("desktop.log");
    let app2 = app.clone();
    app.dialog()
        .message(format!("{message}\n\nDetails are in {}", log.display()))
        .title("OrcheDev could not start")
        .kind(MessageDialogKind::Error)
        .show(move |_| app2.exit(1));
}

pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        if let Err(e) = start_inner(&app) {
            fail(&app, e);
        }
    });
}

fn start_inner(app: &AppHandle) -> Result<(), String> {
    let data = data_dir(app);
    fs::create_dir_all(&data).map_err(|e| format!("cannot create {}: {e}", data.display()))?;
    let app_dir = app_dir(app)?;
    let launcher = app_dir.join("server").join("launcher.js");
    if !launcher.exists() {
        return Err(format!("server files missing: {}", launcher.display()));
    }
    let node = match std::env::var("ORCHEDEV_NODE") {
        Ok(p) if !p.is_empty() => plain_path(PathBuf::from(p)),
        _ => node_binary(),
    };

    let log = Arc::new(Mutex::new(open_log_state(&data)));
    write_start_header(
        &log,
        &app.package_info().version.to_string(),
        std::env::consts::OS,
        std::env::consts::ARCH,
        &node,
        &app_dir,
        &data,
    );

    let mut cmd = Command::new(&node);
    cmd.arg(&launcher)
        .current_dir(&data)
        .env("HEADLESS", "1")
        .env("ORCHEDEV_DESKTOP", "1")
        .env("WORKBENCH_CWD", &data)
        .env("ORCHEDEV_VERSION", app.package_info().version.to_string())
        .stdin(Stdio::piped()) // closed when we exit -> the server shuts itself down
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = login_shell_path(&log) {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot start the workbench server ({}): {e}", node.display()))?;
    let stdout = child.stdout.take().ok_or("no server stdout")?;
    let stderr = child.stderr.take().ok_or("no server stderr")?;
    let child = Arc::new(Mutex::new(child));

    {
        let state = app.state::<AppState>();
        *state.server.lock().unwrap() = Some(ServerHandle {
            child: child.clone(),
            port: None,
            token: None,
        });
    }

    let tail = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_done = pipe_to_log(stderr, log.clone(), "[server:err] ", Some(tail.clone()));

    // Read stdout until the ready line, then keep logging the rest.
    let (tx, rx) = std::sync::mpsc::channel::<Ready>();
    {
        let log = log.clone();
        let app_handle = app.clone();
        // the reader ends with stdout, so nothing waits on this one
        let _ = spawn_line_reader(stdout, move |line| {
            if let Some(r) = parse_ready(&line) {
                let _ = tx.send(r);
                return; // never write the session token to the log
            }
            if let Some(json) = line.strip_prefix(NOTIFY_PREFIX) {
                handle_notify(&app_handle, json);
                return; // do not write notify lines to the log
            }
            // "Check for updates" in the web UI: a manual check, so it also reports
            // "up to date" and errors.
            if line.trim() == "ORCHEDEV_CHECK_UPDATES" {
                crate::updates::check_in_background(app_handle.clone(), true);
                return;
            }
            if line.trim() == "ORCHEDEV_INSTALL_UPDATE" {
                crate::updates::install_pending(app_handle.clone());
                return;
            }
            write_log(&log, "[server] ", &line);
        });
    }

    // Until the first successful start, macOS gets longer: Gatekeeper scans the bundled
    // Node on first launch (BUG-039).
    let marker = data.join(STARTED_OK_MARKER);
    let ready_timeout = if cfg!(target_os = "macos") && !marker.exists() {
        FIRST_START_TIMEOUT_MAC
    } else {
        READY_TIMEOUT
    };
    let ready = wait_ready_or_exit(&rx, &child, ready_timeout)
        .map_err(|e| finish_start_error(&e, &stderr_done, &tail, cfg!(target_os = "macos")))?;
    let _ = fs::write(&marker, b"ok\n");

    {
        let state = app.state::<AppState>();
        let mut guard = state.server.lock().unwrap();
        if let Some(h) = guard.as_mut() {
            h.port = Some(ready.port);
            h.token = Some(ready.token.clone());
        }
    }

    let url = format!("http://127.0.0.1:{}/#token={}", ready.port, ready.token);
    let url = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
    let window = app
        .get_webview_window("main")
        .ok_or("main window missing")?;
    window.navigate(url).map_err(|e| e.to_string())?;

    watch_exit(app.clone(), child);
    Ok(())
}

pub(crate) fn format_log_line(prefix: &str, line: &str) -> String {
    // Local time with its UTC offset, e.g. 2026-12-04T15:02:03.123+05:30
    let ts = chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, false);
    format!("[{ts}] {prefix}{line}\n")
}

fn write_log(log: &Arc<Mutex<LogState>>, prefix: &str, line: &str) {
    let mut state = log.lock().unwrap();
    let formatted = format_log_line(prefix, line);
    let bytes_len = formatted.len() as u64;

    if let Some(f) = state.file.as_mut() {
        let _ = f.write_all(formatted.as_bytes());
        let _ = f.flush();
        state.bytes_written += bytes_len;
    }

    if state.bytes_written >= 5 * 1024 * 1024 {
        rotate_runtime_log(&mut state);
    }
}

fn rotate_runtime_log(state: &mut LogState) {
    state.file = None;
    let path = state.dir.join("desktop.log");
    let log1 = state.dir.join("desktop.log.1");
    let log2 = state.dir.join("desktop.log.2");
    if log1.exists() {
        let _ = fs::rename(&log1, &log2);
    }
    if path.exists() {
        let _ = fs::rename(&path, &log1);
    }
    state.file = OpenOptions::new().create(true).append(true).open(&path).ok();
    state.bytes_written = state.file.as_ref().and_then(|f| f.metadata().ok()).map(|m| m.len()).unwrap_or(0);
}

/// Copies `src` into the log line by line; with `tail`, also keeps the last lines for
/// the start-up error dialog. The receiver fires when `src` has ended.
fn pipe_to_log<R: Read + Send + 'static>(
    src: R,
    log: Arc<Mutex<LogState>>,
    prefix: &'static str,
    tail: Option<Arc<Mutex<VecDeque<String>>>>,
) -> std::sync::mpsc::Receiver<()> {
    spawn_line_reader(src, move |line| {
        if let Some(t) = tail.as_ref() {
            push_tail(t, line.clone());
        }
        write_log(&log, prefix, &line);
    })
}

/// If the server exits on its own (Shutdown button in the UI, or a crash), close the app.
fn watch_exit(app: AppHandle, child: Arc<Mutex<Child>>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let status = child.lock().unwrap().try_wait();
        match status {
            Ok(Some(code)) => {
                let state = app.state::<AppState>();
                {
                    let mut quitting = state.quitting.lock().unwrap();
                    if *quitting {
                        return;
                    }
                    *quitting = true;
                }
                if code.success() {
                    // Shutdown requested from inside the workbench.
                    app.exit(0);
                } else {
                    fail(&app, format!("The workbench server stopped unexpectedly ({code})."));
                }
                return;
            }
            Ok(None) => {}
            Err(_) => return,
        }
    });
}

/// Ask the server to shut down (it terminates its terminals), then make sure it is gone.
pub fn stop_blocking(app: &AppHandle) {
    let state = app.state::<AppState>();
    let handle = state.server.lock().unwrap().take();
    let Some(h) = handle else { return };

    if let (Some(port), Some(token)) = (h.port, h.token.as_deref()) {
        let _ = post_shutdown(port, token);
    }
    let deadline = Instant::now() + STOP_TIMEOUT;
    while Instant::now() < deadline {
        if let Ok(Some(_)) = h.child.lock().unwrap().try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let mut child = h.child.lock().unwrap();
    kill_tree(&mut child);
}

fn post_shutdown(port: u16, token: &str) -> std::io::Result<()> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    let origin = format!("http://127.0.0.1:{port}");
    let req = format!(
        "POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nX-Session-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
    );
    stream.write_all(req.as_bytes())?;
    let mut buf = [0u8; 256];
    let _ = stream.read(&mut buf);
    Ok(())
}

fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .creation_flags(0x0800_0000)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Send one line to the server on its stdin (the web UI has no Tauri IPC; the server
/// relays it). launcher.js reads these lines in desktop mode. Never panics.
pub fn send_to_server(app: &AppHandle, line: &str) {
    let state = app.state::<AppState>();
    let child = match state.server.lock() {
        Ok(guard) => guard.as_ref().map(|h| h.child.clone()),
        Err(_) => None,
    };
    if let Some(child) = child {
        if let Ok(mut c) = child.lock() {
            if let Some(stdin) = c.stdin.as_mut() {
                let _ = writeln!(stdin, "{line}");
                let _ = stdin.flush();
            }
        }
    }
}

fn handle_notify(app: &AppHandle, json: &str) {
    use tauri_plugin_notification::NotificationExt;

    if let Ok(p) = serde_json::from_str::<NotifyPayload>(json) {
        let title = p.title.unwrap_or_default();
        let body = p.body.unwrap_or_default();
        let mut builder = app.notification().builder();
        if !title.is_empty() {
            builder = builder.title(&title);
        }
        if !body.is_empty() {
            builder = builder.body(&body);
        }
        let _ = builder.show();

        if let Some(window) = app.get_webview_window("main") {
            let is_focused = window.is_focused().unwrap_or(false);
            if !is_focused {
                let _ = window.request_user_attention(Some(tauri::UserAttentionType::Critical));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::plain_path;
    use std::path::PathBuf;

    #[test]
    fn strips_verbatim_drive_prefix() {
        assert_eq!(plain_path(PathBuf::from(r"\\?\C:\Users\a\OrcheDev\app")), PathBuf::from(r"C:\Users\a\OrcheDev\app"));
    }

    #[test]
    fn strips_verbatim_unc_prefix() {
        assert_eq!(plain_path(PathBuf::from(r"\\?\UNC\server\share\x")), PathBuf::from(r"\\server\share\x"));
    }

    #[test]
    fn leaves_normal_paths_alone() {
        assert_eq!(plain_path(PathBuf::from("/home/a/OrcheDev")), PathBuf::from("/home/a/OrcheDev"));
        assert_eq!(plain_path(PathBuf::from(r"\\?\Volume{abc}\x")), PathBuf::from(r"\\?\Volume{abc}\x"));
    }

    #[test]
    fn formats_iso_timestamp_in_log_line() {
        let line = super::format_log_line("[server] ", "Ready on port 1234");
        assert!(line.starts_with('['));
        assert!(line.ends_with("] [server] Ready on port 1234\n"));
        // [YYYY-MM-DDTHH:MM:SS.mmm+HH:MM]: local time with its offset
        assert_eq!(&line[11..12], "T");
        assert_eq!(&line[20..21], ".");
        assert!(&line[24..25] == "+" || &line[24..25] == "-", "offset sign in {line}");
        assert_eq!(&line[30..31], "]");
    }

    #[test]
    fn log_rotation_preserves_previous_generations() {
        let temp_dir = std::env::temp_dir().join(format!("orchedev_test_log_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis()));
        let _ = std::fs::create_dir_all(&temp_dir);

        let path = temp_dir.join("logs").join("desktop.log");
        let log1 = temp_dir.join("logs").join("desktop.log.1");
        let log2 = temp_dir.join("logs").join("desktop.log.2");

        let _ = super::open_log_state(&temp_dir);
        // Write data exceeding 5MB or trigger rotation
        std::fs::write(&path, vec![b'a'; 6 * 1024 * 1024]).unwrap();

        // Second startup rotation rotates desktop.log -> desktop.log.1
        let _ = super::open_log_state(&temp_dir);
        assert!(log1.exists(), "desktop.log.1 should exist after rotation");

        // Third startup rotation rotates desktop.log.1 -> desktop.log.2
        std::fs::write(&path, vec![b'b'; 6 * 1024 * 1024]).unwrap();
        let _ = super::open_log_state(&temp_dir);
        assert!(log2.exists(), "desktop.log.2 should exist after second rotation");

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
