// tests/test_update_settings.js
// BUG-027 / BUG-028: data-dir registry gate, the switchable update check (and its mirror file
// for the Rust shell), the first-run notice flag, and POST /api/integrations/remove.
// Runs the real WorkbenchServer over HTTP. Never touches the real temp folder or home.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { shouldRecordDataDir, buildDataDirRegArgs, recordDataDir } from '../server/data_dir_registry.js';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { passed++; console.log(`  [PASS] ${desc}`); }
  else { failed++; console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`); }
};

async function startServer({ workDir, homeDir, tempDir, dbPath }) {
  const server = new WorkbenchServer({ cwd: workDir, port: 0, homeDir, tempDir, dbPath, blankStart: true });
  const { port, sessionToken } = await server.start();
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: body ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
  return { server, port, sessionToken, api };
}

async function runTests() {
  console.log('\n=== BUG-027/028: update settings, data dir, integrations ===\n');

  // ── Part 1: registry gate (no registry is touched: spawn is stubbed) ──
  console.log('[Part 1] data_dir_registry');
  assert(shouldRecordDataDir({ isDesktop: false, manifestExists: true, platform: 'win32' }) === false, 'dev checkout (not desktop): no registry write');
  assert(shouldRecordDataDir({ isDesktop: true, manifestExists: false, platform: 'win32' }) === false, 'no .manifest.json (not a staged install): no registry write');
  assert(shouldRecordDataDir({ isDesktop: true, manifestExists: true, platform: 'darwin' }) === false, 'not Windows: no registry write');
  assert(shouldRecordDataDir({ isDesktop: true, manifestExists: true, platform: 'win32' }) === true, 'installed Windows desktop app: registry write');
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  assert(shouldRecordDataDir({ appDir: repoRoot, isDesktop: true, platform: 'win32' }) === false,
    'this repo (no .manifest.json) is never recorded, even with ORCHEDEV_DESKTOP=1');
  const args = buildDataDirRegArgs('C:\\Users\\Te"st\\Orche Dev');
  assert(args.join('|') === 'add|HKCU\\Software\\OrcheDev|/v|DataDir|/t|REG_SZ|/d|C:\\Users\\Te"st\\Orche Dev|/f',
    'reg arguments are an array; quotes and spaces in the path are passed as-is', args.join('|'));
  const calls = [];
  const fakeSpawn = (cmd, a, opts) => { calls.push({ cmd, a, opts }); return { on() {}, unref() {} }; };
  assert(recordDataDir({ dataDir: 'C:\\x', spawnFn: fakeSpawn, isDesktop: false, manifestExists: true, platform: 'win32' }) === false && calls.length === 0,
    'recordDataDir does not spawn in a dev checkout');
  assert(recordDataDir({ dataDir: 'C:\\x', spawnFn: fakeSpawn, isDesktop: true, manifestExists: true, platform: 'win32' }) === true
    && calls.length === 1 && calls[0].cmd === 'reg' && calls[0].opts.windowsHide === true,
    'recordDataDir spawns reg (hidden window) in the installed app');
  let threw = false;
  try { recordDataDir({ dataDir: 'C:\\x', spawnFn: () => { throw new Error('ENOENT'); }, isDesktop: true, manifestExists: true, platform: 'win32' }); }
  catch { threw = true; }
  assert(!threw, 'a failing reg spawn never throws into start-up');

  // ── Part 2/3: server ──
  const { homeDir, cleanup } = makeTempHome('upd_set_');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upd_work_'));
  const workDir = path.join(root, 'data_dir');
  const tempDir = path.join(root, 'tmp');
  fs.mkdirSync(workDir); fs.mkdirSync(tempDir);
  const dbPath = path.join(workDir, 'data', 'orchedev.db');
  fs.mkdirSync(path.dirname(dbPath));
  const stateFile = path.join(workDir, 'state', 'update_settings.json');
  const prevDesktop = process.env.ORCHEDEV_DESKTOP;

  try {
    console.log('\n[Part 2] dev mode writes no mirror file');
    delete process.env.ORCHEDEV_DESKTOP;
    {
      const s = await startServer({ workDir, homeDir, tempDir, dbPath });
      await s.api('POST', '/api/settings', { autoCheckUpdates: false });
      assert(!fs.existsSync(stateFile), 'without ORCHEDEV_DESKTOP=1 no state/update_settings.json is written (repo root stays clean)');
      await s.api('POST', '/api/settings', { autoCheckUpdates: true });
      await s.server.shutdown();
    }

    console.log('\n[Part 3] desktop: setting, mirror file, first-run flag, restart');
    process.env.ORCHEDEV_DESKTOP = '1';
    let s = await startServer({ workDir, homeDir, tempDir, dbPath });
    assert(fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).autoCheck === true,
      'at start the mirror file exists with autoCheck: true (default)');
    let r = await s.api('GET', '/api/settings');
    assert(r.data.autoCheckUpdates === true, 'GET /api/settings: autoCheckUpdates defaults to true');
    assert(r.data.privacyNoticeAcknowledged === false, 'GET /api/settings: first-run notice not yet acknowledged');

    r = await s.api('POST', '/api/settings', { autoCheckUpdates: false });
    assert(r.data.autoCheckUpdates === false, 'POST autoCheckUpdates:false is returned');
    assert(JSON.parse(fs.readFileSync(stateFile, 'utf8')).autoCheck === false, 'mirror file now says autoCheck: false');

    r = await s.api('POST', '/api/settings', { privacyNoticeAcknowledged: true });
    assert(r.data.privacyNoticeAcknowledged === true, 'POST privacyNoticeAcknowledged:true is returned');
    await s.server.shutdown();

    fs.writeFileSync(stateFile, JSON.stringify({ autoCheck: true })); // stale mirror: the store wins at start
    s = await startServer({ workDir, homeDir, tempDir, dbPath });
    r = await s.api('GET', '/api/settings');
    assert(r.data.privacyNoticeAcknowledged === true, 'after a restart (new port, same data dir) the notice stays acknowledged');
    assert(r.data.autoCheckUpdates === false, 'after a restart auto-check stays off');
    assert(JSON.parse(fs.readFileSync(stateFile, 'utf8')).autoCheck === false, 'at start the mirror file is rewritten from the store');

    // ── Part 4: /api/integrations/remove ──
    console.log('\n[Part 4] /api/integrations/remove (scratch home and temp only)');
    const extDir = path.join(homeDir, '.gemini', 'extensions', 'orchedev-workbench');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'gemini-extension.json'), '{"name":"orchedev-workbench"}');
    const own = path.join(tempDir, `orchedev_claude_mcp_config_${s.port}.json`);
    const dead = path.join(tempDir, 'orchedev_claude_mcp_config_1.json');
    fs.writeFileSync(own, '{}'); fs.writeFileSync(dead, '{}');

    const noToken = await fetch(`http://127.0.0.1:${s.port}/api/integrations/remove`, { method: 'POST' });
    assert(noToken.status === 401 || noToken.status === 403, `without the session token the endpoint is refused (${noToken.status})`);
    assert(fs.existsSync(path.join(extDir, 'gemini-extension.json')), '...and removes nothing');

    s.server.terminalManager.getAllStatuses = () => ({ gemini: { integration: 'gemini', status: 'RUNNING' } });
    r = await s.api('POST', '/api/integrations/remove');
    assert(r.status === 409, `with a Gemini terminal running the endpoint answers 409 (${r.status})`);
    assert(fs.existsSync(path.join(extDir, 'gemini-extension.json')), '...and the extension is kept');
    delete s.server.terminalManager.getAllStatuses;

    r = await s.api('POST', '/api/integrations/remove');
    assert(r.status === 200 && r.data.ok === true, 'with no Gemini running the endpoint succeeds');
    assert(!fs.existsSync(extDir), 'the extension folder is removed');
    assert(fs.existsSync(own), "this server's own temp file is kept");
    assert(!fs.existsSync(dead), 'a temp file of a server that is gone is removed');
    await s.server.shutdown();
  } finally {
    if (prevDesktop === undefined) delete process.env.ORCHEDEV_DESKTOP; else process.env.ORCHEDEV_DESKTOP = prevDesktop;
    try { cleanup(); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n  Tests completed: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

runTests().catch((err) => { console.error('Fatal test error:', err); process.exit(1); });
