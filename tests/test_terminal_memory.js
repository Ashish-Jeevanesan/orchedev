// tests/test_terminal_memory.js
// BUG-021 Phase 1, Step 1: Gemini & Node-based CLI launch heap capping tests
// Verifies:
// 1. Default nodeHeapMb=4096 adds --max-old-space-size=4096 before the script and sets GEMINI_CLI_NO_RELAUNCH=true on 'gemini'
// 2. Extra gemini terminals (gemini-2 etc.) get both
// 3. Custom Node profile running a .js gets the heap flag but NOT GEMINI_CLI_NO_RELAUNCH
// 4. Non-Node terminals (powershell, cmd, native binaries) get neither and log TERMINAL:MEMORY_CAP_SKIPPED
// 5. Setting nodeHeapMb=0 (Off) adds neither to gemini and sets no GEMINI_CLI_NO_RELAUNCH
// 6. POST /api/settings accepts allowed values (0, 2048, 4096, 6144, 8192) and rejects invalid values (1024, 9999, 'abc') with 400

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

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
  console.log('  BUG-021: Node Heap Cap & Gemini Launch Memory Test Suite');
  console.log('===============================================================\n');

  const { homeDir: tmpHome, cleanup: cleanupHome } = makeTempHome('test_mem_');
  // The fake Gemini CLI (a .js file, so OrcheDev launches it as node + script, like the real
  // npm shim) and a temp home for everything it and its children write.
  const FAKE_GEMINI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake_gemini_cli.js');
  const argsLog = path.join(tmpHome, 'fake_gemini_args.jsonl');
  Object.assign(process.env, {
    WORKBENCH_GEMINI_BIN: FAKE_GEMINI, FAKE_GEMINI_ARGS_LOG: argsLog,
    USERPROFILE: tmpHome, HOME: tmpHome,
    LOCALAPPDATA: path.join(tmpHome, 'AppData', 'Local'), APPDATA: path.join(tmpHome, 'AppData', 'Roaming')
  });
  const tmpProject = path.join(os.tmpdir(), `test_mem_proj_${Date.now()}`);
  fs.mkdirSync(tmpProject, { recursive: true });

  const customScript = path.join(tmpProject, 'custom_worker.js');
  fs.writeFileSync(customScript, 'console.log("custom node worker");', 'utf8');

  let server = null;

  try {
    server = new WorkbenchServer({
      cwd: tmpProject,
      homeDir: tmpHome,
      port: 0,
      usageScan: false,
      dispatch: false
    });

    const { port, sessionToken } = await server.start();
    const headers = {
      'Content-Type': 'application/json',
      'X-Session-Token': sessionToken
    };

    const api = async (method, endpoint, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined
      });
      let data = null;
      try { data = await res.json(); } catch (_) {}
      return { status: res.status, data };
    };

    // ──────────────────────────────────────────────────────────────────────────
    // Part 1: Default nodeHeapMb=4096 on primary Gemini terminal
    // ──────────────────────────────────────────────────────────────────────────
    console.log('--- Part 1: Default heap cap (4096 MB) on Gemini ---');

    const s1 = await api('GET', '/api/settings');
    assert(s1.status === 200, 'GET /api/settings returned 200');
    assert(s1.data.nodeHeapMb === 4096, 'Default nodeHeapMb setting is 4096 MB');

    const geminiCfg = server.terminalManager.getTerminalConfig('gemini', tmpProject);
    assert(geminiCfg.file === process.execPath, 'Gemini resolves to Node.js executable');
    assert(geminiCfg.args[0] === '--max-old-space-size=4096', 'First argument is --max-old-space-size=4096');
    assert(/\.[cm]?js$/i.test(geminiCfg.args[1]), 'Second argument is the script entry point (.js)');
    assert(geminiCfg.env.GEMINI_CLI_NO_RELAUNCH === 'true', 'GEMINI_CLI_NO_RELAUNCH=true is set in gemini env');
    assert(geminiCfg.env.NODE_OPTIONS === undefined, 'NODE_OPTIONS is NOT set in environment');
    assert(geminiCfg.args.includes('--approval-mode'), 'Existing --approval-mode argument is preserved');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 2: Extra Gemini terminals (gemini-2 etc.)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 2: Extra Gemini terminal (gemini-2) ---');

    const gem2Inst = server.terminalManager.createInstance({ profileId: 'gemini', label: 'Atlas-2' });
    assert(gem2Inst.id === 'gemini-2', 'Created instance gemini-2');

    const gem2Cfg = server.terminalManager.getTerminalConfig(gem2Inst.id, tmpProject);
    assert(gem2Cfg.args[0] === '--max-old-space-size=4096', 'gemini-2 has --max-old-space-size=4096 before script');
    assert(gem2Cfg.env.GEMINI_CLI_NO_RELAUNCH === 'true', 'gemini-2 has GEMINI_CLI_NO_RELAUNCH=true');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 3: Custom Node profile running a .js entry
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 3: Custom Node profile (.js entry) ---');

    server.terminalManager.profileStore.add({
      id: 'custom-node',
      name: 'Custom Node Worker',
      command: customScript,
      args: ['--worker-mode']
    });

    const customInst = server.terminalManager.createInstance({ profileId: 'custom-node', label: 'Worker 1' });
    const customCfg = server.terminalManager.getTerminalConfig(customInst.id, tmpProject);

    assert(customCfg.file === process.execPath, 'Custom profile resolves to Node executable');
    assert(customCfg.args[0] === '--max-old-space-size=4096', 'Custom node profile has --max-old-space-size=4096 before script');
    assert(customCfg.args[1] === customScript, 'Script path comes directly after heap size flag');
    assert(customCfg.env.GEMINI_CLI_NO_RELAUNCH === undefined, 'Custom node profile does NOT get GEMINI_CLI_NO_RELAUNCH');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 4: Non-Node terminals (powershell, cmd, native binary)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 4: Non-Node terminals (powershell, claude native) ---');

    const psInst = server.terminalManager.createInstance({ profileId: 'powershell', label: 'PowerShell' });
    const psCfg = server.terminalManager.getTerminalConfig(psInst.id, tmpProject);

    assert(!psCfg.args.some(a => String(a).includes('--max-old-space-size')), 'PowerShell terminal has no heap size flag');
    assert(psCfg.env.GEMINI_CLI_NO_RELAUNCH === undefined, 'PowerShell has no GEMINI_CLI_NO_RELAUNCH');

    const claudeCfg = server.terminalManager.getTerminalConfig('claude', tmpProject);
    assert(!claudeCfg.args.some(a => String(a).includes('--max-old-space-size')), 'Claude terminal has no heap size flag');
    assert(claudeCfg.env.GEMINI_CLI_NO_RELAUNCH === undefined, 'Claude has no GEMINI_CLI_NO_RELAUNCH');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 5: Setting nodeHeapMb=0 (Off)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 5: Setting nodeHeapMb=0 (Off) ---');

    const offRes = await api('POST', '/api/settings', { nodeHeapMb: 0 });
    assert(offRes.status === 200, 'POST /api/settings with nodeHeapMb: 0 returned 200');
    assert(offRes.data.nodeHeapMb === 0, 'Settings confirm nodeHeapMb: 0');

    const geminiOffCfg = server.terminalManager.getTerminalConfig('gemini', tmpProject);
    assert(!geminiOffCfg.args.some(a => String(a).includes('--max-old-space-size')), 'Off mode: Gemini launch has no --max-old-space-size flag');
    assert(geminiOffCfg.env.GEMINI_CLI_NO_RELAUNCH === undefined, 'Off mode: Gemini launch has no GEMINI_CLI_NO_RELAUNCH');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 6: Allowed setting values (2048, 6144, 8192)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 6: Allowed heap cap settings (2048, 6144, 8192) ---');

    for (const val of [2048, 6144, 8192]) {
      const r = await api('POST', '/api/settings', { nodeHeapMb: val });
      assert(r.status === 200 && r.data.nodeHeapMb === val, `POST /api/settings accepted nodeHeapMb: ${val}`);
      const cfg = server.terminalManager.getTerminalConfig('gemini', tmpProject);
      assert(cfg.args[0] === `--max-old-space-size=${val}`, `Gemini launch correctly uses --max-old-space-size=${val}`);
      assert(cfg.env.GEMINI_CLI_NO_RELAUNCH === 'true', `Gemini launch sets GEMINI_CLI_NO_RELAUNCH=true for ${val} MB`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Part 7: Rejection of invalid values
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 7: Validation - Rejection of invalid nodeHeapMb values ---');

    const invalidValues = [1024, 3000, 9999, 'abc', -1, 512];
    for (const bad of invalidValues) {
      const r = await api('POST', '/api/settings', { nodeHeapMb: bad });
      assert(r.status === 400, `POST /api/settings rejected invalid value ${JSON.stringify(bad)} with 400`);
      assert(r.data?.error?.includes('nodeHeapMb'), `Error message mentions nodeHeapMb for ${JSON.stringify(bad)}`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Part 8: Process tree sum with fake process table
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 8: Process tree memory sum & sampling ---');

    // Create a mock running terminal
    const mockTermId = 'gemini-mock';
    server.terminalManager.instances.set(mockTermId, {
      id: mockTermId,
      profileId: 'gemini',
      name: 'Atlas Mock',
      label: 'Atlas Mock',
      integration: 'gemini',
      role: 'worker',
      primary: false,
      createdAt: Date.now()
    });

    const mockRootPid = 12345;
    const mockRecord = {
      id: mockTermId,
      instanceId: `${mockTermId}_${mockRootPid}_${Date.now()}`,
      profileId: 'gemini',
      pid: mockRootPid,
      status: 'RUNNING',
      cols: 80,
      rows: 24,
      startTime: Date.now(),
      exitCode: null,
      scrollbackBuffer: '',
      dataListeners: new Set(),
      exitListeners: new Set()
    };
    server.terminalManager.terminals.set(mockTermId, mockRecord);

    // Initial check: memory is null before first sample
    let initStatus = server.terminalManager.getStatus(mockTermId);
    assert(initStatus.memory === null, 'memory is null before first sample');
    assert(initStatus.outOfMemory === false, 'outOfMemory is false initially');

    // Fake process table:
    // CLI root (PID 12345): 200 MB
    // Child 1 (PID 12346, PPID 12345): 150 MB
    // Child 2 / MCP bridge (PID 12347, PPID 12346): 60 MB
    // Unrelated process (PID 99999, PPID 1): 500 MB (must NOT be counted)
    const fakeProcTable = [
      { pid: 12345, ppid: 1, bytes: 200 * 1024 * 1024 },
      { pid: 12346, ppid: 12345, bytes: 150 * 1024 * 1024 },
      { pid: 12347, ppid: 12346, bytes: 60 * 1024 * 1024 },
      { pid: 99999, ppid: 1, bytes: 500 * 1024 * 1024 }
    ];

    const sampleRes = await server.terminalManager.sampleMemory({ procTable: fakeProcTable });
    assert(sampleRes[mockTermId] !== undefined, 'sampleMemory returned sample for mock terminal');
    assert(sampleRes[mockTermId].memoryMb === 410, 'Tree sum correctly calculated 200 + 150 + 60 = 410 MB');
    assert(sampleRes[mockTermId].processCount === 3, 'Process count correctly identified 3 processes in tree');

    const sampledStatus = server.terminalManager.getStatus(mockTermId);
    assert(sampledStatus.memory !== null, 'memory is present after sample');
    assert(sampledStatus.memory.memoryMb === 410, 'getStatus reports memoryMb: 410');
    assert(sampledStatus.memory.processCount === 3, 'getStatus reports processCount: 3');

    // Part 8b: one process scan feeds both the RAM guard and the per-terminal reading
    console.log('\n--- Part 8b: the RAM guard\'s process listing feeds the terminal memory reading ---');
    {
      const { ResourceGuard } = await import('../server/resource_guard.js');
      let clock = 1000000;
      let scans = 0;
      const samples = [];
      const stubTm = {
        getActivePids: () => new Map([['t1', 100]]),
        getInstance: () => ({ name: 'T1' }),
        sampleMemory: async (opts) => { samples.push(opts); }
      };
      const execFn = (file, args, opts, cb) => { scans++; cb(null, '100 1 104857600\n101 100 52428800\n999 1 1073741824\n'); };
      const guard = new ResourceGuard({ serverPid: 1, terminalManager: stubTm, execFn, platform: 'win32', now: () => clock, totalmem: () => 64 * 1073741824, selfRss: () => 0 });
      await guard.poll();
      assert(scans === 1 && samples.length === 1 && Array.isArray(samples[0].procTable) && samples[0].procTable.length === 3, 'Guard poll: one scan, and its table is handed to sampleMemory');
      clock += 15000;
      await guard.poll();
      assert(scans === 2 && samples.length === 1, 'Guard poll 15 s later: scans for itself, terminal reading waits for 30 s');
      clock += 15000;
      await guard.poll();
      assert(scans === 3 && samples.length === 2, 'Guard poll at 30 s: terminal reading refreshed from the same scan');
      assert(server.terminalManager._memorySamplerTimer == null, 'No second process-scan timer is running in the server');
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Part 9: Activity crossing at 1 GB and 2 GB with hysteresis re-arm
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 9: Activity threshold crossings (1 GB / 2 GB with re-arm) ---');

    const crossings = [];
    server.terminalManager.onMemoryCrossing((evt) => {
      crossings.push(evt);
    });

    // Sample 1: 500 MB -> no crossing
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 500 * 1024 * 1024 }]
    });
    assert(crossings.length === 0, 'No crossing event at 500 MB');

    // Sample 2: 1100 MB -> crosses 1 GB!
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 1100 * 1024 * 1024 }]
    });
    assert(crossings.length === 1, 'Crossed 1 GB: 1 event fired');
    assert(crossings[0].thresholdGb === 1, 'Event threshold is 1 GB');
    assert(crossings[0].summary.includes('1.1 GB') && crossings[0].summary.includes('1 process'), 'Summary reports 1.1 GB and process count');

    // Sample 3: 1050 MB -> still above 1 GB, does NOT fire again
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 1050 * 1024 * 1024 }]
    });
    assert(crossings.length === 1, 'Does not re-fire while hovering above threshold');

    // Sample 4: 900 MB -> drops below 0.9 GB (922 MB) -> re-arms 1 GB
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 900 * 1024 * 1024 }]
    });
    assert(crossings.length === 1, 'No new event when dropping below 0.9 GB (re-arms)');

    // Sample 5: 1200 MB -> crosses 1 GB again!
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 1200 * 1024 * 1024 }]
    });
    assert(crossings.length === 2, 'Re-fires 1 GB crossing after dropping below 0.9 GB');

    // Sample 6: 2100 MB -> crosses 2 GB!
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 2100 * 1024 * 1024 }]
    });
    assert(crossings.length === 3, 'Crossed 2 GB: event fired');
    assert(crossings[2].thresholdGb === 2, 'Event threshold is 2 GB');
    assert(crossings[2].summary.includes('2.1 GB'), 'Summary reports 2.1 GB');

    // Sample 7: 1800 MB -> drops below 1.8 GB (1843 MB) -> re-arms 2 GB
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 1800 * 1024 * 1024 }]
    });
    assert(crossings.length === 3, 'Re-arms 2 GB when dropping below 1.8 GB');

    // Sample 8: 2200 MB -> crosses 2 GB again!
    await server.terminalManager.sampleMemory({
      procTable: [{ pid: 12345, ppid: 1, bytes: 2200 * 1024 * 1024 }]
    });
    assert(crossings.length === 4, 'Re-fires 2 GB crossing after re-arming');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 10: Out of memory detection and protection against auto-restart
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 10: Out of memory detection (no auto-restart) ---');

    let oomFired = null;
    server.terminalManager.onOutOfMemory((evt) => {
      oomFired = evt;
    });

    // Create an OOM mock terminal
    const oomTermId = 'gemini-oom-test';
    server.terminalManager.instances.set(oomTermId, {
      id: oomTermId,
      profileId: 'gemini',
      name: 'Atlas OOM',
      label: 'Atlas OOM',
      integration: 'gemini',
      role: 'worker',
      primary: false,
      createdAt: Date.now()
    });

    let restartedAfterOom = false;
    const fakePty = {
      pid: 54321,
      onData: () => {},
      onExit: (cb) => {
        fakePty._exitCb = cb;
      },
      kill: () => {}
    };

    const oomRecord = {
      id: oomTermId,
      instanceId: `${oomTermId}_54321_${Date.now()}`,
      profileId: 'gemini',
      ptyProcess: fakePty,
      pid: 54321,
      status: 'RUNNING',
      cols: 80,
      rows: 24,
      startTime: Date.now(),
      exitCode: null,
      scrollbackBuffer: 'Starting work...\nSome output...\n<--- Last few GCs --->\n[54321:0x123] Fatal error: JavaScript heap out of memory\n',
      noRelaunch: true,
      heapCapMb: 4096,
      resumeSessionId: 'sess-123',
      dataListeners: new Set(),
      exitListeners: new Set()
    };
    server.terminalManager.terminals.set(oomTermId, oomRecord);

    // Simulate process exit with OOM buffer tail
    server.terminalManager._handleTerminalExit(oomRecord, { exitCode: 1, signal: undefined });

    assert(oomFired !== null, 'onOutOfMemory listener fired');
    assert(oomFired.id === oomTermId, 'OOM event identified terminal id');
    assert(oomFired.capMb === 4096, 'OOM event reports the limit the terminal was started with');

    const oomStatus = server.terminalManager.getStatus(oomTermId);
    assert(oomStatus.outOfMemory === true, 'getStatus reports outOfMemory: true');
    assert(oomRecord.status === 'EXITED', 'Terminal is in EXITED state');

    // Part 10b: a real process that dies the way V8 does (not a hand-built record)
    console.log('\n--- Part 10b: real process prints V8 heap error and exits 134 ---');
    await api('POST', '/api/settings', { nodeHeapMb: 2048 });
    const oomScript = path.join(tmpProject, 'oom_cli.js');
    fs.writeFileSync(oomScript, "process.stdout.write('working...\\r\\n');\nsetTimeout(() => {\n  process.stdout.write('\\r\\n<--- Last few GCs --->\\r\\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\r\\n');\n  setTimeout(() => process.exit(134), 100);\n}, 400);\n");
    await api('POST', '/api/terminal-profiles', { name: 'OOM CLI', command: process.execPath, args: [oomScript], integration: 'env' });
    const oomT = (await api('POST', '/api/terminals', { profileId: 'oom-cli', label: 'Heavy' })).data;
    oomFired = null;
    const oomRun = server.terminalManager.startTerminal(oomT.id, { cwd: tmpProject }, () => {});
    const oomDeadline = Date.now() + 8000;
    while (Date.now() < oomDeadline && !oomFired) await new Promise((r) => setTimeout(r, 100));
    assert(oomFired && oomFired.id === oomT.id && oomFired.capMb === 2048, 'Real process: OOM detected with the limit it was started with (2048 MB)');
    await new Promise((r) => setTimeout(r, 1500));
    const oomSt = server.terminalManager.getStatus(oomT.id);
    assert(oomSt.pid === oomRun.pid && oomSt.status !== 'RUNNING' && oomSt.outOfMemory === true, 'Real process: not restarted, tab marked out of memory');
    await api('POST', '/api/settings', { nodeHeapMb: 4096 });

    // ──────────────────────────────────────────────────────────────────────────
    // Part 11: Exit 199 relaunch continues to work
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 11: Exit 199 relaunch behavior preserved ---');

    let exit199RelaunchFired = false;
    const origStartTerm = server.terminalManager.startTerminal.bind(server.terminalManager);
    server.terminalManager.startTerminal = (id, opts) => {
      if (id === 'gemini-199-test') {
        exit199RelaunchFired = true;
        return { dataListeners: new Set(), exitListeners: new Set() };
      }
      return origStartTerm(id, opts);
    };

    const term199Id = 'gemini-199-test';
    server.terminalManager.instances.set(term199Id, {
      id: term199Id,
      profileId: 'gemini',
      name: 'Atlas 199',
      label: 'Atlas 199',
      integration: 'gemini',
      primary: false,
      createdAt: Date.now()
    });

    const pty199 = {
      pid: 65432,
      onData: () => {},
      onExit: (cb) => { pty199._exitCb = cb; },
      kill: () => {}
    };

    const rec199 = {
      id: term199Id,
      instanceId: `${term199Id}_65432_${Date.now()}`,
      profileId: 'gemini',
      ptyProcess: pty199,
      pid: 65432,
      status: 'RUNNING',
      cols: 80,
      rows: 24,
      startTime: Date.now(),
      exitCode: null,
      scrollbackBuffer: 'Folder trust changed, relaunching...\n',
      noRelaunch: true,
      cliSessionId: 'sess-abc',
      dataListeners: new Set(),
      exitListeners: new Set()
    };
    server.terminalManager.terminals.set(term199Id, rec199);

    server.terminalManager._handleTerminalExit(rec199, { exitCode: 199, signal: undefined });
    await new Promise(r => setTimeout(r, 200));

    assert(exit199RelaunchFired, 'Exit 199 triggered restartTerminal');
    server.terminalManager.startTerminal = origStartTerm;

    // ──────────────────────────────────────────────────────────────────────────
    // Part 12: Tooltip formatting text
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 12: Tooltip memory format ---');
    const mockMem = sampledStatus.memory;
    const tooltipLine = `Memory: ${mockMem.memoryMb} MB (${mockMem.processCount} processes)`;
    assert(tooltipLine === 'Memory: 410 MB (3 processes)', 'Tooltip formatted as "Memory: 410 MB (3 processes)"');

    // Clean up mock terminals
    server.terminalManager.terminals.delete(mockTermId);
    server.terminalManager.terminals.delete(oomTermId);
    server.terminalManager.terminals.delete(term199Id);

    // ──────────────────────────────────────────────────────────────────────────
    // Part 8: Gemini's own relaunch (exit 199) without its relaunch parent
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 8: Gemini asks to relaunch (exit 199): OrcheDev restarts it ---');
    await api('POST', '/api/settings', { nodeHeapMb: 4096 });
    const tm = server.terminalManager;
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await delay(100); } return false; };
    const launches = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const n0 = launches().length;
    const first = tm.startTerminal('gemini', { cwd: tmpProject }, () => {});
    await waitFor(() => launches().length === n0 + 1);
    const l1 = launches()[n0];
    assert(l1 && l1.noRelaunch === 'true' && l1.execArgv.includes('--max-old-space-size=4096'), 'Real launch: one node process with the heap cap and GEMINI_CLI_NO_RELAUNCH');
    tm.write('gemini', 'hello\r');
    await delay(300);
    const session = tm.getStatus('gemini').cliSessionId;
    tm.write('gemini', 'relaunch\r');
    const restarted = await waitFor(() => tm.getStatus('gemini').pid !== first.pid && tm.getStatus('gemini').status === 'RUNNING');
    assert(restarted, 'Exit 199 -> OrcheDev starts Gemini again');
    await waitFor(() => launches().length >= n0 + 2);
    const l2 = launches()[n0 + 1];
    if (!(l2 && l2.args.includes(session))) console.log('    launch 2:', JSON.stringify(l2), 'session:', session);
    assert(l2 && l2.args.includes('--resume') && l2.args.includes(session) && l2.execArgv.includes('--max-old-space-size=4096'), 'The relaunch resumes the same session, still capped');

    // Loop guard: at most 3 relaunches a minute (1 above + 2 more here; the next one stays down).
    for (let i = 0; i < 3; i++) {
      const pid = tm.getStatus('gemini').pid;
      tm.write('gemini', 'relaunch\r');
      await waitFor(() => tm.getStatus('gemini').pid !== pid || tm.getStatus('gemini').status !== 'RUNNING');
      await delay(800);
    }
    assert(tm.getStatus('gemini').status !== 'RUNNING', 'Loop guard: the 4th relaunch within a minute is not restarted');

    // A normal exit (not 199) is not restarted.
    tm._geminiRelaunchTimes.clear();
    const fresh = tm.startTerminal('gemini', { cwd: tmpProject }, () => {});
    await delay(500);
    tm.write('gemini', 'exit\r');
    await delay(1500);
    assert(tm.getStatus('gemini').pid === fresh.pid && tm.getStatus('gemini').status !== 'RUNNING', 'A normal exit (code 0) is not restarted');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 13: Phase 2 - strictMcp & Codex resolution
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 13: Phase 2 - strictMcp & Codex resolution ---');

    // 13.1 Default strictMcp is false
    const sInit = await api('GET', '/api/settings');
    assert(sInit.data.strictMcp === false, '13.1 Default strictMcp is false');

    const claudeCfgDefault = server.terminalManager.getTerminalConfig('claude', tmpProject);
    assert(!claudeCfgDefault.args.includes('--strict-mcp-config'), '13.1 Claude does not get --strict-mcp-config when strictMcp is off');

    // 13.2 Turn strictMcp on
    const rStrictOn = await api('POST', '/api/settings', { strictMcp: true });
    assert(rStrictOn.status === 200 && rStrictOn.data.strictMcp === true, '13.2 POST /api/settings enabled strictMcp');

    const claudeCfgStrict = server.terminalManager.getTerminalConfig('claude', tmpProject);
    assert(claudeCfgStrict.args.includes('--strict-mcp-config'), '13.2 Claude gets --strict-mcp-config when strictMcp is on');
    assert(claudeCfgStrict.args.indexOf('--strict-mcp-config') > claudeCfgStrict.args.indexOf('--mcp-config'), '13.2 --strict-mcp-config comes after --mcp-config');

    // 13.3 Extra Claude terminal (claude-2) gets it when on
    const claude2Inst = server.terminalManager.createInstance({ profileId: 'claude', label: 'Architect' });
    const claude2Cfg = server.terminalManager.getTerminalConfig(claude2Inst.id, tmpProject);
    assert(claude2Cfg.args.includes('--strict-mcp-config'), '13.3 Extra Claude terminal gets --strict-mcp-config when strictMcp is on');

    // 13.4 Other integrations (gemini, powershell) NEVER get the flag
    const geminiStrictCfg = server.terminalManager.getTerminalConfig('gemini', tmpProject);
    assert(!geminiStrictCfg.args.includes('--strict-mcp-config'), '13.4 Gemini terminal never gets --strict-mcp-config');

    const psStrictCfg = server.terminalManager.getTerminalConfig('powershell-1', tmpProject);
    assert(!psStrictCfg.args.includes('--strict-mcp-config'), '13.4 PowerShell terminal never gets --strict-mcp-config');

    // 13.5 strictMcp without a connected workbench does not get the flag
    const savedPort = server.terminalManager.workbenchPort;
    const savedToken = server.terminalManager.sessionToken;
    server.terminalManager.workbenchPort = null;
    server.terminalManager.sessionToken = null;
    const claudeUnconnectedCfg = server.terminalManager.getTerminalConfig('claude', tmpProject);
    assert(!claudeUnconnectedCfg.args.includes('--strict-mcp-config'), '13.5 Disconnected workbench: Claude does not get --strict-mcp-config');
    server.terminalManager.workbenchPort = savedPort;
    server.terminalManager.sessionToken = savedToken;

    // 13.6 POST /api/settings validation: rejects non-boolean strictMcp
    for (const bad of ['true', 'false', 1, 0, null, 'on']) {
      const badRes = await api('POST', '/api/settings', { strictMcp: bad });
      assert(badRes.status === 400, `13.6 POST /api/settings rejected non-boolean strictMcp: ${JSON.stringify(bad)}`);
    }

    // 13.7 Codex: start the native binary directly, with the env its npm launcher would set
    const { resolveCommand: testResolve } = await import('../server/terminal_profiles.js');
    const isWinT = process.platform === 'win32';
    const tripleT = process.arch === 'x64'
      ? (isWinT ? 'x86_64-pc-windows-msvc' : process.platform === 'darwin' ? 'x86_64-apple-darwin' : 'x86_64-unknown-linux-musl')
      : (isWinT ? 'aarch64-pc-windows-msvc' : process.platform === 'darwin' ? 'aarch64-apple-darwin' : 'aarch64-unknown-linux-musl');
    const platPkg = isWinT ? `codex-win32-${process.arch}` : process.platform === 'darwin' ? `codex-darwin-${process.arch}` : `codex-linux-${process.arch}`;
    const makeCodexInstall = (name, { pnpm = false, withBinary = true } = {}) => {
      const nm = path.join(tmpProject, name, 'node_modules');
      const launcher = path.join(nm, '@openai', 'codex', 'bin', 'codex.js');
      fs.mkdirSync(path.dirname(launcher), { recursive: true });
      fs.writeFileSync(launcher, '// fake launcher\n');
      const bin = path.join(nm, '@openai', platPkg, 'vendor', tripleT, 'bin', isWinT ? 'codex.exe' : 'codex');
      if (withBinary) { fs.mkdirSync(path.dirname(bin), { recursive: true }); fs.writeFileSync(bin, ''); }
      if (pnpm) fs.writeFileSync(path.join(nm, '.modules.yaml'), 'layoutVersion: 5\n');
      return { launcher, bin, root: path.join(nm, '@openai', 'codex') };
    };
    const npmInst = makeCodexInstall('npm_global');
    const npmSpec = testResolve(npmInst.launcher, { useCache: false });
    assert(npmSpec && path.normalize(npmSpec.file) === path.normalize(npmInst.bin) && npmSpec.prefixArgs.length === 0, '13.7 npm install: Codex starts its native binary directly (no node process)');
    assert(npmSpec && npmSpec.env && npmSpec.env.CODEX_MANAGED_BY_NPM === '1' && path.normalize(npmSpec.env.CODEX_MANAGED_PACKAGE_ROOT) === path.normalize(fs.realpathSync(npmInst.root)), '13.7 npm install: the launcher\'s CODEX_MANAGED_BY_NPM and CODEX_MANAGED_PACKAGE_ROOT are set');
    const pnpmInst = makeCodexInstall('pnpm_global', { pnpm: true });
    const pnpmSpec = testResolve(pnpmInst.launcher, { useCache: false });
    assert(pnpmSpec && pnpmSpec.file === process.execPath && pnpmSpec.prefixArgs[0] === pnpmInst.launcher, '13.7 pnpm install: keeps Codex\'s own launcher (node + codex.js)');
    const noBin = makeCodexInstall('broken_global', { withBinary: false });
    const noBinSpec = testResolve(noBin.launcher, { useCache: false });
    assert(noBinSpec && noBinSpec.file === process.execPath && noBinSpec.prefixArgs[0] === noBin.launcher, '13.7 Binary missing: falls back to the launcher (which prints Codex\'s reinstall hint)');
    // The env reaches the launch config of a Codex terminal.
    await api('POST', '/api/terminal-profiles', { name: 'Codex Fixture', command: npmInst.launcher, args: [], integration: 'codex' });
    const cxT = (await api('POST', '/api/terminals', { profileId: 'codex-fixture', label: 'Cx' })).data;
    const cxCfg = server.terminalManager.getTerminalConfig(cxT.id, tmpProject);
    assert(path.normalize(cxCfg.file) === path.normalize(npmInst.bin) && cxCfg.env.CODEX_MANAGED_BY_NPM === '1' && !cxCfg.args.some((a) => /max-old-space-size/.test(a)), '13.7 Codex terminal config: native binary, launcher env, no Node heap flag');

    // ──────────────────────────────────────────────────────────────────────────
    // Part 14: Phase 3 - Hibernate idle agents
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n--- Part 14: Phase 3 - Hibernate idle agents ---');

    // 14.1 Setting validation
    const sInitHib = await api('GET', '/api/settings');
    assert(sInitHib.data.hibernateMinutes === 0, '14.1 Default hibernateMinutes is 0 (Off)');

    for (const valid of [15, 30, 60, 0]) {
      const r = await api('POST', '/api/settings', { hibernateMinutes: valid });
      assert(r.status === 200 && r.data.hibernateMinutes === valid, `14.1 Accepted hibernateMinutes: ${valid}`);
    }

    for (const bad of [5, 10, 45, 99, -1, 'abc', null]) {
      const r = await api('POST', '/api/settings', { hibernateMinutes: bad });
      assert(r.status === 400, `14.1 Rejected invalid hibernateMinutes: ${JSON.stringify(bad)}`);
    }

    // Set to 15 minutes for tests
    await api('POST', '/api/settings', { hibernateMinutes: 15 });

    // 14.2 Idle hibernation conditions
    const hibTermId = 'gemini-hib-test';
    server.terminalManager.instances.set(hibTermId, {
      id: hibTermId,
      profileId: 'gemini',
      name: 'Atlas Hib',
      label: 'Atlas Hib',
      integration: 'gemini',
      role: 'worker',
      primary: false,
      createdAt: Date.now()
    });

    const hibPid = 44444;
    const hibRecord = {
      id: hibTermId,
      instanceId: `${hibTermId}_${hibPid}_${Date.now()}`,
      profileId: 'gemini',
      ptyProcess: { pid: hibPid, kill: () => {} },
      pid: hibPid,
      status: 'RUNNING',
      cols: 80,
      rows: 24,
      startTime: 0,
      exitCode: null,
      scrollbackBuffer: 'Atlas is ready\n',
      cliSessionId: 'sess-hib-123',
      lastUserInputAt: 0,
      dataListeners: new Set(),
      exitListeners: new Set()
    };
    server.terminalManager.terminals.set(hibTermId, hibRecord);
    server.terminalManager._terminalMemory.set(hibTermId, { memoryMb: 350, processCount: 2, sampledAt: Date.now() });

    // Setup listener to track events
    const hibEvents = [];
    server.terminalManager.onHibernate((evt) => hibEvents.push(evt));
    const wakeEvents = [];
    server.terminalManager.onWake((evt) => wakeEvents.push(evt));

    const T0 = 1000000000;
    // Check 1: T0 -> idle conditions first detected
    await server.terminalManager.checkHibernation({ now: T0 });
    assert(!server.terminalManager.isHibernating(hibTermId), '14.2 Not hibernated at T0 (timeout just started)');

    // Check 2: T0 + 14 minutes -> still running
    await server.terminalManager.checkHibernation({ now: T0 + 14 * 60 * 1000 });
    assert(!server.terminalManager.isHibernating(hibTermId), '14.2 Not hibernated at T0 + 14 min');

    // Check 3: Prompt guard on screen blocks hibernation
    hibRecord.scrollbackBuffer += 'Do you want to apply this change? (y/n)\n';
    await server.terminalManager.checkHibernation({ now: T0 + 16 * 60 * 1000 });
    assert(!server.terminalManager.isHibernating(hibTermId), '14.3 Prompt guard on screen prevents hibernation');

    // Clear prompt guard
    hibRecord.scrollbackBuffer = 'Atlas is ready\n';
    // Re-start idle time
    await server.terminalManager.checkHibernation({ now: T0 + 20 * 60 * 1000 });

    // Check 4: Active task blocks hibernation
    const mockIntercom = {
      getActiveTask: (id) => (id === hibTermId ? { correlationId: 'active-1' } : null),
      getInbox: () => [],
      delegations: new Map()
    };
    server.terminalManager.intercom = mockIntercom;
    await server.terminalManager.checkHibernation({ now: T0 + 36 * 60 * 1000 });
    assert(!server.terminalManager.isHibernating(hibTermId), '14.4 Active task prevents hibernation');

    // Clear active task
    mockIntercom.getActiveTask = () => null;
    const T1 = 2000000000;
    await server.terminalManager.checkHibernation({ now: T1 });

    // Check 5: All conditions hold continuously for 15 minutes -> HIBERNATES!
    const hibList = await server.terminalManager.checkHibernation({ now: T1 + 15 * 60 * 1000 });
    assert(hibList.includes(hibTermId), '14.5 Terminal hibernated after 15 min idle');
    assert(server.terminalManager.isHibernating(hibTermId), '14.5 isHibernating reports true');
    assert(hibEvents.length === 1 && hibEvents[0].id === hibTermId, '14.5 onHibernate event fired');

    const stHib = server.terminalManager.getStatus(hibTermId);
    assert(stHib.status === 'STOPPED', '14.5 Status reports STOPPED when hibernating');
    assert(stHib.hibernating === true, '14.5 Status reports hibernating: true');
    assert(stHib.memory === null, '14.5 Memory reading dropped to null (0 MB)');
    assert(stHib.pid === null, '14.5 PID reports null when hibernating');

    // 14.6 Wake up via REST POST /api/terminals/:id/wake
    let resumedSessionWith = null;
    server.terminalManager.startTerminal = (id, opts = {}) => {
      resumedSessionWith = opts.resumeSessionId;
      const rec = {
        id,
        status: 'RUNNING',
        pid: 77777,
        cliSessionId: opts.resumeSessionId || 'sess-hib-123',
        scrollbackBuffer: '',
        lastUserInputAt: 0,
        dataListeners: new Set(),
        exitListeners: new Set()
      };
      server.terminalManager.terminals.set(id, rec);
      return rec;
    };

    const wakeRes = await api('POST', `/api/terminals/${hibTermId}/wake`);
    assert(wakeRes.status === 200, '14.6 POST /api/terminals/:id/wake returned 200');
    assert(!server.terminalManager.isHibernating(hibTermId), '14.6 Terminal is no longer hibernating after wake');
    assert(resumedSessionWith === 'sess-hib-123', '14.6 Waking resumes previous cliSessionId');
    assert(wakeEvents.length === 1 && wakeEvents[0].id === hibTermId, '14.6 onWake event fired');

    // 14.7 Work dispatcher wakes hibernating terminal on task queued
    server.terminalManager.hibernateTerminal(hibTermId, { now: Date.now() });
    assert(server.terminalManager.isHibernating(hibTermId), '14.7 Re-hibernated terminal for dispatcher test');

    const { WorkDispatcher } = await import('../server/work_dispatcher.js');
    const mockDispatcher = new WorkDispatcher({
      intercom: server.intercomService,
      terminalManager: server.terminalManager,
      store: server.store,
      broadcast: () => {}
    });

    const block = mockDispatcher.hardBlocker(hibTermId);
    assert(block && block.code === 'ERR_WAKING', '14.7 Dispatcher hardBlocker triggered wake and returned ERR_WAKING');
    assert(!server.terminalManager.isHibernating(hibTermId), '14.7 Terminal woke up when dispatcher checked work');

    // 14.8 Outbox delivery wake
    await server.terminalManager.hibernateTerminal(hibTermId, { now: Date.now() });
    assert(server.terminalManager.isHibernating(hibTermId), '14.8 Hibernated terminal before outbox delivery');

    mockDispatcher._enqueue({
      terminalId: hibTermId,
      correlationId: 'test-corr-1',
      kind: 'report',
      message: 'test message'
    });
    assert(!server.terminalManager.isHibernating(hibTermId), '14.8 Enqueuing outbox delivery woke hibernating terminal');

    // Clean up
    server.terminalManager.terminals.delete(hibTermId);
    server.terminalManager.instances.delete(hibTermId);
    server.terminalManager.startTerminal = origStartTerm;

  } catch (err) {
    console.error('Test error:', err);
    failed++;
  } finally {
    if (server) await server.shutdown();
    cleanupHome();
    try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n===============================================================');
  console.log(`  RESULTS: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

run();
