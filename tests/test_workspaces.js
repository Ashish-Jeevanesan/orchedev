// tests/test_workspaces.js
// Saved Workspaces Suite: data model, migrations, task tagging, REST API,
// blank start mode, terminal restoration & reconciliation, and auto-save.

import { WorkbenchServer } from '../server/server.js';
import { WorkStore, SCHEMA_VERSION } from '../server/work_store.js';
import { IntercomService } from '../server/intercom_service.js';
import { WorkspacesViewController } from '../public/js/workspaces_view.js';
import { dialogService } from '../public/js/dialog_service.js';
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = PROJECT_ROOT;

let passed = 0;
let failed = 0;
function assert(condition, desc) {
  if (condition) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 5000, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

async function request(port, token, pathName, method = 'GET', body = null) {
  const headers = { 'X-Session-Token': token };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : null
  });
  let data = null;
  const text = await res.text();
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = text;
  }
  return { status: res.status, ok: res.ok, data };
}

async function checkWorkspaceConfirmation() {
  const controller = Object.assign(Object.create(WorkspacesViewController.prototype), {
    activeWorkspaceId: 'current',
    workspaces: [{ id: 'next', name: 'Next Project' }],
    refresh: async () => {}, onToast() {}, onWorkspaceOpened() {}
  });
  const originalConfirm = dialogService.confirm;
  const originalFetch = globalThis.fetch;
  const prompts = [];
  const requests = [];
  let agreed = false;
  try {
    dialogService.confirm = async options => { prompts.push(options); return agreed; };
    globalThis.fetch = async (url, options) => {
      requests.push([url, options.method]);
      return { ok: true, json: async () => ({ workspace: controller.workspaces[0] }) };
    };
    await controller.openWorkspace('current');
    assert(!prompts.length && !requests.length, 'Active workspace selection does nothing');
    await controller.openWorkspace('next');
    assert(prompts.length === 1 && prompts[0].confirmText === 'Yes' && prompts[0].cancelText === 'No' &&
      prompts[0].message.includes('Next Project') && !requests.length, 'No cancels before any workspace request');
    agreed = true;
    await Promise.all([controller.openWorkspace('next'), controller.openWorkspace('next')]);
    assert(prompts.length === 2, 'Repeated clicks during confirmation share a single prompt');
    assert(requests.length === 1 && requests[0][0] === '/api/workspaces/next/open' &&
      requests[0][1] === 'POST', 'Yes opens the requested workspace once');
  } finally {
    globalThis.fetch = originalFetch;
    dialogService.confirm = originalConfirm;
  }
}

