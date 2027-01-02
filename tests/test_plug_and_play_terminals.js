// D:\Ashish_P\AI-Tools\custom-OCT\tests\test_plug_and_play_terminals.js
// Plug-and-play terminals: profiles, dynamic instances, per-instance MCP wiring,
// generic multi-agent delegation, and regression checks for the Dec 2026 bug fixes.

import { WorkbenchServer } from '../server/server.js';
import { WebSocket } from 'ws';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  TerminalProfileStore,
  BUILTIN_PROFILES,
  resolveCommand,
  parseNpmCmdShim,
  splitArgs,
  validateProfileInput,
  clearResolveCache
} from '../server/terminal_profiles.js';
import { TerminalManager, MAX_TERMINAL_INSTANCES } from '../server/terminal_manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(PROJECT_ROOT, 'server', 'mcp', 'workbench_mcp_bridge.js');
const TASKS_FILE = path.join(PROJECT_ROOT, '.workbench_tasks.json');
const PROFILE_OVERRIDE_KEYS = [
  'WORKBENCH_CLAUDE_BIN',
  'WORKBENCH_GEMINI_BIN',
  'WORKBENCH_CODEX_BIN',
  'WORKBENCH_OPENCODE_BIN',
  'WORKBENCH_ANTIGRAVITY_BIN'
];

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

class McpClient {
  constructor(args, env = {}) {
    this.args = args;
    this.env = env;
    this.msgId = 1;
    this.pending = new Map();
    this.buffer = '';
  }

  async start() {
    // BUG-045: run inside OrcheDev, this process inherits the live app's ORCHEDEV_INSTANCE_ID.
    // A bridge carrying it registers as the live app's agent, so the test server's checks fail
    // and the suite hangs. Never pass it on; the caller gives the test server's own id.
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === 'ORCHEDEV_INSTANCE_ID') delete env[k];
    }
    this.child = spawn(process.execPath, [BRIDGE_SCRIPT, ...this.args], {
      cwd: PROJECT_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...env, ...this.env }
    });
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
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'pnp-test', version: '1.0.0' }
    });
  }

  request(method, params = {}) {
    const id = this.msgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async toolNames() {
    const res = await this.request('tools/list');
    return res.tools.map(t => t.name);
  }

  call(name, args = {}) {
    return this.request('tools/call', { name, arguments: args });
  }

  async stop() {
    try { this.child.stdin.end(); } catch (e) {}
    await sleep(300);
    try { this.child.kill(); } catch (e) {}
  }
}

function connectTerminal(port, token, id) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?id=${id}`, [`token.${token}`], {
      headers: { Origin: `http://127.0.0.1:${port}` }
    });
    const state = { ws, output: '', errors: [], closeCode: null };
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'output') state.output += msg.data;
        if (msg.type === 'error') state.errors.push(msg);
      } catch (e) {}
    });
    ws.on('close', (code) => { state.closeCode = code; });
    ws.on('open', () => resolve(state));
    ws.on('error', () => resolve(state));
  });
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

