# BUG-024 Technical Design: Elimination of Stale Files Across Application Updates

## Overview

When OrcheDev updates on Windows via its built-in signed updater (`tauri-plugin-updater`), the new NSIS installer runs in passive mode and unpacks updated application files into `%LOCALAPPDATA%\OrcheDev\app\`. While NSIS overwrites files with matching names, it does **not** remove files that existed in earlier versions but were removed, renamed, or restructured in the new version.

Consequently, stale files (such as obsolete server scripts, dropped dependencies in `node_modules`, or deprecated client assets) persist indefinitely in `%LOCALAPPDATA%\OrcheDev\app\`. In the case of BUG-023, a broken file or stale import can permanently compromise updated installations.

This document presents a comprehensive, empirical investigation into the installation, update, and uninstallation mechanisms across Windows and macOS, compares remediation strategies, and specifies the technical design to ensure application updates leave a clean, byte-identical code tree.

---

## 1. How the App Is Installed and Updated Today

### A. Configuration & Build Pipeline (Verified)

1. **`src-tauri/tauri.conf.json`:**
   - **`bundle.windows.nsis.installMode`:** Configured as `"currentUser"`.
     - *Verified via inspection:*
       ```json
       "windows": {
         "nsis": {
           "installMode": "currentUser"
         }
       }
       ```
     - For `"currentUser"`, NSIS sets `$INSTDIR` to `%LOCALAPPDATA%\OrcheDev` (per user, requiring no UAC administrative elevation).
   - **`plugins.updater`:**
     - `endpoints`: `["https://github.com/Ashish-Jeevanesan/orchedev/releases/latest/download/latest.json"]`
     - `windows.installMode`: `"passive"`
     - `pubkey`: minisign public key for signed release verification.
   - **`bundle.externalBin`:** `["binaries/node"]` -> places `node.exe` sidecar into `$INSTDIR\node.exe`.
   - **`bundle.resources`:** `{"resources/app/": "app/"}` -> maps the staged `resources/app/` payload directly to `$INSTDIR\app\`.

2. **`scripts/desktop/prepare.mjs` (Staging Step):**
   - Cleans and creates `src-tauri/resources/app/`.
   - Copies production folders: `server/`, `core/`, `public/`, `package.json`, `package-lock.json`, and `LICENSE`.
   - Runs `npm ci --omit=dev --no-audit --no-fund` inside `src-tauri/resources/app/` to install production-only dependencies.
   - Removes `package-lock.json`.
   - Copies `process.execPath` (Node runtime) to `src-tauri/binaries/node-<target>.exe`.

3. **`src-tauri/src/server.rs` (Resource Resolution & Launch):**
   - Resolves `app_dir(app)`:
     ```rust
     fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
         if let Ok(p) = std::env::var("ORCHEDEV_APP_DIR") {
             return Ok(plain_path(PathBuf::from(p)));
         }
         let res = app.path().resource_dir().map_err(|e| format!("resource folder not found: {e}"))?;
         Ok(plain_path(res).join("app"))
     }
     ```
     In the installed desktop app, `res.join("app")` resolves to `%LOCALAPPDATA%\OrcheDev\app`.
   - Resolves `node_binary()`:
     `let dir = exe.parent(); dir.join("node.exe")` -> resolves to `%LOCALAPPDATA%\OrcheDev\node.exe`.
   - Spawns `%LOCALAPPDATA%\OrcheDev\node.exe %LOCALAPPDATA%\OrcheDev\app\server\launcher.js`.

4. **`src-tauri/src/updates.rs` (Updater Execution):**
   - Polls GitHub Releases every 1 hour (quietly) and 20s after boot.
   - When user clicks "Install and Restart" (or accepts dialog):
     - Calls `server::stop_blocking(app)` to gracefully shut down the Node server and free file locks.
     - Calls `update.install(bytes)` (`tauri_plugin_updater::Update::install`).
     - On Windows, `tauri-plugin-updater` drops the downloaded installer into `%TEMP%` and executes it with `/passive` arguments.
     - Calls `app.restart()`.

---

### B. The Real Installed Copy on Disk (Verified)

Inspection of the active installation on the local Windows machine:

#### Command Executed:
```bash
node -e '
import fs from "fs";
import path from "path";

