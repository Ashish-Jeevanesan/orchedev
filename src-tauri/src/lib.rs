//! OrcheDev desktop shell.
//!
//! The window is a native webview (WebView2 on Windows, WKWebView on macOS). The
//! workbench server is the existing Node.js app, shipped as a bundled `node` sidecar
//! plus the app sources under the `app/` resource folder. This shell:
//!   1. starts the server and waits for its `ORCHEDEV_READY {port, token}` line,
//!   2. points the window at the loopback URL,
//!   3. shuts the server down cleanly when the window closes,
//!   4. checks GitHub Releases for signed updates (at start, every 6 hours, and on
//!      demand from the tray menu).

mod server;
mod startup;
mod updates;

use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub struct AppState {
    pub server: Mutex<Option<server::ServerHandle>>,
    pub quitting: Mutex<bool>,
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // A second launch just focuses the running window.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState {
            server: Mutex::new(None),
            quitting: Mutex::new(false),
        })
        .setup(|app| {
            build_tray(app.handle())?;
            server::start(app.handle().clone());
            updates::schedule(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Focused(true) = event {
                updates::check_if_stale(window.app_handle().clone());
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    quit(window.app_handle().clone());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build OrcheDev");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            // Last line of defence: never leave the server (and its terminals) running.
            server::stop_blocking(handle);
        }
    });
}

/// Stop the server gracefully, then exit. Safe to call more than once.
pub fn quit(app: tauri::AppHandle) {
    {
        let state = app.state::<AppState>();
        let mut q = state.quitting.lock().unwrap();
        if *q {
            return;
        }
        *q = true;
    }
    std::thread::spawn(move || {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.hide();
        }
        server::stop_blocking(&app);
        app.exit(0);
    });
}

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let version = app.package_info().version.to_string();
    let title = MenuItem::with_id(app, "version", format!("OrcheDev {version}"), false, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Show OrcheDev", true, None::<&str>)?;
    let check = MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "Open Data Folder", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit OrcheDev", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&title, &show, &check, &logs, &sep, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("OrcheDev")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
            "check_updates" => updates::check_in_background(app.clone(), true),
            "logs" => {
                let dir = server::data_dir(app);
                if let Err(e) = open_folder(&dir) {
                    app.dialog()
                        .message(format!("Could not open {}: {e}", dir.display()))
                        .kind(MessageDialogKind::Error)
                        .show(|_| {});
                }
            }
            "quit" => quit(app.clone()),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn open_folder(dir: &std::path::Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(dir).spawn().map(|_| ())
}
