// tests/test_terminal_clipboard.js
// BUG-025 verification suite: terminal clipboard shortcuts, bracketed paste,
// full-screen force-selection, and scroll-follow preservation.
//
// Drives real UI in headless Chrome/Edge via native Node 22 CDP WebSocket,
// testing a real WorkbenchServer instance running tests/fixtures/fake_echo_cli.js.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { passed++; console.log(`  [PASS] ${desc}`); }
  else { failed++; console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function findBrowser() {
  const env = process.env.CHROME_PATH;
  if (env && fs.existsSync(env)) return env;
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const candidates = process.platform === 'win32' ? [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

async function waitForJson(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${url}`);
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    this.ws.onmessage = (e) => {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString());
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      else for (const h of this.handlers) h(m);
    };
  }
  open() { return new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; }); }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) {
      console.error('CDP EVAL EXCEPTION:\n' + JSON.stringify(r.result.exceptionDetails));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  console.log('\n===============================================================');
  console.log('  BUG-025: Terminal Clipboard & Force-Selection CDP Test Suite');
  console.log('===============================================================\n');

  if (typeof WebSocket !== 'function') {
    assert(false, 'Node has global WebSocket (Node 22+ required)');
    process.exit(1);
  }

  const browser = findBrowser();
  if (!browser) {
    if (process.env.REQUIRE_BROWSER === '1') {
      assert(false, 'a Chrome/Edge browser is available (set CHROME_PATH)');
      process.exit(1);
    } else {
      console.log('  [SKIP] no Chrome/Edge found (set CHROME_PATH or REQUIRE_BROWSER=1 to fail)');
      process.exit(0);
    }
  }

  const fakeEchoCli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake_echo_cli.js');
  const echoLog = path.join(os.tmpdir(), `fake_echo_${Date.now()}_log.hex`);

  const { homeDir, cleanup } = makeTempHome('term_cb_');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'term_cb_work_'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'term_cb_prof_'));

  // Configure Claude terminal to launch fake_echo_cli.js
  process.env.WORKBENCH_CLAUDE_BIN = fakeEchoCli;
  process.env.FAKE_ECHO_LOG = echoLog;
  process.env.FAKE_ECHO_NO_BRACKET = '0';
  process.env.FAKE_ECHO_MOUSE = '0';

  const stubPath = path.join(ROOT, 'tests', 'helpers', 'stub_cli.mjs');
  const server = new WorkbenchServer({
    cwd: work,
    port: 0,
    homeDir,
    blankStart: false,
    dbPath: path.join(work, 'cb.db'),
    cliOverrides: { gemini: stubPath }
  });

  // Pre-seed an active workspace so workbench-layout and terminal-wrapper are visible immediately
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const wsRecord = { id: 'ws-main', name: 'Main WS', rootDir: work, createdAt: Date.now(), updatedAt: Date.now() };
  server.store.saveWorkspace(wsRecord);
  server.store.setActiveWorkspace('ws-main');
  server.store.setSetting('notice.privacyAcknowledged', true);
  server.store.setSetting('onboarding.completed', true);
  server.store.setSetting('onboarding.lastSeenVersion', pkgVersion);
  server.activeWorkspaceId = 'ws-main';

  let proc = null;
  let cdp = null;

  try {
    const { port, sessionToken } = await server.start();
    const debugPort = 9600 + Math.floor(Math.random() * 300);

    proc = spawn(browser, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--window-size=1400,900',
      'about:blank'
    ], { stdio: 'ignore' });

    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json`, 20000);
    const page = targets.find(t => t.type === 'page');
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // Grant clipboard permissions via CDP
    await cdp.send('Browser.grantPermissions', {
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
    });

    // Navigate to workbench
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/#token=${sessionToken}` });

    // Wait for terminal wrapper and output to appear
    let ready = false;
    for (let i = 0; i < 50; i++) {
      const active = await cdp.eval(`Boolean(window.workbenchApp && window.workbenchApp.terminalView && window.workbenchApp.terminalView.sessions['claude'] && window.workbenchApp.terminalView.sessions['claude'].term)`);
      const visible = await cdp.eval(`getComputedStyle(document.getElementById('terminal-wrapper')).display !== 'none'`);
      if (active && visible) { ready = true; break; }
      await sleep(200);
    }
    assert(ready, 'UI loaded, active workspace set, and Claude terminal mounted');

    // Wait for terminal buffer line 0 text to arrive
    for (let i = 0; i < 50; i++) {
      const line = await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.buffer.active.getLine(0)?.translateToString(true)`);
      if (line && line.includes('Line Alpha')) break;
      await sleep(200);
    }

    // Focus the terminal
    await cdp.eval(`
      (() => {
        const sess = window.workbenchApp.terminalView.sessions['claude'];
        sess.term.focus();
      })()
    `);
    await sleep(300);

    // Initial sizing check (BUG-017)
    const initialCols = await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.cols`);
    const initialRows = await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.rows`);
    assert(initialCols > 0 && initialRows > 0, `Initial geometry valid: ${initialCols}x${initialRows}`);

    const getLoggedHex = () => fs.existsSync(echoLog) ? fs.readFileSync(echoLog, 'utf8') : '';

    // ── Test (a): Copy with Selection (Ctrl+C) ──────────────────────────────────
    console.log('\n--- Test (a): Copy with selection does NOT send ^C ---');
    {
      const logBefore = getLoggedHex();
      await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.select(0, 0, 10)`);
      const hasSel = await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.hasSelection()`);
      assert(hasSel, 'Text selected in terminal');

      // Dispatch Ctrl+C
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 67,
        key: 'c',
        code: 'KeyC',
        modifiers: 2, // Ctrl
        commands: ['copy']
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 67,
        key: 'c',
        code: 'KeyC',
        modifiers: 2
      });
      await sleep(300);

      const clipText = await cdp.eval(`navigator.clipboard.readText()`);
      assert(clipText.includes('Line Alpha'), `Clipboard received selected text (got: "${clipText}")`);

      const hasSelAfter = await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.hasSelection()`);
      assert(!hasSelAfter, 'Selection was cleared after copy');

      const logAfter = getLoggedHex();
      const newHex = logAfter.slice(logBefore.length);
      assert(!Buffer.from(newHex.replace(/\s+/g, ''), 'hex').includes(3), 'CLI received NO ^C (\\x03) when copying with selection');
    }

    // ── Test (b): Copy without Selection (Ctrl+C sends SIGINT) ───────────────────
    console.log('\n--- Test (b): Ctrl+C without selection sends ^C / SIGINT ---');
    {
      await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.clearSelection()`);
      const logBefore = getLoggedHex();

      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 67,
        key: 'c',
        code: 'KeyC',
        modifiers: 2
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 67,
        key: 'c',
        code: 'KeyC',
        modifiers: 2
      });
      await sleep(300);

      const logAfter = getLoggedHex();
      const newHex = logAfter.slice(logBefore.length);
      assert(Buffer.from(newHex.replace(/\s+/g, ''), 'hex').includes(3), 'CLI received ^C (\\x03) when pressing Ctrl+C with no selection');
    }

    // ── Test (c): Paste EXACTLY ONCE with Bracketed Paste ───────────────────────
    console.log('\n--- Test (c): Paste delivers bracketed paste exactly once ---');
    {
      const pastePayload = "echo first\necho second";
      await cdp.eval(`navigator.clipboard.writeText(${JSON.stringify(pastePayload)})`);

      const logBefore = getLoggedHex();

      // Dispatch Ctrl+V
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 2,
        commands: ['paste']
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 2
      });
      await sleep(400);

      const logAfter = getLoggedHex();
      const newHex = logAfter.slice(logBefore.length);
      const decoded = Buffer.from(newHex.replace(/\s+/g, ''), 'hex').toString('utf8');

      // Count bracketed paste markers: \x1b[200~ and \x1b[201~
      const startMarkers = (decoded.match(/\x1b\[200~/g) || []).length;
      const endMarkers = (decoded.match(/\x1b\[201~/g) || []).length;

      assert(startMarkers === 1, `Bracket start marker (\x1b[200~) appeared exactly once (got ${startMarkers})`);
      assert(endMarkers === 1, `Bracket end marker (\x1b[201~) appeared exactly once (got ${endMarkers})`);
      assert(decoded.includes('echo first') && decoded.includes('echo second'), 'Payload text arrived intact in single paste');
    }

    // ── Test (d): No-bracket paste (when bracketed paste disabled) ───────────────
    console.log('\n--- Test (d): No-bracket paste delivers unbracketed payload ---');
    {
      // Disable bracketed paste mode on xterm session directly
      await cdp.eval(`
        (() => {
          const sess = window.workbenchApp.terminalView.sessions['claude'];
          sess.term.write('\\x1b[?2004l');
        })()
      `);
      await sleep(200);

      const simplePayload = "hello unbracketed";
      await cdp.eval(`navigator.clipboard.writeText(${JSON.stringify(simplePayload)})`);

      const logBefore = getLoggedHex();

      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 2,
        commands: ['paste']
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 2
      });
      await sleep(400);

      const logAfter = getLoggedHex();
      const newHex = logAfter.slice(logBefore.length);
      const decoded = Buffer.from(newHex.replace(/\s+/g, ''), 'hex').toString('utf8');

      const startMarkers = (decoded.match(/\x1b\[200~/g) || []).length;
      assert(startMarkers === 0, 'No bracketed paste markers when mode is disabled');
      assert(decoded.includes('hello unbracketed'), 'Payload text arrived without brackets');

      // Re-enable bracketed paste for remaining tests
      await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.write('\\x1b[?2004h')`);
      await sleep(100);
    }

    // ── Test (e): Ctrl+Shift+C and Ctrl+Shift+V ──────────────────────────────────
    console.log('\n--- Test (e): Ctrl+Shift+C copies, Ctrl+Shift+V pastes ---');
    {
      await cdp.eval(`window.workbenchApp.terminalView.sessions['claude'].term.select(0, 0, 9)`);
      // Dispatch Ctrl+Shift+C
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 67,
        key: 'c',
        code: 'KeyC',
        modifiers: 10, // Ctrl (2) + Shift (8)
        commands: ['copy']
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 67,
        key: 'c',
        code: 'KeyC',
        modifiers: 10
      });
      await sleep(300);

      const clipText = await cdp.eval(`navigator.clipboard.readText()`);
      assert(clipText.includes('Line Alph'), `Ctrl+Shift+C copied selection (got: "${clipText}")`);

      const logBefore = getLoggedHex();
      // Dispatch Ctrl+Shift+V
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 10,
        commands: ['paste']
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 10
      });
      await sleep(400);

      const logAfter = getLoggedHex();
      const newHex = logAfter.slice(logBefore.length);
      const decoded = Buffer.from(newHex.replace(/\s+/g, ''), 'hex').toString('utf8');
      assert(decoded.includes('Line Alph'), 'Ctrl+Shift+V pasted clipboard content');
    }

    // ── Test (f): Alt+V passes through unchanged ────────────────────────────────
    console.log('\n--- Test (f): Alt+V passes through to CLI (Claude image paste) ---');
    {
      const logBefore = getLoggedHex();

      // Dispatch Alt+V
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 1 // Alt
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        windowsVirtualKeyCode: 86,
        key: 'v',
        code: 'KeyV',
        modifiers: 1
      });
      await sleep(300);

      const logAfter = getLoggedHex();
      const newHex = logAfter.slice(logBefore.length);
      const decoded = Buffer.from(newHex.replace(/\s+/g, ''), 'hex').toString('utf8');
      assert(decoded.includes('\x1bv') || newHex.toLowerCase().includes('1b76'), 'Alt+V passed through to CLI');
    }

    // Helpers for (g)-(i): real mouse input through CDP at terminal cell coordinates.
    // Every cdp.eval below is an IIFE: top-level const/let would persist in the page and
    // make the next eval that declares the same name throw.
    const T = `window.workbenchApp.terminalView.sessions['claude']`;
    const cellPoint = (col, row) => cdp.eval(`(() => {
      const t = ${T}.term;
      const r = t.element.querySelector('.xterm-screen').getBoundingClientRect();
      return { x: r.left + (${col} + 0.5) * (r.width / t.cols), y: r.top + (${row} + 0.5) * (r.height / t.rows) };
    })()`);
    const drag = async (from, to, modifiers) => {
      const a = await cellPoint(from[0], from[1]);
      const b = await cellPoint(to[0], to[1]);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1, modifiers });
      for (let i = 1; i <= 4; i++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x + (b.x - a.x) * i / 4, y: a.y + (b.y - a.y) * i / 4, button: 'left', buttons: 1, modifiers });
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1, modifiers });
      await sleep(250);
    };
    const newInput = async (fn) => {
      const before = getLoggedHex().replace(/\s+/g, '');
      await fn();
      await sleep(300);
      return Buffer.from(getLoggedHex().replace(/\s+/g, '').slice(before.length), 'hex').toString('latin1');
    };
    // Ask the fake CLI (through the real PTY) to turn mouse tracking on or off.
    const cliMouse = async (on) => {
      await cdp.eval(`(() => { ${T}.ws.send(JSON.stringify({ type: 'input', data: '${on ? 'ENABLE_MOUSE' : 'DISABLE_MOUSE'}' })); })()`);
      for (let i = 0; i < 20; i++) {
        const mode = await cdp.eval(`${T}.term.modes.mouseTrackingMode`);
        if ((mode !== 'none') === on) return mode;
        await sleep(100);
      }
      return await cdp.eval(`${T}.term.modes.mouseTrackingMode`);
    };

    // ── Test (g): Shift+drag vs plain drag with mouse tracking ──────────────────
    console.log('\n--- Test (g): Shift+drag selects text in mouse-tracking terminals ---');
    {
      assert(await cdp.eval(`${T}.term.options.macOptionClickForcesSelection === true`), 'macOptionClickForcesSelection is true in Terminal options');
      // Keep the one-time hint out of this test; (h) covers it.
      await cdp.eval(`(async () => { (await import('/js/ui_prefs.js')).uiPrefs.setItem('orchedev.hint.shiftSelect', 'true'); return true; })()`);
      const mode = await cliMouse(true);
      assert(mode !== 'none', `The CLI turned on mouse tracking through the PTY (mode: ${mode})`);

      await cdp.eval(`${T}.term.clearSelection()`);
      const plainIn = await newInput(() => drag([1, 2], [12, 2], 0));
      assert(plainIn.includes('\x1b[<'), 'Plain drag is sent to the CLI as mouse events (\\x1b[<...)');
      assert(!(await cdp.eval(`${T}.term.hasSelection()`)), 'Plain drag makes no xterm selection while the CLI tracks the mouse');

      const shiftIn = await newInput(() => drag([1, 2], [12, 2], 8));
      const sel = await cdp.eval(`${T}.term.getSelection()`);
      assert(Boolean(sel && sel.trim().length > 0), `Shift+drag makes an xterm selection (got "${sel}")`);
      assert(!shiftIn.includes('\x1b[<'), 'Shift+drag sends no mouse events to the CLI');

      // And Ctrl+C copies that selection without interrupting the CLI.
      const copyIn = await newInput(async () => {
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 67, key: 'c', code: 'KeyC', modifiers: 2, commands: ['copy'] });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 67, key: 'c', code: 'KeyC', modifiers: 2 });
      });
      const clip = await cdp.eval(`navigator.clipboard.readText()`);
      assert(clip === sel, `Ctrl+C after Shift+drag copies the selection (got "${clip}")`);
      assert(!copyIn.includes('\x03'), 'and sends no ^C');
    }

    // ── Test (h): One-time Shift+Select Hint ─────────────────────────────────────
    console.log('\n--- Test (h): One-time Shift+Select Hint displays and dismisses ---');
    {
      await cdp.eval(`(async () => { (await import('/js/ui_prefs.js')).uiPrefs.removeItem('orchedev.hint.shiftSelect'); return true; })()`);
      const sizeBefore = await cdp.eval(`(() => [${T}.term.cols, ${T}.term.rows])()`);

      // A real click (no Shift) in a terminal whose CLI tracks the mouse.
      await drag([3, 3], [3, 3], 0);
      assert(await cdp.eval(`Boolean(document.getElementById('term-shift-select-hint'))`), 'Hint appears on a plain click in a mouse-tracking terminal');
      const hintParent = await cdp.eval(`document.getElementById('term-shift-select-hint')?.parentElement?.id`);
      assert(hintParent === 'terminal-wrapper', `Hint sits in the parent pane, not the xterm container (parent: ${hintParent})`);
      const sizeWithHint = await cdp.eval(`(() => [${T}.term.cols, ${T}.term.rows])()`);
      assert(JSON.stringify(sizeWithHint) === JSON.stringify(sizeBefore), `Showing the hint leaves cols/rows unchanged (${sizeWithHint})`);

      await cdp.eval(`document.querySelector('#term-shift-select-hint .hint-close')?.click()`);
      await sleep(200);
      assert(await cdp.eval(`!document.getElementById('term-shift-select-hint')`), 'Hint is removed when dismissed');
      assert(await cdp.eval(`(async () => (await import('/js/ui_prefs.js')).uiPrefs.getItem('orchedev.hint.shiftSelect') === 'true')()`), 'Dismissal is remembered (BUG-030: in the UI-prefs store)');

      // Not again after a reload.
      await cdp.send('Page.reload');
      let back = false;
      for (let i = 0; i < 50 && !back; i++) {
        await sleep(200);
        back = await cdp.eval(`Boolean(window.workbenchApp?.terminalView?.sessions?.['claude']?.term)`);
      }
      await sleep(800);
      await cliMouse(true);
      await drag([3, 3], [3, 3], 0);
      assert(!(await cdp.eval(`Boolean(document.getElementById('term-shift-select-hint'))`)), 'Hint does not come back after a reload');

      // Shift+drag also counts as "seen".
      await cdp.eval(`(async () => { (await import('/js/ui_prefs.js')).uiPrefs.removeItem('orchedev.hint.shiftSelect'); return true; })()`);
      await drag([1, 2], [8, 2], 8);
      assert(await cdp.eval(`(async () => (await import('/js/ui_prefs.js')).uiPrefs.getItem('orchedev.hint.shiftSelect') === 'true' && !document.getElementById('term-shift-select-hint'))()`), 'A Shift+drag marks the hint as seen, without showing it');
      await cliMouse(false);
    }

    // ── Test (i): BUG-016 & BUG-017 Invariants ──────────────────────────────────
    console.log('\n--- Test (i): Sizing and scroll-follow invariants preserved ---');
    {
      const finalSize = await cdp.eval(`(() => [${T}.term.cols, ${T}.term.rows])()`);
      assert(finalSize[0] === initialCols && finalSize[1] === initialRows, `Cols/rows unchanged after all of the above (${finalSize})`);

      // Enough output to scroll, then scroll up with the mouse wheel like a user (BUG-016 sets follow=false).
      await cdp.eval(`new Promise(r => { const t = ${T}.term; for (let i = 0; i < 120; i++) t.writeln('Scroll line ' + i); t.write('', r); })`);
      await sleep(200);
      const mid = await cellPoint(10, 10);
      for (let i = 0; i < 6; i++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mid.x, y: mid.y, deltaX: 0, deltaY: -400 });
        await sleep(60);
      }
      await sleep(300);
      assert(await cdp.eval(`!window.workbenchApp.terminalView._isAtBottom(${T})`), 'Terminal is scrolled up');
      assert(await cdp.eval(`${T}.follow === false`), 'Scrolling up turned follow off (BUG-016)');

      await cdp.eval(`${T}.term.select(0, 0, 5)`);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 67, key: 'c', code: 'KeyC', modifiers: 2, commands: ['copy'] });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 67, key: 'c', code: 'KeyC', modifiers: 2 });
      await sleep(200);
      assert(await cdp.eval(`${T}.follow === false && !window.workbenchApp.terminalView._isAtBottom(${T})`), 'Copy keeps follow off and the view where it was');

      await cdp.eval(`navigator.clipboard.writeText('scrolled paste')`);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 86, key: 'v', code: 'KeyV', modifiers: 2, commands: ['paste'] });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 86, key: 'v', code: 'KeyV', modifiers: 2 });
      await sleep(300);
      assert(await cdp.eval(`${T}.follow === true && window.workbenchApp.terminalView._isAtBottom(${T})`), 'Paste while scrolled up jumps to the bottom and follows again');
    }

  } finally {
    if (cdp) cdp.close();
    if (proc) {
      if (process.platform === 'win32') {
        try { spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch (e) {}
      }
      try { proc.kill(); } catch (e) {}
    }
    try { await server.close(); } catch (e) {}
    delete process.env.WORKBENCH_CLAUDE_BIN;
    delete process.env.FAKE_ECHO_LOG;
    delete process.env.FAKE_ECHO_NO_BRACKET;
    delete process.env.FAKE_ECHO_MOUSE;
    if (fs.existsSync(echoLog)) {
      try { fs.rmSync(echoLog); } catch (e) {}
    }
    try { cleanup(); } catch (e) {}
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }

  console.log(`\n===============================================================`);
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log(`===============================================================`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Test runner fatal error:', err);
  process.exit(1);
});
