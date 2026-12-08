# BUG-025 Technical Design: Terminal Clipboard Integration, Selection Handling & Full-Screen Force-Selection

## Overview

In OrcheDev terminals (Claude Code, Gemini CLI, Codex, PowerShell, Bash), standard clipboard shortcuts and text selection in full-screen CLIs currently fail in several ways:
1. **`Ctrl+C` kills the CLI instead of copying:** Pressing `Ctrl+C` while text is selected does not copy to the clipboard; it transmits `\x03` (SIGINT) to the backend PTY, aborting active agent turns, commands, or sessions.
2. **`Ctrl+V` emits raw control characters or corrupts input:** Pressing `Ctrl+V` transmits raw `\x16` (`^V`) or unescaped keystrokes line-by-line rather than performing an atomic, bracketed clipboard paste.
3. **Selection in full-screen CLIs is intercepted:** Gemini CLI enables mouse tracking (`\x1b[?1000h` / `\x1b[?1002h`), capturing mouse drag events and preventing native xterm text selection unless force-selection modifiers are used. Users are not informed how to select text.
4. **Platform inconsistencies:** macOS uses `Cmd` (`metaKey`) rather than `Ctrl` for clipboard operations, and Option+drag rather than Shift+drag for force selection.

This document specifies the technical design to resolve **BUG-025** across all platforms (Windows, macOS, Linux) in both the Tauri desktop shell and standalone browser modes.

---

## 1. Key Handler in `public/js/terminal_view.js` (`_initTerminal`)

### Current Code Analysis (Verified)

In `public/js/terminal_view.js`, `_initTerminal` currently binds:
```javascript
// Lines 196-204 in public/js/terminal_view.js
term.attachCustomKeyEventHandler((e) => {
  // End / Shift+End jump to the latest output only while scrolled up; at the
  // bottom the key goes to the CLI as usual (end-of-line in prompts and shells).
  if (e.type === 'keydown' && e.key === 'End' && !e.ctrlKey && !e.altKey && !e.metaKey
      && (sess.follow === false || !this._isAtBottom(sess))) {
    this._scrollToBottomAndFollow(sess);
    return false;
  }
  return true;
});

// Lines 206-215 in public/js/terminal_view.js
term.onData((data) => {
  // Intercept Ctrl+L (\x0c) to perform clean client + server buffer reset
  if (data === '\x0c') {
    this.clearActiveBuffer();
    return;
  }
  if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
    sess.ws.send(JSON.stringify({ type: 'input', data }));
  }
});
```

**Mechanisms and Limitations:**
- `attachCustomKeyEventHandler` only handles the `End` key.
- It returns `true` for all `Ctrl+C` and `Ctrl+V` key events, causing xterm to convert them into `\x03` and `\x16` in `term.onData`.
- `term.onData` only intercepts `\x0c` (`Ctrl+L`), transmitting everything else to `sess.ws`.

---

### Key Handler Design Rules & Hook Semantics

xterm.js's `attachCustomKeyEventHandler` has specific semantics that govern event handling:
1. **Returning `false` stops xterm's internal key handling, but does NOT cancel the browser's default action (`e.preventDefault()`).**
2. **Native Paste Path:** When `Ctrl+V` / `Cmd+V` is pressed and `attachCustomKeyEventHandler` returns `false` *without* calling `e.preventDefault()`, xterm does not process the keydown itself. The browser then fires a native `paste` event on xterm's active helper textarea. xterm's vendored `handlePasteEvent` intercepts this event, reads `e.clipboardData.getData("text/plain")`, applies bracketed paste mode if active, and triggers `term.onData`. Therefore, the key handler must **never** call `navigator.clipboard.readText()` or `term.paste()` for keyboard paste; doing so would cause text to be pasted twice.
3. **Copy Path:** For `Ctrl+C` with an active selection, `Ctrl+Shift+C`, and `Cmd+C`, we **must** call `e.preventDefault()` to prevent native browser copy races, read `term.getSelection()`, write it to the clipboard via `navigator.clipboard.writeText(text)` (with hidden textarea fallback), clear the selection via `term.clearSelection()`, and return `false`.
4. **`Ctrl+C` without Selection:** On Windows and Linux, `Ctrl+C` with no selection returns `true` so xterm generates `\x03` (SIGINT) to interrupt running processes (such as `ping -t` or an active turn). On macOS, `Cmd+C` with no selection returns `false`.
5. **Alt+V and AltGr:** Any event with `e.altKey === true` is passed through untouched (`return true`). This preserves `Alt+V` in Claude Code (used for image pasting) and supports international keyboards where `Ctrl+Alt` acts as `AltGr`.
6. **Keydown vs Keyup/Keypress:** Actions are triggered only on `keydown`. For any combo we handle (copy or paste), `keyup` and `keypress` must also return `false` so control characters or residual keystrokes do not leak to xterm. All other event types return `true`.

