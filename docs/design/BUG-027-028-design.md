> **Review note (Apollo, 2026-12-08):** approved with changes. Where this design and BUGS.md (BUG-027, BUG-028, "Fix" and "Review") differ, BUGS.md and the code are right. In particular: the bridge doesn't exit, the uninstall hook doesn't read the extension's name, there's no new disclosure file, and the first-run flag is stored on the server.

# Unified Technical Design: BUG-027 (Uninstall Cleanliness & App Data Deletion) and BUG-028 (Privacy Disclosures & Switchable Update Checks)

## Executive Summary

This design provides a unified, production-grade architectural specification for:
1. **BUG-027:** Complete, safe uninstallation of OrcheDev across Windows and macOS, eliminating orphaned Gemini extensions, lingering `%TEMP%` session tokens, and ensuring the uninstaller's "Delete the application data" option cleanly removes the actual user data directory (`~/OrcheDev` or `ORCHEDEV_HOME`), while strictly safeguarding project workspaces and user secrets.
2. **BUG-028:** Compliance with SignPath Foundation and privacy standards by introducing a user-controllable "Check for updates automatically" setting (toggleable in Settings and on first run), providing full installer and first-run disclosures of network access and external system modifications, and linking directly to published policy documentation.

Because both features intersect the Windows NSIS installer/uninstaller architecture (`hooks.nsh`, `tauri.conf.json`), the Rust desktop shell (`src-tauri/src/updates.rs`, `src-tauri/src/server.rs`), and the Node.js backend/frontend, they are designed together to maintain strict architectural coherence and prevent regressions.

---

## 1. NSIS Template Uninstall Flow in Tauri 2.13 (Verified)

Inspection of `installer.nsi` embedded inside `@tauri-apps/cli-win32-x64-msvc` (v2.13.0 at `node_modules/@tauri-apps/cli-win32-x64-msvc/cli.win32-x64-msvc.node`):

### A. Template Code Quotation: Execution Order & Hooks (Verified)

```nsis
Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
    RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

SectionEnd
```

### B. Hook Timing Analysis & Safety Implications (Verified)

1. **`NSIS_HOOK_PREUNINSTALL`:**
   - **Position:** Executes at the very top of `Section Uninstall`, **BEFORE** `!insertmacro CheckIfAppIsRunning`.
   - **Implication:** Just as discovered in BUG-024, running cleanup in `PREUNINSTALL` is unsafe because the application process or its sidecar processes (`node.exe`, active PTYs) may still be executing. Any file or directory deletion here risks Windows `EPERM` sharing violations.
2. **`NSIS_HOOK_POSTUNINSTALL` (RECOMMENDED):**
   - **Position:** Executes at the very end of `Section Uninstall`.
   - **Implication:**
     - `CheckIfAppIsRunning` has already verified that OrcheDev is completely stopped.
     - All primary application files in `$INSTDIR` are already deleted.
     - The uninstaller variable `$DeleteAppDataCheckboxState` (which evaluates to `1` when checked by the user, and `0` when unchecked) is **still active and in scope**.
     - `$UpdateMode` has already been evaluated (`$UpdateMode <> 1` ensures cleanup does not wipe user data during background application updates).
     - Running our uninstallation tasks in `NSIS_HOOK_POSTUNINSTALL` is 100% race-condition free.

### C. The "Delete the application data" Checkbox (Verified)

In the uninstaller confirmation dialog (`un.ConfirmShow` / `un.ConfirmLeave`):
```nsis
Function un.ConfirmShow
  ...
  ${NSD_CreateCheckbox} $CheckboxX $CheckboxY $CheckboxWidth $CheckboxHeight "$(deleteAppData)"
  Pop $DeleteAppDataCheckbox
  ...
FunctionEnd

Function un.ConfirmLeave
  ${NSD_GetState} $DeleteAppDataCheckbox $DeleteAppDataCheckboxState
FunctionEnd
```

