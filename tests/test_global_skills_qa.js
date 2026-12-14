import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchServer } from '../server/server.js';
import { AgentActivity } from '../server/agent_activity.js';
import { evaluate } from '../server/gemini_approval_policy.js';

const stripAnsi = str => (str || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
const encode = text => Buffer.from(text).toString('base64');
const md = (name, desc, body) => `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;
const upload = (name, desc, body) => ({
  files: [{ path: `${name}/SKILL.md`, data: encode(md(name, desc, body)) }]
});

function createQaFixture(t) {
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_qa_home_'));
  const dbPath = path.join(scratchHome, 'qa.db');

  // Realistic stub CLIs that report skills and redraw
  const cliOverrides = {};
  for (const cli of ['gemini', 'claude', 'codex']) {
    const file = path.join(scratchHome, `${cli}_stub.cjs`);
    cliOverrides[cli] = file;
    fs.writeFileSync(file, `
      const fs = require('node:fs');
      const skillPath = process.env.HOME + '/.${cli}/skills';
      function readSkills() {
        if (!fs.existsSync(skillPath)) return 'none';
        try { return fs.readdirSync(skillPath).filter(f => !f.startsWith('.')).join(',') || 'none'; }
        catch { return 'none'; }
      }
      function draw() {
        process.stdout.write('\\x1b[2J\\x1b[H[STUB-${cli.toUpperCase()}] skills=' + readSkills() + ' cols=' + process.stdout.columns + '\\r\\n');
      }
      process.stdout.on('resize', draw);
      process.stdin.setRawMode(true);
      process.stdin.on('data', chunk => {
        if (chunk.toString().includes('q')) process.exit(0);
      });
      draw();
    `);
  }

  const server = new WorkbenchServer({
    cwd: scratchHome,
    homeDir: scratchHome,
    dbPath,
    cliOverrides,
    prePrepare: false
  });
  server.activity = new AgentActivity({ terminalManager: server.terminalManager });

  t.after(async () => {
    try {
      await server.terminalManager.shutdownAll();
    } catch {}
    try {
      server.store.close();
    } catch {}
    try {
      fs.rmSync(scratchHome, { recursive: true, force: true });
    } catch {}
  });

  const api = async (method, route = '', body = null, expectedStatus = 200, token = server.sessionToken) => {
    const raw = body ? JSON.stringify(body) : '';
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    Object.assign(req, {
      method,
      headers: {
        'x-session-token': token,
        'content-length': String(Buffer.byteLength(raw))
      }
    });
    const result = await new Promise((resolve, reject) => {
      const res = {
        writeHead(code) { this.code = code; },
        end(data) {
          try {
            resolve({ code: this.code, data: data ? JSON.parse(data) : null });
          } catch (e) {
            resolve({ code: this.code, data });
          }
        }
      };
      server._handleRestApi(req, res, '/api/skills' + route).catch(reject);
    });
    assert.equal(
      result.code,
      expectedStatus,
      `API ${method} ${route} returned status ${result.code} (expected ${expectedStatus}): ${JSON.stringify(result.data)}`
    );
    return result.data;
  };

  const installSkill = async (name, desc, body) => {
    const stageRes = await api('POST', '', upload(name, desc, body));
    const skill = stageRes.skills.find(s => s.name === name);
    assert(skill?.pending, `Skill ${name} should have pending version`);
    const approveRes = await api('POST', `/${name}/approve`, { hash: skill.pending.hash });
    return approveRes;
  };

  const cliSkillFile = (cli, name) => path.join(scratchHome, `.${cli}`, 'skills', name, 'SKILL.md');

  return { server, scratchHome, api, installSkill, cliSkillFile };
}

// =========================================================================
// TEST 1: Real Gemini CLI discovery on fresh invocations
// =========================================================================
test('1. Gemini CLI discovers only approved skills on fresh invocations', async t => {
  const { scratchHome, api } = createQaFixture(t);
  const env = {
    PATH: process.env.PATH, HOME: scratchHome, USERPROFILE: scratchHome,
    GEMINI_CLI_HOME: scratchHome, TMPDIR: scratchHome, TEMP: scratchHome, TMP: scratchHome,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {})
  };
  const list = () => stripAnsi(execSync('gemini skills list', {
    cwd: scratchHome, env, encoding: 'utf8', timeout: 30000
  }));
  assert.doesNotMatch(list(), /qa-demo/i);
  const staged = await api('POST', '', upload('qa-demo', 'Discovered by Gemini CLI', 'QA fixture'));
  assert.doesNotMatch(list(), /qa-demo/i, 'Pending skill must stay invisible');
  const hash = staged.skills[0].pending.hash;
  await api('POST', '/qa-demo/approve', { hash });
  const enabled = list();
  assert.match(enabled, /qa-demo\s+\[Enabled\]/i);
  assert.match(enabled, /Discovered by Gemini CLI/);
  await api('DELETE', '/qa-demo');
  assert.doesNotMatch(list(), /qa-demo/i, 'Deleted skill must disappear');
});

// =========================================================================
// TEST 2: Two Workspaces (Global Scope Verification)
// =========================================================================
test('2. Two workspaces: global skills persist across workspace switches without scoping', async t => {
  const { server, api, installSkill, cliSkillFile } = createQaFixture(t);

  // Initialize two workspaces in SQLite
  server.store.saveWorkspace({
    id: 'ws_alpha',
    name: 'Alpha Workspace',
    rootDir: '/tmp/ws_alpha',
    activeTerminalId: 'alpha-t1'
  });
  server.store.saveWorkspace({
    id: 'ws_beta',
    name: 'Beta Workspace',
    rootDir: '/tmp/ws_beta',
    activeTerminalId: 'beta-t1'
  });

  // Switch to Workspace Alpha
  server.activeWorkspaceId = 'ws_alpha';

  // Upload and approve skill in Workspace Alpha
  await installSkill('cross-ws', 'Cross workspace test', 'alpha content');

  // Verify projection on disk for all CLIs
  for (const cli of ['claude', 'gemini', 'codex']) {
    assert(fs.existsSync(cliSkillFile(cli, 'cross-ws')), `File must exist for ${cli}`);
    assert.match(fs.readFileSync(cliSkillFile(cli, 'cross-ws'), 'utf8'), /alpha content/);
  }

  // Switch to Workspace Beta
  server.activeWorkspaceId = 'ws_beta';

  // Read state in Workspace Beta: skill must be visible and active
  const betaState = await api('GET');
  const betaSkill = betaState.skills.find(s => s.name === 'cross-ws');
  assert(betaSkill, 'Skill must be present in Workspace Beta');
  assert.equal(betaSkill.enabled, true);
  assert.equal(betaSkill.sync.claude.status, 'synced');
  assert.equal(betaSkill.sync.gemini.status, 'synced');
  assert.equal(betaSkill.sync.codex.status, 'synced');

  // Toggle CLI switch from Workspace Beta (disable codex)
  await api('PATCH', '/cross-ws', { cli: { codex: false } });
  assert(!fs.existsSync(cliSkillFile('codex', 'cross-ws')), 'Codex copy must be removed after disable');
  assert(fs.existsSync(cliSkillFile('gemini', 'cross-ws')), 'Gemini copy must remain');

  // Switch back to Workspace Alpha and verify change persists globally
  server.activeWorkspaceId = 'ws_alpha';
  const alphaState = await api('GET');
  const alphaSkill = alphaState.skills.find(s => s.name === 'cross-ws');
  assert.equal(alphaSkill.cli.codex, false, 'Switch change made in Beta must persist in Alpha');
});

// =========================================================================
// TEST 3: New and Existing Sessions (Staleness & Fresh Restart)
// =========================================================================
test('3. New and existing sessions: staleness detection and fresh restart', async t => {
  const { server, api, installSkill } = createQaFixture(t);
  const tm = server.terminalManager;

  // Start existing terminal instance
  process.env.WORKBENCH_GEMINI_BIN = server.cliOverrides.gemini;
  tm.createInstance({ id: 'gemini-existing', profileId: 'gemini' });
  tm.startTerminal('gemini-existing');
  await delay(600);

  // Initial state: not stale
  const s0 = (await api('GET')).sessions.find(s => s.id === 'gemini-existing');
  assert(s0, 'Existing session must be tracked in sessions list');
  assert.equal(s0.stale, false, 'New terminal should not be stale initially');

  // Now install a new skill
  await installSkill('dynamic-skill', 'Dynamic Skill', 'dynamically added');

  // Existing session should now be stale
  const s1 = (await api('GET')).sessions.find(s => s.id === 'gemini-existing');
  assert.equal(s1.stale, true, 'Existing session must become stale after skill change');

  // Start a new session after the skill was added
  process.env.WORKBENCH_CLAUDE_BIN = server.cliOverrides.claude;
  tm.createInstance({ id: 'claude-new', profileId: 'claude' });
  tm.startTerminal('claude-new');
  await delay(600);

  // New session captures updated signature at launch -> stale: false
  const s2 = (await api('GET')).sessions.find(s => s.id === 'claude-new');
  assert(s2, 'New session must be tracked');
  assert.equal(s2.stale, false, 'Session started after skill change must not be stale');

  // Wait for gemini-existing to be idle (1.5s quiet)
  await delay(2000);
  const s1Idle = (await api('GET')).sessions.find(s => s.id === 'gemini-existing');
  assert.equal(s1Idle.idle, true, 'Session should be idle');

  // Restart stale idle session via API
  const restartRes = await api('POST', '/restart-idle', { ids: ['gemini-existing'] });
  assert.deepEqual(restartRes.restarted, ['gemini-existing']);
  assert.deepEqual(restartRes.skipped, []);

  await delay(700);
  const s1After = (await api('GET')).sessions.find(s => s.id === 'gemini-existing');
  assert.equal(s1After.stale, false, 'Restarted session must no longer be stale');
});

// =========================================================================
// TEST 4: Busy Agent Preservation
// =========================================================================
test('4. Busy agent preservation: busy sessions are skipped during restart-idle', async t => {
  const { server, api, installSkill } = createQaFixture(t);
  const tm = server.terminalManager;

  // Launch two terminals: one that will be busy, one idle
  process.env.WORKBENCH_GEMINI_BIN = server.cliOverrides.gemini;
  process.env.WORKBENCH_CLAUDE_BIN = server.cliOverrides.claude;

  tm.createInstance({ id: 'agent-busy', profileId: 'gemini' });
  tm.startTerminal('agent-busy');
  tm.createInstance({ id: 'agent-idle', profileId: 'claude' });
  tm.startTerminal('agent-idle');
  await delay(600);

  // Add skill to make both stale
  await installSkill('busy-test-skill', 'Busy check', 'content');

  // Allow agent-idle to quiet down past 1500ms
  await delay(2000);

  // Keep agent-busy active by simulating user input / activity right now
  const busyTerm = tm.terminals.get('agent-busy');
  busyTerm.lastUserInputAt = Date.now();
  busyTerm.geminiTitleState = 'busy';

  const snapshot = await api('GET');
  const busySess = snapshot.sessions.find(s => s.id === 'agent-busy');
  const idleSess = snapshot.sessions.find(s => s.id === 'agent-idle');

  assert.equal(busySess.stale, true, 'Busy agent is stale');
  assert.equal(busySess.idle, false, 'Busy agent must NOT be marked idle');
  assert.equal(idleSess.stale, true, 'Idle agent is stale');
  assert.equal(idleSess.idle, true, 'Idle agent must be marked idle');

  const busyPidBefore = tm.getStatus('agent-busy').pid;

  // Attempt to restart both
  const restartRes = await api('POST', '/restart-idle', { ids: ['agent-busy', 'agent-idle'] });
  assert.deepEqual(restartRes.skipped, ['agent-busy'], 'Busy agent MUST be skipped');
  assert.deepEqual(restartRes.restarted, ['agent-idle'], 'Idle agent should be restarted');

  // Verify busy agent PID did not change (process was not killed or restarted)
  const busyPidAfter = tm.getStatus('agent-busy').pid;
  assert.equal(busyPidAfter, busyPidBefore, 'Busy agent PID must remain intact');
  assert.equal(tm.getStatus('agent-busy').status, 'RUNNING', 'Busy agent must still be RUNNING');
});

// =========================================================================
// TEST 5: Conflicts (Personal Skills, Local Modifications & Links)
// =========================================================================
test('5. Conflicts: personal skills, local edits, and symlinks survive reconciliation & cleanup', async t => {
  const { server, scratchHome, api, installSkill, cliSkillFile } = createQaFixture(t);

  // 5a: Pre-existing personal skill without OrcheDev receipt
  const codexPersonalDir = path.dirname(cliSkillFile('codex', 'conflict-demo'));
  fs.mkdirSync(codexPersonalDir, { recursive: true });
  fs.writeFileSync(cliSkillFile('codex', 'conflict-demo'), '# My Personal Codex Skill (Do Not Overwrite)');

  // Upload and approve conflict-demo
  const installRes = await installSkill('conflict-demo', 'Conflict Demo', 'orchedev managed body');

  // Verify Codex reported conflict, but Claude and Gemini synced
  const skill = installRes.skills.find(s => s.name === 'conflict-demo');
  assert.equal(skill.sync.codex.status, 'conflict');
  assert.equal(skill.sync.claude.status, 'synced');
  assert.equal(skill.sync.gemini.status, 'synced');

  // Verify Codex personal file was preserved verbatim
  assert.equal(
    fs.readFileSync(cliSkillFile('codex', 'conflict-demo'), 'utf8'),
    '# My Personal Codex Skill (Do Not Overwrite)',
    'Personal skill on disk must NOT be overwritten'
  );

  // 5b: Locally edited managed file
  // Modify Gemini's managed file directly
  fs.writeFileSync(cliSkillFile('gemini', 'conflict-demo'), 'locally edited by user');

  // Reconcile
  const reconRes = await api('POST', '/reconcile', {});
  const reconSkill = reconRes.skills.find(s => s.name === 'conflict-demo');
  assert.equal(reconSkill.sync.gemini.status, 'conflict');
  assert.equal(
    fs.readFileSync(cliSkillFile('gemini', 'conflict-demo'), 'utf8'),
    'locally edited by user',
    'Locally edited file must survive reconciliation'
  );

  // 5c: Cleanup / delete preserves conflicting and personal files
  await api('DELETE', '/conflict-demo');
  assert(!fs.existsSync(cliSkillFile('claude', 'conflict-demo')), 'Managed unmodified copy should be deleted');
  assert.equal(
    fs.readFileSync(cliSkillFile('codex', 'conflict-demo'), 'utf8'),
    '# My Personal Codex Skill (Do Not Overwrite)',
    'Personal copy must survive skill deletion'
  );
  assert.equal(
    fs.readFileSync(cliSkillFile('gemini', 'conflict-demo'), 'utf8'),
    'locally edited by user',
    'Locally edited copy must survive skill deletion'
  );
});

// =========================================================================
// TEST 6: Unapproved Content & Gemini Guard Policy
// =========================================================================
test('6. Unapproved content isolation, version hash safety and Sleep Mode guard evaluation', async t => {
  const { server, scratchHome, api, cliSkillFile } = createQaFixture(t);

  // 6a: Upload skill but do NOT approve
  const stageRes = await api('POST', '', upload('unapproved-demo', 'Unapproved', 'secret content'));
  assert.equal(stageRes.staged, 'unapproved-demo');
  const stagedSkill = stageRes.skills.find(s => s.name === 'unapproved-demo');
  assert(stagedSkill.pending, 'Skill must be in pending');
  assert.equal(stagedSkill.active, null, 'Active version must be null');

  // Ensure no CLI directories received the skill
  for (const cli of ['claude', 'gemini', 'codex']) {
    assert(!fs.existsSync(cliSkillFile(cli, 'unapproved-demo')), `Unapproved skill must NOT exist for ${cli}`);
  }

  // 6b: Forged hash on approval is rejected with 409
  await api('POST', '/unapproved-demo/approve', { hash: 'forged_sha256_hash_1234567890' }, 409);

  // 6c: Discard pending removes staged version without residue
  await api('DELETE', '/unapproved-demo/pending');
  const afterDiscard = await api('GET');
  assert.equal(afterDiscard.skills.find(s => s.name === 'unapproved-demo'), undefined);

  // 6d: Gemini Guard Policy in Sleep Mode
  // Approve a valid skill FIRST
  const stage = await api('POST', '', upload('guard-demo', 'Guard Test', 'instructions'));
  const approved = await api('POST', '/guard-demo/approve', { hash: stage.skills.find(s => s.name === 'guard-demo').pending.hash });

  // Start terminal AFTER approval so its launch snapshot has guard-demo
  process.env.WORKBENCH_GEMINI_BIN = server.cliOverrides.gemini;
  server.terminalManager.createInstance({ id: 'gemini-guard-1', profileId: 'gemini' });
  server.terminalManager.startTerminal('gemini-guard-1');
  await delay(600);

  const context = {
    sleepMode: true,
    trustedSkill: (name, source) => server.globalSkills.trusted('gemini-guard-1', name, source)
  };

  const geminiTarget = cliSkillFile('gemini', 'guard-demo');

  // Bare skill name with no path -> ESCALATE (never approve on name alone)
  assert.equal(evaluate('Activate Skill "guard-demo"\r\nDo you want to proceed?\r\n1. Allow once', context).decision, 'ESCALATE');

  // Wrong or untrusted location -> ESCALATE
  assert.equal(evaluate(`Activate Skill "guard-demo"\r\nLocation: /fake/path/SKILL.md\r\n1. Allow once`, context).decision, 'ESCALATE');

  // Valid location with matching approved receipt and launch signature -> AUTO_APPROVE
  assert.equal(evaluate(`Activate Skill "guard-demo"\r\nLocation: ${geminiTarget}\r\n1. Allow once`, context).decision, 'AUTO_APPROVE');

  // If local file is tampered with -> ESCALATE
  fs.writeFileSync(geminiTarget, 'tampered content');
  assert.equal(evaluate(`Activate Skill "guard-demo"\r\nLocation: ${geminiTarget}\r\n1. Allow once`, context).decision, 'ESCALATE');
});

// =========================================================================
// TEST 7: Cleanup & Staging Directory Safety
// =========================================================================
test('7. Cleanup: atomic staging temp directories leave no orphan files on disk', async t => {
  const { scratchHome, api, installSkill, cliSkillFile } = createQaFixture(t);

  await installSkill('cleanup-test', 'Cleanup check', 'body');
  for (const cli of ['claude', 'gemini', 'codex']) {
    assert(fs.existsSync(cliSkillFile(cli, 'cleanup-test')));
    const parent = path.dirname(path.dirname(cliSkillFile(cli, 'cleanup-test')));
    // Check that no temporary staging folders like .orchedev-* were left behind
    const tempOrphans = fs.readdirSync(parent).filter(f => f.startsWith('.orchedev-') && f !== '.orchedev-managed');
    assert.equal(tempOrphans.length, 0, `No staging directories should be orphaned in ${parent}`);
  }

  // Delete skill
  await api('DELETE', '/cleanup-test');
  for (const cli of ['claude', 'gemini', 'codex']) {
    assert(!fs.existsSync(cliSkillFile(cli, 'cleanup-test')), 'Skill folder must be deleted');
  }
});