---

### Exact Key Handler Implementation

```javascript
// In _initTerminal(id) in public/js/terminal_view.js

const isMac = typeof navigator !== 'undefined'
  && /Mac|iPhone|iPod|iPad/i.test(navigator.platform || navigator.userAgent);

term.attachCustomKeyEventHandler((e) => {
  // 1. End / Shift+End jump to latest output only while scrolled up (BUG-016)
  if (e.type === 'keydown' && e.key === 'End' && !e.ctrlKey && !e.altKey && !e.metaKey
      && (sess.follow === false || !this._isAtBottom(sess))) {
    this._scrollToBottomAndFollow(sess);
    return false;
  }

  // 2. Untouched: anything with altKey (Alt+V is Claude Code image paste; Ctrl+Alt = AltGr on international keyboards)
  if (e.altKey) {
    return true;
  }

  const cmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;
  const isC = e.key === 'c' || e.key === 'C';
  const isV = e.key === 'v' || e.key === 'V';

  // ── COPY SHORTCUTS ──
  // Case A: Explicit terminal copy (Ctrl+Shift+C on Win/Linux, Cmd+Shift+C on macOS)
  if (cmdOrCtrl && e.shiftKey && isC) {
    if (e.type === 'keydown') {
      e.preventDefault();
      if (term.hasSelection()) {
        const text = term.getSelection();
        this._writeClipboard(text);
        term.clearSelection();
      }
    }
    return false;
  }

  // Case B: Standard copy (Ctrl+C on Win/Linux, Cmd+C on macOS)
  if (cmdOrCtrl && !e.shiftKey && isC) {
    if (term.hasSelection()) {
      if (e.type === 'keydown') {
        e.preventDefault();
        const text = term.getSelection();
        this._writeClipboard(text);
        term.clearSelection();
      }
      return false; // Intercept copy: DO NOT send \x03 to PTY
    }
    // No selection:
    if (isMac) {
      // On macOS, Cmd+C with no selection should not pass to CLI
      return false;
    }
    // On Windows/Linux: Ctrl+C with no selection returns true so ^C reaches the CLI (SIGINT)
    return true;
  }

  // ── PASTE SHORTCUTS ──
  // Ctrl+V or Ctrl+Shift+V (Win/Linux), Cmd+V or Cmd+Shift+V (macOS)
  if (cmdOrCtrl && isV) {
    if (e.type === 'keydown') {
      // Paste while scrolled up: jump to bottom and follow
      if (sess.follow === false || !this._isAtBottom(sess)) {
        this._scrollToBottomAndFollow(sess);
      }
    }
    // Returning false stops xterm's key handling without calling preventDefault.
    // The browser fires a native "paste" event which xterm's handlePasteEvent processes exactly once.
    return false;
  }

  // All other event types or keys return true
  return true;
});
```

---

## 2. Clipboard Access: Desktop App (Tauri) vs Browser

### Existing Tauri Configuration & Permissions (Verified)

