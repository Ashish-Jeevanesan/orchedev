// tests/test_ui_smoke.js
// BUG-023 guard: load the real UI in a headless browser and fail on any page error.
// Starts a WorkbenchServer (blank start, temp home, temp database), opens /#token=…
// in headless Chrome or Edge through the DevTools protocol, and checks that:
//   - no uncaught exception or console.error happens while the page loads;
//   - the app gets past "Loading workspace…" and shows the workspace start panel.
// Uses only Node built-ins (global WebSocket, Node 22+). Finds the browser via CHROME_PATH
// or the usual install paths. If none is found it SKIPS, unless REQUIRE_BROWSER=1
// (the release gate sets this), in which case it fails.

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
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result && r.result.result ? r.result.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  console.log('\n[UI smoke] Load the real UI in a headless browser');
  if (typeof WebSocket !== 'function') {
    assert(false, 'Node has a global WebSocket (Node 22+ required)');
    return;
  }
  const browser = findBrowser();
  if (!browser) {
    if (process.env.REQUIRE_BROWSER === '1') {
      assert(false, 'a Chrome/Edge/Chromium browser is available (set CHROME_PATH)');
    } else {
      console.log('  [SKIP] no Chrome/Edge/Chromium found (set CHROME_PATH, or REQUIRE_BROWSER=1 to fail)');
    }
    return;
  }

  const { homeDir, cleanup } = makeTempHome('ui_smoke_');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ui_smoke_work_'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui_smoke_profile_'));
  const server = new WorkbenchServer({ cwd: work, port: 0, homeDir, blankStart: true, dbPath: path.join(work, 'smoke.db') });
  let proc = null;
  let cdp = null;
  try {
    const { port, sessionToken } = await server.start();
    const debugPort = 9500 + Math.floor(Math.random() * 400);
    proc = spawn(browser, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=1600,1000',
      'about:blank'
    ], { stdio: 'ignore' });

    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json`, 20000);
    const page = targets.find(t => t.type === 'page');
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();

    const errors = [];
    cdp.handlers.push((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push(`exception: ${(d.exception && d.exception.description) || d.text} (${d.url || ''}:${d.lineNumber})`);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push(`console.error: ${m.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`);
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        // Missing optional resources (favicons) are not app failures; module/script errors are
        const t = m.params.entry.text || '';
        if (!/favicon/i.test(m.params.entry.url || '')) errors.push(`log: ${t} ${m.params.entry.url || ''}`);
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/#token=${sessionToken}` });

    // Wait for the app to finish starting: path label leaves "Loading workspace…" and the start panel shows
    let state = null;
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      state = await cdp.eval(`JSON.stringify({
        ready: document.readyState,
        path: (document.getElementById('ws-path-display') || {}).textContent || '',
        welcome: (() => { const el = document.getElementById('workspace-welcome-panel'); return !!el && getComputedStyle(el).display !== 'none'; })()
      })`);
      try { state = JSON.parse(state); } catch (e) { state = null; }
      if (state && state.ready === 'complete' && state.welcome && !/Loading workspace/i.test(state.path)) break;
      await sleep(300);
    }
    await sleep(1000); // let late errors surface

    assert(state && state.ready === 'complete', 'page finished loading');
    assert(errors.length === 0, 'no uncaught exceptions or console errors while the app starts', errors.slice(0, 5).join('\n         '));
    assert(state && !/Loading workspace/i.test(state.path), 'header got past "Loading workspace…"', `header: "${state && state.path}"`);
    assert(state && state.welcome, 'the workspace start panel is shown (blank start)');

    // BUG-028: the browser (npm start) build shows no first-run notice.
    const noticeOpen = `[...document.querySelectorAll('.modal-dialog')].some((t) => t.offsetParent !== null && /Privacy/.test(t.textContent) && !!t.querySelector('[data-name=autoCheckUpdates]'))`;
    assert(!(await cdp.eval(noticeOpen)), 'browser mode: no first-run notice');

    // BUG-028: desktop mode. The server reads ORCHEDEV_DESKTOP per request; reload the page.
    process.env.ORCHEDEV_DESKTOP = '1';
    const waitFor = async (expr, ms = 10000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) { if (await cdp.eval(expr)) return true; await sleep(200); }
      return false;
    };
    await cdp.send('Page.reload', { ignoreCache: true });
    assert(await waitFor(noticeOpen), 'desktop, fresh data folder: the first-run notice appears with the update toggle');
    const noticeText = await cdp.eval(`[...document.querySelectorAll('.modal-dialog')].find((t) => t.offsetParent !== null && /Privacy/.test(t.textContent)).textContent`);
    assert(/github\.com/.test(noticeText) && /orchedev-workbench/.test(noticeText) && /\.workbench_cli_sessions/.test(noticeText) && /privacy\.html/.test(noticeText),
      'the notice discloses the update check, the Gemini extension, session copies and the privacy policy');

    // Turn auto-check off in the notice and acknowledge.
    await cdp.eval(`(() => { const sel = [...document.querySelectorAll('.modal-dialog [data-name=autoCheckUpdates]')].find((x) => x.offsetParent !== null); sel.value = 'off'; sel.dispatchEvent(new Event('change', { bubbles: true })); document.getElementById('btn-dialog-confirm').click(); })()`);
    await sleep(800);
    const after = await (await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { 'X-Session-Token': sessionToken } })).json();
    assert(after.privacyNoticeAcknowledged === true && after.autoCheckUpdates === false,
      'acknowledging stores the flag and the toggle on the server', JSON.stringify({ a: after.privacyNoticeAcknowledged, u: after.autoCheckUpdates }));

    // Reload with storage cleared (a new desktop launch is a new origin): no notice again.
    await cdp.eval(`(() => { localStorage.clear(); return true; })()`);
    await cdp.send('Page.navigate', { url: 'about:blank' });
    await sleep(500);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/#token=${sessionToken}` });
    await waitFor(`!!document.getElementById('btn-settings') || document.readyState === 'complete'`);
    await sleep(2500);
    assert(!(await cdp.eval(noticeOpen)), 'after a reload with empty storage the notice does not come back');

    // Settings: the toggle keeps its state, and the integrations and privacy fields exist.
    await cdp.eval(`(() => { window.workbenchApp.openSettings(); return true; })()`);
    await waitFor(`[...document.querySelectorAll('.modal-dialog [data-name=privacy]')].some((x) => x.offsetParent !== null)`);
    const fields = JSON.parse(await cdp.eval(`JSON.stringify((() => {
      const q = (n) => [...document.querySelectorAll('.modal-dialog [data-name=' + n + ']')].find((x) => x.offsetParent !== null);
      return { auto: q('autoCheckUpdates') && q('autoCheckUpdates').value, ext: !!q('externalIntegrations'),
        privacy: q('privacy') ? [...q('privacy').options].map((o) => o.value) : [] };
    })())`));
    assert(fields.auto === 'off', 'Settings shows "Check for updates automatically" as Off after the reload', JSON.stringify(fields));
    assert(fields.ext, 'Settings has the "Remove external integrations" option');
    assert(['showNotice', 'privacy', 'codeSigning', 'license', 'notice'].every((v) => fields.privacy.includes(v)),
      'Settings -> Privacy offers the notice again and the four policy links', JSON.stringify(fields.privacy));
    await cdp.eval(`(() => { document.getElementById('btn-dialog-cancel')?.click(); return true; })()`);
    await sleep(200);
    assert(errors.length === 0, 'no uncaught exceptions or console errors in desktop mode', errors.slice(0, 5).join(' | '));

    // ── BUG-030: UI Preferences Persistence Across Dynamic Origins ──────────
    console.log('\n[BUG-030] Dynamic origin preference persistence across port changes');
    // Set theme to light and save custom layout
    await cdp.eval(`(() => {
      window.workbenchApp.themeService.set('light');
      window.workbenchApp.layout.panes.sidebar.width = 333;
      window.workbenchApp.layout._persist();
      return true;
    })()`);
    await sleep(600); // Wait for debounced write to reach server SQLite

    // Shut down server 1
    await server.shutdown();

    // Start server 2 on a NEW port with the same database
    const server2 = new WorkbenchServer({ cwd: work, port: 0, homeDir, blankStart: false, dbPath: path.join(work, 'smoke.db') });
    const { port: port2, sessionToken: token2 } = await server2.start();
    assert(port2 !== port, `New server instance bound to different port (${port2} vs ${port})`);

    // Clear localStorage in browser to simulate brand-new origin on the new port
    await cdp.eval(`(() => { localStorage.clear(); return true; })()`);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port2}/#token=${token2}` });
    await waitFor(`document.readyState === 'complete'`);
    await sleep(800);

    const injectedTheme = await cdp.eval(`document.documentElement.dataset.theme`);
    assert(injectedTheme === 'light', `Server injected light theme before paint on new port (got: "${injectedTheme}")`);

    const restoredLayout = await cdp.eval(`window.workbenchApp.layout.saved`);
    assert(restoredLayout && restoredLayout.sidebar && restoredLayout.sidebar.width === 333,
      `Custom sidebar width 333px restored across port change without localStorage`, JSON.stringify(restoredLayout));

    await server2.shutdown();
  } catch (e) {
    assert(false, `UI smoke run completed`, e.message);
  } finally {
    delete process.env.ORCHEDEV_DESKTOP;
    if (cdp) cdp.close();
    if (proc) { try { proc.kill(); } catch (e) {} }
    await sleep(500);
    try { await server.shutdown(); } catch (e) {}
    for (const d of [work, profile]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
    cleanup();
  }
}

await main();
console.log('\n===============================================================');
console.log(`  UI SMOKE SUITE: ${passed} PASSED, ${failed} FAILED`);
console.log('===============================================================');
process.exit(failed > 0 ? 1 : 0);
