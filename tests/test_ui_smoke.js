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
  // For an expression that returns a promise which settles (eval() does not wait for it).
  async evalAsync(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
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

  // Resolve the Codex profile even on machines without the CLI. The fixture below handles launch.
  process.env.WORKBENCH_CODEX_BIN = process.execPath;
  const { homeDir, cleanup } = makeTempHome('ui_smoke_');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ui_smoke_work_'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui_smoke_profile_'));
  const server = new WorkbenchServer({ cwd: work, port: 0, homeDir, blankStart: true, dbPath: path.join(work, 'smoke.db') });
  const tm = server.terminalManager;
  tm.getTerminalConfig = () => ({
    file: process.execPath, args: [path.join(ROOT, 'tests', 'fixtures', 'fake_fullscreen_cli.js')], env: {}
  });
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  server.store.setSetting('notice.privacyAcknowledged', true);
  server.store.setSetting('onboarding.completed', true);
  server.store.setSetting('onboarding.lastSeenVersion', pkgVersion);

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
        path: window.workbenchApp?.projectCwd || '',
        welcome: (() => { const el = document.getElementById('workspace-welcome-panel'); return !!el && getComputedStyle(el).display !== 'none'; })()
      })`);
      try { state = JSON.parse(state); } catch (e) { state = null; }
      if (state && state.ready === 'complete' && state.welcome && Boolean(state.path)) break;
      await sleep(300);
    }
    await sleep(1000); // let late errors surface

    assert(state && state.ready === 'complete', 'page finished loading');
    assert(errors.length === 0, 'no uncaught exceptions or console errors while the app starts', errors.slice(0, 5).join('\n         '));
    assert(state && Boolean(state.path), 'working folder initialized', `header: "${state && state.path}"`);
    assert(state && state.welcome, 'the workspace start panel is shown (blank start)');

    const waitFor = async (expr, ms = 10000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) { if (await cdp.eval(expr)) return true; await sleep(200); }
      return false;
    };

    assert(await cdp.eval(`!!document.querySelector('#btn-open-skills svg') && !!document.querySelector('#btn-browse-folder svg')`),
      'Skills and Browse have icons');
    assert(await cdp.eval(`(() => {
      const app = window.workbenchApp;
      const roots = app.allowedRoots;
      const cwd = app.projectCwd;
      try {
        app.setWorkingFolderDisplay(cwd, [cwd, '/example/A & B']);
        const select = document.getElementById('ws-quick-switch');
        return !select.value && ![...select.options].some(o => o.value)
          && document.getElementById('workspace-path').textContent === cwd;
      } finally { app.setWorkingFolderDisplay(cwd, roots || []); }
    })()`), 'Authorized folders do not appear as saved workspaces');
    assert(await waitFor(`document.querySelector('.ws-empty-state p')?.textContent === 'Create your first workspace to get started.'
      && !document.querySelector('.ws-empty-state button')
      && document.querySelector('#btn-welcome-new-workspace')?.offsetWidth > 0`), 'Empty workspace list has one creation action');
    await cdp.eval("document.querySelector('#btn-welcome-new-workspace').click()");
    assert(await waitFor("document.querySelector('#ws-input-name').offsetWidth > 0"), 'New Workspace opens the creation form');
    await cdp.eval('window.workbenchApp.workspacesView.closeEditorModal()');
    const project = path.join(work, 'A & B');
    fs.mkdirSync(project);
    await cdp.eval(`(() => {
      const original = window.fetch;
      window.fetch = (url, opts) => {
        if (url !== '/api/workspace/browse') return original(url, opts);
        window.fetch = original;
        return Promise.resolve(Response.json({ projectCwd: ${JSON.stringify(project)} }));
      };
      document.getElementById('btn-browse-folder').click();
    })()`);
    assert(await waitFor(`document.querySelector('#ws-input-name').value === 'A & B'
      && document.querySelector('#ws-input-root').value === ${JSON.stringify(project)}
      && !window.workbenchApp.workspacesView.activeWorkspaceId`), 'Browse prefills the creation form before saving');
    await cdp.eval(`document.querySelector('#btn-modal-ws-save').click()`);
    assert(await waitFor(`window.workbenchApp.workspacesView.activeWorkspace?.name === 'A & B'
      && document.querySelector('#ws-quick-switch').options.length === 1
      && document.querySelector('#ws-quick-switch').value === window.workbenchApp.workspacesView.activeWorkspaceId`),
      'Browse saves and opens a workspace by ID');
    const workspaceId = await cdp.eval('window.workbenchApp.workspacesView.activeWorkspaceId');
    assert(await cdp.eval("!document.querySelector('#btn-term-tour, .terminal-empty-action')"), 'Only New remains for terminal creation');
    for (const [button, title] of [['new', 'Create a new terminal'], ['start', 'Play'],
      ['restart', 'Restart'], ['stop', 'Stop'], ['clear', 'Clear']]) {
      assert(await waitFor(`(() => {
        const rect = document.querySelector('#btn-term-${button}').getBoundingClientRect();
        const spot = document.querySelector('#tour-spotlight')?.getBoundingClientRect();
        return document.querySelector('#tour-card-title')?.textContent === '${title}'
          && document.querySelector('#tour-btn-next').textContent === '${button === 'clear' ? 'Finish' : 'Next'}'
          && rect.width > 0 && spot && Math.abs(spot.left + spot.width / 2 - rect.left - rect.width / 2) < 2
          && Math.abs(spot.top + spot.height / 2 - rect.top - rect.height / 2) < 2;
      })()`), `Terminal tour highlights ${title}`);
      await cdp.eval("document.querySelector('#tour-btn-next')?.click()");
    }
    assert(await waitFor("!document.querySelector('#tour-card, .tour-preview, .terminal-controls[inert]')")
      && tm.listInstances().length === 0, 'Finish removes the preview without creating terminals');
    assert(tm.listInstances().length === 0, 'Creation registers no terminals, including shells');
    assert(await cdp.eval("document.querySelectorAll('#btn-ws-home').length === 1 && !!document.querySelector('#workspace-menu #btn-ws-home')"),
      'The only Home control belongs to the workspace dropdown');
    for (const label of ['Home', 'Back to workspace']) {
      assert(await cdp.eval(`!Array.from(document.querySelectorAll('button')).some(button =>
        button.offsetWidth && button.textContent.trim() === ${JSON.stringify(label)})`),
        `${label} has no standalone button while the workspace dropdown is closed`);
      await cdp.eval("document.querySelector('#workspace-switcher-bar').click()");
      assert(await waitFor(`document.querySelector('#workspace-menu:popover-open #btn-ws-home')?.offsetWidth > 0
        && document.querySelector('#btn-ws-home').textContent === ${JSON.stringify(label)}`),
        `${label} is visible in the workspace dropdown`);
      await cdp.eval("document.querySelector('#btn-ws-home').click()");
      assert(await waitFor(`!document.querySelector('#workspace-menu:popover-open')
        && !!document.querySelector('#workspace-welcome-panel').offsetWidth === ${label === 'Home'}
        && window.workbenchApp.workspacesView.activeWorkspaceId === ${JSON.stringify(workspaceId)}`),
        `${label} closes the dropdown and changes views while keeping the active workspace`);
    }
    await cdp.eval(`window.workbenchApp.workspacesView.createFromFolder(${JSON.stringify(project)})`);
    assert(await waitFor(`document.querySelector('#ws-input-name').offsetWidth > 0
      && document.querySelector('#ws-input-name').value === 'A & B'`), 'A saved folder still opens the editable form');
    await cdp.eval(`window.workbenchApp.workspacesView.closeEditorModal()`);
    assert(await waitFor(`window.workbenchApp.terminalView.getAgentTargets().length === 0`),
      'A new workspace has no default agent terminals');
    await cdp.eval(`(() => {
      const select = document.querySelector('#agent-selector');
      select.value = 'add:codex';
      select.dispatchEvent(new Event('change'));
    })()`);
    assert(await waitFor(`window.workbenchApp.terminalView.getAgentTargets().length === 1`), 'New Task adds Codex');
    const codex = await cdp.eval('window.workbenchApp.terminalView.getAgentTargets()[0]');
    assert(codex?.integration === 'codex' && await waitFor(`document.querySelector('#agent-selector').value === ${JSON.stringify(codex.id)}`),
      'New Task selects the first Codex terminal by instance ID');
    await cdp.eval('window.workbenchApp.wsEvents.close()');
    assert(await waitFor('window.workbenchApp.wsEvents.readyState === WebSocket.CLOSED'), 'Event stream disconnects');
    server.store.saveTasks([{ correlationId: 'missed-call', workspaceId, fromAgent: 'claude',
      toAgent: codex.id, state: 'COMPLETED', prompt: 'Offline delegation', createdAt: Date.now() }]);
    assert(await waitFor("window.workbenchApp.taskView.tasks.has('missed-call') && +document.querySelector('#count-all').textContent > 0"),
      'Reconnect restores a saved agent call to the task panel');
    let output = '';
    tm.startTerminal(codex.id, { cols: 120, rows: 40 }, chunk => { output += chunk; });
    for (let i = 0; i < 80 && !output.includes('SIZE '); i++) await sleep(50);
    tm.resize(codex.id, 169, 59);
    for (let i = 0; i < 80 && !output.includes('SIZE 169x59'); i++) await sleep(50);
    assert(output.includes('SIZE 169x59'), 'Full-screen CLI redraws after saving the workspace');
    const view = 'window.workbenchApp.terminalView';
    const middle = await cdp.evalAsync(`${view}.createTerminal('codex', 'Middle')`);
    const last = await cdp.evalAsync(`${view}.createTerminal('codex', 'Last')`);
    const order = `[...document.querySelectorAll('#terminal-tabs .tab-btn:not([hidden])')].map(t => t.dataset.term).join(',')`;
    const original = [codex.id, middle.id, last.id].join(',');
    const moved = [middle.id, last.id, codex.id].join(',');
    const running = tm.terminals.get(codex.id);
    async function dragAcross(from, to, cancel = false, edge = false) {
      const pos = id => cdp.eval(`(() => {
        const r = document.getElementById('tab-' + ${JSON.stringify(id)}).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      const a = await pos(from), b = await pos(to);
      const mouse = (type, x) => cdp.send('Input.dispatchMouseEvent', {
        type, x, y: a.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1
      });
      await mouse('mousePressed', a.x);
      const end = edge ? await cdp.eval("document.querySelector('#terminal-tabs').getBoundingClientRect().right - 3")
        : b.x + Math.sign(b.x - a.x) * 24;
      for (let i = 1; i <= 8; i++) await mouse('mouseMoved', a.x + (end - a.x) * i / 8);
      if (edge) assert(await waitFor("document.querySelector('#terminal-tabs').scrollLeft > 20"),
        'Holding a tab at the right edge scrolls an overflowing strip');
      if (cancel) await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await mouse('mouseReleased', end);
      await sleep(250);
    }
    await sleep(400);
    await cdp.eval("document.querySelector('#terminal-tabs').style.maxWidth = '220px'; document.querySelector('#terminal-tabs').scrollLeft = 0");
    await dragAcross(codex.id, last.id, true, true);
    await cdp.eval("document.querySelector('#terminal-tabs').style.maxWidth = ''");
    await dragAcross(codex.id, last.id);
    assert(await cdp.eval(order) === moved, 'Dragging an inactive tab from first to last reorders it', await cdp.eval(order));
    assert(await cdp.eval(view + '.activeTab') === last.id && tm.terminals.get(codex.id) === running
      && running.status === 'RUNNING', 'Drag preserves selection and the running full-screen CLI');
    await dragAcross(codex.id, middle.id, true);
    assert(await cdp.eval(order) === moved, 'Escape cancels a drag');
    await dragAcross(codex.id, middle.id);
    assert(await cdp.eval(order) === original, 'Dragging back to first restores the original order');
    await dragAcross(codex.id, last.id);
    await sleep(400);
    await cdp.eval(`document.getElementById('btn-ws-close').click()`);
    await waitFor(`document.querySelector('#btn-dialog-confirm')?.offsetWidth > 0`);
    await cdp.eval(`document.querySelector('#btn-dialog-confirm').click()`);
    assert(await waitFor(`document.querySelector('#btn-welcome-new-workspace').offsetWidth > 0
      && !window.workbenchApp.workspacesView.activeWorkspaceId`), 'Close returns to the workspace list');
    assert(tm.terminals.get(codex.id)?.status !== 'RUNNING', 'Closing stops the CLI');
    await cdp.eval("document.querySelector('#workspace-switcher-bar').click()");
    assert(await waitFor(`document.querySelector('#workspace-menu:popover-open')
      && document.querySelector('#btn-ws-home').offsetWidth === 0`), 'Home is hidden without an active workspace');
    await cdp.eval(`(() => { const el = document.querySelector('#ws-quick-switch'); el.selectedIndex = 1; el.dispatchEvent(new Event('change')); })()`);
    assert(await waitFor(`!document.querySelector('#workspace-welcome-panel').offsetWidth`), 'Quick list reopens the saved workspace');
    assert(await waitFor(`${order} === ${JSON.stringify(moved)}`), 'Reopening the workspace restores tab order');
    assert(await cdp.eval("!document.querySelector('#tour-card')"), 'Reopening skips the terminal tour');
    await cdp.eval(`document.getElementById('btn-open-sessions').click()`);
    assert(await waitFor(`document.getElementById('btn-sessions-filter-codex').offsetWidth > 0`),
      'Codex filter is available even with no session history');
    await cdp.eval(`document.getElementById('btn-sessions-filter-codex').click()`);
    assert(await waitFor(`document.getElementById('sessions-list-container').textContent.includes('No Codex sessions')`, 15000),
      'Codex history finishes loading with an empty folder');
    await cdp.eval(`document.getElementById('btn-sessions-filter-all').click(); document.getElementById('btn-close-sessions').click()`);

    // Settings: the toggle keeps its state, and the integrations and privacy fields exist.
    await cdp.eval(`(() => { window.workbenchApp.openSettings(); return true; })()`);
    await waitFor(`[...document.querySelectorAll('.modal-dialog [data-name=privacy]')].some((x) => x.offsetParent !== null)`);
    const fields = JSON.parse(await cdp.eval(`JSON.stringify((() => {
      const q = (n) => [...document.querySelectorAll('.modal-dialog [data-name=' + n + ']')].find((x) => x.offsetParent !== null);
      return { auto: q('autoCheckUpdates') && q('autoCheckUpdates').value, ext: !!q('externalIntegrations'),
        privacy: q('privacy') ? [...q('privacy').options].map((o) => o.value) : [] };
    })())`));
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
    server2.terminalManager.getTerminalConfig = tm.getTerminalConfig;
    const { port: port2, sessionToken: token2 } = await server2.start();
    assert(port2 !== port, `New server instance bound to different port (${port2} vs ${port})`);

    // Clear localStorage in browser to simulate brand-new origin on the new port
    await cdp.eval(`(() => { localStorage.clear(); return true; })()`);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port2}/#token=${token2}` });
    await waitFor(`document.readyState === 'complete'`);
    await sleep(800);

    const injectedTheme = await cdp.eval(`document.documentElement.dataset.theme`);
    assert(await cdp.eval(`JSON.parse(window.__ORCHEDEV_UI__['orchedev.terminalOrder.v1']).join(',')`) === moved,
      'Terminal order survives a server restart on a different port');
    assert(injectedTheme === 'light', `Server injected light theme before paint on new port (got: "${injectedTheme}")`);

    const restoredLayout = await cdp.eval(`window.workbenchApp.layout.saved`);
    assert(restoredLayout && restoredLayout.sidebar && restoredLayout.sidebar.width === 333,
      `Custom sidebar width 333px restored across port change without localStorage`, JSON.stringify(restoredLayout));

    // ── BUG-043: Sharp Text & Sub-Pixel Scan (S1-S7) ─────────────────────────
    console.log('\n[BUG-043] Sub-pixel transform & blur scan across display scales (S1-S7)');

    const scanFunctionExpr = `(() => {
      const dpr = window.devicePixelRatio || 1;
      const issues = [];
      const all = document.querySelectorAll('*');
      for (const el of all) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;

        // Check transform
        const t = style.transform;
        if (t && t !== 'none') {
          let ok = false;
          if (t === 'matrix(-1, 0, 0, -1, 0, 0)') {
            ok = true;
          } else {
            const m = t.match(/^matrix\\(1,\\s*0,\\s*0,\\s*1,\\s*(-?[\\d.]+),\\s*(-?[\\d.]+)\\)$/);
            if (m) {
              const tx = parseFloat(m[1]);
              const ty = parseFloat(m[2]);
              const devX = tx * dpr;
              const devY = ty * dpr;
              const snapX = Math.abs(Math.round(devX) - devX) < 0.01;
              const snapY = Math.abs(Math.round(devY) - devY) < 0.01;
              if (snapX && snapY) ok = true;
            }
          }
          if (!ok) {
            issues.push({ id: el.id, class: el.className, prop: 'transform', val: t });
          }
        }

        // Check will-change containing transform
        const wc = style.willChange || '';
        if (wc.includes('transform')) {
          issues.push({ id: el.id, class: el.className, prop: 'will-change', val: wc });
        }

        // Check filter containing blur
        const f = style.filter || '';
        if (f.includes('blur')) {
          issues.push({ id: el.id, class: el.className, prop: 'filter', val: f });
        }
      }
      return issues;
    })()`;

    const scales = [
      { name: '1.25 (1638x963)', width: 1638, height: 963, dpr: 1.25 },
      { name: '1.5 (1280x800)', width: 1280, height: 800, dpr: 1.5 }
    ];

    for (const sc of scales) {
      console.log(`\n  --- Scale ${sc.name} ---`);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: sc.width,
        height: sc.height,
        deviceScaleFactor: sc.dpr,
        mobile: false
      });
      await cdp.send('Page.reload');
      await waitFor("document.readyState === 'complete' && !!document.getElementById('activity-drawer')");
      await sleep(600);

      // S1: At load: scan clean, is-docked, header bottom == innerHeight (+-1.5), feed hidden
      const s1Issues = await cdp.eval(scanFunctionExpr);
      assert(Array.isArray(s1Issues) && s1Issues.length === 0, `S1 (${sc.dpr}): Initial scan clean at rest`, JSON.stringify(s1Issues));

      const s1Info = JSON.parse(await cdp.eval(`JSON.stringify((() => {
        const d = document.getElementById('activity-drawer');
        const r = d.getBoundingClientRect();
        const body = d.querySelector('.drawer-body');
        return {
          isDocked: d.classList.contains('is-docked'),
          bottomDiff: Math.abs(r.bottom - window.innerHeight),
          bodyHidden: getComputedStyle(body).visibility === 'hidden'
        };
      })())`));
      assert(s1Info.isDocked, `S1 (${sc.dpr}): Drawer starts with is-docked class`);
      assert(s1Info.bottomDiff <= 1.5, `S1 (${sc.dpr}): Drawer header bar bottom sits at bottom of viewport (diff: ${s1Info.bottomDiff}px)`);
      assert(s1Info.bodyHidden, `S1 (${sc.dpr}): Drawer body is visibility: hidden while docked`);

      // S2: toggleDrawer(true), wait until is-moving gone: scan clean, expanded, not is-docked, height > bar height
      // S2a (Apollo): opening from docked slides up: one frame in, the drawer is still part-way down.
      // (Without the reflow after removing is-docked, the browser sees no start position and the sheet jumps open.)
      const s2Slide = await cdp.evalAsync(`new Promise((resolve) => {
        const d = document.getElementById('activity-drawer');
        window.workbenchApp.activityView.toggleDrawer(true);
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(new DOMMatrixReadOnly(getComputedStyle(d).transform === 'none' ? undefined : getComputedStyle(d).transform).m42)));
      })`);
      assert(s2Slide > 1, `S2a (${sc.dpr}): opening slides up from the docked position (translateY one frame in: ${s2Slide}px)`);
      await waitFor(`!document.getElementById('activity-drawer').classList.contains('is-moving')`, 2000);
      await sleep(100);

      const s2Issues = await cdp.eval(scanFunctionExpr);
      assert(Array.isArray(s2Issues) && s2Issues.length === 0, `S2 (${sc.dpr}): Scan clean when expanded at rest`, JSON.stringify(s2Issues));

      const s2Info = JSON.parse(await cdp.eval(`JSON.stringify((() => {
        const d = document.getElementById('activity-drawer');
        const r = d.getBoundingClientRect();
        return {
          expanded: d.classList.contains('expanded'),
          isDocked: d.classList.contains('is-docked'),
          height: r.height
        };
      })())`));
      assert(s2Info.expanded && !s2Info.isDocked, `S2 (${sc.dpr}): Drawer is expanded and not is-docked`);
      assert(s2Info.height > 30, `S2 (${sc.dpr}): Drawer height (${s2Info.height}px) is greater than bar height`);

      // S3: toggleDrawer(false), settle: scan clean, is-docked
      await cdp.eval(`window.workbenchApp.activityView.toggleDrawer(false)`);
      await waitFor(`!document.getElementById('activity-drawer').classList.contains('is-moving')`, 2000);
      await sleep(100);

      const s3Issues = await cdp.eval(scanFunctionExpr);
      assert(Array.isArray(s3Issues) && s3Issues.length === 0, `S3 (${sc.dpr}): Scan clean after closing at rest`, JSON.stringify(s3Issues));

      const s3Docked = await cdp.eval(`document.getElementById('activity-drawer').classList.contains('is-docked')`);
      assert(s3Docked, `S3 (${sc.dpr}): Drawer returns to is-docked state when closed`);

      // S4: Fast toggles true -> false -> true within 50ms, then wait 1s: expanded, not is-docked, height > bar height, scan clean
      await cdp.eval(`(() => {
        const v = window.workbenchApp.activityView;
        v.toggleDrawer(true);
        setTimeout(() => v.toggleDrawer(false), 20);
        setTimeout(() => v.toggleDrawer(true), 40);
      })()`);
      await sleep(1000);

      const s4Issues = await cdp.eval(scanFunctionExpr);
      assert(Array.isArray(s4Issues) && s4Issues.length === 0, `S4 (${sc.dpr}): Scan clean after fast toggles`, JSON.stringify(s4Issues));

      const s4Info = JSON.parse(await cdp.eval(`JSON.stringify((() => {
        const d = document.getElementById('activity-drawer');
        const r = d.getBoundingClientRect();
        return {
          expanded: d.classList.contains('expanded'),
          isDocked: d.classList.contains('is-docked'),
          height: r.height
        };
      })())`));
      assert(s4Info.expanded && !s4Info.isDocked, `S4 (${sc.dpr}): Final state after fast toggles is expanded and not is-docked`);
      assert(s4Info.height > 30, `S4 (${sc.dpr}): Drawer height (${s4Info.height}px) is expanded`);

      // Close drawer back
      await cdp.eval(`window.workbenchApp.activityView.toggleDrawer(false)`);
      await waitFor(`!document.getElementById('activity-drawer').classList.contains('is-moving')`, 2000);

      // S5: openSettings(), wait for modal and 600ms: scan clean; close it
      await cdp.eval(`window.workbenchApp.openSettings()`);
      await waitFor(`document.querySelector('.modal-backdrop.is-open') !== null`);
      await sleep(600);

      const s5Issues = await cdp.eval(scanFunctionExpr);
      assert(Array.isArray(s5Issues) && s5Issues.length === 0, `S5 (${sc.dpr}): Scan clean with Settings modal open at rest`, JSON.stringify(s5Issues));

      await cdp.eval(`document.getElementById('btn-dialog-cancel')?.click()`);
      await sleep(300);
    }

    // S6: Reduced motion
    console.log('\n  --- S6: prefers-reduced-motion ---');
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    });

    await cdp.eval(`window.workbenchApp.activityView.toggleDrawer(true)`);
    await waitFor(`!document.getElementById('activity-drawer').classList.contains('is-moving')`, 1000);
    await waitFor(`(() => { const t = getComputedStyle(document.getElementById('icon-drawer-arrow')).transform; return t === 'matrix(-1, 0, 0, -1, 0, 0)' || t === 'none'; })()`, 1000);

    await cdp.eval(`window.workbenchApp.activityView.toggleDrawer(false)`);
    await waitFor(`!document.getElementById('activity-drawer').classList.contains('is-moving')`, 1000);
    await waitFor(`(() => { const t = getComputedStyle(document.getElementById('icon-drawer-arrow')).transform; return t === 'none'; })()`, 1000);

    const s6Docked = await cdp.eval(`document.getElementById('activity-drawer').classList.contains('is-docked')`);
    assert(s6Docked, 'S6: Drawer settles to is-docked under prefers-reduced-motion within 1s');

    const s6Issues = await cdp.eval(scanFunctionExpr);
    assert(Array.isArray(s6Issues) && s6Issues.length === 0, 'S6: Scan clean under prefers-reduced-motion', JSON.stringify(s6Issues));

    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    // S7: Font smoothing check on non-mac server
    console.log('\n  --- S7: Font smoothing scoped to macOS ---');
    const hasOsMac = await cdp.eval(`document.documentElement.classList.contains('os-mac')`);
    const bodyFontSmooth = await cdp.eval(`getComputedStyle(document.body).webkitFontSmoothing`);
    if (process.platform !== 'darwin') {
      assert(!hasOsMac, "S7: Non-mac server does not add 'os-mac' class to <html>");
      assert(bodyFontSmooth !== 'antialiased', `S7: body font smoothing is not forced to 'antialiased' on non-mac (got: "${bodyFontSmooth}")`);
    } else {
      assert(hasOsMac, "S7: macOS server adds 'os-mac' class to <html>");
      assert(bodyFontSmooth === 'antialiased', `S7: body font smoothing is 'antialiased' on macOS (got: "${bodyFontSmooth}")`);
    }

    // S8: Direct prompt activity feed & Show all (AC12)
    console.log('\n  --- S8: Direct prompt activity feed & Show all (AC12) ---');
    const longPrompt = 'Direct prompt for UI smoke test. ' + 'X'.repeat(250);
    server2.directPrompts.recordPrompt('claude', {
      text: longPrompt,
      at: Date.now(),
      source: 'claude_hook'
    });

    await cdp.eval(`window.workbenchApp.activityView.toggleDrawer(true)`);
    await sleep(400);

    const hasDirectChip = await cdp.eval(`(() => {
      const chip = document.querySelector('.filter-chip[data-sev="DIRECT"]');
      return !!chip && chip.textContent.trim() === 'Direct';
    })()`);
    assert(hasDirectChip, "S8: 'Direct' filter chip exists in activity drawer");

    // Apollo: a non-direct entry, so the filter check below can fail when the filter does nothing
    await cdp.eval(`window.workbenchApp.activityView.logWorkbenchEvent({ eventId: 'S8_OTHER', eventType: 'TASK_CREATED', level: 'INFO', timestamp: Date.now(), summary: 'S8 other entry' })`);

    await cdp.eval(`(() => {
      const chip = document.querySelector('.filter-chip[data-sev="DIRECT"]');
      if (chip) chip.click();
    })()`);
    await sleep(200);

    const filterOk = await cdp.eval(`(() => {
      const visible = [...document.querySelectorAll('.activity-entry')].filter(e => e.style.display !== 'none');
      const other = [...document.querySelectorAll('.activity-entry')].find(e => (e.textContent || '').includes('S8 other entry'));
      return visible.length > 0 && visible.every(e => e.dataset.category === 'DIRECT') && !!other && other.style.display === 'none';
    })()`);
    assert(filterOk, "S8: Clicking 'Direct' chip shows only direct entries and hides the other entry");

    const hasTrack = await cdp.eval(`(() => {
      const btn = document.querySelector('.activity-entry .track-task-btn');
      return !!btn && btn.textContent.trim() === 'Track as task';
    })()`);
    assert(hasTrack, "S8 (Apollo): 'Track as task' is offered on a prompt made outside a task");

    const initialTextLength = await cdp.eval(`(() => {
      const snippet = document.querySelector('.activity-entry .prompt-text-content');
      return snippet ? snippet.textContent.length : 0;
    })()`);
    assert(initialTextLength === 200, `S8: Direct prompt text snippet initially truncated to 200 chars (got ${initialTextLength})`);

    const hasShowAll = await cdp.eval(`(() => {
      const btn = document.querySelector('.activity-entry .btn-show-all');
      return !!btn && btn.textContent.trim() === 'Show all';
    })()`);
    assert(hasShowAll, "S8: 'Show all' button is present on prompt entry");

    await cdp.eval(`(() => {
      const btn = document.querySelector('.activity-entry .btn-show-all');
      if (btn) btn.click();
    })()`);
    await sleep(100);

    const expandedTextLength = await cdp.eval(`(() => {
      const snippet = document.querySelector('.activity-entry .prompt-text-content');
      return snippet ? snippet.textContent.length : 0;
    })()`);
    assert(expandedTextLength === longPrompt.length, `S8: Clicking 'Show all' expands prompt to full text (length ${expandedTextLength})`);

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