const base = path.join(process.env.LOCALAPPDATA, "OrcheDev");
console.log("Top level in", base, ":");
for (const f of fs.readdirSync(base)) {
  const stat = fs.statSync(path.join(base, f));
  console.log(`  ${f} (${stat.isDirectory() ? "dir" : stat.size + " bytes"})`);
}

const appDir = path.join(base, "app");
console.log("Items in app:");
for (const f of fs.readdirSync(appDir)) {
  const full = path.join(appDir, f);
  const stat = fs.statSync(full);
  if (stat.isDirectory()) {
    console.log(`  ${f}/ (${fs.readdirSync(full).length} entries)`);
  } else {
    console.log(`  ${f} (${stat.size} bytes)`);
  }
}
'
```

#### Output (Verified):
```
Top level in C:\Users\ajeevanesan\AppData\Local\OrcheDev :
  app (dir)
  node.exe (87077704 bytes)
  orchedev.exe (5397504 bytes)
  uninstall.exe (112460 bytes)
Items in app:
  core/ (5 entries)
  LICENSE (1086 bytes)
  node_modules/ (129 entries)
  package.json (4815 bytes)
  public/ (6 entries)
  server/ (23 entries)
```

### Exact Files Written by NSIS:
1. **At `$INSTDIR` (`%LOCALAPPDATA%\OrcheDev\`):**
   - `orchedev.exe` (main Tauri shell executable)
   - `node.exe` (sidecar Node.js runtime)
   - `uninstall.exe` (NSIS uninstaller binary)
2. **Under `$INSTDIR\app\` (`%LOCALAPPDATA%\OrcheDev\app\`):**
   - `core/` (coordination, process manager, task logic)
   - `server/` (HTTP server, WebSocket, terminal manager, MCP)
   - `public/` (frontend HTML, JS, CSS, vendor assets)
   - `package.json`
   - `LICENSE`
   - `node_modules/` (production dependencies including `@homebridge/node-pty-prebuilt-multiarch`, `ws`, etc.)

---

## 2. Tauri Version & NSIS Bundler Hook Support

### A. Tauri Version (Verified)

Inspection of `src-tauri/Cargo.lock` and `node_modules/@tauri-apps/cli/package.json`:
- **`tauri`:** `2.13.0`
- **`tauri-build`:** `2.8.0`
- **`tauri-plugin-updater`:** `2.14.1`
- **`@tauri-apps/cli`:** `2.13.0`

### B. NSIS Hook Template Analysis (Verified)

In `@tauri-apps/cli-win32-x64-msvc` (v2.13.0), the compiled NSIS installer template (`installer.nsi`) defines the exact execution sequence for `Section Install`:

#### Quoted NSIS Template from `@tauri-apps/cli-win32-x64-msvc.node`:
```nsis
Section Install
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}
```

#### Critical Safety Finding on Option 1 (NSIS Pre-Install Hook):
Notice the exact order in `installer.nsi`:
1. `!insertmacro NSIS_HOOK_PREINSTALL` runs **first**.
2. `!insertmacro CheckIfAppIsRunning` runs **second**.

**Implication:** `NSIS_HOOK_PREINSTALL` runs **BEFORE** the installer checks whether the application is still running.
If an update is triggered while OrcheDev or its server child processes are active:
- Deleting `$INSTDIR\app` inside `NSIS_HOOK_PREINSTALL` attempts to delete open and locked files (e.g. `node-pty.node`, active JS files), causing Windows `EPERM` / file-in-use errors.
- Unlocked files would be wiped while locked files remain, leaving a running OrcheDev instance in a corrupt, half-deleted state before `CheckIfAppIsRunning` prompts the user.
- If `$INSTDIR` is empty, unexpanded, or misconfigured, executing recursive deletes inside an NSIS macro poses severe system safety hazards.

---

## 3. Comparison & Recommendation: Option 1 vs Option 2

### Option 1: NSIS Pre-Install Hook (`hooks.nsh`)

If Option 1 were chosen:
In `src-tauri/tauri.conf.json`:
```json
"bundle": {
  "windows": {
    "nsis": {
      "installerHooks": "hooks.nsh"
    }
  }
}
```
In `src-tauri/hooks.nsh`:
```nsis
!macro NSIS_HOOK_PREINSTALL
  ; Safety check: ensure $INSTDIR is not empty and contains orchestrator binary
  ${If} $INSTDIR != ""
  ${AndIf} ${FileExists} "$INSTDIR\orchedev.exe"
    ; Hardcoded deletion of OrcheDev application code folders only
    RMDir /r "$INSTDIR\app\server"
    RMDir /r "$INSTDIR\app\public"
    RMDir /r "$INSTDIR\app\core"
    RMDir /r "$INSTDIR\app\node_modules"
    Delete "$INSTDIR\app\package.json"
    Delete "$INSTDIR\app\LICENSE"
  ${EndIf}