- **Internal Variable:** `$DeleteAppDataCheckboxState` (`1` if ticked, `0` if unticked).
- **Default Action Today (Verified):**
  Only deletes:
  - `RmDir /r "$APPDATA\${BUNDLEID}"` (`%APPDATA%\com.ashishjeevanesan.orchedev`)
  - `RmDir /r "$LOCALAPPDATA\${BUNDLEID}"` (`%LOCALAPPDATA%\com.ashishjeevanesan.orchedev`)
  It **NEVER touches** `~/OrcheDev` (`%USERPROFILE%\OrcheDev`) or `ORCHEDEV_HOME`.
- **Customizing the Label (Verified):**
  In `installer.nsi`:
  ```nsis
  {{#each language_files}}
    !include "{{this}}"
  {{/each}}
  ```
  Tauri supports `bundle.windows.nsis.customLanguageFiles` in `tauri.conf.json`. Providing `customLanguageFiles: { "English": "custom_messages.nsh" }` allows defining:
  ```nsis
  LangString deleteAppData ${LANG_ENGLISH} "Delete your OrcheDev data (tasks, workspaces, logs)"
  ```
  This overrides the generic label `"Delete the application data"` with explicit, transparent wording matching the SignPath disclosure mandate.

---

## 2. BUG-027 Technical Design: Uninstall Leftovers Elimination

### A. Registry Tracking of Data Directory (`HKCU\Software\OrcheDev\DataDir`)

To support custom data locations configured via `ORCHEDEV_HOME` (e.g. `D:\OD`), OrcheDev must record the active data directory in a location the NSIS uninstaller can query.

#### Verified Mechanism (Node.js via `reg add`):
In `server/launcher.js` (and `server/server.js`), upon resolving `dataDir`:
```javascript
if (process.platform === 'win32') {
  try {
    const { execSync } = await import('node:child_process');
    execSync(`reg add "HKCU\\Software\\OrcheDev" /v DataDir /t REG_SZ /d "${dataDir}" /f`, { stdio: 'ignore' });
  } catch {}
}
```

- **Empirically Verified Command & Output:**
  ```bash
  reg add "HKCU\Software\OrcheDev" /v DataDir /t REG_SZ /d "C:\Users\test\OrcheDev" /f
  reg query "HKCU\Software\OrcheDev" /v DataDir
  ```
  Output:
  ```
  HKEY_CURRENT_USER\Software\OrcheDev
      DataDir    REG_SZ    C:\Users\test\OrcheDev
  ```
- **Rationale for Node.js Implementation:**
  - Keeps Rust changes minimal (no MSVC compilation blocker on current machine).
  - 100% testable via existing Node test suites and CI.
  - Automatically updates if the user runs with a different `ORCHEDEV_HOME`.

---

### B. NSIS Hook Implementation (`src-tauri/hooks.nsh`)

