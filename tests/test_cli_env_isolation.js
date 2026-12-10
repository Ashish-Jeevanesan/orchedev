// tests/test_cli_env_isolation.js
// Unit and integration tests for CLI environment isolation, stub agent integration,
// foreign server instance registration guards, and provenance cleanup (BUG-034 / A1-A5).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSpawnEnv, TerminalManager } from '../server/terminal_manager.js';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';
import { runCleanup } from '../scripts/cleanup-test-leftovers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${desc}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`);
  }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function run() {
  console.log('\n===============================================================');
  console.log('  BUG-034: CLI Environment Isolation & Foreign Instance Guard');
  console.log('===============================================================\n');

  const { homeDir: testHome, cleanup: cleanupHome } = makeTempHome('iso_test_');
  const realHome = os.homedir();
  const testTmp = path.join(testHome, 'tmp');
  fs.mkdirSync(testTmp, { recursive: true });

  try {
    // ── 1. Pure buildSpawnEnv in isolated home (A1) ───────────────────────────
    console.log('[Test 1] Pure buildSpawnEnv in isolated home');
    const isolatedEnv = buildSpawnEnv({
      baseEnv: {
        ...process.env,
        WORKBENCH_TOKEN: 'secret',
        CLAUDE_CODE_SESSION: 'outer-session',
        HOME: realHome,
        UserProfile: realHome,
        temp: os.tmpdir()
      },
      configEnv: { CUSTOM_VAR: 'hello' },
      homeDir: testHome,
      realHome,
      tempDir: testTmp,
      instanceId: 'server-uuid-1'
    });

    assert(isolatedEnv.HOME === testHome, 'HOME redirected to testHome');
    assert(isolatedEnv.USERPROFILE === testHome, 'USERPROFILE redirected to testHome');
    assert(isolatedEnv.GEMINI_CLI_HOME === testHome, 'GEMINI_CLI_HOME redirected to testHome');
    assert(isolatedEnv.CLAUDE_CONFIG_DIR === path.join(testHome, '.claude'), 'CLAUDE_CONFIG_DIR set inside testHome');
    assert(isolatedEnv.TEMP === testTmp, 'TEMP redirected to isolated tempDir');
    assert(isolatedEnv.TMP === testTmp, 'TMP redirected to isolated tempDir');
    assert(isolatedEnv.CUSTOM_VAR === 'hello', 'configEnv preserved');
    assert(isolatedEnv.ORCHEDEV_INSTANCE_ID === 'server-uuid-1', 'ORCHEDEV_INSTANCE_ID set to instanceId');
    assert(!('WORKBENCH_TOKEN' in isolatedEnv), 'WORKBENCH_TOKEN stripped');
    assert(!('CLAUDE_CODE_SESSION' in isolatedEnv), 'CLAUDE_CODE_* stripped');
    if (process.platform === 'win32') {
      assert(isolatedEnv.APPDATA === path.join(testHome, 'AppData', 'Roaming'), 'APPDATA redirected to testHome');
      assert(isolatedEnv.LOCALAPPDATA === path.join(testHome, 'AppData', 'Local'), 'LOCALAPPDATA redirected to testHome');
    }

    // ── 2. Real-home parity (A1 / R15c) ───────────────────────────────────────
    console.log('\n[Test 2] Real-home parity (homeDir === realHome)');
    const fakeBase = {
      PATH: 'C:\\Windows',
      USERPROFILE: realHome,
      HOME: realHome,
      WORKBENCH_TOKEN: 'secret-token',
      CLAUDE_CODE_ENTRY: 'nested',
      OTHER: 'val'
    };
    const realHomeEnv = buildSpawnEnv({
      baseEnv: fakeBase,
      configEnv: { EXTRA: '1' },
      homeDir: realHome,
      realHome,
      instanceId: 'inst-123'
    });

    assert(realHomeEnv.USERPROFILE === realHome, 'Real home run leaves USERPROFILE unchanged');
    assert(realHomeEnv.HOME === realHome, 'Real home run leaves HOME unchanged');
    assert(!('WORKBENCH_TOKEN' in realHomeEnv), 'Stripped keys still removed in real home');
    assert(!('CLAUDE_CODE_ENTRY' in realHomeEnv), 'CLAUDE_CODE_* stripped in real home');
    assert(realHomeEnv.EXTRA === '1', 'configEnv added in real home');
    assert(realHomeEnv.ORCHEDEV_INSTANCE_ID === 'inst-123', 'ORCHEDEV_INSTANCE_ID added in real home');
    assert(realHomeEnv.OTHER === 'val', 'Arbitrary baseEnv variables preserved');

    // A1 parity (Apollo): the real-home env equals the pre-BUG-034 computation plus the instance ID.
    const oldComputation = { ...fakeBase };
    for (const key of ['WORKBENCH_TOKEN', 'WORKBENCH_PORT', 'WORKBENCH_AGENT_ID', 'WORKBENCH_PROJECT_CWD', 'WORKBENCH_MCP_BRIDGE', 'ORCHEDEV_DESKTOP', 'GEMINI_CLI', 'GEMINI_CLI_IN_SHELL']) delete oldComputation[key];
    for (const key of Object.keys(oldComputation)) if (key.startsWith('CLAUDE_CODE_')) delete oldComputation[key];
    Object.assign(oldComputation, { EXTRA: '1', ORCHEDEV_INSTANCE_ID: 'inst-123' });
    const sortObj = (o) => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));
    assert(sortObj(realHomeEnv) === sortObj(oldComputation), 'Real home env is exactly the pre-change env plus ORCHEDEV_INSTANCE_ID');

    // Apollo: an inherited instance ID (server started inside a live OrcheDev terminal) is never passed on.
    const inheritedOwn = buildSpawnEnv({ baseEnv: { ...fakeBase, ORCHEDEV_INSTANCE_ID: 'live-app-id' }, homeDir: realHome, realHome, instanceId: 'test-server-id' });
    assert(inheritedOwn.ORCHEDEV_INSTANCE_ID === 'test-server-id', 'Inherited ORCHEDEV_INSTANCE_ID replaced by our own');
    const inheritedNone = buildSpawnEnv({ baseEnv: { ...fakeBase, Orchedev_Instance_Id: 'live-app-id' }, homeDir: realHome, realHome, instanceId: null });
    assert(!Object.keys(inheritedNone).some(k => k.toUpperCase() === 'ORCHEDEV_INSTANCE_ID'), 'Inherited ORCHEDEV_INSTANCE_ID dropped when this manager has none');

    // ── 3. Gemini extension manifest has NO instanceId (A2) ───────────────────
    console.log('\n[Test 3] Gemini extension manifest has NO instanceId');
    const tm = new TerminalManager({
      cwd: ROOT,
      homeDir: testHome,
      tempDir: testTmp,
      serverInstanceId: 'my-instance-id'
    });
    const geminiEntry = tm._geminiEntry('gemini', ROOT);
    assert(geminiEntry.env === undefined || !('ORCHEDEV_INSTANCE_ID' in (geminiEntry.env || {})),
      'Gemini extension manifest entry carries NO ORCHEDEV_INSTANCE_ID');

    // ── 4. Claude MCP config DOES carry instanceId (A2) ───────────────────────
    console.log('\n[Test 4] Claude MCP config carries serverInstanceId in env map');
    tm.workbenchPort = 12345;
    tm.sessionToken = 'test-token';
    const claudeConfig = tm.getTerminalConfig('claude');
    const mcpConfigPath = tm._claudeConfigPath('claude');
    assert(fs.existsSync(mcpConfigPath), 'Claude MCP config file written');
    const mcpJson = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
    assert(mcpJson.mcpServers.workbench.env?.ORCHEDEV_INSTANCE_ID === 'my-instance-id',
      'Claude MCP config mcpServers.workbench.env carries ORCHEDEV_INSTANCE_ID');

    // ── 5. TempDir harmonization (R10) ────────────────────────────────────────
    console.log('\n[Test 5] TempDir harmonization');
    const srv = new WorkbenchServer({
      cwd: ROOT,
      homeDir: testHome
    });
    assert(srv.tempDir === path.join(testHome, 'tmp'), 'WorkbenchServer defaults tempDir to <homeDir>/tmp when isolated');
    assert(srv.terminalManager.tempDir === path.join(testHome, 'tmp'), 'TerminalManager receives harmonized tempDir');
    assert(srv.terminalManager._claudeTempFile('test', 'claude').startsWith(path.join(testHome, 'tmp')),
      '_claudeTempFile writes under isolated tempDir');

    // ── 6. Full-screen stub CLI behavior (A5) ─────────────────────────────────
    console.log('\n[Test 6] Full-screen stub CLI behavior');
    const stubScript = path.join(ROOT, 'tests', 'helpers', 'stub_cli.mjs');
    assert(fs.existsSync(stubScript), 'stub_cli.mjs exists');

    // 6.1 Test exit codes
    const childExit3 = spawn(process.execPath, [stubScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    childExit3.stdin.write('exit 3\n');
    const exitCode3 = await new Promise((res) => childExit3.on('exit', res));
    assert(exitCode3 === 3, `stub_cli exit 3 exits with code 3 (got ${exitCode3})`);

    // 6.2 Test env probe on demand
    const childEnv = spawn(process.execPath, [stubScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: testHome,
        USERPROFILE: testHome,
        GEMINI_CLI_HOME: testHome,
        CLAUDE_CONFIG_DIR: path.join(testHome, '.claude'),
        TEMP: testTmp,
        TMP: testTmp,
        ORCHEDEV_INSTANCE_ID: 'stub-probe-id'
      }
    });

    let probeOut = '';
    childEnv.stdout.on('data', d => { probeOut += d.toString(); });
    childEnv.stdin.write('env\nexit 0\n');
    await new Promise(res => childEnv.on('exit', res));

    const jsonMatch = probeOut.match(/\{[\s\S]*"ORCHEDEV_INSTANCE_ID"[\s\S]*\}/);
    assert(jsonMatch !== null, 'stub_cli returned JSON env probe');
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      assert(parsed.ORCHEDEV_INSTANCE_ID === 'stub-probe-id', 'probe contains matching ORCHEDEV_INSTANCE_ID');
      assert(parsed.HOME === testHome, 'probe contains isolated HOME');
      assert(parsed.USERPROFILE === testHome, 'probe contains isolated USERPROFILE');
      assert(parsed.GEMINI_CLI_HOME === testHome, 'probe contains isolated GEMINI_CLI_HOME');
    }

    // ── 7. POST /api/intercom/register instanceId guard (R9 / R15b) ───────────
    console.log('\n[Test 7] POST /api/intercom/register instanceId guard');
    const testServer = new WorkbenchServer({
      cwd: testHome,
      homeDir: testHome,
      port: 0
    });
    const { port, sessionToken } = await testServer.start();
    const serverInstanceId = testServer.serverInstanceId;
    assert(typeof serverInstanceId === 'string' && serverInstanceId.length > 0, 'Server generated serverInstanceId');

    try {
      // 7.1 Matching instanceId -> 200
      const rMatch = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
        body: JSON.stringify({
          agentId: 'claude',
          sessionId: 's-match',
          instanceId: serverInstanceId
        })
      });
      assert(rMatch.status === 200, 'Registration with matching instanceId succeeds (200)');

      // 7.2 Missing instanceId -> 200 (backwards compatibility)
      const rMissing = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
        body: JSON.stringify({
          agentId: 'gemini',
          sessionId: 's-missing'
        })
      });
      assert(rMissing.status === 200, 'Registration with missing instanceId succeeds (200 back-compat)');

      // 7.3 Foreign instanceId -> 403 ERR_FOREIGN_INSTANCE
      const rForeign = await fetch(`http://127.0.0.1:${port}/api/intercom/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
        body: JSON.stringify({
          agentId: 'gemini',
          sessionId: 's-foreign',
          instanceId: 'foreign-server-id-999'
        })
      });
      assert(rForeign.status === 403, 'Registration with foreign instanceId rejected with 403');
      const errBody = await rForeign.json();
      assert(errBody.code === 'ERR_FOREIGN_INSTANCE', 'Response code is ERR_FOREIGN_INSTANCE');

    } finally {
      await testServer.shutdown();
    }

    // ── 8. Cleanup script dry-run & provenance on fake home (R13 / R15d) ──────
    console.log('\n[Test 8] Cleanup script provenance & dry-run on fake home');
    const fakeHome = path.join(testHome, 'fake_home_test8');
    const fakeTemp = path.join(testHome, 'fake_temp_test8');
    const fakeGeminiTmp = path.join(fakeHome, '.gemini', 'tmp');
    const deadDir = path.join(fakeGeminiTmp, 'dead-test-project');
    const liveDir = path.join(fakeGeminiTmp, 'live-user-project');
    const unmarkDir = path.join(fakeGeminiTmp, 'unmarked-project');

    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeTemp, { recursive: true });
    fs.mkdirSync(deadDir, { recursive: true });
    fs.mkdirSync(liveDir, { recursive: true });
    fs.mkdirSync(unmarkDir, { recursive: true });

    // deadDir points to deleted temp folder
    fs.writeFileSync(path.join(deadDir, '.project_root'), path.join(fakeTemp, 'deleted_folder_123'));
    // liveDir points to existing folder
    const liveTarget = path.join(fakeHome, 'real-project');
    fs.mkdirSync(liveTarget, { recursive: true });
    fs.writeFileSync(path.join(liveDir, '.project_root'), liveTarget);

    // Dry-run
    const dryRunRes = await runCleanup({ homeDir: fakeHome, tempDir: fakeTemp, yes: false });
    assert(dryRunRes.candidates.length === 1, `Cleanup dry-run found exactly 1 candidate (got ${dryRunRes.candidates.length})`);
    assert(dryRunRes.candidates[0].path === deadDir, 'Cleanup dry-run targeted deadDir only');
    assert(dryRunRes.deleted === 0, 'Dry-run deleted 0 files');
    assert(fs.existsSync(deadDir), 'deadDir still exists after dry-run');

    // Live deletion with --yes
    const liveCleanRes = await runCleanup({ homeDir: fakeHome, tempDir: fakeTemp, yes: true });
    assert(liveCleanRes.deleted === 1, 'Cleanup with yes deleted exactly 1 directory');
    assert(!fs.existsSync(deadDir), 'deadDir was removed');
    assert(fs.existsSync(liveDir), 'liveDir was preserved');
    assert(fs.existsSync(unmarkDir), 'unmarkDir without .project_root was preserved');
    assert(fs.existsSync(liveTarget), 'target real project folder was preserved');

  } finally {
    cleanupHome();
  }

  console.log(`\n===============================================================`);
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log(`===============================================================`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal error in tests/test_cli_env_isolation.js:', err);
  process.exit(1);
});