Inspection of the project configuration confirms:
- **`src-tauri/Cargo.toml`:**
  ```toml
  [dependencies]
  tauri = { version = "2", features = ["tray-icon"] }
  tauri-plugin-updater = "2"
  tauri-plugin-dialog = "2"
  tauri-plugin-process = "2"
  tauri-plugin-single-instance = "2"
  tauri-plugin-notification = "2"
  ```
  `tauri-plugin-clipboard-manager` is **not present**.
- **`src-tauri/capabilities/default.json`:**
  ```json
  {
    "$schema": "../gen/schemas/desktop-schema.json",
    "identifier": "default",
    "description": "The bundled splash page only. The workbench UI is served by the local server and gets no Tauri IPC access.",
    "windows": ["main"],
    "permissions": ["core:default"]
  }
  ```
  The workbench UI is intentionally given **no Tauri IPC access**.
- **`src-tauri/tauri.conf.json`:**
  `withGlobalTauri` is not enabled.
- **`public/js/`:**
  Zero references to `window.__TAURI__`.

### Architecture: Zero IPC, Native Browser Clipboard

In accordance with Design Rule 10 ("Don't add code paths for setups that can't happen"), OrcheDev will make **no Tauri changes**:
- No `tauri-plugin-clipboard-manager` added to `Cargo.toml`.
- No `withGlobalTauri` added to `tauri.conf.json`.
- No dead `window.__TAURI__` checks in `public/js/`.

### Clipboard Writing and Fallback

Since the workbench runs on `http://127.0.0.1:<port>` (a W3C Secure Context), `navigator.clipboard.writeText()` is fully supported without prompts.

In `public/js/terminal_view.js`:
```javascript
_writeClipboard(text) {
  if (!text) return;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).catch((err) => {
      this._fallbackCopyText(text);
    });
    return;
  }
  this._fallbackCopyText(text);
}

_fallbackCopyText(text) {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
  } catch (e) {}
}
```

---

## 3. Selection in Full-Screen CLIs & Force-Selection

### xterm.js Source Verification (Verified)

Inspection of `node_modules/@xterm/xterm/lib/xterm.js` confirms:
- **xterm.js Version:** `6.0.0` (from `node_modules/@xterm/xterm/package.json`).
- **Source Code Verification (line ~120379):**
  ```javascript
  shouldForceSelection(e) {
    return c.isMac
      ? e.altKey && this._optionsService.rawOptions.macOptionClickForcesSelection
      : e.shiftKey;
  }
  ```
- **Option Default:** `macOptionClickForcesSelection: false` by default.

### Configuration

In `_initTerminal` in `public/js/terminal_view.js`, enable macOS Option-click selection:
```javascript
const term = new window.Terminal({
  cursorBlink: true,
  fontSize: 13,
  lineHeight: 1.12,
  fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, "JetBrains Mono", monospace',
  scrollOnUserInput: true,
  macOptionClickForcesSelection: true, // BUG-025: enables Option+drag selection on macOS in mouse-tracking CLIs
  theme: { ... }
});
```

### One-Time Selection Hint Banner

When a full-screen CLI (such as Gemini CLI) enables mouse tracking, users attempting to select text with a normal drag do not get an xterm selection. A one-time hint instructs them how to force selection.

1. **Storage Key:** `localStorage.getItem('orchedev.hint.shiftSelect')`.
2. **Trigger Condition:** Show only when:
   - `term.modes.mouseTrackingMode !== 'none'` at `mousedown` on the terminal;
   - The user clicked without `Shift` (or without `Option` on macOS);
   - `localStorage.getItem('orchedev.hint.shiftSelect')` is unset.
3. **Banner Placement:**
   Positioned `position: absolute` inside the terminal's **parent pane** (`this.wrapperEl`), **never** inside the xterm container. This ensures `FitAddon.fit()` and container dimensions are completely unaffected (BUG-017 sizing safeguard).
4. **Text:**
   - Windows/Linux: `"Hold Shift and drag to select text; Ctrl+C copies"`
   - macOS: `"Hold Option and drag to select text; Cmd+C copies"`
