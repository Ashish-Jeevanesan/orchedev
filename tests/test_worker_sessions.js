// tests/test_worker_sessions.js
// BUG-041 Part A: Worker CLI session lifecycle, store, context monitoring, clean-up, and UI

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import { WorkStore, SCHEMA_VERSION } from '../server/work_store.js';
import { WorkerSessions } from '../server/worker_sessions.js';
import { readGeminiContext, CONTEXT_WINDOWS } from '../server/gemini_active_session.js';
import { WorkbenchServer } from '../server/server.js';
import { DelegationState } from '../server/intercom_service.js';
import { TranscriptMirror } from '../server/transcript_mirror.js';
import { logger } from '../server/logger.js';
import crypto from 'crypto';
import { formatHandoffPrompt, appendHandoffPrompt } from '../server/handoff_text.js';

// Real Gemini chat files: session-<YYYY-MM-DDTHH-MM>-<first 8 of the UUID>.jsonl, first line
// {"sessionId":…,"projectHash":…,"startTime":…,"lastUpdated":…,"kind":"main"} (GEMINI.md: test data must look real)
const uuid = () => crypto.randomUUID();
const chatName = (id, iso = '2026-12-09T14-36') => `session-${iso}-${id.slice(0, 8)}.jsonl`;
const chatHeader = (id) => JSON.stringify({ sessionId: id, projectHash: 'f'.repeat(64), startTime: '2026-12-09T14:36:56.739Z', lastUpdated: '2026-12-09T14:36:56.739Z', kind: 'main' }) + '\n';
/** A second UUID sharing the first 8 characters with `id` (an 8-character prefix collision). */
const samePrefixId = (id) => id.slice(0, 8) + uuid().slice(8);
const tokenRecord = (input, model) => JSON.stringify({ id: crypto.randomBytes(16).toString('hex'), timestamp: new Date().toISOString(), type: 'gemini', content: 'Done.', thoughts: [], tokens: { input, output: 38, cached: 12752, thoughts: 65, tool: 0, total: input + 38 + 65 }, model, toolCalls: [] }) + '\n';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUB_CLI = path.join(__dirname, 'helpers', 'stub_cli.mjs');

let passed = 0;
let failed = 0;

function assert(cond, desc) {
  if (cond) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (e) {}
    await delay(step);
  }
  return false;
}