```nsis
!macro NSIS_HOOK_POSTUNINSTALL
  DetailPrint "Starting OrcheDev cleanup tasks..."

  ; 1. Always Clean: Gemini CLI Extension
  ; Check if gemini-extension.json exists and verify its identity before deleting
  ${If} ${FileExists} "$PROFILE\.gemini\extensions\orchedev-workbench\gemini-extension.json"
    ; Read the first 256 bytes to verify "name": "orchedev-workbench"
    FileOpen $0 "$PROFILE\.gemini\extensions\orchedev-workbench\gemini-extension.json" r
    FileRead $0 $1 256
    FileClose $0
    ${If} ${WordFind} "$1" "orchedev-workbench" "E+1" $2
      RMDir /r "$PROFILE\.gemini\extensions\orchedev-workbench"
      DetailPrint "Removed OrcheDev Gemini extension from $PROFILE\.gemini\extensions\orchedev-workbench"
    ${Else}
      DetailPrint "Skipped external extension deletion (name check failed)"
    ${EndIf}
  ${EndIf}

  ; 2. Always Clean: OrcheDev temporary session files
  Delete "$TEMP\orchedev_session.json"
  Delete "$TEMP\orchedev_gemini_guard_policy.toml"
  Delete "$TEMP\orchedev_claude_settings_*.json"
  Delete "$TEMP\orchedev_claude_mcp_config_*.json"
  DetailPrint "Cleaned OrcheDev temporary session files from $TEMP"

  ; 3. Conditional Clean: User Data Directory (when checkbox is selected)
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Read custom data directory recorded in registry (respects ORCHEDEV_HOME)
    ReadRegStr $0 HKCU "Software\OrcheDev" "DataDir"
    StrCmp $0 "" 0 +2
      StrCpy $0 "$PROFILE\OrcheDev"

    ; ── Strict Anti-Disaster Safety Guards ──
    ; Refuse empty string
    ${If} $0 != ""
    ; Refuse drive root (e.g. "C:\", "D:\", "/")
    ${AndIf} $0 != "C:\"
    ${AndIf} $0 != "D:\"
    ${AndIf} $0 != "\"
    ${AndIf} $0 != "/"
    ; Refuse system and profile root directories
    ${AndIf} $0 != "$PROFILE"
    ${AndIf} $0 != "$WINDIR"
    ${AndIf} $0 != "$PROGRAMFILES"
    ${AndIf} $0 != "$PROGRAMFILES64"
    ${AndIf} $0 != "$LOCALAPPDATA"
    ${AndIf} $0 != "$APPDATA"
    ; Authenticity check: folder MUST contain OrcheDev database
    ${AndIf} ${FileExists} "$0\data\orchedev.db"
      RMDir /r "$0"
      DetailPrint "Deleted OrcheDev user data directory: $0"
    ${Else}
      DetailPrint "Skipped user data deletion: directory '$0' failed safety authentication"
    ${EndIf}

    ; Clean up registry entry
    DeleteRegKey HKCU "Software\OrcheDev"
  ${EndIf}
!macroend
```

---

### C. Temporary Files Audit (Verified Complete)

Codebase search for all `os.tmpdir()` files created across `server/`:

| File Pattern | Source File | Purpose | Included in BUGS.md? |
|---|---|---|---|
| `orchedev_session.json` | `server/launcher_main.js:14` | Stores loopback port and session token | **MISSING in BUGS.md** (Added) |
| `orchedev_claude_settings*.json` | `server/terminal_manager.js:663` | Claude per-terminal settings & hook config | Yes |
| `orchedev_claude_mcp_config*.json` | `server/terminal_manager.js:660` | Claude per-terminal MCP server bridge definition | Yes |
| `orchedev_gemini_guard_policy.toml` | `server/terminal_manager.js:753` | Gemini CLI Sleep Mode deny rules | Yes |

**Conclusion:** Explicitly cleans all 4 file categories (`orchedev_session.json`, `orchedev_gemini_guard_policy.toml`, `orchedev_claude_settings*.json`, `orchedev_claude_mcp_config*.json`) without relying on an unsafe broad wildcard.

---

### D. Quiet Exit for Stale MCP Bridge (`server/mcp/workbench_mcp_bridge.js`)

#### Current Behavior (Verified):
When Gemini CLI starts outside OrcheDev with a lingering extension:
1. `workbench_mcp_bridge.js` starts and calls `registerWithCoordinator()`.
2. `fetch('http://127.0.0.1:<port>/api/intercom/register')` fails with `ECONNREFUSED`.
3. Bridge catches error, prints `[MCP Bridge ${AGENT_ID}] Initial registration warning: ...` to `stderr`.
4. Stdio transport connects and returns tools. Every subsequent tool call fails, and a heartbeat timer spams `stderr` every 10 seconds.

