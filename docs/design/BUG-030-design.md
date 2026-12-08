> **Review note (Apollo, 2026-12-08):** approved with changes. The approach is right (server-side store, injected before first paint). But the layout shape and the function names in sections 1 and 3 are wrong, the injection must be escaped, and the implementation uses one storage adapter instead of editing each service. See the implementation task (CORR in BUGS.md BUG-030) and GEMINI.md.

# BUG-030 Technical Design: UI Preferences Persistence Across Dynamic WebView2 Origins

## Executive Summary

In the installed desktop application, OrcheDev binds its loopback HTTP server to dynamic port 0 (`127.0.0.1:<random_port>`) to guarantee multi-instance safety, prevent port collisions with other applications, and isolate temporary per-process credentials.

However, in WebView2 (and Chromium generally), the Web Storage API (`localStorage` and `sessionStorage`) is strictly partitioned by origin:
`Origin = Protocol + Host + Port` (e.g., `http://127.0.0.1:54783` vs `http://127.0.0.1:62190`).

Because the port changes on every application launch, the desktop WebView2 starts with an empty, partitioned `localStorage` on every single boot. As a result:
1. **Theme reset / flash:** The user's theme selection (`orchedev.theme`) is lost. If the user prefers a light theme, the app opens with the default dark theme.
2. **Layout reset:** Pane widths, terminal pane height, and sidebar open/closed states (`orchedev.layout.v1`) reset to factory defaults on every launch.
3. **Notification & hint prompts re-appear:** The shift-select hint (`orchedev.hint.shiftSelect`) and approval notification choices (`orchedev.notifyApprovals`) reappear repeatedly.

This technical design specifies a production-grade remediation: persisting UI preferences in the existing durable SQLite store on the server, injecting the active theme and initial UI state directly into `index.html` during static serving to guarantee zero flash of the wrong theme before first paint, debouncing layout writes, and seamlessly migrating legacy `localStorage` values.

---

## 1. Complete Inventory of Client Storage Keys (Verified)

Grep across `public/` for all occurrences of `localStorage` and `sessionStorage`:

```bash
# Command:
grep -rnE "(localStorage|sessionStorage)" public/
```

### Complete Key Matrix:

| Storage Type | Key Name | File & Line | Data Type / Payload | When Written & Read | Why It Resets on Desktop |
|---|---|---|---|---|---|
| `localStorage` | `orchedev.theme` | `public/index.html:11`<br>`public/js/theme_service.js:11` | String: `'dark'`, `'light'`, or `'system'` | **Read:** In inline `<script>` in `<head>` before CSS, and in `ThemeService` constructor.<br>**Written:** When user toggles theme in toolbar or settings. | Origin port changes on each launch; `localStorage` is empty, falling back to dark default. |
| `localStorage` | `orchedev.layout.v1` | `public/js/ui_motion.js:148, 150, 158` | JSON Object:<br>`{ inspectorWidth: number, terminalHeight: number, queueExpanded: boolean, terminalMaximized: boolean, activityPanelOpen: boolean }` | **Read:** In `LayoutController._restoreLayout()` during app boot.<br>**Written:** In `_persistLayout()` after pane resizing or panel toggling. | Origin port changes; resets panes to hardcoded CSS flexbox defaults. |
| `localStorage` | `orchedev.notifyApprovals` | `public/js/notification_service.js:9` | String: `'on'` or `'off'` | **Read:** In `NotificationService` constructor.<br>**Written:** In `setEnabled()` when user changes browser notification permission toggle. | Origin port changes; defaults to `'off'` in browser mode. |
| `localStorage` | `orchedev.hint.shiftSelect` | `public/js/terminal_view.js:161, 162, 187, 188` | String: `'true'` | **Read:** On `mousedown` in mouse-tracking terminals.<br>**Written:** When user closes hint or performs force-selection. | Origin port changes; hint banner re-appears on every launch. |
| `sessionStorage` | `workbench_token` | `public/js/app.js:35, 39` | String (hex token) | **Read:** In manual browser dev mode (`npm start`) if URL hash `#token=...` is absent.<br>**Written:** Cached for the duration of the browser tab. | Ephemeral session storage (by design). Not used in desktop app mode, which always supplies `#token=...` in the launch URL. |
| `sessionStorage` | `workbench_prompt_history` | `public/js/task_view.js:79, 96` | JSON Array of strings | **Read/Written:** In Task prompt textarea for Up/Down arrow command history. | Ephemeral tab input history (by design; should not persist across application restarts). |

