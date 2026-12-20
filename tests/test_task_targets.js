import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TaskViewController } from '../public/js/task_view.js';
import { TerminalViewController } from '../public/js/terminal_view.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { makeTempHome } from './helpers/temp_home.js';

test('legacy named agents survive switching to empty workspaces and back', async t => {
  const { homeDir, cleanup } = makeTempHome('target_registry_');
  const manager = new TerminalManager({ cwd: homeDir, homeDir });
  t.after(async () => {
    try { await manager.shutdownAll(); } finally { cleanup(); }
  });
  manager.renameInstance('claude', 'Architect');
  manager.renameInstance('gemini', 'Reviewer');
  const saved = Object.keys(manager.getAllStatuses());
  for (let i = 0; i < 2; i++) {
    manager.syncWorkspacePrimaries(new Set());
    assert.deepEqual(manager.getAllStatuses(), {});
    assert.ok(!manager.resolveAgent('Architect'));
  }
  manager.syncWorkspacePrimaries(new Set(saved));
  assert.equal(manager.resolveAgent('Architect').id, 'claude');
  assert.equal(manager.resolveAgent('Reviewer').id, 'gemini');
});

test('New Task only dispatches to a selected terminal instance', async t => {
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.window = new EventTarget();
  globalThis.document = { createElement: () => ({}) };
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    requests.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  };
  const select = Object.assign(new EventTarget(), {
    options: [],
    appendChild(opt) { this.options.push(opt); }
  });
  Object.defineProperty(select, 'innerHTML', { set() { this.options = []; } });
  const view = Object.assign(Object.create(TaskViewController.prototype), {
    activeWorkspaceId: 'project', agentSelector: select, dispatchBtn: new EventTarget(),
    promptInput: Object.assign(new EventTarget(), { value: 'Review', style: {}, classList: { remove() {} } }),
    createTerminal: async () => null, onToast() {}, _savePromptHistory() {}
  });
  view._bindEvents();
  const choose = async value => {
    select.value = value;
    select.dispatchEvent(new Event('change'));
    await Promise.resolve();
  };
  view.setAgentTargets([]);
  assert.ok(view.dispatchBtn.disabled);
  assert.ok(select.options.some(opt => opt.value === 'add:codex'));
  const shellOnly = TerminalViewController.prototype.getAgentTargets.call({
    statuses: { cmd: { id: 'cmd', integration: 'none' } }, peerStatuses: {}
  });
  assert.deepEqual(shellOnly, []);
  view.setAgentTargets(shellOnly);
  assert.ok(view.dispatchBtn.disabled);
  assert.ok(select.options.some(opt => opt.value === 'add:codex'));
  const other = { id: 'gemini', integration: 'gemini', label: 'Other' };
  view.setAgentTargets([other]);
  await choose('add:codex');
  view.setAgentTargets([{ ...other, mcpStatus: 'ONLINE' }]);
  assert.equal(select.value, '');
  await view.submitTask();
  assert.equal(requests.length, 0);
  assert.equal(view.promptInput.value, 'Review');

  const codex = { id: 'codex-4', integration: 'codex', label: 'Developer' };
  view.createTerminal = async profile => {
    assert.equal(profile, 'codex');
    view.setAgentTargets([other, codex]);
    return codex;
  };
  await choose('add:codex');
  assert.equal(select.value, codex.id);
  assert.equal(view.dispatchBtn.disabled, false);
  await view.submitTask();
  assert.equal(requests[0].targetAgent, codex.id);
  assert.equal(requests[0].requiresApproval, true);
  view.setAgentTargets([other, codex, { ...codex, id: 'codex-5', label: 'Tester' }]);
  assert.equal(select.value, codex.id);
  assert.equal(view.splitByMentions('@Tester check')[0].agentId, 'codex-5');
});

test('late snapshots cannot erase concurrent calls, revert state or replace another workspace', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => {
    requests.push(tasks => resolve({ ok: true, json: async () => ({ tasks }) }));
  }));
  const view = Object.assign(Object.create(TaskViewController.prototype), {
    tasks: new Map(), setAgentTargets() {}, renderList() {}, updateApprovalPill() {}
  });
  const initial = view.loadInitialTasks();
  const old = view.loadTasksForWorkspace('A');
  const current = view.loadTasksForWorkspace('B');
  view.upsertTask({ correlationId: 'one', workspaceId: 'B', state: 'DONE' });
  view.upsertTask({ correlationId: 'two', workspaceId: 'B', state: 'QUEUED' });
  requests[2]([{ correlationId: 'one', state: 'RUNNING', fromAgent: 'claude' }]);
  await current;
  requests[1]([{ correlationId: 'stale' }]);
  requests[0]([]);
  await Promise.all([old, initial]);
  assert.deepEqual([...view.tasks.keys()], ['one', 'two']);
  assert.equal(view.tasks.get('one').state, 'DONE');
  assert.equal(view.tasks.get('one').fromAgent, 'claude');
  const late = view.loadTasksForWorkspace('B');
  await view.loadTasksForWorkspace(null);
  requests[3]([{ correlationId: 'after-close' }]);
  await late;
  assert.equal(view.tasks.size, 0);
});