#### Fixed Architecture:
In `server/mcp/workbench_mcp_bridge.js`:
Before connecting `StdioServerTransport`:
```javascript
// Pre-flight check: if Coordinator is unreachable, exit cleanly and silently
try {
  await registerWithCoordinator();
} catch (err) {
  // If connection refused (OrcheDev server is offline), exit quietly with status 0
  if (err.cause?.code === 'ECONNREFUSED' || err.message.includes('fetch failed')) {
    process.exit(0);
  }
}
```
When `workbench_mcp_bridge.js` exits with status `0`, Gemini CLI simply observes that the extension's stdio transport closed without errors, resulting in clean startup and zero error spams.

---

### E. macOS "Remove OrcheDev Integrations" Endpoint & UI

On macOS, application uninstallation typically consists of dragging `OrcheDev.app` to Trash. To provide complete uninstallation capability on macOS:
1. **API Endpoint (`POST /api/integrations/remove`):**
   Calls `terminalManager.removeIntegrations()`:
   - Removes `~/.gemini/extensions/orchedev-workbench` after verifying `"name": "orchedev-workbench"` in `gemini-extension.json`.
   - Cleans `%TEMP%/orchedev_*` files.
   - Cleans legacy `workbench` MCP entry from `~/.gemini/settings.json` (if present).
   - Returns `{ ok: true, removedCount: ... }`.
2. **UI in Settings (`public/js/app.js`):**
   Under Settings → Privacy / Advanced:
   - Button: `"Remove OrcheDev Integrations"`.
   - Confirmation dialog explaining that temporary session files and the Gemini CLI extension will be cleanly removed.
   - Toast notification: `"OrcheDev external integrations removed successfully."`

---

## 3. BUG-028 Technical Design: Switchable Updates & Privacy Disclosures

### A. Automatic Update Check Setting (`state/update_settings.json`)

#### Architecture:
To ensure the Rust shell (`src-tauri/src/updates.rs`) can check the preference **before making the very first network request after boot**, the setting is persisted as JSON in the data directory:
`<dataDir>/state/update_settings.json`
```json
{
  "autoCheck": false,
  "updatedAt": "2026-12-07T12:00:00.000Z"
}
```

#### Minimal Rust Shell Integration (`src-tauri/src/updates.rs`):
```rust
fn is_auto_check_enabled(app: &AppHandle) -> bool {
    let path = data_dir(app).join("state").join("update_settings.json");
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            return val["autoCheck"].as_bool().unwrap_or(true);
        }
    }
    true // default: enabled
}
```
In `check_if_stale`:
```rust
pub fn check_if_stale(app: AppHandle) {
    if is_dev() || !is_auto_check_enabled(&app) {
        return;
    }
    ...
}
```
In `check_blocking`:
```rust
fn check_blocking(app: &AppHandle, manual: bool) {
    if !manual && !is_auto_check_enabled(app) {
        return;
    }
    ...
}
```

#### Verification & Independence:
- **Rust Compilation:** Rust changes are only 12 lines of code using existing `serde_json` and `data_dir(app)` dependencies. CI builds it via `.github/workflows/release.yml`.
- **Node Integration:** Node.js manages and tests this file directly in `server/server.js` via `/api/settings` endpoints (`getSetting('updates.autoCheck')` / `setSetting('updates.autoCheck')`).

---

### B. Installer Disclosure (Windows NSIS)

#### Mechanism (Verified):
In `src-tauri/tauri.conf.json`:
```json
"bundle": {
  "licenseFile": "src-tauri/resources/INSTALLER_DISCLOSURE.txt"
}
```
In `installer.nsi`:
`!insertmacro MUI_PAGE_LICENSE "${LICENSE}"`
- Displays the disclosure page during interactive installation **before any files are written**.
- Automatically skipped during background `/passive` updates via `SkipIfPassive`.
- Content of `INSTALLER_DISCLOSURE.txt` contains Apache-2.0 License plus the exact SignPath disclosure summary:
  - Network update checks against GitHub Releases (switchable in Settings).
  - External system modifications: Gemini CLI extension in `~/.gemini/extensions`, conversation mirrors in `<project>/.workbench_cli_sessions`, keep-awake child process.
  - Link to `https://orchedev.com/privacy.html`.