async function run() {
  await checkWorkspaceConfirmation();
  console.log('===============================================================');
  console.log('  Saved Workspaces & Blank Start Suite');
  console.log('===============================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_ws_test_'));

  try {
    // ──────────────────────────────────────────────────────────────────────────
    // [Part 1] Data Model & SQLite Migrations (work_store.js)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('[Part 1] WorkStore data model, migration v2, and workspace CRUD');

    const dbPath = path.join(tmpRoot, 'test_workspaces.db');
    const store = new WorkStore({ dbPath });

    assert(SCHEMA_VERSION >= 2, 'SCHEMA_VERSION is at least 2 (workspaces; 3 since BUG-041)');

    // Verify migration & table structure
    const taskCols = store.db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
    assert(taskCols.includes('workspace_id'), 'tasks table has workspace_id column');

    const wsCols = store.db.prepare('PRAGMA table_info(workspaces)').all().map(c => c.name);
    assert(wsCols.includes('id') && wsCols.includes('name') && wsCols.includes('root_dir'), 'workspaces table created with expected columns');

    // Save and retrieve workspaces
    const ws1 = store.saveWorkspace({
      id: 'ws-alpha',
      name: 'Alpha Workspace',
      rootDir: tmpRoot,
      terminals: [
        { id: 'claude', profileId: 'claude', name: 'Claude', cwd: tmpRoot, autoPickup: true },
        { id: 'gemini', profileId: 'gemini', name: 'Gemini', cwd: tmpRoot, autoPickup: true }
      ]
    });

    assert(ws1.id === 'ws-alpha', 'saveWorkspace returns saved record');
    assert(ws1.name === 'Alpha Workspace', 'saveWorkspace persists name');
    assert(ws1.terminalCount === 2, 'workspace reports terminalCount');
    assert(ws1.taskCount === 0, 'new workspace starts with 0 taskCount');

    const retrieved = store.getWorkspace('ws-alpha');
    assert(retrieved && retrieved.name === 'Alpha Workspace', 'getWorkspace retrieves by id');

    const byName = store.getWorkspaceByName('alpha workspace');
    assert(byName && byName.id === 'ws-alpha', 'getWorkspaceByName is case-insensitive');

    // Save tasks tagged with workspace
    store.saveTasks([
      { correlationId: 'TASK-1', workspaceId: 'ws-alpha', fromAgent: 'user', toAgent: 'gemini', state: 'COMPLETED', createdAt: 1000 },
      { correlationId: 'TASK-2', workspaceId: 'ws-alpha', fromAgent: 'gemini', toAgent: 'claude', state: 'COMPLETED', createdAt: 2000 },
      { correlationId: 'TASK-3', workspaceId: 'ws-other', fromAgent: 'user', toAgent: 'claude', state: 'QUEUED', createdAt: 3000 },
      { correlationId: 'TASK-4', fromAgent: 'user', toAgent: 'gemini', state: 'QUEUED', createdAt: 4000 } // untagged
    ]);

    const alphaTasks = store.listTasksForWorkspace('ws-alpha');
    assert(alphaTasks.length === 2, 'listTasksForWorkspace returns only tasks tagged with that workspace');
    assert(alphaTasks[0].correlationId === 'TASK-2', 'listTasksForWorkspace returns newest first');

    const allWorkspaces = store.listWorkspaces();
    const wsAlphaInList = allWorkspaces.find(w => w.id === 'ws-alpha');
    assert(wsAlphaInList && wsAlphaInList.taskCount === 2, 'listWorkspaces enriches workspaces with taskCount');

    // Active workspace setting
    store.setActiveWorkspace('ws-alpha');
    assert(store.getActiveWorkspaceId() === 'ws-alpha', 'setActiveWorkspace sets active id in store');
    assert(store.getActiveWorkspace()?.name === 'Alpha Workspace', 'getActiveWorkspace returns workspace object');

    // Delete workspace preserves tasks and clears active workspace if matching
    const deleted = store.deleteWorkspace('ws-alpha');
    assert(deleted === true, 'deleteWorkspace succeeds');
    assert(store.getWorkspace('ws-alpha') === null, 'deleted workspace no longer in store');
    assert(store.getActiveWorkspaceId() === null, 'deleting active workspace resets active workspace to null');

    const preservedTasks = store.loadTasks().filter(t => t.correlationId === 'TASK-1');
    assert(preservedTasks.length === 1 && preservedTasks[0].workspaceId === 'ws-alpha', 'tasks are preserved when workspace is deleted');

    store.close();

    // Exact v1 database upgrade verification (ensures no corrupt backup on existing schema v1)
    const { DatabaseSync } = await import('node:sqlite');
    const v1DbPath = path.join(tmpRoot, 'v1_exact.db');
    const v1Raw = new DatabaseSync(v1DbPath);
    v1Raw.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS tasks (
        correlation_id TEXT PRIMARY KEY, queue_seq INTEGER, from_agent TEXT, to_agent TEXT,
        state TEXT, created_at INTEGER, queued_at INTEGER, updated_at INTEGER, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks (to_agent, state, queue_seq);
      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, correlation_id TEXT, ts INTEGER NOT NULL,
        type TEXT NOT NULL, actor TEXT, summary TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_task ON task_events (correlation_id, id);
      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, terminal_id TEXT NOT NULL, correlation_id TEXT,
        kind TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON deliveries (status, terminal_id, id);
      CREATE TABLE IF NOT EXISTS terminals (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, label TEXT, created_at INTEGER, auto_pickup INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
    `);
    v1Raw.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', '1');
    v1Raw.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('created_at', String(Date.now()));
    v1Raw.prepare('INSERT INTO terminals (id, profile_id, label, created_at, auto_pickup) VALUES (?, ?, ?, ?, ?)').run('claude-2', 'claude', 'Atlas', Date.now(), 1);
    v1Raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('agentApproval', JSON.stringify('auto'));
    v1Raw.prepare(`
      INSERT INTO tasks (correlation_id, queue_seq, from_agent, to_agent, state, created_at, queued_at, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('V1-TASK-1', 1, 'user', 'claude', 'COMPLETED', 1000, 1000, 1000, JSON.stringify({ correlationId: 'V1-TASK-1', instructions: 'V1 task' }));
    v1Raw.close();

    const v1UpgradedStore = new WorkStore({ dbPath: v1DbPath });
    const corruptFiles = fs.readdirSync(tmpRoot).filter(f => f.includes('.corrupt_'));
    assert(corruptFiles.length === 0, 'No .corrupt_ backup file created when upgrading v1 database');
    assert(v1UpgradedStore.taskCount() === 1, 'Task row count intact after v1 upgrade');
    const v1TaskCols = v1UpgradedStore.db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
    assert(v1TaskCols.includes('workspace_id'), 'workspace_id column added to v1 tasks table');
    const v1Indices = v1UpgradedStore.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_workspace'").all();
    assert(v1Indices.length === 1, 'idx_tasks_workspace index created on upgraded database');
    const v1Version = v1UpgradedStore.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;
    assert(v1Version === String(SCHEMA_VERSION), `a v1 database is upgraded to the current schema_version (${SCHEMA_VERSION}, got ${v1Version})`);
    v1UpgradedStore.close();

    // Reopen second time
    const v1ReopenedStore = new WorkStore({ dbPath: v1DbPath });
    assert(v1ReopenedStore.taskCount() === 1, 'Reopening upgraded database a second time is clean and retains tasks');
    v1ReopenedStore.close();

    // ──────────────────────────────────────────────────────────────────────────
    // [Part 2] Task Tagging via IntercomService
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 2] Task tagging with active workspace in IntercomService');

    const memStore = new WorkStore({ dbPath: ':memory:' });
    const intercom = new IntercomService({
      cwd: tmpRoot,
      store: memStore,
      queueMode: true,
      activeWorkspaceId: 'ws-active-123'
    });

    const tTagged = intercom.createDelegation({
      fromAgent: 'user',
      toAgent: 'worker',
      instructions: 'Do work in workspace'
    });
    assert(tTagged.workspaceId === 'ws-active-123', 'New delegated task is stamped with activeWorkspaceId');

    // Change active workspace to null
    intercom.setActiveWorkspaceId(null);
    const tUntagged = intercom.createDelegation({
      fromAgent: 'user',
      toAgent: 'worker',
      instructions: 'Do work with no workspace'
    });
    assert(tUntagged.workspaceId === null, 'Tasks created with no active workspace remain untagged (null)');

    memStore.close();
    await intercom.shutdown();

    // ──────────────────────────────────────────────────────────────────────────
    // [Part 3] Blank Start & Terminal Connection Protection
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 3] Blank Start mode and terminal process isolation');

    const serverDbPath = path.join(tmpRoot, 'server_test.db');
    const wsFolder = path.join(tmpRoot, 'my-project');
    const tmpHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(wsFolder, { recursive: true });
    fs.mkdirSync(tmpHome, { recursive: true });

    const stubPath = path.join(ROOT, 'tests', 'helpers', 'stub_cli.mjs');
    // Profile validation runs before the test CLI overrides take effect.
    process.env.WORKBENCH_CLAUDE_BIN = process.execPath;
    process.env.WORKBENCH_GEMINI_BIN = process.execPath;
    const serverBlank = new WorkbenchServer({
      cwd: tmpRoot,
      dbPath: serverDbPath,
      blankStart: true,
      homeDir: tmpHome,
      cliOverrides: { claude: stubPath, gemini: stubPath }
    });
    const { port: portBlank, sessionToken: tokenBlank } = await serverBlank.start();

    // Verify session response has blankStart: true and activeWorkspaceId: null
    const verifyRes = await request(portBlank, tokenBlank, '/api/session/verify');
    assert(verifyRes.data.blankStart === true, 'GET /api/session/verify reports blankStart: true');
    assert(verifyRes.data.activeWorkspaceId === null, 'Blank start begins with activeWorkspaceId: null');

    // Terminal websocket connection rejected before workspace is open
    const wsUrl = `ws://127.0.0.1:${portBlank}/ws/terminal?id=claude`;
    let wsRejected = false;
    let wsErrorCode = null;

    await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, [`token.${tokenBlank}`], {
        headers: { Origin: `http://127.0.0.1:${portBlank}` }
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: tokenBlank }));
      });
      ws.on('message', (msg) => {
        try {
          const parsed = JSON.parse(msg.toString());
          if (parsed.type === 'error') {
            wsRejected = true;
            wsErrorCode = parsed.code;
            ws.close();
            resolve();
          }
        } catch (e) {}
      });
      ws.on('error', () => resolve());
      setTimeout(() => { try { ws.close(); } catch (e) {} resolve(); }, 2000);
    });

    assert(wsRejected === true && wsErrorCode === 'ERR_NO_WORKSPACE', 'Terminal websocket rejected with ERR_NO_WORKSPACE in blank start');

    // Terminal start/restart API endpoints return 409 ERR_NO_WORKSPACE
    const startRes = await request(portBlank, tokenBlank, '/api/terminals/claude/start', 'POST');
    assert(startRes.status === 409 && startRes.data.code === 'ERR_NO_WORKSPACE', 'POST /api/terminals/claude/start rejected when no workspace open');

    const newTermRes = await request(portBlank, tokenBlank, '/api/terminals', 'POST', { profileId: 'claude' });
    assert(newTermRes.status === 409 && newTermRes.data.code === 'ERR_NO_WORKSPACE', 'POST /api/terminals rejected when no workspace open');

    // Session resume endpoint rejected when blank start and no workspace
    const resumeRes = await request(portBlank, tokenBlank, '/api/sessions/resume', 'POST', { claudeSessionId: 'fake-sess-123' });
    assert(resumeRes.status === 409 && resumeRes.data.code === 'ERR_NO_WORKSPACE', 'POST /api/sessions/resume rejected with 409 ERR_NO_WORKSPACE in blank start');

    // ──────────────────────────────────────────────────────────────────────────
    // [Part 4] Saved Workspaces REST API
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 4] Workspaces REST API (CRUD, validation, snapshots)');

    // 1. Validation: Name length and characters
    const emptyNameRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', { name: '   ' });
    assert(emptyNameRes.status === 400, 'Empty workspace name rejected with 400');

    const longNameRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', { name: 'x'.repeat(65) });
    assert(longNameRes.status === 400, 'Workspace name >64 chars rejected with 400');

    const ctrlNameRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', { name: 'Bad\x00Name' });
    assert(ctrlNameRes.status === 400, 'Workspace name with control characters rejected with 400');

    // 2. Validation: Root directory
    const nullDirRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', { name: 'Test', rootDir: '/invalid\0dir' });
    assert(nullDirRes.status === 400, 'Root directory with null byte rejected with 400');

    const missingDirRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', { name: 'Test', rootDir: path.join(tmpRoot, 'does_not_exist_xyz') });
    assert(missingDirRes.status === 400, 'Non-existent root directory rejected with 400');

    // 3. Create valid workspace
    const createRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', {
      name: 'Project One',
      empty: true,
      rootDir: wsFolder
    });
    assert(createRes.status === 201, 'POST /api/workspaces creates workspace (201)');
    const wsObj = createRes.data.workspace;
    assert(wsObj && wsObj.name === 'Project One', 'Workspace created with requested name');
    assert(wsObj.rootDir === fs.realpathSync(wsFolder), 'Workspace root directory resolved to canonical realpath');
    assert(Array.isArray(wsObj.terminals) && wsObj.terminals.length === 0, 'New workspace starts without terminals');

    // 4. Duplicate name rejection
    const dupRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', {
      name: 'Project One',
      rootDir: wsFolder
    });
    assert(dupRes.status === 409 && dupRes.data.code === 'ERR_WORKSPACE_EXISTS', 'Duplicate workspace name returns 409 ERR_WORKSPACE_EXISTS');

    // 5. Overwrite duplicate name
    const overwriteRes = await request(portBlank, tokenBlank, '/api/workspaces', 'POST', {
      name: 'Project One',
      rootDir: wsFolder,
      overwrite: true
    });
    assert(overwriteRes.status === 200, 'Overwriting duplicate workspace returns 200');
    assert(overwriteRes.data.workspace.terminals.length === 0, 'Create stays empty after overwrite confirmation');

    // 6. GET /api/workspaces
    const listRes = await request(portBlank, tokenBlank, '/api/workspaces');
    assert(listRes.status === 200, 'GET /api/workspaces returns 200');
    assert(Array.isArray(listRes.data.workspaces) && listRes.data.workspaces.length === 1, 'GET /api/workspaces lists saved workspaces');

    // 7. PUT /api/workspaces/:id (rename & update)
    const updateRes = await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsObj.id)}`, 'PUT', {
      name: 'Project One Renamed'
    });
    assert(updateRes.status === 200 && updateRes.data.workspace.name === 'Project One Renamed', 'PUT /api/workspaces/:id renames workspace');

    // ──────────────────────────────────────────────────────────────────────────
    // [Part 5] Workspace Open, Reconciliation, and Close
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 5] Workspace Open, terminal restoration, warnings, and Close');

    const subDir = path.join(wsFolder, 'src');
    fs.mkdirSync(subDir, { recursive: true });
    // A folder outside the workspace root that is an authorized root: must be restored as-is, without a warning
    const otherRoot = path.join(path.dirname(wsFolder), `other_root_${Date.now()}`);
    fs.mkdirSync(otherRoot, { recursive: true });
    serverBlank.workspaceAuth.addAllowedRoot(fs.realpathSync(otherRoot));

    // Update workspace with saved terminals
    const wsWithTerminals = serverBlank.store.saveWorkspace({
      id: wsObj.id,
      name: 'Project One Renamed',
      rootDir: wsFolder,
      terminals: [
        { id: 'claude', profileId: 'claude', name: 'Claude', cwd: subDir, autoPickup: true },
        { id: 'gemini', profileId: 'gemini', name: 'Gemini', cwd: otherRoot, autoPickup: false },
        { id: 'custom-missing', profileId: 'non-existent-profile', name: 'Missing Profile Term', cwd: wsFolder }
      ]
    });

    // Open workspace
    const openRes = await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsObj.id)}/open`, 'POST');
    assert(openRes.status === 200, 'POST /api/workspaces/:id/open activates workspace (200)');
    assert(openRes.data.success === true, 'Open response reports success: true');
    assert(Array.isArray(openRes.data.warnings), 'Open response returns warnings array');
    const hasProfileWarning = openRes.data.warnings.some(w => w.includes('non-existent-profile'));
    assert(hasProfileWarning, 'Missing terminal profile reported in warnings instead of failing');
    assert(!openRes.data.warnings.some(w => /could not be resolved|outside the workspace root/.test(w)),
      'Terminal folder in another authorized root is restored without a warning');
    assert(serverBlank.terminalManager.terminals.get('gemini')?.cwd === fs.realpathSync(otherRoot),
      'Terminal folder in another authorized root is used as the terminal cwd');

    // Verify server active workspace state
    assert(serverBlank.activeWorkspaceId === wsObj.id, 'server.activeWorkspaceId updated to opened workspace');
    assert(serverBlank.currentProjectCwd === fs.realpathSync(wsFolder), 'server.currentProjectCwd set to workspace rootDir');
    assert(serverBlank.terminalManager.projectCwd === fs.realpathSync(wsFolder), 'terminalManager.projectCwd updated');

    // Verify GET /api/workspaces marks active and lastOpened
    const postOpenList = await request(portBlank, tokenBlank, '/api/workspaces');
    assert(postOpenList.data.activeId === wsObj.id, 'GET /api/workspaces reports activeId');
    assert(postOpenList.data.lastOpenedId === wsObj.id, 'GET /api/workspaces reports lastOpenedId');

    // Verify tasks tagged with this workspace via GET /api/workspaces/:id/tasks
    serverBlank.store.saveTasks([
      { correlationId: 'TASK-WS-1', workspaceId: wsObj.id, fromAgent: 'user', toAgent: 'gemini', instructions: 'Task in Project One', state: 'COMPLETED', createdAt: 5000 }
    ]);
    const wsTasksRes = await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsObj.id)}/tasks`);
    assert(wsTasksRes.status === 200, 'GET /api/workspaces/:id/tasks returns 200');
    assert(wsTasksRes.data.tasks.length === 1 && wsTasksRes.data.tasks[0].correlationId === 'TASK-WS-1', 'Returns tasks tagged for workspace');

    // Auto-save: renaming a terminal while workspace is active triggers auto-save
    serverBlank.terminalManager.renameInstance('gemini', 'Polaris');
    serverBlank._scheduleWorkspaceAutoSave();
    await sleep(600); // wait for debounce
    const reloadedWs = serverBlank.store.getWorkspace(wsObj.id);
    const savedGemini = reloadedWs.terminals.find(t => t.id === 'gemini');
    assert(savedGemini && savedGemini.name === 'Polaris', 'Active workspace terminal snapshot auto-saved on terminal rename');

    // The confirmed folder switch must replace each running CLI exactly once.
    const extra = serverBlank.terminalManager.createInstance({ profileId: 'gemini', name: 'Folder Worker' });
    serverBlank.terminalManager.startTerminal(extra.id, { cwd: subDir });
    const runningIds = ['claude', 'gemini', extra.id];
    const terminal = id => serverBlank.terminalManager.terminals.get(id);
    const pids = () => runningIds.map(id => terminal(id)?.pid);
    const oldPids = pids();
    const fresh = await request(portBlank, tokenBlank, '/api/workspaces', 'POST',
      { name: 'New Project', rootDir: otherRoot });
    assert(fresh.ok && fresh.data.workspace.terminals.length === 0,
      'Creating a workspace while CLIs are running defaults to an empty layout');
    const newProject = await request(portBlank, tokenBlank, '/api/workspaces', 'POST',
      { name: 'New Project', rootDir: otherRoot, empty: false, overwrite: true });
    assert(newProject.ok && runningIds.every(id => newProject.data.workspace.terminals.some(
      term => term.id === id && term.cwd === fs.realpathSync(otherRoot))),
      'Save As places copied terminals in the selected project');
    const overwritten = await request(portBlank, tokenBlank, '/api/workspaces', 'POST',
      { name: 'New Project', rootDir: subDir, empty: false, overwrite: true });
    assert(overwritten.ok && overwritten.data.workspace.id === newProject.data.workspace.id &&
      runningIds.every(id => overwritten.data.workspace.terminals.some(
        term => term.id === id && term.cwd === fs.realpathSync(subDir))),
      'Overwriting a workspace updates terminal directories to the replacement root');
    const selectFolder = folder => request(portBlank, tokenBlank, '/api/workspace/select', 'POST',
      { path: folder, restartTerminals: true });
    const invalid = await selectFolder(path.join(tmpRoot, 'missing-folder'));
    assert(!invalid.ok && pids().every((pid, i) => pid && pid === oldPids[i]),
      'An invalid folder leaves every running process intact');
    const defaultsOnly = await request(portBlank, tokenBlank, '/api/workspace/select', 'POST', { path: subDir });
    assert(defaultsOnly.ok && serverBlank.currentProjectCwd === fs.realpathSync(subDir) &&
      pids().every((pid, i) => pid && pid === oldPids[i]),
      'Changing the default folder without requesting a restart preserves all PIDs');
    const switched = await selectFolder(otherRoot);
    assert(switched.ok && !switched.data.warnings?.length, 'Folder switch succeeds without restart warnings');
    const newPids = pids();
    runningIds.forEach((id, i) => {
      assert(oldPids[i] && newPids[i] && newPids[i] !== oldPids[i] &&
        terminal(id).status === 'RUNNING' && terminal(id).cwd === fs.realpathSync(otherRoot),
        id + ' restarts in the selected folder');
    });
    const unchanged = await selectFolder(otherRoot);
    assert(unchanged.ok && pids().every((pid, i) => pid && pid === newPids[i]),
      'Selecting the same folder leaves all processes intact');

    // Simulate a CLI disappearing between workspace switches.
    const originalClaudeBin = process.env.WORKBENCH_CLAUDE_BIN;
    try {
      process.env.WORKBENCH_CLAUDE_BIN = path.join(tmpRoot, 'missing-claude.exe');
      const partial = await selectFolder(wsFolder);
      assert(partial.ok && partial.data.warnings?.length === 1 && partial.data.warnings[0].includes('claude'),
        'A failed restart identifies the affected terminal in the switch response');
      assert(runningIds.slice(1).every((id, i) => terminal(id)?.status === 'RUNNING' &&
        terminal(id).pid !== newPids[i + 1] && terminal(id).cwd === fs.realpathSync(wsFolder)),
        'Other terminals restart even when the first CLI is unavailable');
    } finally {
      if (originalClaudeBin === undefined) delete process.env.WORKBENCH_CLAUDE_BIN;
      else process.env.WORKBENCH_CLAUDE_BIN = originalClaudeBin;
    }
    const beforeRetry = pids();
    const retry = await request(portBlank, tokenBlank, '/api/workspace/select', 'POST',
      { path: wsFolder, restartTerminals: true, retryFailed: true });
    assert(retry.ok && !retry.data.warnings?.length && terminal('claude')?.status === 'RUNNING' &&
      terminal('claude').cwd === fs.realpathSync(wsFolder), 'Retry restores the failed CLI in the active folder');
    assert(pids().slice(1).every((pid, i) => pid === beforeRetry[i + 1]),
      'Retry preserves successful primary and extra terminal processes');

    // Close workspace
    const closeRes = await request(portBlank, tokenBlank, '/api/workspaces/close', 'POST');
    assert(closeRes.status === 200, 'POST /api/workspaces/close returns 200');
    assert(serverBlank.activeWorkspaceId === null, 'Active workspace cleared after close');

    // The fixture below replaces the CLI, but profile validation still needs an executable.
    process.env.WORKBENCH_CODEX_BIN = process.execPath;
    const empty = await request(portBlank, tokenBlank, '/api/workspaces', 'POST',
      { name: 'Codex project', rootDir: wsFolder });
    const openCodex = () => request(portBlank, tokenBlank, `/api/workspaces/${empty.data.workspace.id}/open`, 'POST');
    const tm = serverBlank.terminalManager;
    assert((await openCodex()).ok && tm.instances.size === 0, 'Opening an empty workspace adds no default terminals');
    const added = await request(portBlank, tokenBlank, '/api/terminals', 'POST', { profileId: 'codex', name: 'First Codex' });
    const codexId = added.data.id;
    assert(added.status === 201 && added.data.integration === 'codex' && tm.instances.size === 1,
      'Codex can be the first and only terminal');
    const originalConfig = tm.getTerminalConfig;
    try {
      tm.getTerminalConfig = () => ({
        file: process.execPath, args: [path.join(ROOT, 'tests', 'fixtures', 'fake_fullscreen_cli.js')], env: {}
      });
      let output = '', exitCode;
      tm.startTerminal(codexId, { cols: 120, rows: 40 }, chunk => { output += chunk; }, code => { exitCode = code; });
      assert(await waitFor(() => output.includes('SIZE ')), 'First Codex terminal starts a full-screen CLI');
      tm.resize(codexId, 169, 59);
      assert(await waitFor(() => output.includes('SIZE 169x59')), 'Codex terminal redraws after resize');
      tm.write(codexId, 'exit\r');
      assert(await waitFor(() => exitCode === 0), 'Codex terminal reports the real CLI exit code');
      await request(portBlank, tokenBlank, '/api/workspaces/close', 'POST');
      assert((await openCodex()).ok && tm.instances.size === 1 && tm.instances.has(codexId),
        'Reopening preserves only the manually added Codex terminal');
      await request(portBlank, tokenBlank, '/api/workspaces/close', 'POST');
    } finally {
      tm.getTerminalConfig = originalConfig;
    }

    // Non-existent rootDir test on open
    const invalidWs = serverBlank.store.saveWorkspace({
      id: 'ws-missing-dir',
      name: 'Workspace With Deleted Dir',
      rootDir: path.join(tmpRoot, 'deleted-dir-12345'),
      terminals: []
    });
    const failOpenRes = await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(invalidWs.id)}/open`, 'POST');
    assert(failOpenRes.status === 409, 'Opening workspace whose root directory no longer exists returns 409 without state change');
    assert(serverBlank.activeWorkspaceId === null, 'State remained unchanged after failed open');

    // Full task object shape test (Audit Finding 3)
    const richTask = {
      correlationId: 'TASK-RICH-1',
      workspaceId: wsObj.id,
      fromAgent: 'claude',
      toAgent: 'gemini',
      state: 'COMPLETED',
      plan: '1. Step one\n2. Step two',
      instructions: 'Complete audit items',
      expectedFiles: ['server/server.js', 'server/work_store.js'],
      potentialImpact: 'Modifies workspace server files',
      createdAt: 6000,
      startedAt: 6050,
      completedAt: 6500,
      result: {
        summary: 'All items completed successfully',
        report: 'Detailed report content',
        modifiedFiles: ['server/server.js']
      },
      stateHistory: [
        { from: 'QUEUED_FOR_CLAIM', to: 'CLAIMED', timestamp: 6050, actor: 'gemini' },
        { from: 'CLAIMED', to: 'COMPLETED', timestamp: 6500, actor: 'gemini' }
      ]
    };
    serverBlank.store.saveTasks([richTask]);
    const richTasksRes = await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsObj.id)}/tasks`);
    const fetchedRich = richTasksRes.data.tasks.find(t => t.correlationId === 'TASK-RICH-1');
    assert(fetchedRich && fetchedRich.plan === '1. Step one\n2. Step two', 'GET /api/workspaces/:id/tasks preserves task.plan');
    assert(Array.isArray(fetchedRich.expectedFiles) && fetchedRich.expectedFiles.length === 2, 'Preserves task.expectedFiles array');
    assert(typeof fetchedRich.result === 'object' && fetchedRich.result.summary === 'All items completed successfully', 'Preserves full task.result object');
    assert(Array.isArray(fetchedRich.stateHistory) && fetchedRich.stateHistory.length === 2, 'Preserves task.stateHistory array');
    assert(fetchedRich.potentialImpact === 'Modifies workspace server files', 'Preserves task.potentialImpact');

    // Autosave race test (Audit Finding 2): change terminal in A, switch immediately to B
    const folderA = path.join(tmpRoot, 'ws-race-a');
    const folderB = path.join(tmpRoot, 'ws-race-b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });

    const wsA = serverBlank.store.saveWorkspace({
      id: 'ws-race-a',
      name: 'Workspace Race A',
      rootDir: folderA,
      terminals: [{ id: 'claude', profileId: 'claude', name: 'Claude A', cwd: folderA, autoPickup: true }]
    });
    const wsB = serverBlank.store.saveWorkspace({
      id: 'ws-race-b',
      name: 'Workspace Race B',
      rootDir: folderB,
      terminals: [{ id: 'gemini', profileId: 'gemini', name: 'Gemini B', cwd: folderB, autoPickup: true }]
    });

    // Open A
    await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsA.id)}/open`, 'POST');
    // Rename terminal in A and schedule auto-save
    serverBlank.terminalManager.renameInstance('claude', 'Claude Modified In A');
    serverBlank._scheduleWorkspaceAutoSave();

    // Immediately switch to B (before 400ms timer expires)
    await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsB.id)}/open`, 'POST');
    await sleep(500); // allow timer to settle

    const finalA = serverBlank.store.getWorkspace(wsA.id);
    const finalB = serverBlank.store.getWorkspace(wsB.id);

    const aClaude = finalA.terminals.find(t => t.id === 'claude');
    assert(aClaude && aClaude.name === 'Claude Modified In A', 'Autosave race: Workspace A received flushed terminal change');
    const bClaude = finalB.terminals.find(t => t.id === 'claude');
    assert(!bClaude, 'Autosave race: Workspace B was not corrupted with Workspace A terminals');

    // Terminal cleanup and queued task persistence test (Audit Finding 4)
    // In Workspace B, create extra terminal and queue work for it
    const createdExtra = serverBlank.terminalManager.createInstance({ profileId: 'claude', name: 'Worker Extra' });
    const queuedTask = serverBlank.intercomService.createDelegation({
      fromAgent: 'user',
      toAgent: createdExtra.id,
      instructions: 'Work queued for extra terminal'
    });
    assert(queuedTask.state === 'QUEUED_FOR_CLAIM' || queuedTask.state === 'APPROVAL_REQUESTED', 'Task queued for extra terminal');

    // Switch away to Workspace A (which does not have createdExtra)
    await request(portBlank, tokenBlank, `/api/workspaces/${encodeURIComponent(wsA.id)}/open`, 'POST');

    // Extra terminal removed and cleaned up
    assert(!serverBlank.terminalManager.instances.has(createdExtra.id), 'Extra terminal instance removed on workspace switch');
    assert(!serverBlank.intercomService.activePeers.has(createdExtra.id), 'Extra terminal agent peer released on workspace switch');

    // Queued task is preserved in queue/store
    const persistedQueued = serverBlank.store.loadTasks().find(t => t.correlationId === queuedTask.correlationId);
    assert(persistedQueued !== undefined, 'Task queued for removed terminal is not lost');
    assert(persistedQueued.state === 'QUEUED_FOR_CLAIM' || persistedQueued.state === 'APPROVAL_REQUESTED', 'Queued task remains in valid queue state across workspace switch');

    // Cleanup server
    await serverBlank.shutdown();

    // ──────────────────────────────────────────────────────────────────────────
    // [Part 6] Non-blank start mode maintains backwards compatibility
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 6] Non-blank start backward compatibility');

    const defaultServer = new WorkbenchServer({
      cwd: tmpRoot,
      blankStart: false,
      homeDir: tmpHome,
      cliOverrides: { claude: stubPath, gemini: stubPath }
    });
    const { port: portDef, sessionToken: tokenDef } = await defaultServer.start();

    const defVerify = await request(portDef, tokenDef, '/api/session/verify');
    assert(defVerify.data.blankStart === false, 'Default server constructor preserves blankStart: false');

    await defaultServer.shutdown();

  } catch (err) {
    console.error('Unexpected test error:', err);
    failed++;
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');

  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