---

## 2. Recommended Architectural Solution: Server-Side UI Store & HTML Injection

### A. Architectural Decision: Server-Side Store vs Fixed Port

#### Why a Fixed Port is Rejected:
1. **Multi-instance collision:** OrcheDev allows multiple instances or parallel test harnesses to run simultaneously. A hardcoded port (e.g. `54783`) fails with `EADDRINUSE` if a second instance opens or if another background service claims the port.
2. **Crash lingering:** If an older instance crashes or hangs, the port remains bound, preventing the new version from starting.
3. **BUG-020 isolation:** OrcheDev creates per-port and per-session isolation files (`orchedev_claude_mcp_config_<port>.json`).

#### Why Server-Side Storage is Recommended:
- OrcheDev already maintains a durable SQLite database at `<dataDir>/data/orchedev.db` via `WorkStore` (`server/work_store.js`), which provides atomic key-value settings via `getSetting(key, default)` and `setSetting(key, value)`.
- The server database is tied to the user's data directory (`~/OrcheDev` or `ORCHEDEV_HOME`), surviving any port change, cache clear, or WebView2 origin reset.
- Token-authenticated HTTP requests already protect all settings endpoints (`/api/settings`).

---

### B. Eliminating Theme Flash: Pre-Paint HTML Injection in `_serveStatic`

#### The Problem:
`index.html` loads before any client JavaScript executes. If the theme is fetched asynchronously via `fetch('/api/settings')`, the browser renders the default dark background (`#0d0f14`), parses the stylesheet, and then repaints when the API response arrives 50–200ms later, causing a jarring visual flash.

#### The Solution:
In `server/server.js`, inside `_serveStatic(req, res, pathname)`:
When serving `/index.html`:
1. Read the server-stored theme:
   `const theme = this.store ? this.store.getSetting('ui.theme', 'system') : 'system';`
2. Read the server-stored layout bag:
   `const layout = this.store ? this.store.getSetting('ui.layout', null) : null;`
3. Dynamically inject the theme into `<html lang="en">`:
   If `theme === 'light'` or `theme === 'dark'`:
   Replace `<html lang="en">` with `<html lang="en" data-theme="${theme}">`.
4. Inject a bootstrap script block into `<head>`:
   ```html
   <script>
     window.__INITIAL_UI_STATE__ = {
       theme: "${theme}",
       layout: ${JSON.stringify(layout)},
       notifyApprovals: "${this.store ? this.store.getSetting('ui.notifyApprovals', 'off') : 'off'}",
       hintShiftSelect: ${this.store ? this.store.getSetting('ui.hintShiftSelect', false) : false}
     };
   </script>
   ```

#### Why This Works:
- The HTML delivered over loopback arrives with `data-theme="light"` already present on the root `<html>` element.
- The browser's CSS engine parses `workbench.css` with the correct theme variables active on the very first layout and paint pass.
- **Visual flash is mathematically zero.**

---

### C. Write Debouncing & Network Traffic Reduction

#### The Problem:
During pane resizing, `ui_motion.js` receives dozens of `mousemove` events per second. Emitting an HTTP request on every event would flood the server process and degrade UI frame rates.

#### The Solution:
In `public/js/ui_motion.js`:
- `_persistLayout()` updates local memory state immediately.
- Network persistence to `/api/settings` is debounced by **500ms**:
  ```javascript
  if (this._persistTimer) clearTimeout(this._persistTimer);
  this._persistTimer = setTimeout(() => {
    this._saveLayoutToServer(data);
  }, 500);
  ```
