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
  } catch (e) {
    assert(false, `UI smoke run completed`, e.message);
  } finally {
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
