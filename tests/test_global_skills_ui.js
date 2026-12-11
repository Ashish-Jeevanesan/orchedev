// tests/test_global_skills_ui.js
// Headless-browser tests for the Global Skills UI (public/js/skills_view.js).
//
// The real WorkbenchServer serves the real UI from an isolated temp home. Requests to
// /api/skills* are answered by an in-test model of docs/global-skills-api.md (CDP Fetch
// interception), so these tests pin the UI to the contract without depending on the
// server implementation, and can inject 409s, conflicts and stale sessions on demand.
// After disabling interception, exercise the real upload and approval across workspaces.
//
// Covers: scope disclosure, import (SKILL.md, folder, ZIP/.skill), client-side limits,
// preview, hash approval (ack gate, 409 on a re-staged version), toggles, update,
// rollback, discard, delete, sync/conflicts + Retry sync, skills_changed refresh, explicit
// idle-only restarts, Settings entry, HTML escaping, and cross-workspace persistence.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

// ── In-test model of docs/global-skills-api.md ──────────────────────────────
const CLIS = ['claude', 'gemini', 'codex'];
class SkillsModel {
  constructor() {
    this.skills = new Map();
    this.sessions = [];
    this.conflicts = [];
    this.requests = [];
    this.forceConflict = null; // {name, cli, message} kept until reconcile is called with resolve=true
    this.resolveOnReconcile = false;
    this.now = 1_800_000_000_000;
  }
  snapshot(extra = {}) {
    return {
      skills: [...this.skills.values()],
      sessions: this.sessions,
      conflicts: this.conflicts,
      ...extra
    };
  }
  _sync(skill) {
    const out = {};
    for (const c of CLIS) {
      if (!skill.active || !skill.enabled || !skill.cli[c]) out[c] = { status: 'disabled', message: '' };
      else if (this.conflicts.some(x => x.name === skill.name && x.cli === c)) out[c] = { status: 'conflict', message: 'personal copy kept' };
      else out[c] = { status: 'synced', message: '' };
    }
    skill.sync = out;
  }
  _markStale() { for (const s of this.sessions) s.stale = true; }
  _resync() { for (const s of this.skills.values()) this._sync(s); }
  _version(files) {
    const h = crypto.createHash('sha256');
    for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) h.update(f.path).update('\0').update(f.data).update('\0');
    const md = files.find(f => /(^|\/)SKILL\.md$/i.test(f.path));
    const markdown = md ? Buffer.from(md.data, 'base64').toString('utf8') : '';
    const desc = (markdown.match(/^description:\s*(.+)$/m) || [])[1] || '';
    return {
      hash: h.digest('hex'),
      description: desc.trim(),
      markdown,
      files: files.map(f => ({ path: f.path.replace(/^[^/]+\//, (m) => (files.every(x => x.path.startsWith(m)) ? '' : m)), size: Buffer.from(f.data, 'base64').length })),
      warnings: files.some(f => /\.sh$/.test(f.path)) ? ['Contains shell scripts'] : [],
      createdAt: ++this.now,
      approvedAt: null
    };
  }
  handle(method, url, body) {
    const u = new URL(url);
    const p = u.pathname;
    this.requests.push({ method, path: p, body });
    const err = (status, error, code) => ({ status, body: { error, code } });
    const ok = (extra) => { this._resync(); return { status: 200, body: this.snapshot(extra) }; };
    if (p === '/api/skills' && method === 'GET') return ok();
    if (p === '/api/skills' && method === 'POST') {
      let files;
      if (body?.archive) {
        if (!/\.(zip|skill)$/i.test(body.archive.name || '')) return err(400, 'Archive must be .zip or .skill', 'invalid_archive');
        const name = body.archive.name.replace(/\.(zip|skill)$/i, '');
        files = [{ path: 'SKILL.md', data: Buffer.from(`---\nname: ${name}\ndescription: from archive\n---\n# ${name}\n`).toString('base64') }];
      } else if (Array.isArray(body?.files)) {
        files = body.files;
        if (files.length > 200) return err(413, 'Too many files', 'too_large');
      } else return err(400, 'files or archive required', 'invalid');
      const md = files.find(f => /(^|\/)SKILL\.md$/i.test(f.path));
      if (!md) return err(400, 'SKILL.md missing', 'missing_skill_md');
      const text = Buffer.from(md.data, 'base64').toString('utf8');
      const name = ((text.match(/^name:\s*(.+)$/m) || [])[1] || '').trim();
      if (!name) return err(400, 'SKILL.md needs a name', 'invalid_skill');
      const version = this._version(files);
      let s = this.skills.get(name);
      if (!s) {
        s = { name, enabled: false, cli: { claude: false, gemini: false, codex: false }, active: null, pending: null, previous: null, sync: {} };
        this.skills.set(name, s);
      }
      s.pending = version;
      return ok({ staged: name });
    }
    if (p === '/api/skills/reconcile' && method === 'POST') {
      if (this.resolveOnReconcile) this.conflicts = [];
      return ok();
    }
    if (p === '/api/skills/restart-idle' && method === 'POST') {
      const restarted = []; const skipped = [];
      for (const id of body?.ids || []) {
        const s = this.sessions.find(x => x.id === id);
        if (s && s.stale && s.idle) { s.stale = false; restarted.push(id); } else skipped.push(id);
      }
      return ok({ restarted, skipped });
    }
    const m = p.match(/^\/api\/skills\/([^/]+)(?:\/(approve|rollback|pending))?$/);
    if (!m) return err(404, 'Not found', 'not_found');
    const name = decodeURIComponent(m[1]);
    const s = this.skills.get(name);
    if (!s) return err(404, `Skill ${name} not found`, 'not_found');
    const sub = m[2];
    if (sub === 'approve' && method === 'POST') {
      if (!s.pending || s.pending.hash !== body?.hash) return err(409, 'Pending version changed', 'version_mismatch');
      const first = !s.active;
      if (s.active) s.previous = s.active;
      s.active = { ...s.pending, approvedAt: ++this.now };
      s.pending = null;
      if (first) { s.enabled = true; s.cli = { claude: true, gemini: true, codex: true }; }
      this._markStale();
      return ok();
    }
    if (sub === 'rollback' && method === 'POST') {
      if (!s.previous || s.previous.hash !== body?.hash) return err(409, 'Previous version changed', 'version_mismatch');
      [s.active, s.previous] = [s.previous, s.active];
      this._markStale();
      return ok();
    }
    if (sub === 'pending' && method === 'DELETE') {
      if (!s.pending) return err(404, 'Nothing staged', 'not_found');
      s.pending = null;
      if (!s.active) this.skills.delete(name);
      return ok();
    }
    if (!sub && method === 'PATCH') {
      if (typeof body?.enabled === 'boolean') s.enabled = body.enabled;
      if (body?.cli) for (const c of CLIS) if (typeof body.cli[c] === 'boolean') s.cli[c] = body.cli[c];
      this._markStale();
      return ok();
    }
    if (!sub && method === 'DELETE') {
      this.skills.delete(name);
      this.conflicts = this.conflicts.filter(c => c.name !== name);
      this._markStale();
      return ok();
    }
    return err(404, 'Not found', 'not_found');
  }
}

async function main() {
  console.log('\n===============================================================');
  console.log('  Testing Global Skills UI (CDP Headless Browser, contract model)');
  console.log('===============================================================\n');

  const browser = findBrowser();
  if (!browser) {
    if (process.env.REQUIRE_BROWSER === '1') assert(false, 'A Chrome/Edge browser is required for UI tests');
    else console.log('  [SKIP] No Chrome/Edge found (set REQUIRE_BROWSER=1 to fail)');
    return;
  }

  const { homeDir, cleanup } = makeTempHome('skills_ui_');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'skills_ui_work_'));
  const workB = fs.mkdtempSync(path.join(os.tmpdir(), 'skills_ui_workb_'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skills_ui_prof_'));
  const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'skills_ui_fx_'));
  const stubPath = path.join(ROOT, 'tests', 'helpers', 'stub_cli.mjs');
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

  // Fixtures on disk, for the real file inputs.
  const mdPath = path.join(fixtures, 'SKILL.md');
  fs.writeFileSync(mdPath, '---\nname: md-skill\ndescription: Single file skill\n---\n# Md skill\nDo things.\n');
  const zipPath = path.join(fixtures, 'zip-skill.zip');
  fs.writeFileSync(zipPath, Buffer.from('PK\u0003\u0004 fake zip bytes'));
  const dotSkillPath = path.join(fixtures, 'dot-skill.skill');
  fs.writeFileSync(dotSkillPath, Buffer.from('PK\u0003\u0004 fake skill bytes'));
  const txtPath = path.join(fixtures, 'notes.txt');
  fs.writeFileSync(txtPath, 'not a skill');

  const server = new WorkbenchServer({
    cwd: work, port: 0, homeDir, blankStart: false,
    dbPath: path.join(work, 'skills_ui.db'),
    cliOverrides: { claude: stubPath, gemini: stubPath }
  });
  const now = Date.now();
  server.store.saveWorkspace({ id: 'ws-a', name: 'Skills A', rootDir: work, createdAt: now, updatedAt: now });
  server.store.saveWorkspace({ id: 'ws-b', name: 'Skills B', rootDir: workB, createdAt: now, updatedAt: now });
  server.store.setActiveWorkspace('ws-a');
  server.activeWorkspaceId = 'ws-a';
  server.store.setSetting('onboarding.completed', true);
  server.store.setSetting('notice.privacyAcknowledged', true);
  server.store.setSetting('onboarding.lastSeenVersion', version);

  const model = new SkillsModel();
  model.sessions = [
    { id: 'claude', cli: 'claude', stale: false, idle: true },
    { id: 'gemini', cli: 'gemini', stale: false, idle: false }
  ];

  let proc = null;
  let cdp = null;
  try {
    const { port, sessionToken } = await server.start();
    const debugPort = 9600 + Math.floor(Math.random() * 150);
    proc = spawn(browser, ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=1600,1000', 'about:blank'], { stdio: 'ignore' });
    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json`, 20000);
    cdp = new Cdp(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await cdp.open();

    const errors = [];
    const badTokens = [];
    cdp.handlers.push((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push(`${(d.exception && d.exception.description) || d.text} (${d.url || ''}:${d.lineNumber})`);
      }
      if (m.method === 'Fetch.requestPaused') {
        const { requestId, request } = m.params;
        let body;
        try { body = request.postData ? JSON.parse(request.postData) : undefined; } catch { body = '<<invalid json>>'; }
        if (request.headers['X-Session-Token'] !== sessionToken) badTokens.push(`${request.method} ${request.url}`);
        const r = model.handle(request.method, request.url, body);
        cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: r.status,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify(r.body)).toString('base64')
        });
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/skills*', requestStage: 'Request' }] });

    const waitFor = async (expr, ms = 8000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) { try { if (await cdp.eval(expr)) return true; } catch {} await sleep(120); }
      return false;
    };
    const click = (sel) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
    const setChecked = (sel, val) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.checked = ${val}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const bodyText = () => cdp.eval('document.getElementById("skills-body")?.textContent || ""');
    const confirmDialog = async () => {
      assert(await waitFor('!!document.getElementById("btn-dialog-confirm")', 4000), 'Confirmation dialog appears');
      await click('#btn-dialog-confirm');
      await waitFor('!document.getElementById("btn-dialog-confirm") || getComputedStyle(document.getElementById("modal-custom-dialog")).display === "none"', 4000);
    };
    const setFiles = async (sel, files) => {
      const doc = await cdp.send('DOM.getDocument', { depth: -1 });
      const q = await cdp.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: sel });
      await cdp.send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files });
    };
    const reqCount = (method, p) => model.requests.filter(r => r.method === method && (typeof p === 'string' ? r.path === p : p.test(r.path))).length;
    const last = (method, p) => [...model.requests].reverse().find(r => r.method === method && (typeof p === 'string' ? r.path === p : p.test(r.path)));

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/#token=${sessionToken}` });
    assert(await waitFor('!!window.workbenchApp?.skillsView && document.readyState === "complete"', 15000), 'App loads with the skills view');
    await waitFor('!window.isAnyModalOpen || !window.isAnyModalOpen()', 5000);

    // ── 1. Open, scope disclosure, empty state ────────────────────────────────
    console.log('[1] Open the Skills window');
    await sleep(1000);
    assert(reqCount('GET', '/api/skills') === 0, 'Nothing is requested from /api/skills until the window opens');
    await click('#btn-open-skills');
    assert(await waitFor('getComputedStyle(document.getElementById("modal-skills")).display !== "none"'), 'Header Skills button opens the window');
    const scope = await cdp.eval('document.getElementById("skills-scope-disclosure")?.textContent || ""');
    assert(/every workspace/i.test(scope) && /outside OrcheDev/i.test(scope) && /user privileges/i.test(scope),
      'Scope disclosure names every workspace, use outside OrcheDev, and user privileges', scope);
    assert(await waitFor('/No global skills yet/.test(document.getElementById("skills-body").textContent)'), 'Empty state is shown');
    assert(badTokens.length === 0, 'Every skills request carries X-Session-Token', badTokens.join(', '));

    // ── 2. Import SKILL.md through the real file input, preview, ack-gated approval ──
    console.log('[2] Import SKILL.md, preview and approve by hash');
    await setFiles('#skills-input-md', [mdPath]);
    assert(await waitFor('!!document.querySelector(".skill-card[data-skill=\\"md-skill\\"] .skill-review")'), 'Staged skill opens its review');
    const posted = last('POST', '/api/skills');
    assert(posted?.body?.files?.length === 1 && posted.body.files[0].path === 'SKILL.md'
      && Buffer.from(posted.body.files[0].data, 'base64').toString().includes('name: md-skill'),
      'SKILL.md is sent as files:[{path:"SKILL.md", data:<base64>}]', JSON.stringify(posted?.body)?.slice(0, 200));
    const pendingHash = model.skills.get('md-skill').pending.hash;
    assert((await cdp.eval('document.querySelector("[data-role=pending-hash]")?.textContent')) === pendingHash, 'Review shows the full pending hash');
    assert(/Do things\./.test(await bodyText()), 'Review previews SKILL.md');
    assert(await cdp.eval('document.querySelector(".skill-review [data-action=approve]").disabled === true'), 'Approve is disabled until the review is acknowledged');
    await setChecked('.skill-review [data-action=ack-review]', true);
    assert(await cdp.eval('document.querySelector(".skill-review [data-action=approve]").disabled === false'), 'Acknowledging enables Approve');
    await click('.skill-review [data-action=approve]');
    assert(await waitFor('!document.querySelector(".skill-review") && !!document.querySelector(".skill-card[data-skill=\\"md-skill\\"] [data-action=toggle-enabled]")'), 'Approved skill shows its switches');
    assert(last('POST', /\/approve$/)?.body?.hash === pendingHash, 'Approve sends the reviewed hash');
    const syncBadges = await cdp.eval('[...document.querySelectorAll(".skill-card[data-skill=\\"md-skill\\"] .skill-sync")].map(b => b.dataset.cli + ":" + b.dataset.status).join(",")');
    assert(syncBadges === 'claude:synced,gemini:synced,codex:synced', 'Sync status shown per CLI', syncBadges);

    // ── 3. Stale sessions: explicit idle-only restart ─────────────────────────
    console.log('[3] Stale sessions and idle-only restarts');
    assert(await waitFor('!!document.querySelector(".skills-sessions")'), 'Stale terminals are listed after a change');
    assert(await cdp.eval('document.querySelector(".skills-sessions input[data-id=claude]")?.disabled === false'), 'An idle stale terminal can be chosen');
    assert(await cdp.eval('(() => { const rows=[...document.querySelectorAll(".skills-session-row")]; const g=rows.find(r=>/busy/.test(r.textContent)); return !!g && g.querySelector("input").disabled; })()'),
      'A busy terminal cannot be chosen and is marked as waiting');
    assert(await cdp.eval('document.querySelector("[data-action=restart-idle]").disabled === true'), 'Restart is disabled until a terminal is chosen');
    const restartsBefore = reqCount('POST', '/api/skills/restart-idle');
    assert(restartsBefore === 0, 'Nothing restarts automatically');
    await setChecked('.skills-sessions input[data-id=claude]', true);
    await click('[data-action=restart-idle]');
    await confirmDialog();
    assert(await waitFor('!document.querySelector(".skills-sessions input[data-id=claude]")'), 'Restarted terminal leaves the stale list');
    assert(JSON.stringify(last('POST', '/api/skills/restart-idle')?.body) === JSON.stringify({ ids: ['claude'] }), 'restart-idle sends only the chosen idle id');

    // ── 4. Toggles ───────────────────────────────────────────────────────────
    console.log('[4] Per-CLI and global switches');
    await setChecked('.skill-card[data-skill="md-skill"] [data-action=toggle-cli][data-cli=codex]', false);
    assert(await waitFor('document.querySelector(".skill-card[data-skill=\\"md-skill\\"] .skill-sync[data-cli=codex]")?.dataset.status === "disabled"'), 'Codex switch off shows Codex disabled');
    assert(JSON.stringify(last('PATCH', '/api/skills/md-skill')?.body) === JSON.stringify({ cli: { codex: false } }), 'PATCH sends {cli:{codex:false}} only');
    await setChecked('.skill-card[data-skill="md-skill"] [data-action=toggle-enabled]', false);
    assert(await waitFor('document.querySelector(".skill-card[data-skill=\\"md-skill\\"]")?.classList.contains("is-disabled")'), 'Turning the skill off greys it');
    assert(JSON.stringify(last('PATCH', '/api/skills/md-skill')?.body) === JSON.stringify({ enabled: false }), 'PATCH sends {enabled:false}');
    await setChecked('.skill-card[data-skill="md-skill"] [data-action=toggle-enabled]', true);
    await waitFor('!document.querySelector(".skill-card[data-skill=\\"md-skill\\"]")?.classList.contains("is-disabled")');

    // ── 5. Update via folder import, 409 on re-staged version, rollback ───────
    console.log('[5] Update, version mismatch and rollback');
    // Folder import through the controller with folder-shaped File objects (webkitRelativePath
    // can't be set on a synthetic input), including junk that must be left out.
    await cdp.eval(`(async () => {
      const mk = (rel, text) => { const f = new File([text], rel.split('/').pop()); Object.defineProperty(f, 'webkitRelativePath', { value: rel }); return f; };
      await window.workbenchApp.skillsView.importFolder([
        mk('md-skill/SKILL.md', '---\\nname: md-skill\\ndescription: Version two\\n---\\n# v2\\n'),
        mk('md-skill/scripts/run.sh', 'echo hi'),
        mk('md-skill/.DS_Store', 'junk'),
        mk('md-skill/.git/HEAD', 'ref')
      ]);
      return true;
    })()`);
    const folderPost = last('POST', '/api/skills');
    const folderPaths = (folderPost?.body?.files || []).map(f => f.path).sort().join(',');
    assert(folderPaths === 'md-skill/SKILL.md,md-skill/scripts/run.sh', 'Folder import keeps the top folder and leaves out .DS_Store and .git', folderPaths);
    assert(await waitFor('/Review update/.test(document.querySelector(".skill-card[data-skill=\\"md-skill\\"]")?.textContent || "")'), 'Update waits for review while v1 keeps running');
    assert(/Contains shell scripts/.test(await bodyText()) && /1 script file/.test(await bodyText()), 'Warnings and script count are shown');
    const v2 = model.skills.get('md-skill').pending.hash;
    // Someone re-stages behind our back; our approve of the old hash must 409.
    model.handle('POST', 'http://x/api/skills', { files: [{ path: 'SKILL.md', data: Buffer.from('---\nname: md-skill\ndescription: Version three\n---\n').toString('base64') }] });
    model.requests.pop();
    await setChecked('.skill-review [data-action=ack-review]', true);
    const shownHash = await cdp.eval('document.querySelector(".skill-review [data-action=approve]").dataset.hash');
    assert(shownHash === v2, 'Approve button is bound to the hash on screen');
    // The client's snapshot still holds v2, so the approve request goes out with v2 and must 409.
    await click('.skill-review [data-action=approve]');
    assert(await waitFor('/changed/i.test(document.querySelector(".skill-review")?.textContent || "")'), 'A 409 keeps the review open with a notice to review again');
    const v3 = model.skills.get('md-skill').pending.hash;
    assert(await waitFor(`document.querySelector("[data-role=pending-hash]")?.textContent === ${JSON.stringify(v3)}`), 'Review now shows the new hash');
    assert(model.skills.get('md-skill').active.description === 'Single file skill', 'The old active version was not replaced');
    await setChecked('.skill-review [data-action=ack-review]', true);
    await click('.skill-review [data-action=approve]');
    assert(await waitFor('!!document.querySelector(".skill-card[data-skill=\\"md-skill\\"] [data-action=rollback]")'), 'After the update, Roll back is offered');
    const sw = model.skills.get('md-skill');
    assert(sw.cli.codex === false && sw.enabled === true, 'The update kept the switches', JSON.stringify(sw.cli));
    const prevHash = sw.previous.hash;
    await click('.skill-card[data-skill="md-skill"] [data-action=rollback]');
    await confirmDialog();
    assert(await waitFor(`/Single file skill/.test(document.querySelector('.skill-card[data-skill="md-skill"]')?.textContent || '')`), 'Rollback shows the previous version');
    assert(last('POST', /\/rollback$/)?.body?.hash === prevHash, 'Rollback sends the previous hash');

    // ── 6. Archive imports and client-side checks ─────────────────────────────
    console.log('[6] ZIP / .skill import and limits');
    await setFiles('#skills-input-archive', [zipPath]);
    assert(await waitFor('!!document.querySelector(".skill-card[data-skill=\\"zip-skill\\"] .skill-review")'), '.zip import stages and opens review');
    const zipPost = last('POST', '/api/skills');
    assert(zipPost?.body?.archive?.name === 'zip-skill.zip' && Buffer.from(zipPost.body.archive.data, 'base64').toString().includes('fake zip'),
      'ZIP is sent as {archive:{name,data}}');
    await click('.skill-card[data-skill="zip-skill"] [data-action=discard]');
    await confirmDialog();
    assert(await waitFor('!document.querySelector(".skill-card[data-skill=\\"zip-skill\\"]")'), 'Discarding a never-approved skill removes it');
    assert(!!last('DELETE', '/api/skills/zip-skill/pending'), 'Discard calls DELETE /pending');
    await setFiles('#skills-input-archive', [dotSkillPath]);
    assert(await waitFor('!!document.querySelector(".skill-card[data-skill=\\"dot-skill\\"]")'), '.skill import stages');
    const postsBefore = reqCount('POST', '/api/skills');
    await cdp.eval(`(async () => { await window.workbenchApp.skillsView.importArchive(new File(['x'], 'notes.txt')); return true; })()`);
    await cdp.eval(`(async () => {
      const files = Array.from({ length: 201 }, (_, i) => { const f = new File(['x'], 'f' + i); Object.defineProperty(f, 'webkitRelativePath', { value: 's/' + (i ? 'f' + i : 'SKILL.md') }); return f; });
      await window.workbenchApp.skillsView.importFolder(files); return true; })()`);
    await cdp.eval(`(async () => { const f = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'SKILL.md'); await window.workbenchApp.skillsView.importSkillMd(f); return true; })()`);
    await cdp.eval(`(async () => { const f = new File(['x'], 'a.txt'); Object.defineProperty(f, 'webkitRelativePath', { value: 's/a.txt' }); await window.workbenchApp.skillsView.importFolder([f]); return true; })()`);
    assert(reqCount('POST', '/api/skills') === postsBefore, 'Wrong type, >200 files, >5 MiB and folders without SKILL.md are refused before upload');

    // ── 7. Conflicts, Retry sync, skills_changed ──────────────────────────────
    console.log('[7] Conflicts, retry sync and live refresh');
    model.conflicts = [{ name: 'md-skill', cli: 'claude', message: 'A personal skill named md-skill exists' }];
    const getsBefore = reqCount('GET', '/api/skills');
    server.broadcastEvent('skills_changed', {});
    assert(await waitFor('!!document.querySelector(".skills-conflicts")'), 'skills_changed refreshes the window and shows the conflict');
    assert(reqCount('GET', '/api/skills') > getsBefore, 'skills_changed triggers a GET');
    assert(await waitFor('document.querySelector(".skill-card[data-skill=\\"md-skill\\"] .skill-sync[data-cli=claude]")?.dataset.status === "conflict"'), 'The CLI badge shows the conflict');
    assert(await cdp.eval('!!document.querySelector("#btn-open-skills .skills-attention")'), 'Header Skills button shows an attention badge');
    model.resolveOnReconcile = true;
    await click('#btn-skills-reconcile');
    assert(await waitFor('!document.querySelector(".skills-conflicts")'), 'Retry sync clears a resolved conflict');
    assert(JSON.stringify(last('POST', '/api/skills/reconcile')?.body) === '{}', 'Retry sync posts {} to /reconcile');

    // ── 8. Escaping of server-provided text ───────────────────────────────────
    console.log('[8] Untrusted skill text is escaped');
    model.handle('POST', 'http://x/api/skills', { files: [{ path: 'SKILL.md', data: Buffer.from('---\nname: <img src=x onerror="window.__pwned=1">\ndescription: <b>bold</b>\n---\n<script>window.__pwned=2</script>').toString('base64') }] });
    server.broadcastEvent('skills_changed', {});
    await waitFor('/onerror/.test(document.getElementById("skills-body").textContent)');
    await cdp.eval(`(() => { const v = window.workbenchApp.skillsView; v.reviewing = [...v.state.skills].find(s => s.name.startsWith('<img')).name; v._render(); return true; })()`);
    await sleep(300);
    assert(await cdp.eval('!document.querySelector("#skills-body img, #skills-body b, #skills-body script") && !window.__pwned'), 'Names, descriptions and markdown render as text');

    // ── 9. Cross-workspace: skills are global ─────────────────────────────────
    console.log('[9] Switching workspace keeps the same global skills');
    const names = async () => cdp.eval('[...document.querySelectorAll(".skill-card")].map(c => c.dataset.skill).sort().join("|")');
    const beforeSwitch = await names();
    const sw2 = await fetch(`http://127.0.0.1:${port}/api/workspaces/ws-b/open`, { method: 'POST', headers: { 'X-Session-Token': sessionToken } });
    assert(sw2.ok, 'Workspace B opens', `HTTP ${sw2.status}`);
    assert(await waitFor('window.workbenchApp.activeWorkspaceId === "ws-b"', 8000), 'UI switched to workspace B');
    await cdp.eval('window.workbenchApp.skillsView.refresh()');
    assert((await names()) === beforeSwitch && beforeSwitch.includes('md-skill'), 'Workspace B shows the same skills', `${beforeSwitch} vs ${await names()}`);
    assert(model.requests.every(r => !/workspace/i.test(r.path) && !(r.body && JSON.stringify(r.body).includes('ws-'))), 'Skills requests never carry a workspace id');

    // ── 10. Delete ────────────────────────────────────────────────────────────
    console.log('[10] Delete');
    await click('.skill-card[data-skill="md-skill"] [data-action=delete]');
    assert(/every workspace/i.test(await cdp.eval('document.querySelector("#modal-custom-dialog")?.textContent || ""')), 'Delete confirmation says it affects every workspace');
    await confirmDialog();
    assert(await waitFor('!document.querySelector(".skill-card[data-skill=\\"md-skill\\"]")'), 'Deleted skill leaves the list');
    assert(!!last('DELETE', '/api/skills/md-skill'), 'Delete calls DELETE /api/skills/:name');

    // ── 11. Error surface, Settings entry, and an older server ───────────────
    console.log('[11] Errors, Settings entry and missing backend');
    await cdp.eval('window.workbenchApp.skillsView.setCli("nope", "claude", true)');
    assert(await waitFor('[...document.querySelectorAll(".toast")].some(t => /not found/i.test(t.textContent))', 4000), 'Server errors are shown as a toast');
    await click('#btn-close-skills');
    await waitFor('getComputedStyle(document.getElementById("modal-skills")).display === "none"');
    cdp.eval('window.workbenchApp.openSettings()');
    assert(await waitFor('!!document.querySelector("#modal-custom-dialog [data-name=globalSkills]")'), 'Settings has a Global skills entry');
    await cdp.eval('(() => { const s = document.querySelector("#modal-custom-dialog [data-name=globalSkills]"); s.value = "open"; s.dispatchEvent(new Event("change")); return true; })()');
    await click('#btn-dialog-confirm');
    assert(await waitFor('getComputedStyle(document.getElementById("modal-skills")).display !== "none"', 6000), 'Choosing it and saving opens Global Skills');
    await cdp.send('Fetch.disable');
    await cdp.eval('window.workbenchApp.skillsView.refresh()');
    const realGet = await fetch(`http://127.0.0.1:${port}/api/skills`, { headers: { 'X-Session-Token': sessionToken } });
    if (realGet.status === 404) {
      // Acceptance runs set REQUIRE_SKILLS_BACKEND=1: a missing backend is then a failure, not a skip.
      assert(process.env.REQUIRE_SKILLS_BACKEND !== '1', 'Real /api/skills backend is present (REQUIRE_SKILLS_BACKEND=1)', 'GET /api/skills returned 404');
      assert(await waitFor('/does not support global skills/.test(document.getElementById("skills-body").textContent)'), 'Without a skills backend the window says so instead of failing');
    } else {
      assert(realGet.ok, 'Real skills endpoint responds', String(realGet.status));
      const snapshot = async () => {
        const result = await fetch(`http://127.0.0.1:${port}/api/skills`, { headers: { 'X-Session-Token': sessionToken } });
        if (!result.ok) throw new Error('Skills snapshot failed ' + result.status);
        return (await result.json()).skills.find(skill => skill.name === 'md-skill');
      };
      assert(await waitFor('document.querySelector("#skills-body").textContent.includes("No global skills yet")'), 'Real store starts empty');
      await setFiles('#skills-input-md', [mdPath]);
      assert(await waitFor('!!document.querySelector("[data-role=pending-hash]")'), 'Real server stages the upload');
      const staged = await snapshot();
      const hash = await cdp.eval('document.querySelector("[data-role=pending-hash]")?.textContent');
      assert(!!hash && staged?.pending?.hash === hash && !staged.active, 'Review matches the inactive server version');
      await setChecked('.skill-review [data-action=ack-review]', true);
      await click('.skill-review [data-action=approve]');
      assert(await waitFor('!!document.querySelector(".skill-card [data-action=toggle-enabled]")'), 'Real approval enables controls');
      const approved = await snapshot();
      assert(approved?.active?.hash === hash && ['claude','gemini','codex'].every(cli => approved.sync[cli]?.status === 'synced'),
        'All three CLI adapters report sync for the reviewed version', JSON.stringify(approved?.sync));
      const back = await fetch(`http://127.0.0.1:${port}/api/workspaces/ws-a/open`, { method: 'POST', headers: { 'X-Session-Token': sessionToken } });
      assert(back.ok && await waitFor('window.workbenchApp.activeWorkspaceId === "ws-a"'), 'Return to workspace A');
      await cdp.eval('window.workbenchApp.skillsView.refresh()');
      assert((await snapshot())?.active?.hash === hash && (await names()) === 'md-skill', 'Real approved skill persists across workspaces');
      await click('.skill-card[data-skill="md-skill"] [data-action=delete]');
      await confirmDialog();
      assert(await waitFor('!document.querySelector(".skill-card")') && !await snapshot(), 'Real deletion clears server and UI');
    }

    assert(errors.length === 0, 'No uncaught exceptions during the run', errors.join('\n'));
  } finally {
    if (cdp) cdp.close();
    if (proc) { try { proc.kill(); } catch (e) {} }
    await sleep(500);
    try { await server.shutdown(); } catch (e) {}
    for (const d of [work, workB, profile, fixtures]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
    cleanup();
  }

  console.log('\n===============================================================');
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error in tests/test_global_skills_ui.js:', err);
  process.exit(1);
});