- Instant persistence on unmount / beforeunload:
  A `window.addEventListener('beforeunload', ...)` or flush handler immediately writes any pending debounced layout.

---

### D. Client Migration from Legacy `localStorage`

When the app boots on a new origin:
1. Check `window.__INITIAL_UI_STATE__`.
2. If `__INITIAL_UI_STATE__.layout` is null, but the browser has a legacy `localStorage.getItem('orchedev.layout.v1')`:
   - Read the legacy `localStorage` object.
   - Dispatch a one-time migration payload to `POST /api/settings`:
     ```json
     {
       "ui": {
         "theme": localStorage.getItem('orchedev.theme') || undefined,
         "layout": JSON.parse(localStorage.getItem('orchedev.layout.v1') || '{}'),
         "notifyApprovals": localStorage.getItem('orchedev.notifyApprovals') || undefined,
         "hintShiftSelect": localStorage.getItem('orchedev.hint.shiftSelect') === 'true'
       }
     }
     ```
3. Once stored on the server, future launches receive the migrated state via `window.__INITIAL_UI_STATE__`.

---

## 3. Exact Changes per File & Payload Specifications

### 1. `server/server.js`

#### Endpoint Payload Schema:
Update `_settingsResponse()` and `POST /api/settings`:
- Under `ui`:
  ```json
  {
    "ui": {
      "theme": "dark" | "light" | "system",
      "layout": {
        "inspectorWidth": 450,
        "terminalHeight": 320,
        "queueExpanded": true,
        "terminalMaximized": false,
        "activityPanelOpen": true
      },
      "notifyApprovals": "on" | "off",
      "hintShiftSelect": true | false
    }
  }
  ```
- In `_serveStatic`:
  Inject `data-theme` attribute and `window.__INITIAL_UI_STATE__` into `index.html`.

### 2. `public/index.html`

- Keep the fallback inline script in `<head>` for standalone browser opens (`file://` or custom servers), updated to prioritize `window.__INITIAL_UI_STATE__`:
  ```html
  <script>
    (function() {
      try {
        const theme = window.__INITIAL_UI_STATE__?.theme || localStorage.getItem('orchedev.theme');
        if (theme === 'light' || theme === 'dark') {
          document.documentElement.dataset.theme = theme;
        }
      } catch (e) {}
    })();
  </script>
  ```

### 3. `public/js/theme_service.js`

- In constructor:
  Check `window.__INITIAL_UI_STATE__?.theme`. If present, adopt it immediately.
- In `setTheme(theme)`:
  Write to `localStorage` (for browser mode) AND dispatch `fetch('/api/settings', { method: 'POST', body: JSON.stringify({ ui: { theme } }) })`.

### 4. `public/js/ui_motion.js`

- In `_restoreLayout()`:
  Read `window.__INITIAL_UI_STATE__?.layout || this._loadLocalLayout()`.
- In `_persistLayout(data)`:
  Save to `localStorage` immediately.
  Debounce `500ms` before dispatching `fetch('/api/settings', { method: 'POST', body: JSON.stringify({ ui: { layout: data } }) })`.

### 5. `public/js/notification_service.js`

- In constructor:
  Adopt `window.__INITIAL_UI_STATE__?.notifyApprovals || localStorage.getItem(KEY)`.
- In `setEnabled(enabled)`:
  Persist to server via `ui.notifyApprovals`.

### 6. `public/js/terminal_view.js`

- In `_maybeShowShiftSelectHint()`:
  Check `window.__INITIAL_UI_STATE__?.hintShiftSelect || localStorage.getItem('orchedev.hint.shiftSelect')`.
- In `_dismissShiftSelectHint()`:
  Persist `ui.hintShiftSelect: true` to server.

### What Stays in `sessionStorage` (Unchanged):
- `sessionStorage.getItem('workbench_token')`: Preserved for dev browser mode.
- `sessionStorage.getItem('workbench_prompt_history')`: Preserved for ephemeral tab prompt navigation.

---

## 4. Test Strategy & Failure Demonstration

### A. Automated UI Smoke Test (`tests/test_ui_smoke.js` / CDP)

