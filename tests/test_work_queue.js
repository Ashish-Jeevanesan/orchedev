// D:\Ashish_P\AI-Tools\custom-OCT\tests\test_work_queue.js
// Durable FIFO work queue: SQLite store (create / resume), auto-queue policy, one task per worker,
// advice round trip, automatic worker wake-up, report back to the parent terminal, restart resume.
//
// Uses small "echo agent" terminals (a node script in a real ConPTY) so the typed wake-ups and
// reports can be observed exactly, without spending any AI model usage.

import { WorkbenchServer } from '../server/server.js';
import { IntercomService, DelegationState } from '../server/intercom_service.js';
import { WorkStore } from '../server/work_store.js';
import { WebSocket } from 'ws';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(PROJECT_ROOT, 'server', 'mcp', 'workbench_mcp_bridge.js');
const TASKS_FILE = path.join(PROJECT_ROOT, '.workbench_tasks.json');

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
async function waitFor(fn, timeoutMs = 15000, stepMs = 150) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

// Terminal program that prints every submitted line as GOT:<line>
const ECHO_AGENT = `
if (process.stdin.setRawMode) process.stdin.setRawMode(true);
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\\r')) !== -1) {
    const line = buf.slice(0, i).replace(/\\x1b\\[20[01]~/g, '');
    buf = buf.slice(i + 1);
    process.stdout.write('GOT:' + line.replace(/\\n/g, ' | ') + '\\r\\n');
  }
});
process.stdout.write('READY\\r\\n');
setInterval(() => {}, 1 << 30);
`;

class McpClient {
  constructor(args, env = {}) {
    this.args = args;
    this.env = env;
    this.msgId = 1;
    this.pending = new Map();
    this.buffer = '';
  }
  async start() {
    const env = { ...process.env, ...this.env };
    delete env.ORCHEDEV_INSTANCE_ID;
    delete env.orchedev_instance_id;
    if (this.env.ORCHEDEV_INSTANCE_ID) env.ORCHEDEV_INSTANCE_ID = this.env.ORCHEDEV_INSTANCE_ID;
    this.child = spawn(process.execPath, [BRIDGE_SCRIPT, ...this.args], { cwd: PROJECT_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.on('data', () => {});
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString();
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
        } catch (e) {}
      }
    });
    await sleep(500);
    await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'queue-test', version: '1' } });
  }
  request(method, params = {}) {
    const id = this.msgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  call(name, args = {}) {
    return this.request('tools/call', { name, arguments: args });
  }
  async stop() {
    try { this.child.stdin.end(); } catch (e) {}
    await sleep(250);
    try { this.child.kill(); } catch (e) {}
  }
}

function attachTerminal(port, token, id) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?id=${id}`, [`token.${token}`], {
      headers: { Origin: `http://127.0.0.1:${port}` }
    });
    const state = { ws, output: '' };
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'output') state.output += msg.data;
      } catch (e) {}
    });
    ws.on('open', () => resolve(state));
    ws.on('error', () => resolve(state));
  });
}