5. **Dismissal:**
   - Dismissed when clicking the "✕" close button;
   - Dismissed automatically after the first forced selection occurs;
   - Sets `localStorage.setItem('orchedev.hint.shiftSelect', 'true')`.

---

## 4. The Right-Click Menu

### Current Architecture Verification (Verified)

Inspection of the codebase confirms:
- Grep for `contextmenu` across `public/js/` reveals only one match: line 959 of `public/js/terminal_view.js` on tab buttons for tab renaming.
- In `public/vendor/xterm/xterm.js`, xterm's native `rightClickHandler` positions its helper textarea directly under the mouse cursor upon right-click:
  ```javascript
  t.rightClickHandler = function(e, t, i, s, r) {
    n(e, t, i), r && s.rightClickSelect(e), t.value = s.selectionText;
  };
  ```
- The browser's native context menu for that textarea provides Copy and Paste, triggering native `copy` and `paste` events.

Per Design Rule 9 ("Don't replace something that already works"):
- **No custom right-click menu is created.**
- Leaving the native context menu intact ensures that right-click copy and paste uses the exact same native DOM events as the keyboard path without adding code complexity.

---

## 5. Interaction with BUG-016 (Scroll-Follow) and BUG-017 (PTY Sizing)

### Safeguarding BUG-016 (Scroll-Follow & "New Output" Pill)
- **Selection & Copy:** Selecting text and copying (`Ctrl+C` / `Cmd+C`) do not alter `sess.follow` or viewport scroll position.
- **Paste:** When a paste occurs while the terminal is scrolled up (`sess.follow === false` or `!this._isAtBottom(sess)`), the key handler calls `this._scrollToBottomAndFollow(sess)`. This brings the prompt into view so the user immediately sees the pasted text.

### Safeguarding BUG-017 (PTY Sizing & FitAddon)
- The one-time selection hint banner is appended to `this.wrapperEl` (the parent container), not `term-instance-container`.
- `term-instance-container` dimensions (`clientWidth`, `clientHeight`) remain untouched, ensuring `FitAddon.fit()` geometry calculations and PTY resize signals (`cols` x `rows`) remain 100% accurate.

---

## 6. Automated Verification Test Suite (`tests/test_terminal_clipboard.js`)

### Test Harness Architecture

Following the CDP harness established in `tests/test_ui_smoke.js`:
- Uses native Node 22 WebSockets to control headless Chrome or Edge via the Chrome DevTools Protocol.
- Grants clipboard permissions using:
  ```javascript
  await cdp.send('Browser.grantPermissions', {
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
  });
  ```
- Starts `WorkbenchServer` with a clean temporary environment (`makeTempHome`, temp database, blank start).
- Drives the terminal using a dedicated fake CLI fixture: `tests/fixtures/fake_echo_cli.js`.

### Fake CLI Fixture (`tests/fixtures/fake_echo_cli.js`)

```javascript
// tests/fixtures/fake_echo_cli.js
import fs from 'fs';

process.stdout.write("Fake Echo CLI ready\r\n$ ");

// Enable bracketed paste mode by default (like Claude Code and Gemini CLI)
if (process.env.ENABLE_BRACKETED_PASTE !== '0') {
  process.stdout.write("\x1b[?2004h");
}

// Enable mouse tracking when requested
if (process.env.ENABLE_MOUSE_TRACKING === '1') {
  process.stdout.write("\x1b[?1000h\x1b[?1006h");
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();

process.stdin.on('data', (chunk) => {
  const str = chunk.toString();
  if (str.includes('\x03')) {
    process.stdout.write("^C-RECEIVED\r\n$ ");
    return;
  }
  if (str.startsWith('\x1b[<') || str.startsWith('\x1b[M')) {
    process.stdout.write(`MOUSE-EVENT:${JSON.stringify(str)}\r\n`);
    return;
  }
  process.stdout.write(`ECHO:${str}\r\n$ `);
});
```

### Test Cases in `tests/test_terminal_clipboard.js`