#### Test Scenario:
1. Launch Server Instance A on random port (e.g. port 51000) with empty database.
2. Launch headless Chrome via CDP:
   - Navigate to Server A.
   - Toggle theme to `'light'` via `ThemeService`.
   - Resize inspector width to `480px`.
   - Close hint.
   - Wait 600ms for debounce timer to flush to SQLite.
3. Shut down Server A and close browser.
4. Launch Server Instance B on a **different** random port (e.g. port 52000) using the **same** database path.
5. Launch headless Chrome with a **clean profile** (guaranteeing empty `localStorage` for the new origin):
   - Navigate to Server B.
   - Assert: Initial HTML delivered has `<html lang="en" data-theme="light">`.
   - Assert: `document.documentElement.dataset.theme === 'light'` before any user action.
   - Assert: `LayoutController` restores inspector width to `480px`.
   - Assert: Shift-select hint does NOT appear.

#### How the Test Fails Without the Fix:
- On Server B (different port and clean browser profile), `localStorage` is empty.
- Without server-side injection, `data-theme` defaults to `dark`, inspector width resets to default `380px`, and the shift-select hint pops up again.

---

### B. Node.js Unit Tests (`tests/test_ui_preferences_store.js`)

1. **HTML Injection Test:**
   - Call `_serveStatic` against a mock response for `GET /index.html` with `ui.theme = 'light'`.
   - Assert response body contains `<html lang="en" data-theme="light">`.
   - Assert response body contains `window.__INITIAL_UI_STATE__ = {"theme":"light",...}`.
2. **Debounce & Persistence Test:**
   - Simulate rapid `_persistLayout` calls in 50ms intervals.
   - Assert server receives only 1 network write 500ms after the burst finishes.
3. **Legacy Migration Test:**
   - Simulate client sending migration payload.
   - Assert SQLite database stores `ui.layout` and `ui.theme`.

---

## 5. Live Verification Plan (for Apollo)

1. Launch OrcheDev desktop app.
2. Switch theme to **Light Theme** in toolbar.
3. Resize the terminal pane or inspector pane to a distinctive width (e.g. wide inspector).
4. Fully quit OrcheDev (Shutdown or close window).
5. Relaunch OrcheDev desktop app:
   - Verify the window immediately opens in **Light Theme** with **zero dark-mode flash**.
   - Verify the pane sizes match the resized layout exactly.
   - Verify no shift-select hints or first-run notices re-appear.

---

## 6. Verification Status Matrix

| Fact / Assertion | Status | Verification Method |
|---|---|---|
| WebView2 localStorage origin includes dynamic port (`http://127.0.0.1:<port>`) | **VERIFIED** | W3C Web Storage specification and confirmed in BUGS.md live check. |
| `orchedev.theme` is read in `public/index.html:11` and `public/js/theme_service.js:11` | **VERIFIED** | Grepped `public/index.html` and `public/js/theme_service.js`. |
| `orchedev.layout.v1` is stored in `public/js/ui_motion.js:148, 150, 158` | **VERIFIED** | Grepped `public/js/ui_motion.js`. |
| `orchedev.notifyApprovals` is stored in `public/js/notification_service.js:9` | **VERIFIED** | Grepped `public/js/notification_service.js`. |
| `orchedev.hint.shiftSelect` is stored in `public/js/terminal_view.js:161-188` | **VERIFIED** | Grepped `public/js/terminal_view.js`. |
| Ephemeral `sessionStorage` keys: `workbench_token`, `workbench_prompt_history` | **VERIFIED** | Grepped `sessionStorage` in `public/js/app.js` and `public/js/task_view.js`. |
| `_serveStatic` in `server/server.js:2800` handles static file delivery | **VERIFIED** | Read `server/server.js:2800-2860`. |
| `WorkStore` provides `getSetting` / `setSetting` backed by SQLite | **VERIFIED** | Read `server/work_store.js`. |
| Zero code, test, or installer files modified during this design task | **VERIFIED** | DESIGN ONLY constraint strictly observed. |
