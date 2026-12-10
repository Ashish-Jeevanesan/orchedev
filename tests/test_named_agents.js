// tests/test_named_agents.js
// Terminals have names (Atlas, Orion, …) that people and agents use to address them:
// naming rules, suggestions, renames that survive restarts, name-based delegation over
// REST and MCP, the agent directory, and "@Name" lines in the task composer.

import { WorkbenchServer } from '../server/server.js';
import { TerminalManager, NAME_POOL } from '../server/terminal_manager.js';
import { WorkStore } from '../server/work_store.js';
import { TaskViewController } from '../public/js/task_view.js';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(PROJECT_ROOT, 'server', 'mcp', 'workbench_mcp_bridge.js');

let passed = 0;
let failed = 0;
function assert(condition, desc) {
  if (condition) { console.log(`  [PASS] ${desc}`); passed++; }
  else { console.error(`  [FAIL] ${desc}`); failed++; }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function expectError(fn, code) {
  try { await fn(); return false; } catch (e) { return e.code === code; }
}

class McpClient {
  constructor(args) { this.args = args; this.id = 1; this.pending = new Map(); this.buf = ''; }
  async start() {
    this.child = spawn(process.execPath, [BRIDGE, ...this.args], { cwd: PROJECT_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.on('data', () => {});
    this.child.stdout.on('data', (c) => {
      this.buf += c.toString();
      let i;
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
          }
        } catch (e) {}
      }
    });
    await sleep(500);
    this.init = await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'names-test', version: '1' } });
  }
  request(method, params = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  call(name, args = {}) { return this.request('tools/call', { name, arguments: args }); }
  async stop() { try { this.child.stdin.end(); } catch (e) {} await sleep(200); try { this.child.kill(); } catch (e) {} }
}