async function main() {
  console.log('=== test_worker_sessions.js (BUG-041 Part A) ===');

  // ──────────────────────────────────────────────────────────────────────────
  // A5: readGeminiContext on 3 MB fake chat without locking / EBUSY
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- A5: readGeminiContext shared read on 3 MB chat ---');
  const tmpA5 = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a5_'));
  const chatFileA5 = path.join(tmpA5, 'session-2026-test.jsonl');

  try {
    // Generate ~3.2 MB file with token records
    const fd = fs.openSync(chatFileA5, 'w');
    const header = chatHeader(uuid());
    fs.writeSync(fd, header);

    const padLine = JSON.stringify({ role: 'user', text: 'x'.repeat(1000) }) + '\n';
    for (let i = 0; i < 2500; i++) {
      fs.writeSync(fd, padLine);
    }
    // Older token record (earlier in file)
    fs.writeSync(fd, tokenRecord(120000, 'gemini-2.5-flash'));
    for (let i = 0; i < 800; i++) {
      fs.writeSync(fd, padLine);
    }
    // Latest token record (within last 512 KB)
    fs.writeSync(fd, tokenRecord(254495, 'gemini-3.8-flash'));
    for (let i = 0; i < 50; i++) {
      fs.writeSync(fd, padLine);
    }
    fs.closeSync(fd);

    const stat = fs.statSync(chatFileA5);
    assert(stat.size > 3 * 1024 * 1024, `A5: Chat file size is > 3 MB (${(stat.size / 1048576).toFixed(2)} MB)`);

    // Shared read test: open for append and write while readGeminiContext reads concurrently
    const appendFd = fs.openSync(chatFileA5, 'a');
    let ctx = null;
    let readErr = null;
    try {
      fs.writeSync(appendFd, JSON.stringify({ role: 'user', text: 'concurrent append' }) + '\n');
      ctx = readGeminiContext(chatFileA5);
    } catch (e) {
      readErr = e;
    } finally {
      fs.closeSync(appendFd);
    }

    assert(!readErr, 'A5: readGeminiContext succeeded without EBUSY during active append');
    assert(ctx !== null, 'A5: readGeminiContext returned non-null context object');
    assert(ctx?.inputTokens === 254495, `A5: Read correct latest inputTokens: expected 254495, got ${ctx?.inputTokens}`);
    assert(ctx?.outputTokens === 38, `A5: Read correct outputTokens: expected 38, got ${ctx?.outputTokens}`);
    assert(ctx?.cachedTokens === 12752, `A5: Read correct cachedTokens: expected 12752, got ${ctx?.cachedTokens}`);
    assert(ctx?.model === 'gemini-3.8-flash', `A5: Read correct model: expected gemini-3.8-flash, got ${ctx?.model}`);
  } finally {
    try { fs.rmSync(tmpA5, { recursive: true, force: true }); } catch (e) {}
  }

  // A5b (Apollo): the context is read from this session's own file, not one whose name shares its 8-character prefix
  console.log('\n--- A5b: getGeminiChatPath picks the file by its first-line sessionId ---');
  const tmpA5bHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a5b_home_'));
  const tmpA5bProj = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a5b_proj_'));
  try {
    const slug = path.basename(tmpA5bProj);
    const chats = path.join(tmpA5bHome, '.gemini', 'tmp', slug, 'chats');
    fs.mkdirSync(chats, { recursive: true });
    fs.writeFileSync(path.join(tmpA5bHome, '.gemini', 'tmp', slug, '.project_root'), tmpA5bProj);
    const mine = uuid();
    const other = samePrefixId(mine);
    const otherFile = path.join(chats, chatName(other, '2026-12-08T09-00'));
    const mineFile = path.join(chats, chatName(mine, '2026-12-09T10-34'));
    fs.writeFileSync(otherFile, chatHeader(other) + tokenRecord(900000, 'gemini-3.8-flash'));
    fs.writeFileSync(mineFile, chatHeader(mine) + tokenRecord(154188, 'gemini-3.8-flash'));
    const mirror = new TranscriptMirror({ cwd: tmpA5bProj, homeDir: tmpA5bHome });
    const found = mirror.getGeminiChatPath(mine, tmpA5bProj);
    assert(found === mineFile, `A5b: chat path is the session's own file (got ${found && path.basename(found)})`);
    assert(readGeminiContext(found)?.inputTokens === 154188, 'A5b: context tokens come from the session\'s own file (154188, not 900000)');
    assert(mirror.getGeminiChatPath(uuid(), tmpA5bProj) === null, 'A5b: an unknown session has no chat path');
  } finally {
    try { fs.rmSync(tmpA5bHome, { recursive: true, force: true }); fs.rmSync(tmpA5bProj, { recursive: true, force: true }); } catch (e) {}
  }

  // ──────────────────────────────────────────────────────────────────────────
  // A7: Store Schema v2 -> v3 Migration
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- A7: Store Schema Migration from v2 ---');
  const tmpA7 = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a7_'));
  const dbFileA7 = path.join(tmpA7, 'orchedev_v2.db');

  try {
    // Manually create a schema_version = 2 database
    const rawDb = new DatabaseSync(dbFileA7);
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE tasks (
        correlation_id TEXT PRIMARY KEY, queue_seq INTEGER, from_agent TEXT, to_agent TEXT,
        state TEXT, created_at INTEGER, queued_at INTEGER, updated_at INTEGER,
        workspace_id TEXT, data TEXT NOT NULL
      );
      INSERT INTO tasks (correlation_id, state, created_at, updated_at, data)
      VALUES ('CORR_V2_TASK', 'QUEUED_FOR_CLAIM', 1000, 1000, '{"correlationId":"CORR_V2_TASK","state":"QUEUED_FOR_CLAIM"}');
    `);
    rawDb.close();

    // Open WorkStore: should perform migration to v3
    const store = new WorkStore({ dbPath: dbFileA7 });
    const versionRow = store.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    assert(versionRow?.value === String(SCHEMA_VERSION), `A7: Store schema version upgraded to the current ${SCHEMA_VERSION} (got ${versionRow?.value})`);

    // Verify worker_sessions and task_handoffs tables exist
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert(tables.includes('worker_sessions'), 'A7: Table worker_sessions exists in migrated DB');
    assert(tables.includes('task_handoffs'), 'A7: Table task_handoffs exists in migrated DB');
    const wsCols = store.db.prepare('PRAGMA table_info(worker_sessions)').all().map((c) => c.name);
    assert(wsCols.includes('cwd'), 'A7: worker_sessions has the cwd column');

    // Verify existing task loaded intact with phase: working and sessionCount: 0
    const loaded = store.loadTasks();
    const migratedTask = loaded.find(t => t.correlationId === 'CORR_V2_TASK');
    assert(migratedTask !== undefined, 'A7: Migrated task exists');
    assert(migratedTask?.phase === 'working', `A7: Task gains phase 'working' (got ${migratedTask?.phase})`);
    assert(migratedTask?.sessionCount === 0, `A7: Task gains sessionCount 0 (got ${migratedTask?.sessionCount})`);
    store.close();
  } finally {
    try { fs.rmSync(tmpA7, { recursive: true, force: true }); } catch (e) {}
  }

  // ──────────────────────────────────────────────────────────────────────────
  // A4: Store methods and task_events
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- A4: Store methods, worker_sessions rows and task_events ---');
  const tmpA4 = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a4_'));
  const dbFileA4 = path.join(tmpA4, 'test_a4.db');

  try {
    const store = new WorkStore({ dbPath: dbFileA4 });

    const openRow = store.openWorkerSession({
      terminalId: 'gemini',
      agent: 'gemini',
      cliSessionId: 'sess_12345678',
      generation: 1,
      owned: 1,
      startedAt: 1000
    });
    assert(openRow.id > 0, 'A4: openWorkerSession returns inserted id');

    store.updateWorkerSession(openRow.id, {
      taskCount: 1,
      lastTaskId: 'CORR_A4_TASK',
      model: 'gemini-3.8-flash',
      lastInputTokens: 154000,
      peakInputTokens: 154000,
      fileBytes: 500000
    });

    store.endWorkerSession(openRow.id, 'new_task', 2000);
    store.addEvent('CORR_A4_TASK', 'SESSION_RETIRED', 'worker_sessions', 'Retired for new task');

    const sessions = store.listWorkerSessions({ terminalId: 'gemini', retired: true });
    assert(sessions.length === 1, 'A4: listWorkerSessions returns 1 retired session');
    assert(sessions[0].endReason === 'new_task', `A4: endReason matches 'new_task' (got ${sessions[0].endReason})`);
    assert(sessions[0].lastTaskId === 'CORR_A4_TASK', 'A4: lastTaskId matches');
    assert(sessions[0].peakInputTokens === 154000, 'A4: peakInputTokens matches');

    // Handoffs methods
    const hId = store.addHandoff({
      taskId: 'CORR_A4_TASK',
      fromSessionId: 'sess_1',
      toSessionId: 'sess_2',
      source: 'agent',
      content: 'Plan: do part 2',
      contextTokens: 150000
    });
    assert(hId > 0, 'A4: addHandoff inserts row and returns id');
    const handoffs = store.listHandoffs('CORR_A4_TASK');
    assert(handoffs.length === 1, 'A4: listHandoffs returns 1 item');
    assert(handoffs[0].content === 'Plan: do part 2', 'A4: handoff content matches');

    // A4b (Apollo): a row left open by a crash is ended 'app_exit' when OrcheDev starts again,
    // and ending a row that served a task writes SESSION_RETIRED itself
    const stale = store.openWorkerSession({ terminalId: 'gemini-2', agent: 'gemini', cliSessionId: uuid(), generation: 1, owned: 1, startedAt: 3000 });
    store.updateWorkerSession(stale.id, { taskCount: 1, lastTaskId: 'CORR_A4_STALE' });
    const ws = new WorkerSessions({ store, terminals: { listAgentInstances: () => [] }, homeDir: tmpA4, cwd: tmpA4 });
    const staleRow = store.listWorkerSessions({ terminalId: 'gemini-2' })[0];
    assert(staleRow.endedAt !== null && staleRow.endReason === 'app_exit', `A4b: a row left open by a crash is ended 'app_exit' at start (got ${staleRow.endReason})`);
    const live = ws.onTerminalStarted('gemini-3', uuid(), false);
    ws.onTaskClaimed('gemini-3', 'CORR_A4_LIVE');
    ws.retireSession('gemini-3', 'new_task');
    assert(store.listEvents('CORR_A4_LIVE').some((e) => e.type === 'SESSION_RETIRED'), 'A4b: retiring a session that served a task writes SESSION_RETIRED for that task');
    assert(store.listWorkerSessions({ terminalId: 'gemini-3' })[0].endReason === 'new_task', 'A4b: the row ends with the given reason');
    ws.shutdown();
    store.close();
  } finally {
    try { fs.rmSync(tmpA4, { recursive: true, force: true }); } catch (e) {}
  }

  // ──────────────────────────────────────────────────────────────────────────
  // A6: Clean-up of retired sessions (real file names and IDs)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- A6: Clean-up rules and first-line sessionId verification ---');
  const tmpA6Home = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a6_home_'));
  const tmpA6Proj = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a6_proj_'));
  const tmpA6Proj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_a6_proj2_'));
  try {
    const store = new WorkStore({ dbPath: path.join(tmpA6Home, 'test_a6.db') });
    const projectChats = (proj) => {
      const slug = path.basename(proj);
      const dir = path.join(tmpA6Home, '.gemini', 'tmp', slug, 'chats');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(tmpA6Home, '.gemini', 'tmp', slug, '.project_root'), proj);
      return dir;
    };
    const chatsDir = projectChats(tmpA6Proj);
    const chatsDir2 = projectChats(tmpA6Proj2);
    const mirrorDir = path.join(tmpA6Proj, '.workbench_cli_sessions', 'gemini');
    fs.mkdirSync(mirrorDir, { recursive: true });
    const now = Date.now();
    const day = 24 * 3600 * 1000;
    const ids = {};
    const retired = (key, { owned = 1, agent = 'gemini', endedAgo = 5000, cwd = tmpA6Proj, dir = chatsDir, header = null } = {}) => {
      const id = ids[key] = uuid();
      const row = store.openWorkerSession({ terminalId: 'gemini', agent, cliSessionId: id, generation: 1, owned, startedAt: now - endedAgo - 1000, cwd });
      store.updateWorkerSession(row.id, { taskCount: 1, lastTaskId: 'CORR_A6_' + key.toUpperCase() });
      store.endWorkerSession(row.id, 'new_task', now - endedAgo);
      const f = path.join(dir, chatName(id));
      fs.writeFileSync(f, (header || chatHeader)(id));
      return f;
    };
    const f1 = retired('owned');                                    // deleted
    const f2 = retired('unowned', { owned: 0 });                    // kept: the user's session
    const f3 = retired('running');                                  // kept: a terminal runs it
    const f4 = retired('collision', { header: (id) => chatHeader(samePrefixId(id)) }); // kept: same name prefix, other session
    const f5 = retired('hibernated');                               // kept: waking resumes it
    const f6 = retired('claude', { agent: 'claude' });              // kept: never the orchestrator
    const f7 = retired('reopened');                                 // kept: an open row uses it again
    const f8 = retired('otherWs', { cwd: tmpA6Proj2, dir: chatsDir2 }); // deleted in ITS workspace
    // Mirror copies: inside and past keepRetiredSessionDays (7)
    store.setSetting('agents.keepRetiredSessionDays', 7);
    const mFresh = retired('mirrorFresh', { endedAgo: 1 * day, dir: mirrorDir });
    const mOld = retired('mirrorOld', { endedAgo: 10 * day, dir: mirrorDir });

    const mockTerminals = {
      projectCwd: tmpA6Proj,
      listAgentInstances: () => [{ id: 'gemini' }],
      getStatus: (id) => (id === 'gemini' ? { cliSessionId: ids.running } : null),
      getHibernatedSessionIds: () => [ids.hibernated]
    };
    const sessions = new WorkerSessions({ store, terminals: mockTerminals, homeDir: tmpA6Home, cwd: tmpA6Proj });
    // opened after construction (the constructor ends rows left open by a crash)
    store.openWorkerSession({ terminalId: 'gemini-2', agent: 'gemini', cliSessionId: ids.reopened, generation: 2, owned: 0, startedAt: now, cwd: tmpA6Proj });

    sessions.cleanup(now);

    assert(!fs.existsSync(f1), 'A6: retired owned CLI file with a matching first-line sessionId is deleted');
    assert(fs.existsSync(f2), 'A6: unowned CLI file survives clean-up');
    assert(fs.existsSync(f3), 'A6: running terminal CLI file survives clean-up');
    assert(fs.existsSync(f4), 'A6: file whose name shares the 8-character prefix but whose first line is another session survives');
    assert(fs.existsSync(f5), 'A6: hibernated terminal session file survives (waking resumes it)');
    assert(fs.existsSync(f6), 'A6: Claude (orchestrator) session file survives');
    assert(fs.existsSync(f7), 'A6: a session another open row uses again survives');
    assert(!fs.existsSync(f8), 'A6: a retired session from another workspace is deleted from that workspace\'s chats folder');
    assert(fs.existsSync(mFresh), 'A6: mirror copy within retention window survives clean-up');
    assert(!fs.existsSync(mOld), 'A6: mirror copy older than keepRetiredSessionDays is deleted');
    const rowOf = (key) => store.listWorkerSessions({}).find((r) => r.cliSessionId === ids[key]);
    assert(rowOf('owned').deletedAt === now, 'A6: deleted_at is set on the deleted row');
    assert(rowOf('collision').deletedAt === null, 'A6: deleted_at stays empty when nothing matched');
    assert(store.listEvents('CORR_A6_OWNED').some((e) => e.type === 'SESSION_FILE_DELETED'), 'A6: SESSION_FILE_DELETED event for the task that used the session');

    // keepRetiredSessionDays = 0 deletes the mirror copy at once (0 is a real value, not "unset")
    store.setSetting('agents.keepRetiredSessionDays', 0);
    sessions.cleanup(now);
    assert(!fs.existsSync(mFresh), 'A6: keepRetiredSessionDays = 0 deletes the mirror copy at once');

    sessions.shutdown();
    store.close();
  } finally {
    for (const d of [tmpA6Home, tmpA6Proj, tmpA6Proj2]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // A1, A2, A3: Dispatcher Session Policies (per_task, continue, every_n)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n--- A1, A2, A3: Server Integration & Session Policies ---');
  const srvHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_sess_srv_home_'));
  const srvProj = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_sess_srv_proj_'));

  let server = null;
  try {
    fs.writeFileSync(path.join(srvProj, 'package.json'), JSON.stringify({ name: 'test-session-proj' }));

    server = new WorkbenchServer({
      cwd: srvProj,
      homeDir: srvHome,
      tempDir: path.join(srvHome, 'tmp'),
      allowHeadless: true,
      port: 0,
      dispatch: { wakeRetryMs: 150, maxWakeAttempts: 10 },
      cliOverrides: { gemini: STUB_CLI, claude: STUB_CLI }
    });

    await server.start();
    const port = server.allocatedPort;
    const token = server.sessionToken;

    const getOutput = (id) => server.terminalManager.terminals.get(id)?.scrollbackBuffer || '';

    // Start claude and gemini stub terminals
    const claudeTerm = server.terminalManager.startTerminal('claude', { cwd: srvProj });
    await waitFor(() => getOutput('claude').includes('ready'), 8000);

    const term = server.terminalManager.startTerminal('gemini', { cwd: srvProj });
    await waitFor(() => getOutput('gemini').includes('ready'), 8000);

    // Initial bridge registration
    let currentBridgeSession = 'sess_bridge_alpha_1';
    await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: currentBridgeSession,
        pid: term.pid,
        cwd: srvProj
      })
    });

    // ── A1: per_task (default) ─────────────────────────────────────────────
    console.log('\n--- A1: per_task restarts before next task and changes session ID ---');
    const taskA1_1 = {
      correlationId: 'CORR_A1_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      toSessionId: null,
      instructions: 'Task A1-1',
      cwd: srvProj,
      state: DelegationState.QUEUED_FOR_CLAIM,
      queueSeq: 1,
      createdAt: Date.now(),
      sessionCount: 0,
      phase: 'working'
    };
    server.intercomService.delegations.set(taskA1_1.correlationId, taskA1_1);

    // Worker picks up Task 1
    await waitFor(() => getOutput('gemini').includes('CORR_A1_1'), 6000);
    assert(getOutput('gemini').includes('CORR_A1_1'), 'A1: Task 1 wake message received on stub screen');

    await fetch(`http://127.0.0.1:${port}/api/intercom/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: currentBridgeSession,
        correlationId: taskA1_1.correlationId
      })
    });

    // Complete Task 1
    await fetch(`http://127.0.0.1:${port}/api/intercom/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: currentBridgeSession,
        correlationId: taskA1_1.correlationId,
        summary: 'Finished Task 1',
        modifiedFiles: []
      })
    });

    const activeAfterTask1 = server.workerSessions.getActiveSession('gemini');
    assert(activeAfterTask1?.taskCount === 1, 'A1: Worker session recorded taskCount = 1 after Task 1');

    // Queue Task 2
    const taskA1_2 = {
      correlationId: 'CORR_A1_2',
      fromAgent: 'claude',
      toAgent: 'gemini',
      toSessionId: null,
      instructions: 'Task A1-2',
      cwd: srvProj,
      state: DelegationState.QUEUED_FOR_CLAIM,
      queueSeq: 2,
      createdAt: Date.now(),
      sessionCount: 0,
      phase: 'working'
    };
    server.intercomService.delegations.set(taskA1_2.correlationId, taskA1_2);

    // MUTATION 1 GUARD: While idleBlocker is active, worker must not restart mid-turn
    const realIdleBlocker = server.dispatcher.idleBlocker;
    server.dispatcher.idleBlocker = (id) => (id === 'gemini' ? 'worker is busy with a prompt' : null);
    const genBeforeBusyCheck = server.workerSessions.getActiveSession('gemini')?.generation;
    await server.dispatcher._wakeIdleWorkers();
    const genAfterBusyCheck = server.workerSessions.getActiveSession('gemini')?.generation;
    assert(genBeforeBusyCheck === genAfterBusyCheck, 'A1: Worker must not be restarted while idleBlocker is non-null');

    // Back to the real idle check (Apollo: the fake one was left in place for the rest of the suite)
    server.dispatcher.idleBlocker = realIdleBlocker;
    const initialCliSessionId = server.terminalManager.getStatus('gemini')?.cliSessionId;

    await waitFor(() => {
      const cur = server.terminalManager.getStatus('gemini')?.cliSessionId;
      return cur && cur !== initialCliSessionId;
    }, 8000);

    const restartedCliSessionId = server.terminalManager.getStatus('gemini')?.cliSessionId;
    assert(restartedCliSessionId !== initialCliSessionId, `A1: Terminal restarted with new CLI session ID (old: ${initialCliSessionId?.slice(0, 8)}, new: ${restartedCliSessionId?.slice(0, 8)})`);

    // Register bridge for the fresh session
    currentBridgeSession = 'sess_bridge_alpha_2';
    await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: currentBridgeSession,
        pid: server.terminalManager.getStatus('gemini')?.pid,
        cwd: srvProj
      })
    });

    // Task 2 should now be announced on screen
    await waitFor(() => getOutput('gemini').includes('CORR_A1_2'), 6000);
    assert(getOutput('gemini').includes('CORR_A1_2'), 'A1: Task 2 wake message typed only after fresh restart');

    await fetch(`http://127.0.0.1:${port}/api/intercom/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: currentBridgeSession,
        correlationId: taskA1_2.correlationId
      })
    });

    assert(taskA1_1.claimedBySession !== taskA1_2.claimedBySession, `A1: Each task claim session ID differs (${taskA1_1.claimedBySession} vs ${taskA1_2.claimedBySession})`);

    // A4 (behaviour, Apollo): the rows and events the real flow wrote
    const rowsA1 = server.store.listWorkerSessions({ terminalId: 'gemini' });
    const firstRow = rowsA1.find((r) => r.cliSessionId === initialCliSessionId);
    const secondRow = rowsA1.find((r) => r.cliSessionId === restartedCliSessionId);
    assert(firstRow && firstRow.endReason === 'new_task' && firstRow.lastTaskId === 'CORR_A1_1', `A4: the first session ended 'new_task' after CORR_A1_1 (got ${firstRow && firstRow.endReason}/${firstRow && firstRow.lastTaskId})`);
    assert(secondRow && secondRow.endedAt === null && secondRow.lastTaskId === 'CORR_A1_2', 'A4: the fresh session is open and served CORR_A1_2');
    assert(server.store.listEvents('CORR_A1_1').some((e) => e.type === 'SESSION_RETIRED'), 'A4: SESSION_RETIRED event for CORR_A1_1 written by the flow');
    assert(taskA1_2.sessionCount === 1 && taskA1_2.phase === 'working', `A4: the task records sessionCount 1 and phase working (got ${taskA1_2.sessionCount}/${taskA1_2.phase})`);

    const complete = (id) => fetch(`http://127.0.0.1:${port}/api/intercom/complete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ agentId: 'gemini', sessionId: currentBridgeSession, correlationId: id, summary: 'done', modifiedFiles: [] })
    });
    const claim = (id) => fetch(`http://127.0.0.1:${port}/api/intercom/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ agentId: 'gemini', sessionId: currentBridgeSession, correlationId: id })
    });
    const register = async (name) => {
      currentBridgeSession = name;
      await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
        body: JSON.stringify({ agentId: 'gemini', sessionId: name, pid: server.terminalManager.getStatus('gemini')?.pid, cwd: srvProj })
      });
    };
    let seq = 10;
    const queue = (id) => {
      const task = { correlationId: id, fromAgent: 'claude', toAgent: 'gemini', toSessionId: null, instructions: 'Task ' + id, cwd: srvProj,
        state: DelegationState.QUEUED_FOR_CLAIM, queueSeq: ++seq, createdAt: Date.now() };
      server.intercomService.delegations.set(id, task);
      return task;
    };
    await complete('CORR_A1_2');

    // ── A2: continue policy ────────────────────────────────────────────────
    console.log('\n--- A2: continue policy does not restart ---');
    server.store.setSetting('agents.sessionPolicy.gemini', 'continue');

    const sessionBeforeA2 = server.terminalManager.getStatus('gemini')?.cliSessionId;

    const taskA2 = {
      correlationId: 'CORR_A2_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      toSessionId: null,
      instructions: 'Task A2-1',
      cwd: srvProj,
      state: DelegationState.QUEUED_FOR_CLAIM,
      queueSeq: 3,
      createdAt: Date.now(),
      sessionCount: 0,
      phase: 'working'
    };
    server.intercomService.delegations.set(taskA2.correlationId, taskA2);

    await waitFor(() => getOutput('gemini').includes('CORR_A2_1'), 6000);
    const sessionAfterA2 = server.terminalManager.getStatus('gemini')?.cliSessionId;
    assert(sessionBeforeA2 === sessionAfterA2, 'A2: continue policy preserves same CLI session ID without restart');
    await claim('CORR_A2_1');
    await complete('CORR_A2_1');

    // ── A3: every_n policy ─────────────────────────────────────────────────
    console.log('\n--- A3: every_n = 2 policy restarts after second task ---');
    server.store.setSetting('agents.sessionPolicy.gemini', 'every_n');
    server.store.setSetting('agents.sessionEveryN', 2);

    // Behaviour (Apollo): the open row has served 2 tasks (CORR_A1_2, CORR_A2_1), so with N = 2 the next
    // task gets a fresh session; in that session task 1 and task 2 run without a restart, and task 3 gets one.
    const idNow = () => server.terminalManager.getStatus('gemini')?.cliSessionId;
    const runTask = async (id, expectRestart, label) => {
      await register(currentBridgeSession); // stands in for the bridge heartbeat (the stub has no MCP bridge)
      const before = idNow();
      queue(id);
      if (expectRestart) {
        // the dispatcher waits for quiet first (6 s since the last wake, 3.5 s without output)
        const changed = await waitFor(() => idNow() && idNow() !== before, 20000);
        assert(!!changed, `A3: ${label}: a fresh session before ${id}` + (changed ? '' : ` (blocker: ${server.dispatcher.idleBlocker('gemini')})`));
        await waitFor(() => getOutput('gemini').includes('ready'), 8000);
        await register('sess_bridge_' + id);
      }
      const typed = await waitFor(() => getOutput('gemini').includes(id), 8000);
      assert(!!typed, `A3: ${label}: ${id} is typed into the worker`);
      if (!expectRestart) assert(idNow() === before, `A3: ${label}: no restart before ${id}`);
      await claim(id);
      await complete(id);
    };
    await runTask('CORR_A3_0', true, 'after 2 tasks (N = 2)');
    await runTask('CORR_A3_1', false, 'first task in the new session');
    await runTask('CORR_A3_2', true, 'after the second task in the new session');

    // A8 (Apollo): a failed restart leaves the task queued and the dispatcher running
    const realRestart = server.terminalManager.restartTerminal;
    let restartAttempts = 0;
    server.dispatcher.stop?.(); // drive the pass by hand so the attempt is observed here
    server.terminalManager.restartTerminal = async () => { restartAttempts++; throw new Error('spawn failed (test)'); };
    const t8 = queue('CORR_A8_1');
    const row8 = server.workerSessions.getActiveSession('gemini');
    if (row8) row8.taskCount = 5; // force "needs a fresh session"
    await register(currentBridgeSession);
    const idle = await waitFor(() => server.dispatcher.idleBlocker('gemini') === null, 20000);
    assert(!!idle, `A8: the worker is idle before the pass (blocker: ${server.dispatcher.idleBlocker('gemini')})`);
    let threw = null;
    try { await server.dispatcher._wakeIdleWorkers(); } catch (e) { threw = e; }
    server.terminalManager.restartTerminal = realRestart;
    assert(restartAttempts === 1, `A8: the pass tried the fresh-session restart (attempts: ${restartAttempts})`);
    assert(!threw, `A8: a failed fresh-session restart does not throw out of the dispatcher (${threw && threw.message})`);
    assert(t8.state === DelegationState.QUEUED_FOR_CLAIM, `A8: the task stays queued after a failed restart (got ${t8.state})`);

    // ── Settings REST API & UI endpoints check ─────────────────────────────
    console.log('\n--- Settings API and Handoffs endpoint ---');
    const getSetRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      headers: { 'X-Session-Token': token }
    });
    const sObj = await getSetRes.json();
    assert(sObj.sessionPolicyGemini !== undefined, 'Settings API includes sessionPolicyGemini');
    assert(sObj.sessionEveryN !== undefined, 'Settings API includes sessionEveryN');

    const invalidSetRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ sessionPolicyGemini: 'invalid_policy' })
    });
    assert(invalidSetRes.status === 400, 'Settings POST rejects invalid session policy with 400');

    const handoffsRes = await fetch(`http://127.0.0.1:${port}/api/tasks/CORR_A1_1/handoffs`, {
      headers: { 'X-Session-Token': token }
    });
    const handoffsList = await handoffsRes.json();
    assert(Array.isArray(handoffsList), 'GET /api/tasks/:id/handoffs returns an array');
  } finally {
    if (server) {
      await server.shutdown();
    }
    try {
      fs.rmSync(srvHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(srvProj, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {}
  }

  // ── Part B: Handoff and Fresh Session Resumption (B1-B6) ──────────────────
  console.log('\n--- Part B: Handoff and Fresh Session Resumption (B1-B6) ---');
  const srvHomeB = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_sess_b_home_'));
  const srvProjB = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_sess_b_proj_'));
  let serverB = null;

  try {
    fs.writeFileSync(path.join(srvProjB, 'package.json'), JSON.stringify({ name: 'test-session-b' }));

    serverB = new WorkbenchServer({
      cwd: srvProjB,
      homeDir: srvHomeB,
      tempDir: path.join(srvHomeB, 'tmp'),
      allowHeadless: true,
      port: 0,
      dispatch: { wakeRetryMs: 150, maxWakeAttempts: 10 },
      cliOverrides: { gemini: STUB_CLI, claude: STUB_CLI }
    });

    await serverB.start();
    const portB = serverB.allocatedPort;
    const tokenB = serverB.sessionToken;
    const getOutputB = (id) => serverB.terminalManager.terminals.get(id)?.scrollbackBuffer || '';

    // Start terminals
    const claudeTermB = serverB.terminalManager.startTerminal('claude', { cwd: srvProjB });
    await waitFor(() => getOutputB('claude').includes('ready'), 8000);

    const geminiTermB = serverB.terminalManager.startTerminal('gemini', { cwd: srvProjB });
    await waitFor(() => getOutputB('gemini').includes('ready'), 8000);

    let bridgeSessionB = 'sess_bridge_b_1';
    await fetch(`http://127.0.0.1:${portB}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB,
        pid: geminiTermB.pid,
        cwd: srvProjB
      })
    });

    // ── B1: Threshold crossed -> next report_progress contains handoff request ──
    console.log('\n--- B1: Threshold crossed -> next report_progress contains handoff request ---');
    const taskB1 = {
      correlationId: 'CORR_B1_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Implement feature B1 with high context',
      cwd: srvProjB,
      state: DelegationState.QUEUED_FOR_CLAIM,
      queueSeq: 1,
      createdAt: Date.now(),
      sessionCount: 0,
      phase: 'working'
    };
    serverB.intercomService.delegations.set(taskB1.correlationId, taskB1);

    await waitFor(() => getOutputB('gemini').includes('CORR_B1_1'), 6000);
    assert(getOutputB('gemini').includes('CORR_B1_1'), 'B1: Task wake message received on stub screen');

    await fetch(`http://127.0.0.1:${portB}/api/intercom/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB,
        correlationId: taskB1.correlationId
      })
    });

    assert(taskB1.state === DelegationState.RUNNING, 'B1: Task is RUNNING');
    assert(taskB1.phase === 'working', `B1: Task phase is working (got ${taskB1.phase})`);

    // Cross threshold by writing real token record to chat file
    const slugB = path.basename(srvProjB);
    const chatsB = path.join(srvHomeB, '.gemini', 'tmp', slugB, 'chats');
    fs.mkdirSync(chatsB, { recursive: true });
    fs.writeFileSync(path.join(srvHomeB, '.gemini', 'tmp', slugB, '.project_root'), srvProjB);

    const b1CliSessionId = serverB.terminalManager.getStatus('gemini')?.cliSessionId;
    const b1ChatFile = path.join(chatsB, chatName(b1CliSessionId));
    fs.writeFileSync(b1ChatFile, chatHeader(b1CliSessionId) + tokenRecord(450000, 'gemini-3.8-flash'));

    serverB._mirrorTerminal('gemini');

    assert(taskB1.phase === 'handoff_requested', `B1: Task phase transitioned to handoff_requested (got ${taskB1.phase})`);
    assert(typeof taskB1.handoffRequestedAt === 'number', 'B1: task.handoffRequestedAt timestamp recorded');

    const b1Events = serverB.store.listEvents(taskB1.correlationId);
    assert(b1Events.some(e => e.type === 'HANDOFF_REQUESTED'), 'B1: HANDOFF_REQUESTED event logged in store');

    // (Apollo) A turn that ends without a tool call gets the request typed in, once
    const cleanB1 = () => getOutputB('gemini').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\s+/g, ' ');
    const b1Prompts = () => cleanB1().split('> Context is getting large. Call write_handoff for task CORR_B1_1').length - 1 // the stub echoes input as [Echo]; count the typed line only;
    serverB.terminalManager.write('gemini', '\r\ntitle working\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'working', 3000);
    serverB.terminalManager.write('gemini', '\r\ntitle ready\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'ready', 3000);
    await new Promise(r => setTimeout(r, 5500));
    serverB._checkGeminiTurnEnd('gemini');
    await waitFor(() => b1Prompts() >= 1, 8000);
    serverB._checkGeminiTurnEnd('gemini');
    await new Promise(r => setTimeout(r, 1500));
    assert(b1Prompts() === 1, `B1: the stall check types the handoff request once (typed ${b1Prompts()}x)`);
    // The stub sends no heartbeats: register again after the wait
    await fetch(`http://127.0.0.1:${portB}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({ agentId: 'gemini', sessionId: bridgeSessionB, pid: geminiTermB.pid, cwd: srvProjB })
    });

    // Next report_progress returns handoffRequested
    const progRes = await fetch(`http://127.0.0.1:${portB}/api/intercom/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB,
        correlationId: taskB1.correlationId,
        step: 'Inspecting dependencies',
        message: 'Checked package.json'
      })
    });
    const progBody = await progRes.json();
    assert(progBody.handoffRequested?.correlationId === taskB1.correlationId, 'B1: report_progress response carries handoffRequested');

    // ── B2: write_handoff validation (too short, wrong agent, valid) ──
    console.log('\n--- B2: write_handoff validation ---');
    // Too short (< 50 chars)
    const shortRes = await fetch(`http://127.0.0.1:${portB}/api/intercom/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB,
        correlationId: taskB1.correlationId,
        content: 'Too short'
      })
    });
    assert(shortRes.status === 400, `B2: short handoff rejected with 400 (got ${shortRes.status})`);

    // Wrong agent (claude trying to write handoff for task assigned to gemini)
    const wrongAgentRes = await fetch(`http://127.0.0.1:${portB}/api/intercom/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'claude',
        sessionId: 'sess_claude_fake',
        correlationId: taskB1.correlationId,
        content: 'Goal: B1 feature. Done so far: added component. Remaining: write tests. Next step: run tests.'
      })
    });
    assert(wrongAgentRes.status === 403, `B2: wrong agent rejected with 403 (got ${wrongAgentRes.status})`);

    // Valid write_handoff by assigned worker
    const validContent = 'Goal: B1 feature. Done so far: added component. Remaining: write tests. Next step: run tests.';
    const validRes = await fetch(`http://127.0.0.1:${portB}/api/intercom/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB,
        correlationId: taskB1.correlationId,
        content: validContent
      })
    });
    assert(validRes.status === 200, `B2: valid write_handoff accepted with 200 (got ${validRes.status})`);
    assert(taskB1.phase === 'handoff_written', `B2: task phase is handoff_written (got ${taskB1.phase})`);
    assert(taskB1.handoffCount === 1, `B2: task handoffCount is 1 (got ${taskB1.handoffCount})`);
    assert(taskB1.humanWaitSince !== null && taskB1.pauseReason === 'handoff', 'B2: clock paused with pauseReason handoff');

    const b2Handoffs = serverB.store.listHandoffs(taskB1.correlationId);
    assert(b2Handoffs.length === 1, `B2: handoff saved in store (count: ${b2Handoffs.length})`);
    assert(b2Handoffs[0].source === 'agent', `B2: handoff source is agent (got ${b2Handoffs[0].source})`);
    assert(b2Handoffs[0].content === validContent, 'B2: handoff content matches stored value');

    // ── B3: Handoff written + title ready -> restart with fresh ID & resume message ──
    console.log('\n--- B3: Safe point restart with fresh ID and resume message with handoff ---');
    const oldB3CliSessionId = serverB.terminalManager.getStatus('gemini')?.cliSessionId;

    // Send title ready to stub and wait for safe point
    serverB.terminalManager.write('gemini', '\r\ntitle ready\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'ready', 3000);
    await waitFor(() => serverB._geminiAtSafePoint('gemini') === true, 5000);

    // Trigger reconcile
    await serverB._reconcileGeminiApprovalModes('test handoff restart');

    assert(taskB1.phase === 'restarting', `B3: Task phase is restarting before re-register (got ${taskB1.phase})`);
    assert(serverB.intercomService.isReconnectExpected('gemini') === true, 'B3: planned reconnect is registered for gemini');

    // Wait for terminal to restart with new CLI session ID
    await waitFor(() => {
      const curId = serverB.terminalManager.getStatus('gemini')?.cliSessionId;
      return curId && curId !== oldB3CliSessionId;
    }, 12000);

    const newB3CliSessionId = serverB.terminalManager.getStatus('gemini')?.cliSessionId;
    assert(newB3CliSessionId !== oldB3CliSessionId, `B3: Fresh CLI session ID assigned (old: ${oldB3CliSessionId}, new: ${newB3CliSessionId})`);
    assert(taskB1.state === DelegationState.RUNNING, `B3: Task stays RUNNING through restart (got ${taskB1.state})`);

    // Worker re-registers with new session
    const bridgeSessionB2 = 'sess_bridge_b_2';
    const newTermPid = serverB.terminalManager.terminals.get('gemini')?.pid;
    await fetch(`http://127.0.0.1:${portB}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB2,
        pid: newTermPid,
        cwd: srvProjB
      })
    });

    assert(taskB1.phase === 'resumed', `B3: task phase is resumed (got ${taskB1.phase})`);
    assert(taskB1.sessionCount === 2, `B3: task sessionCount is 2 (got ${taskB1.sessionCount})`);

    const updatedHandoffs = serverB.store.listHandoffs(taskB1.correlationId);
    assert(updatedHandoffs[0].toSessionId === newB3CliSessionId, `B3: handoff toSessionId updated to new CLI session (got ${updatedHandoffs[0].toSessionId})`);

    const b3Events = serverB.store.listEvents(taskB1.correlationId);
    assert(b3Events.some(e => e.type === 'WORKER_RESUMED'), 'B3: WORKER_RESUMED event logged');

    // Verify stub receives resume message containing handoff and original instructions
    await waitFor(() => {
      const clean = getOutputB('gemini').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\s+/g, ' ');
      return clean.includes('Implement feature B1 with high context');
    }, 8000);
    const geminiOut = getOutputB('gemini');
    const cleanOut = geminiOut.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\s+/g, ' ');
    assert(cleanOut.includes('Continue task CORR_B1_1 in this fresh session. Handoff:'), 'B3: resume prompt received on stub');
    assert(cleanOut.includes(validContent), 'B3: resume prompt includes handoff content');
    assert(cleanOut.includes(taskB1.instructions), 'B3: resume prompt includes original instructions');

    // ── B7 (Apollo): a second crossing in the resumed session is handled again ──
    console.log('\n--- B7: second threshold crossing in the resumed session ---');
    const cleanB = () => getOutputB('gemini').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\s+/g, ' ');
    const promptText = 'Call write_handoff for task CORR_B1_1';
    const countPrompt = () => cleanB().split('> ' + formatHandoffPrompt('CORR_B1_1').slice(0, 60)).length - 1 // typed line only, not the stub's [Echo];
    const reqEventsBefore = serverB.store.listEvents(taskB1.correlationId).filter(e => e.type === 'HANDOFF_REQUESTED').length;
    const b7ChatFile = path.join(chatsB, chatName(newB3CliSessionId));
    fs.writeFileSync(b7ChatFile, chatHeader(newB3CliSessionId) + tokenRecord(470000, 'gemini-3.8-flash'));
    serverB._mirrorTerminal('gemini');
    assert(taskB1.phase === 'handoff_requested', `B7: resumed task asks for a handoff again (got ${taskB1.phase})`);
    const reqEventsAfter = serverB.store.listEvents(taskB1.correlationId).filter(e => e.type === 'HANDOFF_REQUESTED').length;
    assert(reqEventsAfter === reqEventsBefore + 1, `B7: a second HANDOFF_REQUESTED event (${reqEventsBefore} -> ${reqEventsAfter})`);

    // The stall check types the request into the worker when its turn ends without a tool call
    const typedBefore = countPrompt();
    serverB.terminalManager.write('gemini', '\r\ntitle working\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'working', 3000);
    serverB.terminalManager.write('gemini', '\r\ntitle ready\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'ready', 3000);
    await new Promise(r => setTimeout(r, 5500));
    serverB._checkGeminiTurnEnd('gemini');
    await waitFor(() => countPrompt() > typedBefore, 8000);
    assert(countPrompt() > typedBefore, `B7: the stall check types the handoff request in the resumed session (${typedBefore} -> ${countPrompt()})`);

    // Every worker reply carries the request; a parent reading the status is not told to write it
    const statusRes = await fetch(`http://127.0.0.1:${portB}/api/intercom/tasks/${taskB1.correlationId}`, {
      headers: { 'X-Session-Token': tokenB }
    });
    const statusBody = await statusRes.json();
    assert(statusBody.handoffRequested?.correlationId === taskB1.correlationId, 'B7: task status carries handoffRequested');
    assert(appendHandoffPrompt('status', statusBody, 'gemini').includes(promptText), 'B7: the worker reading its status gets the request text');
    assert(appendHandoffPrompt('status', statusBody, 'claude') === 'status', 'B7: the parent reading the status does not get the request text');
    assert(formatHandoffPrompt('X').includes('write_handoff') && appendHandoffPrompt('t', {}) === 't', 'B7: shared helper text, and no text without handoffRequested');
    const askRes = await fetch(`http://127.0.0.1:${portB}/api/intercom/advice/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({ agentId: 'gemini', sessionId: bridgeSessionB2, correlationId: taskB1.correlationId, question: 'Which file holds the B1 component?' })
    });
    const askBody = await askRes.json();
    assert(askBody.handoffRequested?.correlationId === taskB1.correlationId, `B7: ask_parent reply carries handoffRequested (status ${askRes.status})`);

    // Complete task B1 to clean up
    await fetch(`http://127.0.0.1:${portB}/api/intercom/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB2,
        correlationId: taskB1.correlationId,
        summary: 'Completed B1 after handoff',
        modifiedFiles: []
      })
    });

    // ── B4: No handoff after 10 min -> auto_generated fallback ──
    console.log('\n--- B4: No handoff after 10 min -> auto_generated fallback ---');
    const taskB4 = {
      correlationId: 'CORR_B4_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Task B4 fallback test instructions',
      cwd: srvProjB,
      state: DelegationState.QUEUED_FOR_CLAIM,
      queueSeq: 2,
      createdAt: Date.now(),
      sessionCount: 0,
      phase: 'working'
    };
    serverB.intercomService.delegations.set(taskB4.correlationId, taskB4);

    await waitFor(() => getOutputB('gemini').includes('CORR_B4_1'), 6000);
    // The stub sends no heartbeats: register again so the claim isn't refused as unreachable
    await fetch(`http://127.0.0.1:${portB}/api/intercom/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({ agentId: 'gemini', sessionId: bridgeSessionB2, pid: serverB.terminalManager.terminals.get('gemini')?.pid, cwd: srvProjB })
    });
    await fetch(`http://127.0.0.1:${portB}/api/intercom/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': tokenB },
      body: JSON.stringify({
        agentId: 'gemini',
        sessionId: bridgeSessionB2,
        correlationId: taskB4.correlationId
      })
    });

    // Cross threshold
    const b4CliSessionId = serverB.terminalManager.getStatus('gemini')?.cliSessionId;
    const b4ChatFile = path.join(chatsB, chatName(b4CliSessionId));
    fs.writeFileSync(b4ChatFile, chatHeader(b4CliSessionId) + tokenRecord(460000, 'gemini-3.8-flash'));
    serverB._mirrorTerminal('gemini');

    assert(taskB4.state === DelegationState.RUNNING, `B4: task claimed and RUNNING (got ${taskB4.state})`);
    assert(taskB4.phase === 'handoff_requested', `B4: Task in handoff_requested (got ${taskB4.phase})`);

    // Fake clock forward 10 minutes
    const realNow = serverB._now;
    let fakeNowB = Date.now();
    serverB._now = () => fakeNowB;
    fakeNowB += 10 * 60 * 1000 + 5000; // 10 minutes + 5 seconds

    // Ensure safe point
    serverB.terminalManager.write('gemini', '\r\ntitle ready\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'ready', 3000);
    await waitFor(() => serverB._geminiAtSafePoint('gemini') === true, 5000);

    // Trigger reconcile: two ticks at once (the 2 s timer and the turn check) must write one handoff
    await Promise.all([
      serverB._reconcileGeminiApprovalModes('test fallback tick'),
      serverB._reconcileGeminiApprovalModes('test fallback tick 2')
    ]);

    serverB._now = realNow; // Restore clock

    const b4Handoffs = serverB.store.listHandoffs(taskB4.correlationId);
    assert(b4Handoffs.length > 0, `B4: fallback handoff created (count: ${b4Handoffs.length})`);
    assert(b4Handoffs.length === 1, `B4: two ticks at once write one fallback handoff (count: ${b4Handoffs.length})`);
    assert(b4Handoffs[0].source === 'auto_generated', `B4: source is auto_generated (got ${b4Handoffs[0].source})`);
    assert(b4Handoffs[0].content.includes('Task B4 fallback test instructions'), 'B4: auto-generated content contains instructions');

    const b4Events = serverB.store.listEvents(taskB4.correlationId);
    assert(b4Events.some(e => e.type === 'HANDOFF_AUTO_GENERATED'), 'B4: HANDOFF_AUTO_GENERATED event logged');

    // Clean up taskB4
    taskB4.state = DelegationState.COMPLETED;
    serverB.intercomService.delegations.delete(taskB4.correlationId);

    // ── B5: Crash in the middle of a handoff -> buildWakeMessage carries handoff ──
    console.log('\n--- B5: Crash in middle of handoff -> buildWakeMessage appends handoff ---');
    const taskB5 = {
      correlationId: 'CORR_B5_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Task B5 crash recovery instructions',
      cwd: srvProjB,
      state: DelegationState.RUNNING,
      phase: 'handoff_written',
      createdAt: Date.now()
    };
    serverB.intercomService.delegations.set(taskB5.correlationId, taskB5);
    serverB.store.addHandoff({
      taskId: taskB5.correlationId,
      content: 'Important crash-time handoff summary for B5',
      source: 'agent'
    });

    // Simulate startup re-queue via _ingestTasks crash recovery logic
    serverB.intercomService.resumeInterrupted = true;
    serverB.intercomService._ingestTasks([taskB5], 'test B5');

    assert(taskB5.state === DelegationState.QUEUED_FOR_CLAIM, `B5: task re-queued for claim (got ${taskB5.state})`);
    assert(taskB5.phase === 'working', `B5: phase reset to working on re-queue (got ${taskB5.phase})`);

    const wakeMsg = serverB.dispatcher.buildWakeMessage(taskB5, 0);
    assert(wakeMsg.includes('Your previous session left this handoff:\nImportant crash-time handoff summary for B5'), 'B5: buildWakeMessage appends the latest handoff');

    // Clean up taskB5
    taskB5.state = DelegationState.COMPLETED;
    serverB.intercomService.delegations.delete(taskB5.correlationId);

    // ── B6: Failing restartTerminal logged, task stays RUNNING, retried after 30s ──
    console.log('\n--- B6: Failing restartTerminal logged, task stays RUNNING, retried after 30s ---');
    const taskB6 = {
      correlationId: 'CORR_B6_1',
      fromAgent: 'claude',
      toAgent: 'gemini',
      instructions: 'Task B6 retry test',
      cwd: srvProjB,
      state: DelegationState.RUNNING,
      phase: 'handoff_written',
      createdAt: Date.now()
    };
    serverB.intercomService.delegations.set(taskB6.correlationId, taskB6);

    const b6Logs = [];
    const origB6Error = logger.error;
    logger.error = (tag, ...r) => { b6Logs.push(tag); return origB6Error.call(logger, tag, ...r); };

    serverB._lastHandoffRestartAttempt?.delete('gemini');

    let restartAttemptsB6 = 0;
    const realRestartB = serverB.terminalManager.restartTerminal;
    serverB.terminalManager.restartTerminal = async () => {
      restartAttemptsB6++;
      throw new Error('restartTerminal simulated failure');
    };

    let fakeNowB6 = Date.now();
    const realNowB6 = serverB._now;
    serverB._now = () => fakeNowB6;

    // Ensure terminal is running and at safe point
    await waitFor(() => serverB.terminalManager.getStatus('gemini')?.status === 'RUNNING', 8000);
    serverB.terminalManager.write('gemini', '\r\ntitle ready\r\n');
    await waitFor(() => serverB.terminalManager.getActivity('gemini')?.titleState === 'ready', 3000);
    await waitFor(() => serverB._geminiAtSafePoint('gemini') === true, 5000);

    // Attempt 1: should attempt and fail
    await serverB._reconcileGeminiApprovalModes('b6 attempt 1');
    assert(restartAttemptsB6 === 1, `B6: first restart attempted (got ${restartAttemptsB6})`);
    assert(taskB6.state === DelegationState.RUNNING, `B6: task stays RUNNING after failed restart (got ${taskB6.state})`);
    assert(taskB6.phase === 'handoff_written', `B6: phase reset to handoff_written for retry (got ${taskB6.phase})`);
    assert(b6Logs.includes('SESSION:HANDOFF_RESTART_FAILED'), 'B6: SESSION:HANDOFF_RESTART_FAILED logged on restart failure');

    // Immediate tick (only 5s elapsed): should NOT retry
    fakeNowB6 += 5000;
    await serverB._reconcileGeminiApprovalModes('b6 too soon');
    assert(restartAttemptsB6 === 1, `B6: no retry before 30s (attempts: ${restartAttemptsB6})`);

    // Tick after 30s (total 35s): should retry
    fakeNowB6 += 30000;
    await serverB._reconcileGeminiApprovalModes('b6 after 30s');
    assert(restartAttemptsB6 === 2, `B6: retried after 30s (attempts: ${restartAttemptsB6})`);

    // Restore
    serverB.terminalManager.restartTerminal = realRestartB;
    serverB._now = realNowB6;
    logger.error = origB6Error;
  } finally {
    if (serverB) {
      await serverB.shutdown();
    }
    try {
      fs.rmSync(srvHomeB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(srvProjB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`  WORKER SESSIONS SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