async function partOneStoreAndQueue(tmpRoot) {
  console.log('[Part 1] Work store, FIFO queue, policies, advice and resume (no terminals)');
  const dbPath = path.join(tmpRoot, 'p1', 'orchedev.db');
  const cwd = path.join(tmpRoot, 'p1', 'ws');
  fs.mkdirSync(cwd, { recursive: true });

  let store = new WorkStore({ dbPath });
  assert(store.created === true && fs.existsSync(dbPath), 'Database file created on first start');

  let policy = 'auto';
  const make = (s) => new IntercomService({
    cwd,
    store: s,
    queueMode: true,
    resumeInterrupted: true,
    approvalPolicy: () => policy
  });
  let intercom = make(store);
  intercom.registerAgent({ agentId: 'worker', sessionId: 'S1', cwd });

  const t1 = intercom.createDelegation({ fromAgent: 'parent', toAgent: 'worker', instructions: 'one', cwd, requiresApproval: true });
  const t2 = intercom.createDelegation({ fromAgent: 'parent', toAgent: 'worker', instructions: 'two', cwd, requiresApproval: true });
  const t3 = intercom.createDelegation({ fromAgent: 'parent', toAgent: 'worker', instructions: 'three', cwd, requiresApproval: true });
  assert([t1, t2, t3].every(t => t.state === DelegationState.QUEUED_FOR_CLAIM), "Agent tasks skip approval with policy 'auto'");
  assert(t1.claimTimeoutMs === 0 && t1.claimDeadline === null, 'Queued work never expires while waiting its turn');
  assert(intercom.getInbox('worker').map(t => t.correlationId).join() === [t1, t2, t3].map(t => t.correlationId).join(), 'Inbox is FIFO ordered');

  policy = 'required';
  const gated = intercom.createDelegation({ fromAgent: 'parent', toAgent: 'worker', instructions: 'gated', cwd, requiresApproval: true });
  assert(gated.state === DelegationState.APPROVAL_REQUESTED, "Policy 'required' keeps the approval gate");
  intercom.rejectDelegation({ correlationId: gated.correlationId, reason: 'test' });
  policy = 'auto';
  const userTask = intercom.createDelegation({ fromAgent: 'user', toAgent: 'worker', instructions: 'from composer', cwd, requiresApproval: true });
  assert(userTask.state === DelegationState.APPROVAL_REQUESTED, 'Tasks created by the user still show the approval sheet');
  intercom.rejectDelegation({ correlationId: userTask.correlationId, reason: 'test' });

  let err = null;
  try { intercom.claimTask({ agentId: 'worker', sessionId: 'S1', correlationId: t2.correlationId, cwd }); } catch (e) { err = e; }
  assert(err && err.code === 'ERR_NOT_NEXT_IN_QUEUE', 'Claiming out of order is rejected (FIFO)');
  intercom.claimTask({ agentId: 'worker', sessionId: 'S1', correlationId: t1.correlationId, cwd });
  err = null;
  try { intercom.claimTask({ agentId: 'worker', sessionId: 'S1', correlationId: t2.correlationId, cwd }); } catch (e) { err = e; }
  assert(err && err.code === 'ERR_WORKER_BUSY', 'A worker cannot take a second task while one is running');

  intercom.requestAdvice({ agentId: 'worker', sessionId: 'S1', correlationId: t1.correlationId, question: 'Use tabs or spaces?' });
  assert(intercom.getDelegation(t1.correlationId).adviceStatus === 'PENDING', 'Advice request recorded as pending');
  const waiting = intercom.waitForAdvice(t1.correlationId, 5000);
  intercom.answerAdvice({ correlationId: t1.correlationId, answer: 'Spaces', answeredBy: 'parent' });
  const adv = await waiting;
  assert(adv.status === 'answered' && adv.answer === 'Spaces', 'Waiting worker receives the answer');

  intercom.completeTask({ agentId: 'worker', sessionId: 'S1', correlationId: t1.correlationId, summary: 'did one' });
  intercom.claimTask({ agentId: 'worker', sessionId: 'S1', correlationId: t2.correlationId, cwd });
  assert(intercom.getDelegation(t2.correlationId).state === DelegationState.RUNNING, 'Next task claimable after the first completes');

  // Simulated crash while t2 is running
  await intercom.shutdown();
  store.close();

  store = new WorkStore({ dbPath });
  assert(store.created === false, 'Existing database is reopened on restart');
  intercom = make(store);
  const r1 = intercom.getDelegation(t1.correlationId);
  const r2 = intercom.getDelegation(t2.correlationId);
  assert(r1 && r1.state === DelegationState.COMPLETED && r1.result === 'did one', 'Completed work survives restart');
  assert(r2 && r2.state === DelegationState.QUEUED_FOR_CLAIM && r2.resumeCount === 1, 'Interrupted task resumes (re-queued)');
  assert(intercom.getInbox('worker')[0].correlationId === t2.correlationId, 'Resumed task keeps its place at the front of the queue');
  assert(r1.adviceRequests.length === 1 && r1.adviceRequests[0].answer === 'Spaces', 'Advice Q&A persisted');
  const types = store.listEvents(t1.correlationId).map(e => e.type);
  assert(types.includes('ADVICE_REQUESTED') && types.includes('ADVICE_ANSWERED') && types.includes('TASK_COMPLETED'), 'Lifecycle events stored in the database');
  const t4 = intercom.createDelegation({ fromAgent: 'parent', toAgent: 'worker', instructions: 'four', cwd, requiresApproval: true });
  assert(t4.queueSeq > t3.queueSeq, 'Queue sequence continues after restart');
  await intercom.shutdown();
  store.close();

  // A damaged database file is preserved and replaced
  const badPath = path.join(tmpRoot, 'p1', 'bad.db');
  fs.writeFileSync(badPath, 'this is not a sqlite database');
  const recovered = new WorkStore({ dbPath: badPath });
  const backups = fs.readdirSync(path.dirname(badPath)).filter(f => f.startsWith('bad.db.corrupt_'));
  assert(recovered.taskCount() === 0 && backups.length === 1, 'Corrupt database backed up and a fresh one created');
  recovered.close();
}

