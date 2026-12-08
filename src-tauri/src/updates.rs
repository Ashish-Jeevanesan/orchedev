//! Signed self-updates from GitHub Releases (see `plugins.updater` in tauri.conf.json).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::server;

const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60); // 1 hour

static LAST_CHECK: Mutex<Option<Instant>> = Mutex::new(None);
static PENDING_UPDATE: Mutex<Option<Update>> = Mutex::new(None);
static CHECK_IN_PROGRESS: Mutex<bool> = Mutex::new(false);
/// The version the user was last asked about, so hourly checks ask once per release
/// (the in-app "Update available" pill keeps offering it afterwards).
static LAST_PROMPTED: Mutex<Option<String>> = Mutex::new(None);

/// Reads <dataDir>/state/update_settings.json to determine if background update checks are enabled (BUG-028).
/// Defaults to true if the file does not exist or cannot be parsed.
fn is_auto_check_enabled(app: &AppHandle) -> bool {
    let path = crate::server::data_dir(app).join("state").join("update_settings.json");
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            return val["autoCheck"].as_bool().unwrap_or(true);
        }
    }
    true
}

/// Quiet checks: shortly after start, then every 1 hour. Only speaks up when an
/// update is actually available.
pub fn schedule(app: AppHandle) {
    if std::env::var("ORCHEDEV_DISABLE_UPDATES").is_ok() {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK_DELAY);
        loop {
            check_blocking(&app, false);
            std::thread::sleep(CHECK_INTERVAL);
        }
    });
}

/// Checks if last check is older than 1 hour; if so, triggers background check.
pub fn check_if_stale(app: AppHandle) {
    if std::env::var("ORCHEDEV_DISABLE_UPDATES").is_ok() || !is_auto_check_enabled(&app) {
        return;
    }
    let stale = {
        let guard = LAST_CHECK.lock().unwrap();
        match *guard {
            Some(last) => last.elapsed() >= CHECK_INTERVAL,
            None => true,
        }
    };
    if stale {
        check_in_background(app, false);
    }
}

/// `manual` checks (tray menu) also report "up to date" and errors.
pub fn check_in_background(app: AppHandle, manual: bool) {
    std::thread::spawn(move || check_blocking(&app, manual));
}

/// The user confirmed "Install and restart" in the web UI (ORCHEDEV_INSTALL_UPDATE on the
/// server's stdout). Installs the update found by the last check, or checks again first.
pub fn install_pending(app: AppHandle) {
    std::thread::spawn(move || {
        let update = PENDING_UPDATE.lock().unwrap().take();
        match update {
            Some(u) => perform_install(&app, u),
            None => check_blocking(&app, true),
        }
    });
}

fn check_blocking(app: &AppHandle, manual: bool) {
    if !manual && !is_auto_check_enabled(app) {
        return;
    }

    {
        let mut in_progress = CHECK_IN_PROGRESS.lock().unwrap();
        if *in_progress {
            if manual {
                app.dialog()
                    .message("OrcheDev is already checking for updates. You'll be told if one is available.")
                    .title("Checking for updates")
                    .kind(MessageDialogKind::Info)
                    .show(|_| {});
            }
            return;
        }
        *in_progress = true;
    }

    struct ResetGuard;
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            *CHECK_IN_PROGRESS.lock().unwrap() = false;
        }
    }
    let _guard = ResetGuard;

    *LAST_CHECK.lock().unwrap() = Some(Instant::now());

    let result = tauri::async_runtime::block_on(async {
        let updater = app.updater().map_err(|e| e.to_string())?;
        updater.check().await.map_err(|e| e.to_string())
    });

    let update = match result {
        Ok(Some(u)) => u,
        Ok(None) => {
            if manual {
                let v = app.package_info().version.to_string();
                app.dialog()
                    .message(format!("You're on the latest version ({v})."))
                    .title("OrcheDev is up to date")
                    .kind(MessageDialogKind::Info)
                    .blocking_show();
            }
            return;
        }
        Err(e) => {
            if manual {
                app.dialog()
                    .message(format!("Could not check for updates:\n{e}"))
                    .title("Update check failed")
                    .kind(MessageDialogKind::Warning)
                    .blocking_show();
            }
            return;
        }
    };

    // Let the web UI show its "Update available" pill (it has no Tauri IPC: the line goes
    // to the server's stdin, the server broadcasts it).
    server::send_to_server(
        app,
        &format!(
            "ORCHEDEV_UPDATE_AVAILABLE {}",
            serde_json::json!({
                "version": update.version,
                "currentVersion": update.current_version,
                "notes": update.body.clone().unwrap_or_default()
            })
        ),
    );

    // Ask right away for a manual check, or the first time an automatic check sees this
    // version. Later hourly checks stay quiet; the pill keeps offering it.
    let ask = {
        let mut last = LAST_PROMPTED.lock().unwrap();
        let first_time = last.as_deref() != Some(update.version.as_str());
        *last = Some(update.version.clone());
        manual || first_time
    };
    if !ask {
        *PENDING_UPDATE.lock().unwrap() = Some(update);
        return;
    }

    let notes = update
        .body
        .clone()
        .filter(|b| !b.trim().is_empty())
        .map(|b| format!("\n\nWhat's new:\n{}", truncate(&b, 900)))
        .unwrap_or_default();
    let install = app
        .dialog()
        .message(format!(
            "OrcheDev {} is available (you have {}).{notes}\n\nInstalling closes your terminals and restarts OrcheDev. Queued work is kept.",
            update.version, update.current_version
        ))
        .title("Update available")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install and Restart".into(),
            "Later".into(),
        ))
        .blocking_show();
    if !install {
        // Keep it for the in-app "Update available" pill.
        *PENDING_UPDATE.lock().unwrap() = Some(update);
        return;
    }

    perform_install(app, update);
}

fn perform_install(app: &AppHandle, update: Update) {
    let bytes = tauri::async_runtime::block_on(async {
        update
            .download(|_chunk, _total| {}, || {})
            .await
            .map_err(|e| e.to_string())
    });
    let bytes = match bytes {
        Ok(b) => b,
        Err(e) => {
            app.dialog()
                .message(format!("The update could not be downloaded:\n{e}"))
                .title("Update failed")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return;
        }
    };

    // The installer replaces the bundled node binary, so the server must be stopped first.
    {
        let state = app.state::<crate::AppState>();
        *state.quitting.lock().unwrap() = true;
    }
    server::stop_blocking(app);
    match update.install(bytes) {
        Ok(()) => app.restart(),
        Err(e) => {
            app.dialog()
                .message(format!("The update could not be installed:\n{e}\n\nPlease restart OrcheDev."))
                .title("Update failed")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            app.exit(1);
        }
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max).collect();
    format!("{cut}…")
}
