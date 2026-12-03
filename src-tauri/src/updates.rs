//! Signed self-updates from GitHub Releases (see `plugins.updater` in tauri.conf.json).

use std::time::Duration;

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

use crate::server;

const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// Quiet checks: shortly after start, then every 6 hours. Only speaks up when an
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

/// `manual` checks (tray menu) also report "up to date" and errors.
pub fn check_in_background(app: AppHandle, manual: bool) {
    std::thread::spawn(move || check_blocking(&app, manual));
}

fn check_blocking(app: &AppHandle, manual: bool) {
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
        return;
    }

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