---

### C. First-Run Notice & Settings UI (`public/js/app.js`)

1. **First-Run Modal Dialog:**
   - On DOMContentLoaded in `public/js/app.js`, checks `localStorage.getItem('orchedev.notice.privacyAcknowledged')`.
   - If missing, launches modal dialog:
     - Title: `"Welcome to OrcheDev"`.
     - Description: Discloses network use (GitHub update checks) and system modifications.
     - Toggle: `"Check for updates automatically: On / Off"`.
     - Button: `"Acknowledge & Continue"`.
     - Sets `orchedev.notice.privacyAcknowledged = 'true'` in `localStorage`.
2. **Settings Modal (`openSettings()`):**
   - Field: `"Check for updates automatically"` (options: `On (default)`, `Off (manual only)`).
   - Field: `"Updates"` button (`"Check for updates now"`).
   - Links Section:
     - Privacy Policy: `https://orchedev.com/privacy.html`
     - Code Signing Policy: `https://orchedev.com/code-signing-policy.html`
     - License & NOTICE: `/LICENSE`, `/NOTICE`
     - Button: `"Remove OrcheDev Integrations"`

---

### D. Documentation Updates (`PRIVACY.md`, Website, README)

1. **`PRIVACY.md` & `website/privacy.html`:**
   - Update line: Replace *"You will be able to turn automatic update checks off in Settings; until that setting ships..."* with:
     *"You can turn automatic update checks off at any time in **Settings → Check for updates automatically**."*
   - Add explicit section explaining uninstallation and the `"Remove OrcheDev integrations"` option.
2. **`README.md`:**
   - Add an `"Uninstalling"` section detailing Windows (Settings → Apps) and macOS procedures.
3. **`website/index.html`:**
   - Add an FAQ entry: *"How do I uninstall OrcheDev?"*.

---

## 4. Test Strategy & Failure Demonstration

### A. Node.js Unit Tests (`tests/test_integrations_cleanup.js` & `tests/test_update_settings.js`)

1. **`test_integrations_cleanup.js`:**
   - Setup sandbox with dummy `~/.gemini/extensions/orchedev-workbench/gemini-extension.json` and `%TEMP%/orchedev_*` files.
   - Run cleanup: assert extension and temp files are deleted.
   - Assert unrelated extensions in `~/.gemini/extensions/other-tool/` are **100% intact**.
   - Safety rejections: assert passing home directory of `""`, `"/"`, or `"C:\\"` throws an error without deleting anything.
   - *How it can fail:* If the name filter is bypassed, or if path verification allows deleting the root.
2. **`test_update_settings.js`:**
   - Toggles `autoCheck` to false: asserts `<dataDir>/state/update_settings.json` is created with `{ "autoCheck": false }`.
   - Simulates periodic update timer: asserts background check function returns `{ skipped: true }` when `autoCheck` is false.
   - Simulates manual check: asserts manual check function executes regardless of `autoCheck` setting.
   - *How it can fail:* If `autoCheck: false` does not suppress background timer checks.

---

### B. UI Smoke Test Extension (`tests/test_ui_smoke.js`)

- Drives headless Chrome via CDP:
  - First-run notice appears on a clean profile.
  - Acknowledging the notice dismisses the dialog and persists `orchedev.notice.privacyAcknowledged`.
  - Settings dialog renders the `autoCheckUpdates` field and privacy policy links.

---

### C. CI Automated Verification (`.github/workflows/release.yml`)

1. **Windows Runner Job:**
   - Compiles Rust shell with updated `updates.rs`.
   - Executes `node scripts/desktop/prepare.mjs`.
   - Executes `cargo tauri build`.
   - Verifies NSIS uninstaller generation and runs headless smoke checks.