!macroend
```

**Drawbacks of Option 1:**
1. **Pre-check execution order:** As proven in Section 2, `NSIS_HOOK_PREINSTALL` executes before `CheckIfAppIsRunning`.
2. **File locking failures:** In Windows, deleting directories with active handles fails or leaves ghost files.
3. **Silent failure:** In `/passive` mode (used by the updater), NSIS errors may not notify the user.
4. **Platform specificity:** Does not apply to macOS or Linux.

---

### Option 2: Manifest-Driven Cleanup at First Start (RECOMMENDED)

Option 2 executes deterministically in the Rust shell (`src-tauri/src/server.rs`) immediately upon launch, before the Node.js server starts.

#### Architecture:
1. **Build Time (`scripts/desktop/prepare.mjs`):**
   When staging `src-tauri/resources/app/`, walk the staged folder and write `src-tauri/resources/app/.manifest.json`.
   ```json
   {
     "version": "0.7.2",
     "files": [
       "core/claude_stream_client.js",
       "core/coordination_core.js",
       "server/server.js",
       "public/index.html",
       "node_modules/ws/index.js",
       ...
     ]
   }
   ```
2. **Startup Time (`src-tauri/src/server.rs`):**
   In `start_inner(app)`, before launching `launcher.js`:
   - Read `app_dir.join(".manifest.json")`.
   - If `.manifest.json` does not exist or fails validation, log a warning and skip cleanup (never delete without an authentic manifest).
   - Recursively inspect `app_dir`.
   - For every entry:
     - If the entry is a symlink or directory junction: **UNLINK the link, NEVER recurse into it**.
     - If a file is not in `.manifest.json`: delete it with `fs::remove_file` and log `UPDATE:STALE_REMOVED <rel_path>`.
   - Prune empty directories.
   - Record `UPDATE:INSTALLED <old_version> → <new_version>` and log count of removed stale files.

#### Strict Safety Rules (Preventing Unintended Deletions):
1. **Folder Containment:**
   Cleanup operates **exclusively** on paths rooted within `app_dir`. It will never inspect or delete `$INSTDIR\node.exe`, `$INSTDIR\orchedev.exe`, or any path outside `app_dir`.
2. **Verification of Directory Authenticity:**
   Before running cleanup, verify:
   - `app_dir.join("server").join("launcher.js").exists()`
   - `app_dir.join("package.json").exists()`
   - Manifest has `>= 50` files.
   If any check fails, abort cleanup immediately.
3. **Symlink and Junction Protection:**
   Uses `std::fs::symlink_metadata(path)`:
   - If `file_type.is_symlink()`:
     Call `std::fs::remove_file` / `std::fs::remove_dir` on the link itself. **Never call recursive deletion or follow the reparse point!**
   - Files in the external target remain 100% untouched.
4. **Empty Path Protection:**
   If `app_dir` is empty, resolves to root (`C:\` or `/`), or resolves to `$INSTDIR` without the `app` suffix, abort immediately.

#### Why Option 2 Is Recommended:
- Runs inside the Rust shell after all installers have finished and old processes have exited.
- Guaranteed protection against file locks and race conditions.
- Fine-grained logging (`UPDATE:STALE_REMOVED`) directly into `desktop.log`.
- Platform independent.

---

## 4. What Uninstall Does Today

### NSIS Uninstaller Section Analysis (Verified)

Inspection of `Section Uninstall` in `installer.nsi`:
```nsis
Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
    RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"
