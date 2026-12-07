// tests/test_theme_resources_mirror_updates.js
// Verification suite for:
// Item 1: ThemeService (System, Light, Dark cycling, storage persistence, effective theme)
// Item 2: ResourceGuard (RAM cap calculation, process tree aggregation, cap flag)
// Item 3: resolveClaudeProjectDir & transcript mirroring path resolution
// Item 4: Updates endpoints (/api/desktop/check-updates, update_status broadcast)
// (Item 5, desktop.log timestamps, is covered by the Rust unit test in src-tauri/src/server.rs.)

import fs from 'fs';
import os from 'os';
import path from 'path';
import { ThemeService } from '../public/js/theme_service.js';
import { ResourceGuard, parseProcessTable } from '../server/resource_guard.js';
import { WorkDispatcher } from '../server/work_dispatcher.js';
import { WorkbenchServer } from '../server/server.js';
import { resolveClaudeProjectDir, claudeProjectDirName } from '../server/cli_session_registry.js';
import { TerminalManager } from '../server/terminal_manager.js';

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
  console.log('--- Testing Item 1: ThemeService ---');

  // Test 1: ThemeService cycling & persistence
  {
    const store = new Map();
    const mockStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v))
    };

    const attrs = new Map();
    const mockRoot = {
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k)
    };

    let isDarkSystem = true;
    const mockMatchMedia = (query) => ({
      matches: isDarkSystem,
      addEventListener: () => {},
      removeEventListener: () => {}
    });

    const theme = new ThemeService({
      storage: mockStorage,
      root: mockRoot,
      matchMedia: mockMatchMedia
    });

    assert(theme.get() === 'system', 'ThemeService: defaults to system');
    assert(theme.effective() === 'dark', 'ThemeService: effective is dark when system prefers dark');

    // Cycle to light
    theme.cycle();
    assert(theme.get() === 'light', 'ThemeService: cycle 1 -> light');
    assert(theme.effective() === 'light', 'ThemeService: effective is light');
    assert(attrs.get('data-theme') === 'light', 'ThemeService: data-theme attribute set to light');

    // Cycle to dark
    theme.cycle();
    assert(theme.get() === 'dark', 'ThemeService: cycle 2 -> dark');
    assert(theme.effective() === 'dark', 'ThemeService: effective is dark');
    assert(attrs.get('data-theme') === 'dark', 'ThemeService: data-theme attribute set to dark');

    // Cycle to system
    theme.cycle();
    assert(theme.get() === 'system', 'ThemeService: cycle 3 -> system');
    assert(!attrs.has('data-theme'), 'ThemeService: data-theme removed for system mode');
  }

  console.log('\n--- Testing Item 2: ResourceGuard ---');

  // Process table parsing (Windows "pid ppid bytes", ps "pid ppid rss_kb") and tree sums
  {
    const win = parseProcessTable('ProcessId ParentProcessId WorkingSetSize\r\n--------- ---\r\n100 1 52428800\r\n200 100 104857600\r\n', {});
    assert(win.length === 2 && win[1].bytes === 104857600, 'parseProcessTable: Windows lines parsed, headers skipped');
    const ps = parseProcessTable('  100     1  51200\n  200   100 102400\n', { kilobytes: true });
    assert(ps.length === 2 && ps[0].bytes === 51200 * 1024, 'parseProcessTable: ps rss converted from KB');

    const MB = 1024 * 1024;
    const table = [
      { pid: 100, ppid: 1, bytes: 50 * MB },   // server
      { pid: 200, ppid: 100, bytes: 100 * MB }, // pty
      { pid: 300, ppid: 200, bytes: 250 * MB }, // CLI
      { pid: 400, ppid: 300, bytes: 100 * MB }, // child of the CLI
      { pid: 999, ppid: 1, bytes: 800 * MB },   // unrelated
      { pid: 500, ppid: 600, bytes: 1 * MB },   // cycle from PID reuse
      { pid: 600, ppid: 500, bytes: 1 * MB }
    ];
    const guard = new ResourceGuard({ serverPid: 100 });
    assert(guard._sumProcessTrees(new Set([100]), table) === 500 * MB, 'ResourceGuard: server tree summed, unrelated processes ignored');
    assert(guard._sumProcessTrees(new Set([100, 300]), table) === 500 * MB, 'ResourceGuard: overlapping roots counted once');
    assert(guard._sumProcessTrees(new Set([500]), table) === 2 * MB, 'ResourceGuard: cycles do not loop');
    assert(guard.getCapPct() === 70, 'ResourceGuard: default limit is 70%');
    const clamped = new ResourceGuard({ store: { getSetting: () => 99 } });
    assert(clamped.getCapPct() === 90, 'ResourceGuard: limit clamped to 50-90');
  }

  // States, hysteresis, broadcasts, and no probe while no terminal runs
  {
    const GB = 1024 ** 3;
    let used = 1 * GB;
    let probes = 0;
    let t = 0;
    const casts = [];
    const fakeTm = {
      pids: new Map(),
      getActivePids() { return this.pids; },
      getInstance: (id) => ({ id, name: id === 'gemini' ? 'Atlas' : id })
    };
    const guard = new ResourceGuard({
      serverPid: 1,
      terminalManager: fakeTm,
      intercom: { getActiveTask: (id) => (id === 'gemini' ? { correlationId: 'C' } : null) },
      totalmem: () => 10 * GB,          // limit = 7 GB
      selfRss: () => 0.5 * GB,
      now: () => t,
      broadcast: (type, p) => casts.push({ type, state: p.state }),
      execFn: (file, args, opts, cb) => {
        probes++;
        cb(null, ['1 0 ' + Math.round(0.5 * GB), '10 1 ' + Math.round(used)].join('\n'));
      }
    });

    await guard.poll();
    assert(probes === 0 && guard.state === 'ok', 'ResourceGuard: no process probe while no terminal runs');

    fakeTm.pids = new Map([['gemini', 10]]);
    used = 5.5 * GB; t += 1000; await guard.poll();   // 6.0 of 7 GB = 86%
    assert(guard.state === 'warn' && !guard.isCapped, 'ResourceGuard: warn at 85% of the limit');
    assert(guard.getStats().top.name === 'Atlas' && guard.getStats().top.busy === true, 'ResourceGuard: names the largest terminal and whether it is busy');

    used = 6.6 * GB; t += 1000; await guard.poll();   // 7.1 of 7 GB
    assert(guard.state === 'over' && guard.isCapped, 'ResourceGuard: over at the limit');
    assert(/GB memory limit \(70% of RAM\)/.test(guard.describe()), 'ResourceGuard: describe() gives a readable reason');

    used = 6.3 * GB; t += 1000; await guard.poll();   // 6.8 of 7 GB = 97%: stays over (hysteresis)
    assert(guard.state === 'over', 'ResourceGuard: stays over until below 95% of the limit');

    used = 5.2 * GB; t += 1000; await guard.poll();   // 5.7 of 7 GB = 81%: stays warn
    assert(guard.state === 'warn', 'ResourceGuard: over -> warn, warn held above 80%');

    used = 3 * GB; t += 1000; await guard.poll();
    assert(guard.state === 'ok' && !guard.isCapped, 'ResourceGuard: back to ok');

    const states = casts.map(c => c.state).join(',');
    assert(states === 'ok,warn,over,warn,ok', 'ResourceGuard: broadcasts only on state changes (got ' + states + ')');

    used = 6.6 * GB; t += 1000; await guard.poll();
    const n = casts.length;
    t += 30 * 1000; await guard.poll();
    assert(casts.length === n, 'ResourceGuard: no rebroadcast within 60 s while over');
    t += 31 * 1000; await guard.poll();
    assert(casts.length === n + 1, 'ResourceGuard: rebroadcast every 60 s while over');
  }

  // The dispatcher hands out no queued work while over the limit
  {
    let looked = 0;
    const fakeTerminals = { listAgentInstances: () => { looked++; return []; } };
    const dispatcher = new WorkDispatcher({ intercom: {}, terminalManager: fakeTerminals, store: null, resourceGuard: { isCapped: true } });
    await dispatcher._wakeIdleWorkers();
    assert(looked === 0, 'WorkDispatcher: no queued task handed out while over the memory limit');
    dispatcher.resourceGuard = { isCapped: false };
    await dispatcher._wakeIdleWorkers();
    assert(looked === 1, 'WorkDispatcher: resumes when memory is back under the limit');
  }

  console.log('\n--- Testing Item 3: Claude Project Directory Resolution ---');

  // Test 3: resolveClaudeProjectDir resolves underscores and path separators
  {
    const tempClaudeProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'claude_proj_test_'));
    const actualDirName = 'D--Ashish-P-AI-Tools-custom-OCT';
    fs.mkdirSync(path.join(tempClaudeProjects, actualDirName), { recursive: true });

    // Path on Windows with underscores
    const testCwd = 'D:\\Ashish_P\\AI-Tools\\custom-OCT';
    const resolved = resolveClaudeProjectDir(testCwd, tempClaudeProjects);
    assert(resolved === path.join(tempClaudeProjects, actualDirName), `resolveClaudeProjectDir correctly matched existing dir: ${actualDirName}`);

    // Verify fallback when directory does not exist
    const newCwd = 'D:\\New_Project\\Sub_Dir';
    const fallback = resolveClaudeProjectDir(newCwd, tempClaudeProjects);
    assert(fallback.endsWith('D--New-Project-Sub-Dir'), 'resolveClaudeProjectDir: fallback replaces underscores with dashes');

    // The verified root cause: '_' must become '-' like Claude Code does
    assert(claudeProjectDirName('D:\\Ashish_P\\AI-Tools\\custom-OCT') === 'D--Ashish-P-AI-Tools-custom-OCT', 'claudeProjectDirName: matches Claude Code (underscore -> dash)');

    // A folder created under the old OrcheDev rule is still found
    fs.mkdirSync(path.join(tempClaudeProjects, 'C--Old_Style-proj'), { recursive: true });
    assert(resolveClaudeProjectDir('C:\\Old_Style\\proj', tempClaudeProjects) === path.join(tempClaudeProjects, 'C--Old_Style-proj'), 'resolveClaudeProjectDir: falls back to a legacy-named folder');

    fs.rmSync(tempClaudeProjects, { recursive: true, force: true });
  }

  // Test 4: TerminalManager getActivePids & onAnyOutput
  {
    const tm = new TerminalManager({
      cwd: process.cwd(),
      store: null,
      geminiSettingsPath: path.join(os.tmpdir(), 'dummy_gemini_settings.json'),
      homeDir: path.join(os.tmpdir(), 'dummy_home')
    });

    let outputSeen = null;
    tm.onAnyOutput((id, chunk) => {
      outputSeen = { id, chunk };
    });

    tm._feedOutputWatch('gemini', 'test output data');
    assert(outputSeen && outputSeen.id === 'gemini' && outputSeen.chunk === 'test output data', 'TerminalManager: onAnyOutput fires on terminal data');

    const pids = tm.getActivePids();
    assert(pids instanceof Map, 'TerminalManager: getActivePids returns a Map');
  }

  console.log('\n--- Testing Items 2 & 4 over REST: RAM-cap refusal, updates ---');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_items_'));
    const cwd = path.join(tmp, 'workspace');
    const tmpHome = path.join(tmp, 'home');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(tmpHome, { recursive: true });
    const writes = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    const prevDesktop = process.env.ORCHEDEV_DESKTOP;
    const server = new WorkbenchServer({
      cwd, port: 0, dbPath: path.join(tmp, 'q.db'), profileStorePath: path.join(tmp, 'p.json'),
      dispatch: false, usageScan: false, agentApproval: 'auto', homeDir: tmpHome
    });
    const { port, sessionToken } = await server.start();
    const api = async (method, url, body) => {
      const r = await fetch('http://127.0.0.1:' + port + url, {
        method, headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
        body: body ? JSON.stringify(body) : undefined
      });
      let data = null; try { data = await r.json(); } catch (e) {}
      return { status: r.status, data };
    };
    try {
      // RAM cap: a new terminal start is refused with a reason
      server.resourceGuard.stop();
      server.resourceGuard.isCapped = true;
      server.resourceGuard.lastStats = { state: 'over', isCapped: true, usedBytes: 8 * 1024 ** 3, limitBytes: 7 * 1024 ** 3, totalBytes: 10 * 1024 ** 3, capPct: 70, pct: 80, terminals: [], top: null };
      const refused = await api('POST', '/api/terminals/gemini/start');
      assert(refused.status === 409 && refused.data?.code === 'ERR_RAM_CAP' && /8\.0 GB of its 7\.0 GB/.test(refused.data.error), 'RAM cap: new terminal start refused with 409 ERR_RAM_CAP and the numbers');
      server.resourceGuard.isCapped = false;

      // Settings: limit validated to 50-90
      const bad = await api('POST', '/api/settings', { maxRamPct: 95 });
      assert(bad.status === 400, 'Settings: maxRamPct above 90 rejected');
      const good = await api('POST', '/api/settings', { maxRamPct: 60 });
      assert(good.status === 200 && good.data.maxRamPct === 60, 'Settings: maxRamPct 60 saved');

      // Updates in the browser build: not offered
      delete process.env.ORCHEDEV_DESKTOP;
      const notDesk = await api('POST', '/api/desktop/install-update', {});
      assert(notDesk.status === 404, 'Updates: install is desktop-only');

      // Desktop: check writes the line for the shell; install asks again while tasks run
      process.env.ORCHEDEV_DESKTOP = '1';
      process.stdout.write = (chunk, ...rest) => { writes.push(String(chunk)); return origWrite(chunk, ...rest); };
      const chk = await api('POST', '/api/desktop/check-updates');
      assert(chk.status === 200 && writes.some(w => w === 'ORCHEDEV_CHECK_UPDATES\n'), 'Updates: "Check for updates" sends ORCHEDEV_CHECK_UPDATES to the shell');

      let cast = null;
      const origBroadcast = server.broadcastEvent.bind(server);
      server.broadcastEvent = (type, payload) => { if (type === 'update_status') cast = payload; return origBroadcast(type, payload); };
      server.setAvailableUpdate({ version: '9.9.9', currentVersion: '0.4.0', notes: 'x' });
      assert(cast && cast.version === '9.9.9', 'Updates: an update reported by the shell is broadcast to the UI');
      const sess = await api('GET', '/api/session/verify');
      assert(sess.data?.availableUpdate?.version === '9.9.9' && typeof sess.data?.version === 'string' && sess.data.version !== '', 'Updates: session carries the real version and the pending update');

      server.intercomService.delegations.set('CORR_RUN', { correlationId: 'CORR_RUN', state: 'RUNNING', toAgent: 'gemini', fromAgent: 'claude' });
      const busy = await api('POST', '/api/desktop/install-update', {});
      assert(busy.status === 409 && busy.data?.runningTasks === 1 && !writes.some(w => w.startsWith('ORCHEDEV_INSTALL_UPDATE')), 'Updates: install refused while a task runs (no install line)');
      const forced = await api('POST', '/api/desktop/install-update', { force: true });
      assert(forced.status === 200 && writes.some(w => w === 'ORCHEDEV_INSTALL_UPDATE\n'), 'Updates: install proceeds after the second confirmation (force)');
      server.intercomService.delegations.delete('CORR_RUN');
    } finally {
      process.stdout.write = origWrite;
      if (prevDesktop === undefined) delete process.env.ORCHEDEV_DESKTOP; else process.env.ORCHEDEV_DESKTOP = prevDesktop;
      await server.shutdown();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    }
  }

  console.log(`\n========================================`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`========================================`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error('Test suite uncaught error:', e);
  process.exit(1);
});
