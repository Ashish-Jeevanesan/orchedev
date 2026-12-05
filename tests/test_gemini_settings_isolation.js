// tests/test_gemini_settings_isolation.js
// Verification suite for BUG-013: Gemini settings isolation & Gemini extension mechanism.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import { TerminalManager } from '../server/terminal_manager.js';
import { WorkbenchServer } from '../server/server.js';
import { logger } from '../server/logger.js';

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

async function runTests() {
  console.log('===============================================================');
  console.log('  Testing Gemini Settings Isolation (Extension Mechanism)');
  console.log('===============================================================');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_ext_iso_'));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeProject = path.join(tmpRoot, 'project');
  const geminiDir = path.join(fakeHome, '.gemini');
  const userSettingsPath = path.join(geminiDir, 'settings.json');
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.mkdirSync(fakeProject, { recursive: true });

  // Initial user settings content
  const initialUserSettings = JSON.stringify({
    theme: 'dark',
    custom_user_key: 'custom_value',
    mcpServers: {
      user_tool_alpha: {
        command: 'my-alpha-tool',
        args: ['--serve']
      }
    }
  }, null, 2);
  fs.writeFileSync(userSettingsPath, initialUserSettings, 'utf8');
  const initialStat = fs.statSync(userSettingsPath);

  try {
    // ──────────────────────────────────────────────────────────────────────────
    // 1. Spawn writes extension with only that terminal's entry and no system defaults
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 1] Gemini extension creation and spawn env');
    const profileStorePath = path.join(tmpRoot, 'profiles.json');
    const tm = new TerminalManager({
      cwd: fakeProject,
      profileStorePath,
      homeDir: fakeHome,
      geminiSettingsPath: userSettingsPath
    });
    tm.setWorkbenchConnection({ port: 62100, sessionToken: 'k'.repeat(48) });

    const g1Config = tm.getTerminalConfig('gemini', fakeProject);
    const extPath = tm._geminiExtensionPath();

    assert(!g1Config.env?.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, 'No GEMINI_CLI_SYSTEM_DEFAULTS_PATH in spawn env');
    assert(fs.existsSync(extPath), 'Extension manifest exists at ~/.gemini/extensions/orchedev-workbench/gemini-extension.json');

    const ext1 = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(ext1.name === 'orchedev-workbench' && ext1.version === '1.0.0', 'Extension metadata matches orchestrator name and version');
    assert(ext1.mcpServers && Object.keys(ext1.mcpServers).length === 1, 'Extension contains only 1 MCP server initially');
    assert(Boolean(ext1.mcpServers.workbench), 'Extension contains "workbench" entry for primary terminal');
    assert(g1Config.args.includes('--allowed-mcp-server-names') && g1Config.args.includes('workbench'), 'Primary terminal allowed-mcp-server-names restricted to "workbench"');

    // ──────────────────────────────────────────────────────────────────────────
    // 2. Second terminal adds workbench-gemini-2 with no cross-talk
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 2] Multi-terminal extension coexistence');
    const gem2 = tm.createInstance({ profileId: 'gemini', name: 'Atlas-Assistant' });
    const g2Config = tm.getTerminalConfig(gem2.id, fakeProject);

    assert(!g2Config.env?.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, 'No GEMINI_CLI_SYSTEM_DEFAULTS_PATH in gemini-2 spawn env');
    assert(g2Config.args.includes('workbench-gemini-2') && !g2Config.args.includes('workbench'), 'gemini-2 allowed-mcp-server-names restricted to "workbench-gemini-2"');

    const ext2 = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(Object.keys(ext2.mcpServers).length === 2, 'Extension now holds exactly 2 entries');
    assert(Boolean(ext2.mcpServers.workbench), 'Extension preserves primary "workbench" entry');
    assert(Boolean(ext2.mcpServers['workbench-gemini-2']), 'Extension includes "workbench-gemini-2"');

    // ──────────────────────────────────────────────────────────────────────────
    // 3. Exit removes only that entry; shutdown removes the folder
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 3] Terminal exit and shutdown lifecycle');
    tm._cleanupTerminalConfig(gem2.id, null, fakeProject);

    assert(fs.existsSync(extPath), 'Extension file still exists after gemini-2 exit because primary is active');
    const extAfterExit = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    assert(Boolean(extAfterExit.mcpServers.workbench), 'Primary "workbench" entry remains after gemini-2 exit');
    assert(!extAfterExit.mcpServers['workbench-gemini-2'], '"workbench-gemini-2" entry was removed on exit');

    await tm.shutdownAll();
    assert(!fs.existsSync(tm._geminiExtensionDir()), 'orchedev-workbench extension directory is completely removed on shutdown');

    // ──────────────────────────────────────────────────────────────────────────
    // 4. ~/.gemini/settings.json is byte-for-byte unchanged
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 4] ~/.gemini/settings.json immutability');
    const currentSettings = fs.readFileSync(userSettingsPath, 'utf8');
    assert(currentSettings === initialUserSettings, 'User settings file byte-for-byte unchanged throughout terminal lifecycle');
    const postShutdownStat = fs.statSync(userSettingsPath);
    assert(postShutdownStat.mtimeMs === initialStat.mtimeMs, 'User settings file mtime strictly preserved');

    // ──────────────────────────────────────────────────────────────────────────
    // 5. Startup migration still removes only workbench* keys and preserves mtime
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 5] Startup migration of legacy keys');
    const legacyPath = path.join(geminiDir, 'settings_legacy.json');
    fs.writeFileSync(legacyPath, JSON.stringify({
      theme: 'system',
      mcpServers: {
        workbench: { command: 'node', args: ['bridge.js'] },
        'workbench-gemini-2': { command: 'node', args: ['bridge.js'] },
        my_persistent_tool: { command: 'node', args: ['tool.js'] }
      }
    }, null, 2), 'utf8');

    const migratorTm = new TerminalManager({
      cwd: fakeProject,
      profileStorePath,
      homeDir: fakeHome,
      geminiSettingsPath: legacyPath
    });

    const migrated = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    assert(!migrated.mcpServers.workbench, 'Legacy migration removed "workbench"');
    assert(!migrated.mcpServers['workbench-gemini-2'], 'Legacy migration removed "workbench-gemini-2"');
    assert(Boolean(migrated.mcpServers.my_persistent_tool), 'Legacy migration preserved "my_persistent_tool"');
    assert(migrated.theme === 'system', 'Legacy migration preserved top-level keys');

    const cleanStatBefore = fs.statSync(legacyPath);
    const ranAgain = migratorTm.migrateLegacyGeminiSettings();
    const cleanStatAfter = fs.statSync(legacyPath);
    assert(ranAgain === false, 'migrateLegacyGeminiSettings returns false when no legacy keys exist');
    assert(cleanStatBefore.mtimeMs === cleanStatAfter.mtimeMs, 'mtime preserved when clean');

    // ──────────────────────────────────────────────────────────────────────────
    // 6. There is no self-heal timer and no ensureGeminiMcpSettingsAlive
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 6] Absence of self-heal timer');
    assert(typeof tm.ensureGeminiMcpSettingsAlive === 'undefined', 'ensureGeminiMcpSettingsAlive is undefined');

    const server = new WorkbenchServer({
      cwd: fakeProject,
      port: 0,
      homeDir: fakeHome,
      dispatch: false,
      usageScan: false,
      agentApproval: 'auto'
    });
    const { port } = await server.start();
    assert(server._geminiMcpHealthInterval === null, 'WorkbenchServer has no _geminiMcpHealthInterval');
    await server.shutdown();

    // ──────────────────────────────────────────────────────────────────────────
    // 7. Rewriting user settings from old snapshot does not affect extension file
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 7] Extension resilience against user settings rewrites');
    const tmRes = new TerminalManager({
      cwd: fakeProject,
      profileStorePath,
      homeDir: fakeHome,
      geminiSettingsPath: userSettingsPath
    });
    tmRes.setWorkbenchConnection({ port: 63000, sessionToken: 'r'.repeat(48) });
    tmRes.getTerminalConfig('gemini', fakeProject);

    // Simulate Gemini CLI rewriting ~/.gemini/settings.json
    fs.writeFileSync(userSettingsPath, JSON.stringify({ model: 'gemini-2.0-flash' }), 'utf8');

    const extRes = JSON.parse(fs.readFileSync(tmRes._geminiExtensionPath(), 'utf8'));
    assert(Boolean(extRes.mcpServers?.workbench), 'Extension file completely unaffected by ~/.gemini/settings.json overwrite');
    await tmRes.shutdownAll();

    // ──────────────────────────────────────────────────────────────────────────
    // 8. allowedExtensions warning fires when restricted
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 8] security.allowedExtensions detection');
    const restrictedSettingsPath = path.join(geminiDir, 'settings_restricted.json');
    fs.writeFileSync(restrictedSettingsPath, JSON.stringify({
      security: {
        allowedExtensions: ['another-company-extension']
      }
    }), 'utf8');

    let warnedLog = null;
    const originalWarn = logger.warn;
    logger.warn = (code, msg) => {
      if (code === 'TERMINAL:GEMINI_EXTENSION_BLOCKED') warnedLog = { code, msg };
      originalWarn(code, msg);
    };

    try {
      const tmRestricted = new TerminalManager({
        cwd: fakeProject,
        profileStorePath,
        homeDir: fakeHome,
        geminiSettingsPath: restrictedSettingsPath
      });
      tmRestricted.setWorkbenchConnection({ port: 64000, sessionToken: 'w'.repeat(48) });
      tmRestricted.getTerminalConfig('gemini', fakeProject);

      assert(Boolean(warnedLog), 'TERMINAL:GEMINI_EXTENSION_BLOCKED warning logged');
      assert(warnedLog?.msg?.includes('security.allowedExtensions'), 'Warning message explains security.allowedExtensions');
      await tmRestricted.shutdownAll();
    } finally {
      logger.warn = originalWarn;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // 9. Real Gemini CLI check (if gemini is on PATH)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Part 9] Real Gemini CLI extension load test');
    const tmLive = new TerminalManager({
      cwd: fakeProject,
      profileStorePath,
      homeDir: fakeHome,
      geminiSettingsPath: userSettingsPath
    });
    tmLive.setWorkbenchConnection({ port: 65111, sessionToken: 'l'.repeat(48) });
    tmLive.getTerminalConfig('gemini', fakeProject);

    try {
      const res = spawnSync('gemini', ['mcp', 'list'], {
        env: {
          ...process.env,
          GEMINI_CLI_HOME: fakeHome,
          HOME: fakeHome,
          USERPROFILE: fakeHome
        },
        cwd: fakeHome,
        shell: true,
        encoding: 'utf8',
        timeout: 10000
      });

      if (res.status === 0 || (res.stderr && res.stderr.includes('Configured MCP servers'))) {
        const output = (res.stdout || '') + (res.stderr || '');
        assert(output.includes('(from orchedev-workbench)'), 'Real Gemini CLI loads workbench from extension (from orchedev-workbench)');
        assert(!output.includes('Security Warning'), 'No "Security Warning" output from Gemini CLI');
      } else {
        console.log('  [SKIP] Gemini CLI returned non-zero or not installed');
      }
    } catch (e) {
      console.log('  [SKIP] Gemini CLI not available on system:', e.message);
    }
    await tmLive.shutdownAll();

  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('===============================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error('Test suite uncaught error:', e);
  process.exit(1);
});