async function run() {
  console.log('===============================================================');
  console.log('  Plug-and-Play Terminals & Multi-Agent Delegation Suite');
  console.log('===============================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_pnp_'));
  const profileStorePath = path.join(tmpRoot, 'profiles.json');
  const tempWorkspace = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(tempWorkspace, { recursive: true });
  const tasksBackup = fs.existsSync(TASKS_FILE) ? fs.readFileSync(TASKS_FILE) : null;

  let server = null;
  const clients = [];
  const savedProfileOverrides = Object.fromEntries(PROFILE_OVERRIDE_KEYS.map((key) => [key, process.env[key]]));
  for (const key of PROFILE_OVERRIDE_KEYS) process.env[key] = path.join(__dirname, 'helpers', 'stub_cli.mjs');

  try {
    // ──────────────────────────────────────────────────────────────────────
    console.log('[Part 1] Profile store & command resolution');
    // ──────────────────────────────────────────────────────────────────────
    const store = new TerminalProfileStore({ storePath: profileStorePath });
    const ids = store.list({ withAvailability: false }).map(p => p.id);
    for (const id of ['claude', 'gemini', 'codex', 'opencode', 'antigravity', 'powershell', 'cmd']) {
      assert(ids.includes(id), `Built-in profile '${id}' present`);
    }
    assert(BUILTIN_PROFILES.length === 7, 'Exactly seven built-in presets');
    const openCodeProfile = store.get('opencode');
    const antigravityProfile = store.get('antigravity');
    assert(openCodeProfile.command === 'opencode' && openCodeProfile.commandEnv === 'WORKBENCH_OPENCODE_BIN' && openCodeProfile.integration === 'opencode',
      'OpenCode preset uses its command override and dedicated MCP integration');
    assert(antigravityProfile.command === 'agy' && antigravityProfile.commandEnv === 'WORKBENCH_ANTIGRAVITY_BIN' && antigravityProfile.integration === 'env',
      'Antigravity preset uses agy, its command override and generic agent integration');

    let err = null;
    try { validateProfileInput({ name: '', command: 'x' }); } catch (e) { err = e; }
    assert(err && err.code === 'ERR_INVALID_PROFILE', 'Empty profile name rejected');
    err = null;
    try { validateProfileInput({ name: 'X', command: 'node', integration: 'magic' }); } catch (e) { err = e; }
    assert(err && /Integration/.test(err.message), 'Unknown integration rejected');
    err = null;
    try { validateProfileInput({ name: 'X', command: 'node\u0007' }); } catch (e) { err = e; }
    assert(err !== null, 'Control characters in command rejected');
    err = null;
    try { store.remove('claude'); } catch (e) { err = e; }
    assert(err && /Built-in/.test(err.message), 'Built-in profile cannot be removed');

    assert(JSON.stringify(splitArgs('--model sonnet "two words" \'x y\'')) === JSON.stringify(['--model', 'sonnet', 'two words', 'x y']),
      'splitArgs honours quotes');

    const custom = store.add({ name: 'Node REPL', command: 'node', args: '-i', integration: 'none' });
    assert(custom.id === 'node-repl' && custom.args[0] === '-i', 'Custom profile saved with slug id and parsed args');
    const dup = store.add({ name: 'Node REPL', command: 'node' });
    assert(dup.id === 'node-repl-2', 'Auto id collision is suffixed');
    const reloaded = new TerminalProfileStore({ storePath: profileStorePath });
    assert(reloaded.get('node-repl') && reloaded.get('node-repl-2'), 'Custom profiles persist across restarts');
    assert(reloaded.remove('node-repl-2') === true && !new TerminalProfileStore({ storePath: profileStorePath }).get('node-repl-2'),
      'Custom profile removal persists');

    clearResolveCache();
    const nodeSpec = resolveCommand('node');
    assert(nodeSpec && fs.existsSync(nodeSpec.file), 'resolveCommand finds node on PATH');
    assert(resolveCommand('definitely-not-a-real-cmd-xyz') === null, 'Missing command resolves to null');

    const shimDir = path.join(tmpRoot, 'shim');
    fs.mkdirSync(path.join(shimDir, 'node_modules', 'fake', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(shimDir, 'node_modules', 'fake', 'bin', 'cli.js'), 'console.log(1)');
    fs.writeFileSync(path.join(shimDir, 'fake.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\fake\\bin\\cli.js" %*\r\n');
    const shimTarget = parseNpmCmdShim(path.join(shimDir, 'fake.cmd'));
    assert(shimTarget && shimTarget.endsWith(path.join('fake', 'bin', 'cli.js')), 'npm .cmd shim unwrapped to its JS entry');
    const shimSpec = resolveCommand(path.join(shimDir, 'fake.cmd'));
    assert(shimSpec && shimSpec.file === process.execPath && shimSpec.prefixArgs[0] === shimTarget, 'Shim launched via node directly');

    // ──────────────────────────────────────────────────────────────────────
    console.log('\n[Part 2] Per-instance launch configuration');
    // ──────────────────────────────────────────────────────────────────────
    const geminiSettingsPath = path.join(tmpRoot, 'home', '.gemini', 'settings.json');
    const tm = new TerminalManager({ cwd: PROJECT_ROOT, profileStorePath, geminiSettingsPath, homeDir: path.join(tmpRoot, 'home') });
    tm.setWorkbenchConnection({ port: 65000, sessionToken: 'a'.repeat(48) });

    const g1 = tm.getTerminalConfig('gemini', tempWorkspace);
    assert(g1.env.GEMINI_CLI_TRUST_WORKSPACE === 'true', 'Primary Gemini gets session-scoped trust env var (MCP OFFLINE fix)');
    assert(g1.args.includes('--skip-trust') && g1.args.includes('workbench'), 'Primary Gemini keeps --skip-trust and workbench server');
    const extPath = tm._geminiExtensionPath();
    assert(fs.existsSync(extPath), 'Primary Gemini creates extension at ~/.gemini/extensions/orchedev-workbench/gemini-extension.json');

    const sessCfg = tm.getTerminalConfig('gemini', tempWorkspace, { sessionId: '11111111-2222-3333-4444-555555555555' });
    assert(sessCfg.args.includes('--session-id'), 'Gemini launch carries --session-id for session history');
    const resumeCfg = tm.getTerminalConfig('claude', tempWorkspace, { resumeSessionId: 'abc-123' });
    assert(resumeCfg.args.includes('--resume') && resumeCfg.args.includes('abc-123'), 'Claude launch carries --resume when resuming');

    const claude2 = tm.createInstance({ profileId: 'claude' });
    assert(claude2.id === 'claude-2', 'Second Claude instance gets id claude-2');
    const c2 = tm.getTerminalConfig('claude-2', tempWorkspace);
    const c2File = tm._claudeConfigPath('claude-2');
    assert(path.basename(c2File) === `orchedev_claude_mcp_config_claude-2_${tm.workbenchPort}.json`, 'claude-2 MCP config file name carries the server port (BUG-020)');
    assert(c2.args.includes(c2File) && fs.existsSync(c2File), 'claude-2 gets its own MCP config file');
    const c2Args = JSON.parse(fs.readFileSync(c2File, 'utf8')).mcpServers.workbench.args;
    assert(c2Args.includes('claude-2') && c2Args.includes('--role') && c2Args.includes('both'), 'claude-2 bridge uses its own agent id with role both');

    tm.getTerminalConfig('claude', tempWorkspace);
    const primaryClaudeFile = tm._claudeConfigPath('claude');
    assert(path.basename(primaryClaudeFile) === `orchedev_claude_mcp_config_${tm.workbenchPort}.json`, 'Primary Claude MCP config file name carries the server port (BUG-020)');
    const primaryArgs = JSON.parse(fs.readFileSync(primaryClaudeFile, 'utf8')).mcpServers.workbench.args;
    assert(!primaryArgs.includes('--role') && primaryArgs.includes('claude'), 'Primary Claude config unchanged (no role override)');
    assert(!fs.existsSync(path.join(tempWorkspace, '.workbench')), 'Project folder not polluted with Claude MCP configs');

    const userOpenCodeConfigPath = path.join(tempWorkspace, 'opencode.json');
    const userOpenCodeConfig = JSON.stringify({ theme: 'catppuccin', model: 'user-selected' }, null, 2);
    fs.writeFileSync(userOpenCodeConfigPath, userOpenCodeConfig, 'utf8');
    const openCode = tm.createInstance({ profileId: 'opencode', label: 'Orion' });
    const oc = tm.getTerminalConfig(openCode.id, tempWorkspace);
    const ocPath = oc.env.OPENCODE_CONFIG;
    const ocJson = JSON.parse(fs.readFileSync(ocPath, 'utf8'));
    const ocServer = ocJson.mcp.servers[`orchedev-${openCode.id}`];
    assert(openCode.integration === 'opencode' && ocPath && fs.existsSync(ocPath), 'OpenCode gets a per-terminal config under the temp directory');
    assert(ocServer.type === 'local' && ocServer.command[0] === process.execPath && ocServer.command[1] === BRIDGE_SCRIPT,
      'OpenCode config starts the existing MCP bridge using the current Node executable');
    assert(ocServer.environment.WORKBENCH_AGENT_ID === '{env:WORKBENCH_AGENT_ID}' && ocServer.environment.WORKBENCH_AGENT_ROLE === '{env:WORKBENCH_AGENT_ROLE}' && oc.env.WORKBENCH_AGENT_ID === openCode.id && oc.env.WORKBENCH_AGENT_ROLE === 'both' && oc.env.WORKBENCH_AGENT_NAME === 'Orion',
      'OpenCode config maps this terminal ID and role through environment substitutions');
    assert(!fs.readFileSync(ocPath, 'utf8').includes(tm.sessionToken) && !oc.args.join(' ').includes(tm.sessionToken),
      'OpenCode config and CLI arguments do not contain the session token');
    assert(!path.resolve(ocPath).startsWith(path.resolve(tempWorkspace) + path.sep), 'OpenCode config stays outside the project folder');
    assert(fs.readFileSync(userOpenCodeConfigPath, 'utf8') === userOpenCodeConfig, 'Existing project OpenCode configuration is preserved');

    // BUG-055 real-CLI compatibility (verified against OpenCode v2.6.7): each terminal must run
    // its own --standalone server so the per-instance OPENCODE_CONFIG / WORKBENCH_* env is honoured,
    // and the generated MCP entry must match the OpenCode v2 config schema.
    assert(oc.args.includes('--standalone'),
      'OpenCode launches with --standalone so its private server loads the per-terminal MCP config');
    assert(ocServer.codemode === false, 'OpenCode workbench tools are exposed as native MCP tools (codemode:false)');
    assert(ocServer.protocol === 'legacy', 'OpenCode MCP entry uses the legacy protocol');
    assert(ocServer.timeout && Number.isInteger(ocServer.timeout.execution) && ocServer.timeout.execution > 0,
      'OpenCode timeout is a v2 object with an integer execution value');
    assert(!Number.isInteger(ocServer.timeout), 'OpenCode timeout is not the old bare-number form');

    // A second OpenCode terminal is a separate agent with its own config file and MCP server name.
    const openCode2 = tm.createInstance({ profileId: 'opencode', label: 'Orion Two' });
    const oc2 = tm.getTerminalConfig(openCode2.id, tempWorkspace);
    const oc2Path = oc2.env.OPENCODE_CONFIG;
    const oc2Json = JSON.parse(fs.readFileSync(oc2Path, 'utf8'));
    const oc2Server = oc2Json.mcp.servers[`orchedev-${openCode2.id}`];
    assert(openCode2.id !== openCode.id && oc2Path !== ocPath, 'Two OpenCode terminals get distinct ids and config files');
    assert(oc2.args.includes('--standalone') && oc2.env.WORKBENCH_AGENT_ID === openCode2.id,
      'Second OpenCode terminal is standalone with its own agent identity');
    assert(oc2Server && oc2Server.command[1] === BRIDGE_SCRIPT && oc2Server !== ocServer,
      'Second OpenCode terminal starts its own workbench bridge entry');

    const gem2 = tm.createInstance({ profileId: 'gemini', label: 'Gemini helper' });
    const g2 = tm.getTerminalConfig(gem2.id, tempWorkspace);
    assert(gem2.id === 'gemini-2' && gem2.label === 'Gemini helper', 'gemini-2 created with custom label');
    const extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench && extContent.mcpServers['workbench-gemini-2'], 'gemini and gemini-2 entries coexist in extension');
    assert(g2.args.includes('workbench-gemini-2') && !g2.args.includes('workbench'), 'gemini-2 only allows its own MCP server');
    assert(!fs.existsSync(path.join(tempWorkspace, '.gemini', 'settings.json')), 'Project folder not polluted with .gemini/settings.json');

    // A stale project-level entry would shadow the extension one; it must be neutralised
    fs.mkdirSync(path.join(tempWorkspace, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(tempWorkspace, '.gemini', 'settings.json'), JSON.stringify({ theme: 'x', mcpServers: { 'workbench-gemini-2': { command: 'stale' } } }));
    tm.getTerminalConfig(gem2.id, tempWorkspace);
    const projectAfter = JSON.parse(fs.readFileSync(path.join(tempWorkspace, '.gemini', 'settings.json'), 'utf8'));
    assert(projectAfter.theme === 'x' && !projectAfter.mcpServers, 'Stale project-level override removed, other project settings kept');

    tm._cleanupTerminalConfig('gemini-2', null, tempWorkspace);
    const afterCleanup = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(afterCleanup.mcpServers.workbench && !afterCleanup.mcpServers['workbench-gemini-2'], 'Closing gemini-2 removes only its own entry from extension');

    if (resolveCommand('codex')) {
      const codex = tm.createInstance({ profileId: 'codex' });
      const cx = tm.getTerminalConfig(codex.id, tempWorkspace);
      const argsOverride = cx.args.find(a => a.startsWith('mcp_servers.workbench.args='));
      assert(codex.id === 'codex-1' && argsOverride && argsOverride.includes("'codex-1'"), 'Codex instance wired with -c mcp_servers overrides');
    } else {
      console.log('  [SKIP] Codex CLI not installed');
    }

    const ps = tm.createInstance({ profileId: 'powershell' });
    const psCfg = tm.getTerminalConfig(ps.id, tempWorkspace);
    assert(Object.keys(psCfg.env).length === 0 && !psCfg.args.some(a => String(a).includes('aaaa')), 'Plain shell gets no workbench credentials');

    let limitErr = null;
    try {
      while (true) tm.createInstance({ profileId: 'cmd' });
    } catch (e) {
      limitErr = e;
    }
    assert(limitErr && limitErr.code === 'ERR_TERMINAL_LIMIT' && tm.listInstances().length === MAX_TERMINAL_INSTANCES,
      `Terminal instance limit enforced (${MAX_TERMINAL_INSTANCES})`);
    let unknownErr = null;
    try { tm.createInstance({ profileId: 'nope' }); } catch (e) { unknownErr = e; }
    assert(unknownErr && unknownErr.status === 404, 'Unknown profile rejected with 404');
    await tm.shutdownAll();
    assert(!fs.existsSync(c2File), 'Generated per-instance config files removed on shutdown');
    assert(!fs.existsSync(ocPath), 'Generated OpenCode config removed on shutdown');
    assert(fs.readFileSync(userOpenCodeConfigPath, 'utf8') === userOpenCodeConfig, 'Shutdown leaves existing project OpenCode configuration intact');
    const afterShutdown = fs.existsSync(geminiSettingsPath) ? JSON.parse(fs.readFileSync(geminiSettingsPath, 'utf8')) : {};
    assert(!afterShutdown.mcpServers && (afterShutdown.model === 'gemini-x' || !fs.existsSync(geminiSettingsPath)),
      'Shutdown prunes workbench entries from user-level Gemini settings without discarding Gemini\'s own changes');

    // ──────────────────────────────────────────────────────────────────────
    console.log('\n[Part 3] REST API, live terminals and env isolation');
    // ──────────────────────────────────────────────────────────────────────
    server = new WorkbenchServer({ cwd: PROJECT_ROOT, port: 0, profileStorePath, homeDir: path.join(tmpRoot, 'home'), agentApproval: 'required', dispatch: false });
    const { port, sessionToken } = await server.start();
    const H = { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken };
    const api = async (method, url, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      return { status: res.status, data };
    };

    const profilesRes = await api('GET', '/api/terminal-profiles');
    assert(profilesRes.status === 200 && profilesRes.data.profiles.some(p => p.id === 'node-repl'), 'GET /api/terminal-profiles lists presets and custom profiles');
    assert(profilesRes.data.profiles.find(p => p.id === 'powershell').available === true, 'PowerShell preset reported as available');
    for (const id of ['opencode', 'antigravity']) {
      const profile = profilesRes.data.profiles.find(p => p.id === id);
      assert(profile?.available === true && profile.integration === (id === 'opencode' ? 'opencode' : 'env'), `GET /api/terminal-profiles exposes available ${id} agent preset`);
    }

    const badProfile = await api('POST', '/api/terminal-profiles', { name: 'x', command: '' });
    assert(badProfile.status === 400, 'Invalid custom profile rejected with 400');

    const envProfile = await api('POST', '/api/terminal-profiles', {
      name: 'Env Probe',
      command: 'node',
      args: ['-e', "console.log('AGENT=' + process.env.WORKBENCH_AGENT_ID + ' TOKENLEN=' + String(process.env.WORKBENCH_TOKEN || '').length); setInterval(() => {}, 1000)"],
      integration: 'env'
    });
    assert(envProfile.status === 201 && envProfile.data.profile.id === 'env-probe', 'POST /api/terminal-profiles creates custom profile');

    const plainProfile = await api('POST', '/api/terminal-profiles', {
      name: 'Plain Probe',
      command: 'node',
      args: ['-e', "console.log('TOKENLEN=' + String(process.env.WORKBENCH_TOKEN || '').length); setInterval(() => {}, 1000)"],
      integration: 'none'
    });
    assert(plainProfile.status === 201, 'Plain custom profile created');

    const createPs = await api('POST', '/api/terminals', { profileId: 'powershell' });
    assert(createPs.status === 201 && createPs.data.id === 'powershell-1' && createPs.data.removable === true, 'POST /api/terminals opens powershell-1');

    const psTerm = await connectTerminal(port, sessionToken, 'powershell-1');
    await waitFor(() => psTerm.output.length > 0, 15000);
    psTerm.ws.send(JSON.stringify({ type: 'input', data: 'echo PNP_$((6*7))_OK\r' }));
    const echoed = await waitFor(() => psTerm.output.includes('PNP_42_OK'), 15000);
    assert(echoed, 'Live PowerShell terminal executes input and streams output');

    const tokenProbe = await api('POST', '/api/terminals', { profileId: 'env-probe' });
    const envTerm = await connectTerminal(port, sessionToken, tokenProbe.data.id);
    await waitFor(() => envTerm.output.includes('TOKENLEN='), 10000);
    assert(envTerm.output.includes(`AGENT=${tokenProbe.data.id}`) && envTerm.output.includes('TOKENLEN=48'),
      "'env' integration receives WORKBENCH_AGENT_ID and token");

    // BUG-054: exercise both new built-ins through the real server and PTY with the
    // full-screen stub. Each profile override points to this fake CLI process.
    for (const profileId of ['opencode', 'antigravity']) {
      const created = await api('POST', '/api/terminals', { profileId, label: `${profileId} BUG-054 test` });
      const terminalId = created.data?.id;
      assert(created.status === 201 && !!terminalId, `${profileId} opens as a terminal (HTTP ${created.status}: ${created.data?.error || 'no error'})`);
      if (!terminalId) continue;
      assert(server.terminalManager.getInstance(terminalId)?.integration === (profileId === 'opencode' ? 'opencode' : 'env') && server.terminalManager.listAgentInstances().some((agent) => agent.id === terminalId),
        `${profileId} is included in the agent registry`);

      const fakeCli = await connectTerminal(port, sessionToken, terminalId);
      const ready = await waitFor(() => fakeCli.output.includes('Stub v') && fakeCli.output.includes('> '), 10000);
      assert(ready, `${profileId} fake CLI starts in a real PTY`);
      if (profileId === 'opencode') {
        const mcpReady = await waitFor(() => fakeCli.output.includes('discover_peers') && fakeCli.output.includes('delegate_task'), 10000);
        assert(mcpReady, 'OpenCode fake CLI reads its generated config and loads peer discovery and delegation tools over MCP');
        const peerSeen = await waitFor(async () => (await api('GET', '/api/intercom/peers')).data.some(peer => peer.agentId === terminalId), 5000);
        assert(peerSeen,
          'OpenCode bridge registers its terminal with Intercom');

        const codexTerminal = await api('POST', '/api/terminals', { profileId: 'codex', label: 'Codex MCP target' });
        const ownInstance = server.serverInstanceId ? { ORCHEDEV_INSTANCE_ID: server.serverInstanceId } : {};
        const codexPeer = new McpClient(['--agent', codexTerminal.data.id, '--port', String(port), '--token', sessionToken, '--cwd', PROJECT_ROOT], ownInstance);
        await codexPeer.start();
        clients.push(codexPeer);
        const codexRegistered = await waitFor(async () => (await api('GET', '/api/intercom/peers')).data.some(peer => peer.agentId === codexTerminal.data.id), 5000);
        assert(codexRegistered, 'Fake Codex peer registers as the OpenCode delegation target');

        fakeCli.ws.send(JSON.stringify({ type: 'input', data: `delegate ${codexTerminal.data.id}\r` }));
        const hasCorrelation = await waitFor(() => /Correlation ID:\s*CORR_[A-Za-z0-9_]+/.test(fakeCli.output), 5000);
        const correlationMatch = fakeCli.output.match(/Correlation ID:\s*(CORR_[A-Za-z0-9_]+)/)?.[1];
        assert(hasCorrelation && !!correlationMatch, 'OpenCode calls delegate_task through the configured bridge');
        if (correlationMatch) {
          await api('POST', `/api/intercom/approvals/${correlationMatch}/approve`, { approver: 'pnp-test' });
          const inbox = JSON.parse((await codexPeer.call('get_inbox')).content[0].text).tasks;
          assert(inbox.some(task => task.correlationId === correlationMatch), 'Codex receives OpenCode task in its MCP inbox');
          await codexPeer.call('claim_task', { correlationId: correlationMatch });
          await codexPeer.call('report_task_completion', { correlationId: correlationMatch, summary: 'OpenCode to Codex result delivered', modifiedFiles: [] });
          fakeCli.ws.send(JSON.stringify({ type: 'input', data: `status ${correlationMatch}\r` }));
          const gotStatus = await waitFor(() => fakeCli.output.includes('[OpenCode MCP status]'), 5000);
          const taskResult = (await api('GET', `/api/intercom/tasks/${correlationMatch}`)).data;
          const gotResult = gotStatus && taskResult?.state === 'COMPLETED' && JSON.stringify(taskResult).includes('OpenCode to Codex result delivered');
          assert(gotResult, 'OpenCode retrieves the completed Codex result through get_delegation_status');
        }
        await codexPeer.stop();
        await api('DELETE', `/api/terminals/${codexTerminal.data.id}`);
      }

      fakeCli.ws.send(JSON.stringify({ type: 'input', data: 'env\r' }));
      const envSeen = await waitFor(() => fakeCli.output.includes(`\"WORKBENCH_AGENT_ID\":\"${terminalId}\"`), 5000);
      assert(envSeen, `${profileId} receives its WORKBENCH_AGENT_ID through its launch environment`);

      fakeCli.ws.send(JSON.stringify({ type: 'resize', cols: 117, rows: 43 }));
      const redrawn = await waitFor(() => fakeCli.output.includes('[Resize] 117x43'), 5000);
      assert(redrawn, `${profileId} fake CLI redraws after a PTY resize`);

      fakeCli.ws.send(JSON.stringify({ type: 'input', data: 'exit 7\r' }));
      const exited = await waitFor(async () => (await api('GET', '/api/terminals')).data[terminalId]?.status === 'EXITED', 5000);
      const finalStatus = (await api('GET', '/api/terminals')).data[terminalId];
      assert(exited && finalStatus.exitCode === 7, `${profileId} propagates fake-CLI exit code 7`);
      fakeCli.ws.close();
      const generatedConfigPath = profileId === 'opencode' ? server.terminalManager._openCodeConfigPaths.get(terminalId) : null;
      await api('DELETE', `/api/terminals/${terminalId}`);
      if (profileId === 'opencode') {
        assert(!!generatedConfigPath && !fs.existsSync(generatedConfigPath), 'Closing an exited OpenCode terminal removes its generated MCP config');
      }
    }

    const plainProbe = await api('POST', '/api/terminals', { profileId: 'plain-probe' });
    const plainTerm = await connectTerminal(port, sessionToken, plainProbe.data.id);
    await waitFor(() => plainTerm.output.includes('TOKENLEN='), 10000);
    assert(plainTerm.output.includes('TOKENLEN=0'), "'none' integration never receives the session token");

    const statuses = (await api('GET', '/api/terminals')).data;
    assert(statuses.claude && statuses.gemini && statuses['powershell-1'].status === 'RUNNING', 'GET /api/terminals includes primary and dynamic terminals');

    const unknownWs = await connectTerminal(port, sessionToken, 'ghost-9');
    await waitFor(() => unknownWs.closeCode !== null, 5000);
    assert(unknownWs.closeCode === 4004 && unknownWs.errors.length === 1, 'Unknown terminal id over WebSocket closes cleanly (4004) without crashing');
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert(health.status === 200, 'Server still healthy after bad terminal connection');

    const delPrimary = await api('DELETE', '/api/terminals/claude');
    assert(delPrimary.status === 400, 'Primary terminal cannot be removed');
    const unknownAction = await api('POST', '/api/terminals/ghost-9/start');
    assert(unknownAction.status === 404, 'Lifecycle action on unknown terminal returns 404');

    psTerm.ws.close();
    const delPs = await api('DELETE', '/api/terminals/powershell-1');
    assert(delPs.status === 200 && !(await api('GET', '/api/terminals')).data['powershell-1'], 'DELETE /api/terminals/:id terminates and removes terminal');
    const createPs2 = await api('POST', '/api/terminals', { profileId: 'powershell' });
    assert(createPs2.data.id === 'powershell-2', 'Terminal ids are never reused within a session');
    await api('DELETE', `/api/terminals/${createPs2.data.id}`);
    envTerm.ws.close();
    plainTerm.ws.close();
    await api('DELETE', `/api/terminals/${tokenProbe.data.id}`);
    await api('DELETE', `/api/terminals/${plainProbe.data.id}`);

    // ──────────────────────────────────────────────────────────────────────
    console.log('\n[Part 4] Task routing & headless gate');
    // ──────────────────────────────────────────────────────────────────────
    const headless = await api('POST', '/api/tasks', { targetAgent: 'gemini', prompt: 'x', requiresApproval: false });
    assert(headless.status === 403 && headless.data.error === 'ERR_HEADLESS_DISABLED', 'Headless direct execution disabled by default (403)');

    const claude2Res = await api('POST', '/api/terminals', { profileId: 'claude', label: 'Claude reviewer' });
    assert(claude2Res.data.id === 'claude-2' && claude2Res.data.isAgent === true, 'Second Claude terminal registered as an agent');

    const toShell = await api('POST', '/api/terminals', { profileId: 'cmd' });
    const shellTask = await api('POST', '/api/tasks', { targetAgent: toShell.data.id, prompt: 'hello' });
    assert(shellTask.status === 400 && shellTask.data.error === 'ERR_UNKNOWN_TARGET_AGENT', 'Tasks cannot target plain shells');
    await api('DELETE', `/api/terminals/${toShell.data.id}`);

    const userTask = await api('POST', '/api/tasks', { targetAgent: 'claude-2', prompt: 'Review the diff', correlationId: `CORR_PNP_USER_${Date.now()}` });
    assert(userTask.status === 201 && userTask.data.task.toAgent === 'claude-2' && userTask.data.task.state === 'APPROVAL_REQUESTED',
      'Composer task routed to selected agent (claude-2) with approval gate');
    await api('POST', `/api/intercom/approvals/${userTask.data.task.correlationId}/reject`, { reason: 'test cleanup' });

    const legacyAlias = await api('POST', '/api/tasks', { targetAgent: 'claude_gemini_workflow', prompt: 'legacy', correlationId: `CORR_PNP_ALIAS_${Date.now()}` });
    assert(legacyAlias.status === 201 && legacyAlias.data.task.toAgent === 'gemini', 'Legacy workflow alias routes to visible Gemini session');
    await api('POST', `/api/intercom/approvals/${legacyAlias.data.task.correlationId}/reject`, { reason: 'test cleanup' });

    // ──────────────────────────────────────────────────────────────────────
    console.log('\n[Part 5] Generic MCP roles & claude -> claude-2 delegation');
    // ──────────────────────────────────────────────────────────────────────
    const common = ['--port', String(port), '--token', sessionToken, '--cwd', PROJECT_ROOT];
    const ownInstance = server.serverInstanceId ? { ORCHEDEV_INSTANCE_ID: server.serverInstanceId } : {};
    const primaryClaude = new McpClient(['--agent', 'claude', ...common], ownInstance);
    const secondClaude = new McpClient(['--agent', 'claude-2', ...common], ownInstance);
    const primaryGemini = new McpClient(['--agent', 'gemini', ...common], ownInstance);
    clients.push(primaryClaude, secondClaude, primaryGemini);
    await primaryClaude.start();
    await secondClaude.start();
    await primaryGemini.start();

    const pcTools = await primaryClaude.toolNames();
    const scTools = await secondClaude.toolNames();
    const pgTools = await primaryGemini.toolNames();
    assert(pcTools.includes('delegate_task') && pcTools.includes('delegate_to_gemini') && pcTools.includes('claim_task'), 'Primary Claude: delegator tools plus claim_task for tasks assigned to it');
    assert(scTools.includes('delegate_task') && scTools.includes('get_inbox') && scTools.includes('claim_task'), 'claude-2: both delegator and worker tools');
    assert(pgTools.includes('get_inbox') && !pgTools.includes('delegate_task'), 'Primary Gemini keeps worker-only tools');

    const selfRes = await secondClaude.call('delegate_task', { toAgent: 'claude-2', instructions: 'loop' });
    assert(selfRes.isError && /itself/.test(selfRes.content[0].text), 'Self-delegation rejected');

    const peers = (await api('GET', '/api/intercom/peers')).data;
    const c2Peer = peers.find(p => p.agentId === 'claude-2');
    assert(c2Peer && c2Peer.label === 'Claude reviewer', 'discover_peers exposes terminal labels');

    const delegation = primaryClaude.call('delegate_task', {
      toAgent: 'claude-2',
      plan: 'Second opinion',
      instructions: 'Review utils/date-utils.js',
      wait: true
    });

    let pendingId = null;
    await waitFor(async () => {
      const pending = (await api('GET', '/api/intercom/approvals/pending')).data;
      const t = pending.find(p => p.toAgent === 'claude-2' && p.fromAgent === 'claude');
      if (t) pendingId = t.correlationId;
      return !!t;
    }, 10000);
    assert(!!pendingId, 'delegate_task to claude-2 waits for human approval');

    const inboxBefore = await secondClaude.call('get_inbox');
    assert(JSON.parse(inboxBefore.content[0].text).tasks.length === 0, 'Unapproved task withheld from claude-2 inbox');

    await api('POST', `/api/intercom/approvals/${pendingId}/approve`, { approver: 'pnp-test' });
    const inbox = JSON.parse((await secondClaude.call('get_inbox')).content[0].text).tasks;
    assert(inbox.some(t => t.correlationId === pendingId), 'Approved task appears in claude-2 inbox');

    const claimRes = await secondClaude.call('claim_task', { correlationId: pendingId });
    assert(claimRes.content[0].text.includes('claimed successfully'), 'claude-2 claims the task');
    await secondClaude.call('report_task_completion', { correlationId: pendingId, summary: 'Looks good', modifiedFiles: [] });

    const delegationResult = await delegation;
    assert(delegationResult.content[0].text.includes('claude-2 implementation completed successfully!'), 'Primary Claude receives claude-2 result');

    // Terminating a terminal releases its MCP peer immediately (no 15s session conflict)
    await api('POST', '/api/terminals/claude-2/terminate');
    const peersAfter = (await api('GET', '/api/intercom/peers')).data;
    assert(peersAfter.find(p => p.agentId === 'claude-2').status === 'OFFLINE', 'Terminating a terminal marks its MCP peer OFFLINE');
    const replacement = new McpClient(['--agent', 'claude-2', ...common], ownInstance);
    clients.push(replacement);
    await replacement.start();
    await sleep(300);
    const peersReplaced = (await api('GET', '/api/intercom/peers')).data;
    assert(peersReplaced.find(p => p.agentId === 'claude-2').status === 'ONLINE', 'Replacement session registers immediately');

    await api('DELETE', '/api/terminals/claude-2');
  } catch (e) {
    console.error('Unexpected error:', e);
    failed++;
  } finally {
    for (const c of clients) await c.stop();
    if (server) await server.shutdown();
    for (const key of PROFILE_OVERRIDE_KEYS) {
      if (savedProfileOverrides[key] === undefined) delete process.env[key];
      else process.env[key] = savedProfileOverrides[key];
    }
    if (tasksBackup) fs.writeFileSync(TASKS_FILE, tasksBackup);
    else if (fs.existsSync(TASKS_FILE)) fs.unlinkSync(TASKS_FILE);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`  PLUG-AND-PLAY TERMINALS SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================');
  process.exit(failed === 0 ? 0 : 1);
}

run();
