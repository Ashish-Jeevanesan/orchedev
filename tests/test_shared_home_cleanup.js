// tests/test_shared_home_cleanup.js
// Regression test for BUG-020:
// Shared home directory isolation and multi-server config cleanup protection.
// Verifies that:
// 1. Server A starts a gemini terminal and writes the extension to homeDir.
// 2. Server B on the same homeDir starts and shuts down: Server A's extension survives.
// 3. Server A shuts down: extension is removed.
// 4. Server A starts and writes extension; Server B starts and rewrites the extension;
//    Server A shuts down: Server B's extension survives.
// 5. Coexisting instances: Server A prunes only its own entry, leaving others intact.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { makeTempHome } from './helpers/temp_home.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GEMINI = path.join(__dirname, 'fixtures', 'fake_gemini_cli.js');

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

async function run() {
  console.log('===============================================================');
  console.log('  BUG-020: Shared Home Multi-Server Cleanup Safety Test');
  console.log('===============================================================\n');

  const { homeDir: tmpHome, cleanup: cleanupHome } = makeTempHome('bug020_shared_');
  const tmpProject = path.join(os.tmpdir(), `test_project_${Date.now()}`);
  fs.mkdirSync(tmpProject, { recursive: true });

  const oldEnv = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    WORKBENCH_GEMINI_BIN: process.env.WORKBENCH_GEMINI_BIN
  };

  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  process.env.LOCALAPPDATA = path.join(tmpHome, 'AppData', 'Local');
  process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');
  process.env.WORKBENCH_GEMINI_BIN = FAKE_GEMINI;

  const extDir = path.join(tmpHome, '.gemini', 'extensions', 'orchedev-workbench');
  const extPath = path.join(extDir, 'gemini-extension.json');

  try {
    // ──────────────────────────────────────────────────────────────────────────
    // Scenario 1 & 2: Server A starts Gemini terminal; Server B starts & shuts down
    // ──────────────────────────────────────────────────────────────────────────
    console.log('--- Scenario 1 & 2: Server A runs Gemini; Server B shuts down without deleting A ---');

    const serverA = new WorkbenchServer({
      cwd: tmpProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: false
    });
    const { port: portA, sessionToken: tokenA } = await serverA.start();
    const termA = serverA.terminalManager.startTerminal('gemini', { cwd: tmpProject });

    assert(fs.existsSync(extPath), '1.1 Extension manifest created at ~/.gemini/extensions/orchedev-workbench/gemini-extension.json');
    let extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers?.workbench !== undefined, '1.2 Manifest holds workbench entry');
    assert(extContent.mcpServers.workbench.args.includes(String(portA)), '1.3 Workbench entry carries Server A port');
    assert(extContent.mcpServers.workbench.args.includes(tokenA), '1.4 Workbench entry carries Server A session token');

    // Server B (e.g. raw TerminalManager without gemini terminal) on the same homeDir shuts down
    const tmB = new TerminalManager({ cwd: tmpProject, homeDir: tmpHome });
    await tmB.shutdownAll();

    assert(fs.existsSync(extPath), '2.1 Server B (TerminalManager) shutdown did not delete Server A extension file');
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers?.workbench?.args?.includes(String(portA)), '2.2 Server A entry remains intact with Server A port');

    // Server B as a WorkbenchServer with prePrepare: false starts and shuts down on the same homeDir
    const serverB_noGemini = new WorkbenchServer({
      cwd: tmpProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: false,
      prePrepare: false
    });
    await serverB_noGemini.start();
    await serverB_noGemini.shutdown();

    assert(fs.existsSync(extPath), '2.3 Server B (WorkbenchServer prePrepare: false) shutdown did not delete Server A extension');
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers?.workbench?.args?.includes(String(portA)), '2.4 Server A entry still intact after server B shutdown');

    // ──────────────────────────────────────────────────────────────────────────
    // Scenario 3: Server A shuts down: removed because Server A owned it
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Scenario 3: Server A shuts down and cleans up its own extension ---');

    await serverA.shutdown();
    assert(!fs.existsSync(extPath), '3.1 Extension file removed on Server A shutdown');
    assert(!fs.existsSync(extDir), '3.2 Extension directory removed when no server entries remain');

    // ──────────────────────────────────────────────────────────────────────────
    // Scenario 4: A shuts down after B rewrote the file: B's survives
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Scenario 4: Server A shuts down after Server B rewrote file: Server B survives ---');

    const serverA4 = new WorkbenchServer({
      cwd: tmpProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: false
    });
    const { port: portA4, sessionToken: tokenA4 } = await serverA4.start();
    serverA4.terminalManager.startTerminal('gemini', { cwd: tmpProject });

    assert(fs.existsSync(extPath), '4.1 Server A4 wrote extension');
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench.args.includes(String(portA4)), '4.2 Extension has Server A4 port');

    // Server B4 starts and rewrites extension with its own port and token
    const serverB4 = new WorkbenchServer({
      cwd: tmpProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: false
    });
    const { port: portB4, sessionToken: tokenB4 } = await serverB4.start();
    serverB4.terminalManager.startTerminal('gemini', { cwd: tmpProject });

    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench.args.includes(String(portB4)), '4.3 Extension now has Server B4 port');
    assert(extContent.mcpServers.workbench.args.includes(tokenB4), '4.4 Extension now has Server B4 session token');

    // Server A4 shuts down: must NOT delete Server B4's extension!
    await serverA4.shutdown();

    assert(fs.existsSync(extPath), '4.5 Server B4 extension survived Server A4 shutdown');
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench.args.includes(String(portB4)), '4.6 Extension still has Server B4 port');
    assert(extContent.mcpServers.workbench.args.includes(tokenB4), '4.7 Extension still has Server B4 session token');

    // Now Server B4 shuts down: should remove its own extension
    await serverB4.shutdown();
    assert(!fs.existsSync(extPath), '4.8 Extension removed after Server B4 shutdown');
    assert(!fs.existsSync(extDir), '4.9 Extension directory removed after final owner shuts down');

    // ──────────────────────────────────────────────────────────────────────────
    // Scenario 5: Multi-instance co-existence (different terminal IDs)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Scenario 5: Coexisting terminal entries (selective prune) ---');

    const serverMulti = new WorkbenchServer({
      cwd: tmpProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: false,
      prePrepare: false
    });
    const { port: portMulti, sessionToken: tokenMulti } = await serverMulti.start();
    serverMulti.terminalManager.setWorkbenchConnection({ port: portMulti, sessionToken: tokenMulti });

    // Server Multi writes 'workbench'
    serverMulti.terminalManager._writeGeminiExtension('gemini', tmpProject);

    // Another process writes an entry with a different port (simulating another server)
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    extContent.mcpServers['workbench-gemini-other'] = {
      command: process.execPath,
      args: [
        path.join(tmpProject, 'bridge.js'),
        '--agent', 'gemini-other',
        '--port', '99999',
        '--token', 'other_token_123',
        '--cwd', tmpProject
      ],
      trust: true,
      timeout: 900000
    };
    fs.writeFileSync(extPath, JSON.stringify(extContent, null, 2), 'utf8');

    // Server Multi shuts down
    await serverMulti.shutdown();

    assert(fs.existsSync(extPath), '5.1 Extension file still exists after Server Multi shutdown');
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench === undefined, '5.2 Server Multi "workbench" entry was cleanly pruned');
    assert(extContent.mcpServers['workbench-gemini-other'] !== undefined, '5.3 Other server entry was preserved');

    // Clean up remaining test file
    fs.rmSync(extDir, { recursive: true, force: true });

    // ──────────────────────────────────────────────────────────────────────────
    // Scenario 6: a normal second server (prePrepare on, as the app and every test start)
    // overwrites the running server's entry at start; on shutdown it puts it back.
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Scenario 6: second server overwrites then restores a running server\'s entry ---');

    const serverA6 = new WorkbenchServer({ cwd: tmpProject, homeDir: tmpHome, port: 0, usageScan: false, dispatch: false });
    const { port: portA6, sessionToken: tokenA6 } = await serverA6.start();
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench.args.includes(String(portA6)), '6.1 Server A6 wrote the extension at start');
    const claudeA6 = serverA6.terminalManager._claudeConfigPath('claude');
    serverA6.terminalManager.getTerminalConfig('claude', tmpProject);
    const claudeA6Before = fs.readFileSync(claudeA6, 'utf8');

    const serverB6 = new WorkbenchServer({ cwd: tmpProject, homeDir: tmpHome, port: 0, usageScan: false, dispatch: false });
    const { port: portB6 } = await serverB6.start();
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(extContent.mcpServers.workbench.args.includes(String(portB6)), '6.2 Server B6 overwrote the entry at start');
    const claudeB6 = serverB6.terminalManager._claudeConfigPath('claude');
    serverB6.terminalManager.getTerminalConfig('claude', tmpProject);
    assert(claudeB6 !== claudeA6, '6.3 Each server has its own Claude MCP config file in the temp folder');
    assert(serverB6.terminalManager._claudeSettingsPath('claude') !== serverA6.terminalManager._claudeSettingsPath('claude'), '6.4 Each server has its own Claude settings file in the temp folder');

    await serverB6.shutdown();
    assert(fs.existsSync(extPath), '6.5 Extension still exists after Server B6 shutdown');
    extContent = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    const a6Args = extContent.mcpServers?.workbench?.args || [];
    assert(a6Args.includes(String(portA6)) && a6Args.includes(tokenA6), '6.6 Server A6 entry (still running) was put back by Server B6 shutdown');
    assert(fs.existsSync(claudeA6) && fs.readFileSync(claudeA6, 'utf8') === claudeA6Before, '6.7 Server A6 Claude MCP config untouched by Server B6');
    assert(!fs.existsSync(claudeB6), '6.8 Server B6 removed its own Claude MCP config');

    // Dead owner: B7 overwrites A6's entry, A6 shuts down (skips, not its entry), then B7
    // shuts down: A6 is gone, so its stale entry is NOT put back and the extension is removed.
    const serverB7 = new WorkbenchServer({ cwd: tmpProject, homeDir: tmpHome, port: 0, usageScan: false, dispatch: false });
    await serverB7.start();
    await serverA6.shutdown();
    assert(fs.existsSync(extPath), '6.9 Server A6 shutdown left Server B7 entry alone');
    assert(!fs.existsSync(claudeA6), '6.10 Server A6 removed its own Claude MCP config');
    await serverB7.shutdown();
    assert(!fs.existsSync(extDir), '6.11 Stale entry of a stopped server is not put back; extension removed');

  } catch (err) {
    console.error('Test error:', err);
    failed++;
  } finally {
    // Restore environment
    for (const [k, v] of Object.entries(oldEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
    cleanupHome();
    try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`  RESULTS: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

run();