async function partTwoDispatcher(tmpRoot) {
  console.log('\n[Part 2] Auto pickup, advice and reports between live terminals');
  const dbPath = path.join(tmpRoot, 'p2', 'orchedev.db');
  const profileStorePath = path.join(tmpRoot, 'p2', 'profiles.json');
  const echoScript = path.join(tmpRoot, 'echo_agent.js');
  fs.writeFileSync(echoScript, ECHO_AGENT);
  const dispatch = { tickMs: 300, outputQuietMs: 900, userQuietMs: 900, injectGapMs: 1200, wakeRetryMs: 4000 };

  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  let server = new WorkbenchServer({ cwd: PROJECT_ROOT, port: 0, dbPath, profileStorePath, homeDir, dispatch });
  let { port, sessionToken } = await server.start();
  const H = () => ({ 'Content-Type': 'application/json', 'X-Session-Token': sessionToken });
  const api = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: H(), body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    return { status: res.status, data };
  };
  const clients = [];
  const sockets = [];

  try {
    await api('POST', '/api/terminal-profiles', { name: 'Echo Agent', command: process.execPath, args: [echoScript], integration: 'env' });
    const parent = (await api('POST', '/api/terminals', { profileId: 'echo-agent', label: 'Parent' })).data;
    const worker = (await api('POST', '/api/terminals', { profileId: 'echo-agent', label: 'Worker' })).data;
    assert(parent.id === 'echo-agent-1' && worker.id === 'echo-agent-2' && worker.autoPickup === true, 'Two agent terminals opened with auto-run on');

    const parentTerm = await attachTerminal(port, sessionToken, parent.id);
    const workerTerm = await attachTerminal(port, sessionToken, worker.id);
    sockets.push(parentTerm.ws, workerTerm.ws);
    await waitFor(() => parentTerm.output.includes('READY') && workerTerm.output.includes('READY'), 10000);

    const common = ['--port', String(port), '--token', sessionToken, '--cwd', PROJECT_ROOT];
    const parentMcp = new McpClient(['--agent', parent.id, ...common], { ORCHEDEV_INSTANCE_ID: server.serverInstanceId });
    const workerMcp = new McpClient(['--agent', worker.id, ...common], { ORCHEDEV_INSTANCE_ID: server.serverInstanceId });
    clients.push(parentMcp, workerMcp);
    await parentMcp.start();
    await workerMcp.start();

    const q1 = await parentMcp.call('delegate_task', { toAgent: worker.id, instructions: 'First job: count files' });
    const q2 = await parentMcp.call('delegate_task', { toAgent: worker.id, instructions: 'Second job: list folders' });
    const id1 = (q1.content[0].text.match(/CORR_[A-Za-z0-9_]+/) || [])[0];
    const id2 = (q2.content[0].text.match(/CORR_[A-Za-z0-9_]+/) || [])[0];
    assert(id1 && /queued/i.test(q1.content[0].text) && /#1/.test(q1.content[0].text), 'delegate_task returns immediately with a queue position');
    assert(id2 && /#2/.test(q2.content[0].text), 'Second task is #2 in the queue');

    const woke = await waitFor(() => workerTerm.output.includes(`GOT:[OrcheDev] New task ${id1}`), 15000);
    assert(woke, 'Idle worker is woken with the oldest task (typed into its terminal)');
    assert(!workerTerm.output.includes(id2), 'Only the head of the queue is announced');

    const claim = await workerMcp.call('claim_task', { correlationId: id1 });
    assert(/claimed successfully/.test(claim.content[0].text), 'Worker claims the task');
    await sleep(2500);
    assert(!workerTerm.output.includes(`New task ${id2}`), 'Worker is not interrupted with the next task while working');

    // Advice round trip through the parent terminal
    const ask = workerMcp.call('ask_parent', { correlationId: id1, question: 'Include hidden files?' });
    const asked = await waitFor(() => parentTerm.output.includes(`needs your advice on task ${id1}`) && parentTerm.output.includes('Include hidden files?'), 15000);
    assert(asked, 'Advice request typed into the parent terminal');
    const task1 = (await api('GET', `/api/intercom/tasks/${id1}`)).data;
    assert(task1.adviceStatus === 'PENDING', 'Task shows a pending question');
    const ans = await parentMcp.call('answer_worker', { correlationId: id1, answer: 'No, skip hidden files' });
    assert(/delivered/.test(ans.content[0].text), 'Parent answers with answer_worker');
    const askResult = await ask;
    assert(askResult.content[0].text.includes('No, skip hidden files'), "Worker's ask_parent returns the parent's answer");

    const forbidden = await api('POST', '/api/intercom/advice/answer', { correlationId: id1, answer: 'x', agentId: 'someone-else' });
    assert(forbidden.status === 403, 'Only the delegating agent (or the user) may answer');

    await workerMcp.call('report_task_completion', { correlationId: id1, summary: 'Counted 12 files', modifiedFiles: [], testResults: 'n/a' });
    const reported = await waitFor(() => parentTerm.output.includes(`Report from Worker (${worker.id}) for task ${id1}: COMPLETED`) && parentTerm.output.includes('Counted 12 files'), 15000);
    assert(reported, 'Completion report typed into the parent terminal');
    const done1 = (await api('GET', `/api/intercom/tasks/${id1}`)).data;
    assert(done1.state === 'COMPLETED' && done1.parentNotifiedAt > 0, 'Task marked COMPLETED and parent notification recorded');

    const nextWoken = await waitFor(() => workerTerm.output.includes(`GOT:[OrcheDev] New task ${id2}`), 15000);
    assert(nextWoken, 'After finishing, the worker is given the next task (FIFO)');

    const events = (await api('GET', `/api/intercom/tasks/${id1}/events`)).data;
    const evTypes = events.events.map(e => e.type);
    assert(['WORKER_WOKEN', 'ADVICE_REQUESTED', 'ADVICE_DELIVERED', 'ADVICE_ANSWERED', 'TASK_COMPLETED', 'PARENT_NOTIFIED'].every(t => evTypes.includes(t)), 'Event log records wake-up, advice, completion and notification');
    assert(events.deliveries.some(d => d.kind === 'report' && d.status === 'delivered'), 'Outbox shows the report as delivered');

    // Prompt guard: a visible confirmation prompt blocks typing
    workerTerm.ws.send(JSON.stringify({ type: 'input', data: 'Do you want to proceed? (y/n)\r' }));
    await sleep(1200);
    assert(/prompt is waiting/.test(server.dispatcher.idleBlocker(worker.id) || ''), 'No typing while a permission prompt is on screen');
    workerTerm.ws.send(JSON.stringify({ type: 'input', data: '\r'.repeat(1) }));

    // Pause auto-run, leave work + an undelivered report, then restart
    await api('POST', `/api/terminals/${parent.id}/autopickup`, { enabled: false });
    await workerMcp.call('claim_task', { correlationId: id2 });
    const q3 = await parentMcp.call('delegate_task', { toAgent: worker.id, instructions: 'Third job: after restart' });
    const id3 = (q3.content[0].text.match(/CORR_[A-Za-z0-9_]+/) || [])[0];
    const q4 = await parentMcp.call('delegate_task', { toAgent: worker.id, instructions: 'Fourth job: will fail' });
    const id4 = (q4.content[0].text.match(/CORR_[A-Za-z0-9_]+/) || [])[0];
    // id2 finishes while the parent is paused -> the report stays in the durable outbox
    await workerMcp.call('report_task_completion', { correlationId: id2, summary: 'Listed 4 folders' });
    await sleep(1500);
    const pendingBefore = (await api('GET', '/api/queue')).data.pendingDeliveries;
    assert(pendingBefore.some(d => d.correlationId === id2 && d.kind === 'report'), 'Report held in the outbox while the parent has auto-run paused');

    for (const c of clients.splice(0)) await c.stop();
    for (const s of sockets.splice(0)) { try { s.close(); } catch (e) {} }
    await server.shutdown();

    // ── Restart on the same database ──
    server = new WorkbenchServer({ cwd: PROJECT_ROOT, port: 0, dbPath, profileStorePath, homeDir, dispatch });
    ({ port, sessionToken } = await server.start());
    const terms = (await api('GET', '/api/terminals')).data;
    assert(terms[parent.id] && terms[worker.id] && terms[parent.id].autoPickup === false, 'Extra terminals and their auto-run setting are restored');
    const queue = (await api('GET', '/api/queue')).data;
    assert(queue.workers[worker.id] && queue.workers[worker.id].waiting.join() === [id3, id4].join(), 'Queued work is resumed in FIFO order');
    assert(queue.pendingDeliveries.some(d => d.correlationId === id2), 'Undelivered report survives the restart');
    const done2 = (await api('GET', `/api/intercom/tasks/${id2}`)).data;
    assert(done2.state === 'COMPLETED' && done2.result === 'Listed 4 folders', 'Finished task kept its result');

    // Bring the terminals back and let everything flow again
    const parentTerm2 = await attachTerminal(port, sessionToken, parent.id);
    const workerTerm2 = await attachTerminal(port, sessionToken, worker.id);
    sockets.push(parentTerm2.ws, workerTerm2.ws);
    const common2 = ['--port', String(port), '--token', sessionToken, '--cwd', PROJECT_ROOT];
    const parentMcp2 = new McpClient(['--agent', parent.id, ...common2]);
    const workerMcp2 = new McpClient(['--agent', worker.id, ...common2]);
    clients.push(parentMcp2, workerMcp2);
    await parentMcp2.start();
    await workerMcp2.start();
    await api('POST', `/api/terminals/${parent.id}/autopickup`, { enabled: true });

    const resumedWake = await waitFor(() => workerTerm2.output.includes(`New task ${id3}`), 15000);
    assert(resumedWake, 'After restart the worker is woken for the oldest queued task');
    const heldReport = await waitFor(() => parentTerm2.output.includes(`for task ${id2}: COMPLETED`), 15000);
    assert(heldReport, 'Held report is delivered once auto-run is back on');

    await workerMcp2.call('claim_task', { correlationId: id3 });
    await workerMcp2.call('report_task_completion', { correlationId: id3, summary: 'Third done' });
    await waitFor(() => workerTerm2.output.includes(`New task ${id4}`), 15000);
    await workerMcp2.call('claim_task', { correlationId: id4 });
    await workerMcp2.call('report_task_failure', { correlationId: id4, error: 'Folder not found' });
    const failReport = await waitFor(() => parentTerm2.output.includes(`for task ${id4}: FAILED`) && parentTerm2.output.includes('Folder not found'), 15000);
    assert(failReport, 'Failure reports reach the parent too');

    // BUG-001: a waiting delegate (wait=true) is collected through short polls, not one long request
    const inline = parentMcp2.call('delegate_task', { toAgent: worker.id, instructions: 'Fifth job: wait inline', wait: true });
    let id5 = null;
    await waitFor(() => {
      const t = [...server.intercomService.delegations.values()].find(d => d.instructions === 'Fifth job: wait inline');
      id5 = t ? t.correlationId : null;
      return !!id5;
    }, 10000);
    const t5 = server.intercomService.delegations.get(id5);
    assert(t5 && t5.deliverInline === true, 'Waiting delegate creates the task immediately and marks it for inline delivery');
    assert(/waiting inside a delegate call/.test(server.dispatcher.idleBlocker(parent.id) || ''), 'Parent polling for an inline result counts as busy');
    await waitFor(() => workerTerm2.output.includes(`New task ${id5}`), 15000);
    await workerMcp2.call('claim_task', { correlationId: id5 });
    await workerMcp2.call('report_task_completion', { correlationId: id5, summary: 'Inline result 42' });
    const inlineRes = await inline;
    assert(inlineRes.content[0].text.includes('Inline result 42'), 'Waiting delegate returns the worker result inline');
    await sleep(2500);
    const ev5 = (await api('GET', `/api/intercom/tasks/${id5}/events`)).data;
    assert(!ev5.deliveries.some(d => d.kind === 'report') && !parentTerm2.output.includes(`for task ${id5}:`), 'Inline result is not also typed into the parent terminal');
    const missing = await api('POST', '/api/intercom/delegate/wait', { correlationId: 'CORR_missing' });
    assert(missing.status === 404, 'Polling an unknown task returns 404');

    // BUG-003: a parent that is itself on a task must still get its sub-task's report
    const own = await workerMcp2.call('delegate_task', { toAgent: parent.id, instructions: 'Sixth job: parent has its own task' });
    const id6 = (own.content[0].text.match(/CORR_[A-Za-z0-9_]+/) || [])[0];
    await parentMcp2.call('claim_task', { correlationId: id6 });
    assert(server.intercomService.getActiveTask(parent.id)?.correlationId === id6, 'Parent is working on a task of its own');
    const sub = await parentMcp2.call('delegate_task', { toAgent: worker.id, instructions: 'Seventh job: sub-task for the busy parent' });
    const id7 = (sub.content[0].text.match(/CORR_[A-Za-z0-9_]+/) || [])[0];
    await workerMcp2.call('claim_task', { correlationId: id7 });
    await workerMcp2.call('report_task_completion', { correlationId: id7, summary: 'Sub-task result 7' });
    const subReported = await waitFor(() => parentTerm2.output.includes(`for task ${id7}:`) && parentTerm2.output.includes('Sub-task result 7'), 15000);
    assert(subReported, 'Sub-task report reaches a parent that is mid-task (no deadlock)');

  } catch (e) {
    console.error('Unexpected error:', e);
    failed++;
  } finally {
    for (const c of clients) await c.stop();
    for (const s of sockets) { try { s.close(); } catch (e) {} }
    await server.shutdown();
  }
}

async function run() {
  console.log('===============================================================');
  console.log('  Durable Work Queue, Auto Pickup & Parent Reports Suite');
  console.log('===============================================================\n');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_queue_'));
  const tasksBackup = fs.existsSync(TASKS_FILE) ? fs.readFileSync(TASKS_FILE) : null;
  try {
    await partOneStoreAndQueue(tmpRoot);
    await partTwoDispatcher(tmpRoot);
  } catch (e) {
    console.error('Unexpected error:', e);
    failed++;
  } finally {
    if (tasksBackup) fs.writeFileSync(TASKS_FILE, tasksBackup);
    else if (fs.existsSync(TASKS_FILE)) fs.unlinkSync(TASKS_FILE);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }
  console.log('\n===============================================================');
  console.log(`  WORK QUEUE SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================');
  process.exit(failed === 0 ? 0 : 1);
}

run();