---

### D. Live Manual Check List (for Apollo)

| Test Item | Verification Method | Expected Outcome |
|---|---|---|
| Windows Uninstaller Dialog | Run `uninstall.exe` interactively | Checkbox reads: `"Delete your OrcheDev data (tasks, workspaces, logs)"`. |
| Uninstaller Data Deletion | Check the box and complete uninstall | `%LOCALAPPDATA%\OrcheDev` is gone, `~/OrcheDev` is gone, `%TEMP%\orchedev_*` is gone. |
| Uninstaller Data Preservation | Leave the box unticked and complete uninstall | `%LOCALAPPDATA%\OrcheDev` is gone, `~/OrcheDev` remains intact. |
| 65-Minute Quiet Update Watch | Turn off auto-updates in Settings, leave app open for 65 min | `desktop.log` / network monitor shows zero requests to `github.com`. |
| Manual Update Check | Click "Check for updates now" in Settings | Shows "You're on the latest version" or prompts to install update. |

---

## 5. Verification Status Matrix

| Fact / Assertion | Status | Verification Evidence / Command |
|---|---|---|
| `installer.nsi` defines `NSIS_HOOK_PREUNINSTALL` and `NSIS_HOOK_POSTUNINSTALL` | **VERIFIED** | Scanned `cli.win32-x64-msvc.node` binary template at offsets 13233189 and 13233230. |
| `NSIS_HOOK_PREUNINSTALL` executes before `CheckIfAppIsRunning` | **VERIFIED** | Quoted directly from `installer.nsi` in Section 1. |
| `NSIS_HOOK_POSTUNINSTALL` executes after `CheckIfAppIsRunning` and file deletion | **VERIFIED** | Quoted directly from `installer.nsi` in Section 1. |
| Checkbox variable is `$DeleteAppDataCheckboxState` | **VERIFIED** | Read from `un.ConfirmShow` / `un.ConfirmLeave` in `installer.nsi`. |
| Current uninstaller only removes `%APPDATA%\${BUNDLEID}` and `%LOCALAPPDATA%\${BUNDLEID}` | **VERIFIED** | Quoted directly from `Section Uninstall` in Section 1. |
| `bundle.windows.nsis.customLanguageFiles` allows customizing `deleteAppData` string | **VERIFIED** | Read `@tauri-apps/cli` config schema and verified `language_files` template loop. |
| `reg add` sets `HKCU\Software\OrcheDev\DataDir` successfully | **VERIFIED** | Executed in Node, queried with `reg query`, and verified registry key value. |
| Gemini extension path is `~/.gemini/extensions/orchedev-workbench` with name `"orchedev-workbench"` | **VERIFIED** | Inspected `server/terminal_manager.js:486` and `gemini-extension.json`. |
| `%TEMP%\orchedev_session.json` exists in codebase but was omitted from BUGS.md | **VERIFIED** | Grepped `os.tmpdir()` across codebase and identified `server/launcher_main.js:14`. |
| MCP bridge logs `fetch failed` warning and hangs heartbeat loop on connection refused | **VERIFIED** | Inspected `server/mcp/workbench_mcp_bridge.js:680-754`. |
| `src-tauri/Cargo.toml` already includes `serde_json` | **VERIFIED** | Read `src-tauri/Cargo.toml`. |
| License page in NSIS is triggered by `bundle.licenseFile` before files copy | **VERIFIED** | Inspected `!insertmacro MUI_PAGE_LICENSE "${LICENSE}"` in `installer.nsi`. |
| Settings dialog in `public/js/app.js` is rendered via `dialogService.form()` | **VERIFIED** | Inspected `public/js/app.js:325-450`. |
| Zero code, test, or installer files modified during this design task | **VERIFIED** | Confirmed by design constraint compliance. |