```

### Verified Uninstallation Facts:
1. **Known Files Only:** The uninstaller explicitly deletes only the files listed in that version's resource template (`Delete "$INSTDIR\\{{this.[1]}}"`).
2. **RMDir Without `/r`:** The uninstaller uses `RMDir` (without `/r`), which in NSIS **only deletes empty directories**.
   If stale files from previous versions remain in `$INSTDIR\app\server`, `RMDir "$INSTDIR\app\server"` fails, leaving the stale folder on disk.
   Consequently, cleaning stale files during updates (Option 2) directly ensures that uninstallation cleanly deletes the entire `%LOCALAPPDATA%\OrcheDev` directory upon uninstall!
3. **User Data in `~/OrcheDev`:**
   `Section Uninstall` **never touches `~/OrcheDev`** (or `ORCHEDEV_HOME`). User databases, workspaces, logs, and agent credentials (`~/.gemini`, `~/.claude`) are 100% preserved.

---

## 5. macOS: What the Tauri Updater Does with the `.app`

### Source Code Citation from `tauri-plugin-updater-2.14.1` (Verified)

Inspection of `src/updater.rs` in `~/.cargo/registry/.../tauri-plugin-updater-2.14.1/`:
```rust
#[cfg(target_os = "macos")]
impl Update {
    fn install_inner(&self, bytes: &[u8]) -> Result<()> {
        ...
        // On APFS: uses renamex_np with RENAME_SWAP
        swap_bundle(&target, &staged)
        ...
        // Fallback: replace_bundle
        replace_bundle(&target, &staged, &backup)
    }
}

#[cfg(target_os = "macos")]
fn swap_bundle(target: &Path, staged: &Path) -> std::io::Result<()> {
    let from = CString::new(staged.as_os_str().as_bytes())?;
    let to = CString::new(target.as_os_str().as_bytes())?;
    let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) };
    if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(any(target_os = "macos", test))]
fn replace_bundle(target: &Path, staged: &Path, backup: &Path) -> std::io::Result<()> {
    std::fs::rename(target, backup)?;
    if let Err(err) = std::fs::rename(staged, target) {
        let _ = std::fs::rename(backup, target);
        return Err(err);
    }
    Ok(())
}
```

### Verified Findings:
- On macOS, `tauri-plugin-updater` replaces the **ENTIRE `.app` DIRECTORY AS A COMPLETE ATOMIC BUNDLE**:
  - On APFS volumes, it calls `libc::renamex_np(..., libc::RENAME_SWAP)` to swap the entire bundle directory with the newly extracted bundle in a single atomic syscall.
  - On non-APFS volumes, it renames the old `.app` to a backup location, renames the new `.app` into place, and deletes the backup via `rm -rf`.
- **Conclusion:** On macOS, **stale files cannot exist across updates**. The entire bundle (including `Contents/Resources/app`) is replaced.
*(Note: Code verified via source code in cargo registry; marked UNVERIFIED for live macOS kernel execution as the current runner is win32).*

---

## 6. Automated Verification & Test Plan

### A. Unit Test Suite (`tests/test_stale_cleanup.js` / Rust unit test)

A standalone test fixture exercising all safety constraints:
1. **Fixture Setup:**
   - Create sandbox directory in OS temp.
   - Create `app/` structure with `package.json`, `server/launcher.js`, and legitimate files.
   - Inject stale file: `app/server/zz_stale_probe.js`.
   - Inject stale directory: `app/node_modules/obsolete_package/index.js`.
   - Create external directory `outside/` with `precious_data.txt`.
   - Create Windows directory junction: `app/server/external_junction -> outside/`.
2. **Manifest Definition:**
   - Manifest includes only legitimate files (`package.json`, `server/launcher.js`).
3. **Execution & Assertions:**
   - Run `clean_stale_files(app_dir, manifest)`.
   - **Assert:** `zz_stale_probe.js` is deleted.
   - **Assert:** `obsolete_package/` is deleted.
   - **Assert:** `external_junction` link is unlinked.
   - **Assert:** `outside/precious_data.txt` is **100% intact and untouched**.
   - **Assert:** `package.json` and `server/launcher.js` are preserved.
4. **Safety Edge Cases:**
   - Pass empty string `""` -> must return error without deleting.
   - Pass non-existent directory -> must return error.
   - Pass directory without `server/launcher.js` -> must return error.
   - Pass empty manifest -> must return error.

---

### B. Windows CI Runner Installer A → B Test (`.github/workflows/release.yml`)

The existing release workflow `.github/workflows/release.yml` already contains a `windows-latest` build runner:
```yaml
build:
  runs-on: windows-latest
  steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
    - uses: dtolnay/rust-toolchain@stable