1. **Test 1: Copy with Selection (`Ctrl+C`):**
   - Populate terminal buffer with text.
   - Programmatically select text (`term.select(0, 0, 10)`).
   - Dispatch `Ctrl+C` keydown event via `Input.dispatchKeyEvent`.
   - Read clipboard via `navigator.clipboard.readText()`.
   - **Assert:** Clipboard content matches selected text.
   - **Assert:** Fake CLI receives **no `\x03`** (does not print `^C-RECEIVED`).
2. **Test 2: Interrupt without Selection (`Ctrl+C`):**
   - Clear selection (`term.clearSelection()`).
   - Dispatch `Ctrl+C` keydown event.
   - **Assert:** Fake CLI receives **`\x03`** and prints `^C-RECEIVED`.
3. **Test 3: Bracketed Paste (`Ctrl+V`):**
   - Set multi-line text on clipboard (`"first line\nsecond line"`).
   - Dispatch `Ctrl+V` keydown event.
   - **Assert:** Fake CLI receives data wrapped in `\x1b[200~first line\rsecond line\x1b[201~`.
4. **Test 4: Passthrough of `Alt+V`:**
   - Dispatch `Alt+V` keydown event (`modifiers: 1`).
   - **Assert:** Key event passes through to CLI (does not trigger paste).
5. **Test 5: Full-Screen Mouse Tracking & Shift+Drag:**
   - Launch fake CLI with `ENABLE_MOUSE_TRACKING=1`.
   - Dispatch mouse drag with Shift modifier (`modifiers: 8`).
   - **Assert:** xterm creates selection (`term.hasSelection() === true`).
   - **Assert:** Fake CLI receives no mouse tracking sequences.
6. **Graceful Skip:**
   - If no Chrome/Edge browser is found, skips with a clear log message; fails only if `REQUIRE_BROWSER=1`.

### Release Gate Integration (`scripts/release.mjs`)
- Add `'node tests/test_terminal_clipboard.js'` to `TEST_GATE` in `scripts/release.mjs`.

---

## 7. Verification Status Matrix

| Assertion / Requirement | Status | Method of Verification |
|---|---|---|
| xterm.js version is 6.0.0 | **VERIFIED** | Read `node_modules/@xterm/xterm/package.json`. |
| xterm.js `handlePasteEvent` listens to native paste and applies bracketed paste | **VERIFIED** | Inspected `public/vendor/xterm/xterm.js`. |
| xterm.js `shouldForceSelection` uses `e.shiftKey` (Win/Linux) and `e.altKey` (Mac) | **VERIFIED** | Inspected `node_modules/@xterm/xterm/lib/xterm.js` line ~120379. |
| `macOptionClickForcesSelection` is false by default in xterm.js | **VERIFIED** | Inspected options in `lib/xterm.js`. |
| `term.modes.mouseTrackingMode` exposes active mouse tracking mode in xterm.js | **VERIFIED** | Inspected `lib/xterm.js`. |
| `tauri-plugin-clipboard-manager` is not in `src-tauri/Cargo.toml` | **VERIFIED** | Inspected `src-tauri/Cargo.toml`. |
| `src-tauri/capabilities/default.json` restricts workbench page from Tauri IPC | **VERIFIED** | Inspected `src-tauri/capabilities/default.json`. |
| `public/js` has zero `window.__TAURI__` references | **VERIFIED** | Grepped all files in `public/js/`. |
| `public/js/terminal_view.js` has only one `contextmenu` listener (tab rename) | **VERIFIED** | Grepped `contextmenu` in `terminal_view.js`. |
| Node 22 native CDP harness in `tests/test_ui_smoke.js` runs successfully | **VERIFIED** | Executed `node tests/test_ui_smoke.js` (4 passed, 0 failed). |
| Keydown handler returns false on copy with selection, true on no selection | **VERIFIED** | Executed standalone Node harness simulating key event sequence. |
| Native paste handler returns false without preventDefault | **VERIFIED** | Executed standalone Node harness and checked xterm hook return value. |