async function run() {
  console.log('===============================================================');
  console.log('  Named Agent Terminals Suite');
  console.log('===============================================================');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_names_'));
  const tmpHome = path.join(tmp, 'home');
  fs.mkdirSync(tmpHome, { recursive: true });
  const geminiSettingsPath = path.join(tmpHome, '.gemini', 'settings.json');

  // ── Part 1: naming rules ──
  console.log('\n[Part 1] Names, suggestions, lookups and renames');
  const store = new WorkStore({ dbPath: path.join(tmp, 'names.db') });
  const profileStorePath = path.join(tmp, 'profiles.json');
  const stubPath = path.join(PROJECT_ROOT, 'tests', 'helpers', 'stub_cli.mjs');
  let tm = new TerminalManager({ cwd: PROJECT_ROOT, profileStorePath, store, geminiSettingsPath, homeDir: tmpHome, cliOverrides: { gemini: stubPath, claude: stubPath } });
  assert(tm.getInstance('claude').name === 'Claude' && tm.getInstance('gemini').name === 'Gemini', 'Primary terminals are named Claude and Gemini by default');
  assert(tm.suggestName('Gemini CLI') === NAME_POOL[0], `First suggestion is ${NAME_POOL[0]}`);
  const g2 = tm.createInstance({ profileId: 'gemini', name: 'Orion' });
  const g3 = tm.createInstance({ profileId: 'gemini' });
  assert(g2.name === 'Orion' && g2.label === 'Orion' && g2.id === 'gemini-2', 'A terminal can be created with a chosen name; its id stays gemini-2');
  assert(g3.name === 'Atlas', 'Without a name, the next free name is suggested');
  assert(await expectError(() => tm.createInstance({ profileId: 'gemini', name: 'orion' }), 'ERR_NAME_TAKEN'), 'Names are unique, ignoring case');
  assert(await expectError(() => tm.createInstance({ profileId: 'gemini', name: '9lives' }), 'ERR_INVALID_NAME'), 'Names must start with a letter');
  assert(await expectError(() => tm.createInstance({ profileId: 'gemini', name: 'gemini-2' }), 'ERR_NAME_TAKEN'), 'A name cannot reuse another terminal\'s id');
  assert(tm.resolveAgent('@orion') === g2 && tm.resolveAgent('ORION') === g2 && tm.resolveAgent('gemini-2') === g2, 'Lookup by name (any case, optional @) or by id');
  assert(tm.resolveAgent('nobody') === null, 'Unknown names resolve to nothing');
  tm.renameInstance('gemini-2', 'Vega');
  tm.renameInstance('claude', 'Architect');
  assert(tm.resolveAgent('vega') === g2 && tm.resolveAgent('orion') === null, 'Rename changes the name, not the id');
  tm.setWorkbenchConnection({ port: 65002, sessionToken: 'c'.repeat(48) });
  const cfg = tm.getTerminalConfig('gemini-2', tmp);
  const extFile = tm._geminiExtensionPath();
  const entry = fs.existsSync(extFile)
    ? JSON.parse(fs.readFileSync(extFile, 'utf8')).mcpServers?.['workbench-gemini-2']
    : (fs.existsSync(geminiSettingsPath) ? JSON.parse(fs.readFileSync(geminiSettingsPath, 'utf8')).mcpServers?.['workbench-gemini-2'] : null);
  assert(entry && entry.args.includes('--name') && entry.args.includes('Vega') && cfg.args.includes('workbench-gemini-2'), 'The MCP bridge is told the terminal\'s name');
  await tm.shutdownAll();

  tm = new TerminalManager({ cwd: PROJECT_ROOT, profileStorePath, store, geminiSettingsPath, homeDir: tmpHome, cliOverrides: { gemini: stubPath, claude: stubPath } });
  assert(tm.getInstance('gemini-2').name === 'Vega' && tm.getInstance('gemini-3').name === 'Atlas', 'Names of extra terminals survive a restart');
  assert(tm.getInstance('claude').name === 'Architect', 'A renamed primary terminal keeps its name after a restart');
  await tm.shutdownAll();
  store.close();

  // ── Part 2: REST + MCP ──
  console.log('\n[Part 2] Delegating by name over REST and MCP');
  // Own folder: tasks created here must not leak into other suites through the project's task file
  const serverCwd = path.join(tmp, 'workspace');
  fs.mkdirSync(serverCwd, { recursive: true });
  const server = new WorkbenchServer({
    cwd: serverCwd, port: 0, dbPath: path.join(tmp, 'q.db'), profileStorePath: path.join(tmp, 'p2.json'),
    dispatch: false, usageScan: false, agentApproval: 'auto', homeDir: tmpHome,
    cliOverrides: { gemini: stubPath, claude: stubPath }
  });
  const { port, sessionToken } = await server.start();
  const H = { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken };
  const api = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch (e) {}
    return { status: r.status, data };
  };
  const clients = [];
  try {
    const sug = await api('GET', '/api/terminals/suggest-name?profileId=gemini');
    assert(sug.status === 200 && sug.data.name === NAME_POOL[0], 'Server suggests a free name for the New Terminal dialog');
    const orion = await api('POST', '/api/terminals', { profileId: 'gemini', name: 'Orion' });
    const atlas = await api('POST', '/api/terminals', { profileId: 'claude', name: 'Atlas' });
    assert(orion.status === 201 && orion.data.name === 'Orion' && atlas.data.name === 'Atlas', 'Terminals opened with names');
    const dup = await api('POST', '/api/terminals', { profileId: 'gemini', name: 'atlas' });
    assert(dup.status === 409, 'Duplicate name refused with 409');

    const dir = await api('GET', '/api/agents?self=claude');
    const orionEntry = dir.data.agents.find(a => a.name === 'Orion');
    assert(orionEntry && orionEntry.id === orion.data.id && orionEntry.cli === 'Gemini CLI' && orionEntry.canTakeTasks === true && orionEntry.process === 'NOT_STARTED', 'Agent directory lists names, CLI, role and status (even before a terminal starts)');
    assert(dir.data.agents.find(a => a.id === 'claude').you === true, 'Directory marks the caller');

    const d1 = await api('POST', '/api/intercom/delegate', { fromAgent: 'claude', toAgent: 'orion', instructions: 'Analyse the logs', cwd: serverCwd, wait: false });
    assert(d1.status === 200 && d1.data.toAgent === orion.data.id && d1.data.toName === 'Orion', 'REST delegation by name lands in that terminal\'s queue');
    const d2 = await api('POST', '/api/intercom/delegate', { fromAgent: 'claude', toAgent: 'Pluto', instructions: 'x', cwd: serverCwd, wait: false });
    assert(d2.status === 400 && /Available: .*Orion/.test(d2.data.error), 'Unknown names are refused with the list of available names');

    const rn = await api('POST', `/api/terminals/${orion.data.id}/rename`, { name: 'Vega' });
    assert(rn.status === 200 && rn.data.name === 'Vega', 'Rename endpoint');
    const rnBad = await api('POST', `/api/terminals/${orion.data.id}/rename`, { name: 'Atlas' });
    assert(rnBad.status === 409, 'Rename to a taken name refused');
    const t = await api('POST', '/api/tasks', { correlationId: `CORR_NAMES_${Date.now()}`, targetAgent: 'vega', prompt: 'From the composer', cwd: serverCwd, requiresApproval: true });
    assert(t.status < 300 && t.data.task && t.data.task.toAgent === orion.data.id, 'Composer tasks accept a name as the target');

    const common = ['--port', String(port), '--token', sessionToken, '--cwd', serverCwd];
    const claudeMcp = new McpClient(['--agent', 'claude', '--name', 'Claude', ...common]);
    clients.push(claudeMcp);
    await claudeMcp.start();
    assert(/You are "Claude"/.test(claudeMcp.init.instructions || '') && /delegate_task/.test(claudeMcp.init.instructions || ''), 'MCP server instructions tell the agent its name and how to address others');
    const peers = JSON.parse((await claudeMcp.call('discover_peers')).content[0].text);
    assert(peers.you === 'Claude' && peers.agents.some(a => a.name === 'Vega') && peers.agents.some(a => a.name === 'Atlas'), 'discover_peers lists terminals by name');
    const viaMcp = await claudeMcp.call('delegate_task', { toAgent: 'Atlas', instructions: 'Draft the design' });
    assert(/Task queued for Atlas/.test(viaMcp.content[0].text), 'delegate_task accepts a name');
    const task = [...server.intercomService.delegations.values()].find(x => x.instructions === 'Draft the design');
    assert(task && task.toAgent === atlas.data.id, '… and the task is queued for that terminal\'s id');
    const self = await claudeMcp.call('delegate_task', { toAgent: 'claude', instructions: 'loop' }).catch(e => ({ error: e.message }));
    assert(self.isError || self.error || /itself/.test(JSON.stringify(self)), 'An agent cannot delegate to itself by name');
  } catch (e) {
    console.error('Unexpected error:', e);
    failed++;
  } finally {
    for (const c of clients) await c.stop();
    await server.shutdown();
  }

  // ── Part 3: @Name lines in the composer ──
  console.log('\n[Part 3] "@Name" lines in the task composer');
  const split = (text, targets) => TaskViewController.prototype.splitByMentions.call({ agentTargets: targets }, text);
  const targets = [{ id: 'gemini-2', label: 'Orion' }, { id: 'gemini-3', label: 'Atlas' }, { id: 'claude-2', label: 'Atlas Prime' }];
  const parts = split('PC-20715 context: FG-ST invoices.\n@Orion analyse the logs\nand list the bad rows\n@atlas: draft the design\n@Atlas Prime review both', targets);
  assert(parts.length === 3, 'Three named sections become three tasks');
  assert(parts[0].agentId === 'gemini-2' && parts[0].prompt.startsWith('PC-20715 context') && parts[0].prompt.includes('list the bad rows'), 'Shared context and following lines go with each section');
  assert(parts[1].agentId === 'gemini-3' && /draft the design$/.test(parts[1].prompt), 'Names match in any case, with an optional colon');
  assert(parts[2].agentId === 'claude-2', 'The longest matching name wins ("Atlas Prime" over "Atlas")');
  assert(split('Email @Orion later about it', targets).length === 0 && split('@Pluto do it', targets).length === 0, 'Mentions only count at the start of a line, for known names');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n===============================================================');
  console.log(`  NAMED AGENTS SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================');
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