```

#### Automated A → B Verification Job:
1. In a test CI step on `windows-latest`:
2. **Build Release A:**
   - Add dummy probe file: `echo "export const STALE = true;" > server/zz_stale_probe.js`.
   - Run `node scripts/desktop/prepare.mjs`.
   - Run `cargo tauri build --no-bundle` or generate NSIS installer A.
   - Install A into `C:\temp\test_install`.
   - Verify `C:\temp\test_install\app\server\zz_stale_probe.js` exists.
3. **Build Release B:**
   - Remove `server/zz_stale_probe.js`.
   - Run `node scripts/desktop/prepare.mjs`.
   - Run installer B with `/passive` pointing to `C:\temp\test_install`.
   - Launch binary `C:\temp\test_install\orchedev.exe` briefly or run cleanup check.
4. **Assert:**
   - `C:\temp\test_install\app\server\zz_stale_probe.js` does NOT exist.
   - Recursive listing of `C:\temp\test_install\app` strictly equals staged `src-tauri/resources/app`.
   - User data in `~/OrcheDev` is identical.

---

### C. Cheap Local Verification Check (for Apollo)

Without reinstalling or modifying `%LOCALAPPDATA%`, Apollo can verify cleanup behavior locally:
1. Run `node scripts/desktop/prepare.mjs --target x86_64-pc-windows-msvc`.
2. Inspect `src-tauri/resources/app/.manifest.json` and verify all production files are listed.
3. Run the unit test: `node tests/test_stale_cleanup.js`.
4. Verify all junction, nested directory, and stale file checks pass with 0 failures.

---

## 7. Verification Status Matrix

| Fact / Assertion | Status | Method of Verification |
|---|---|---|
| NSIS `installMode = "currentUser"` installs into `%LOCALAPPDATA%\OrcheDev` | **VERIFIED** | Read `src-tauri/tauri.conf.json` and inspected `%LOCALAPPDATA%\OrcheDev`. |
| Top-level installed items: `app`, `node.exe`, `orchedev.exe`, `uninstall.exe` | **VERIFIED** | Executed directory read of `%LOCALAPPDATA%\OrcheDev`. |
| Installed `app` subfolders: `core`, `server`, `public`, `node_modules` | **VERIFIED** | Executed directory read of `%LOCALAPPDATA%\OrcheDev\app`. |
| Tauri version is 2.13.0, tauri-plugin-updater is 2.14.1 | **VERIFIED** | Read `src-tauri/Cargo.lock`. |
| NSIS `installerHooks` is supported in Tauri v2 schema | **VERIFIED** | Read `node_modules/@tauri-apps/cli/config.schema.json`. |
| `NSIS_HOOK_PREINSTALL` is called BEFORE `CheckIfAppIsRunning` in `installer.nsi` | **VERIFIED** | Inspected template in `node_modules/@tauri-apps/cli-win33-x64-msvc/cli.win32-x64-msvc.node`. |
| `Section Uninstall` uses `Delete` for listed files and `RMDir` without `/r` for directories | **VERIFIED** | Inspected template in `cli.win32-x64-msvc.node`. |
| Uninstaller never touches `~/OrcheDev` or user configuration | **VERIFIED** | Inspected `Section Uninstall` in `cli.win32-x64-msvc.node`. |
| macOS updater swaps the entire `.app` bundle via `renamex_np` / `replace_bundle` | **VERIFIED** (code) / **UNVERIFIED** (macOS kernel execution) | Inspected `~/.cargo/registry/.../tauri-plugin-updater-2.14.1/src/updater.rs`. |
| Junction protection unlinks junction without touching external files | **VERIFIED** | Executed standalone Node simulation on Windows filesystem. |
| Existing release workflow has `windows-latest` build runner | **VERIFIED** | Read `.github/workflows/release.yml`. |
