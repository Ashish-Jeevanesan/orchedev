# BUG-034 Design: CLI Test Isolation, Stub Agents & Foreign Instance Guard (Revised)

## 1. Problem Summary & Root-Cause Analysis

During automated and manual test runs on 2026-12-08, the live running OrcheDev instance logged repeated `INTERCOM:SESSION_CONFLICT` warnings:
```
[WARN] [INTERCOM:SESSION_CONFLICT] Rejected stale registration attempt for agent 'gemini'
```
Simultaneously, real Gemini chat histories appeared in the user's personal profile directory:
`~/.gemini/tmp/onboard-ui-work-<random>/chats/session-2026-12-08T14-...`

### Root Cause (Verified from Code)
While `WorkbenchServer` and `TerminalManager` accept an isolated `homeDir` (via `tests/helpers/temp_home.js`), `server/terminal_manager.js` constructs the environment for spawned ConPTY processes by copying `process.env` directly:
- **`server/terminal_manager.js:1576`**: `const spawnEnv = { ...process.env };`
- **`server/terminal_manager.js:1604`**:
  ```javascript
  const ptyProcess = pty.spawn(config.file, config.args, {
    name: 'xterm-256color',
    cols: appliedCols,
    rows: appliedRows,
    cwd: targetCwd,
    env: spawnEnv
  });
  ```
Because `process.env.USERPROFILE`, `process.env.HOME`, `process.env.TEMP`, and `process.env.APPDATA` were not redirected to `this.homeDir`, the spawned `gemini` CLI child process inherited the real user profile (`C:\Users\ajeevanesan`).
Consequently:
1. The test's Gemini CLI read the real user's extension at `C:\Users\ajeevanesan\.gemini\extensions\orchedev-workbench\gemini-extension.json`.
2. That manifest contained the port and session token of the **live** OrcheDev application.
3. The test's Gemini MCP bridge connected to the live application's port and registered as `gemini`.
4. Over multiple test runs, 219 orphan folders accumulated in `~/.gemini/tmp`, 202 in `~/.gemini/history`, and 18 config pairs in `%TEMP%`.

---

## 2. Technical Architecture & Verified Facts

### 2.1 Codebase Trace

1. **Current `homeDir` propagation path:**
   - `server/server.js:129-131`:
     ```javascript
     this.cwd = cwd;
     this.homeDir = homeDir || os.homedir();
     this.tempDir = tempDir || os.tmpdir();
     ```
   - `server/server.js:158`:
     ```javascript
     this.terminalManager = new TerminalManager({ cwd, profileStorePath, store: this.store, homeDir: this.homeDir });
     ```
     `this.tempDir` is not currently passed to `TerminalManager`.
   - `server/terminal_manager.js:112`:
     ```javascript
     this.homeDir = homeDir || os.homedir();
     ```
   - `server/terminal_manager.js:664`:
     ```javascript
     _claudeTempFile(prefix, id) {
       const port = this.workbenchPort || 'noport';
       const fileName = id === 'claude' ? `${prefix}_${port}.json` : `${prefix}_${id}_${port}.json`;
       return path.join(os.tmpdir(), fileName);
     }
     ```
     Hardcoded to `os.tmpdir()`, polluting the host system temp directory.

2. **Gemini CLI homedir lookup (Verified in `@google/gemini-cli` bundle):**
   - `@google/gemini-cli/bundle/chunk-57FPKB5U.js:261774`:
     ```javascript
     function homedir() {
       const envHome = process.env["GEMINI_CLI_HOME"];
       if (envHome) {
         return envHome;
       }
       return os.homedir();
     }
     ```
   - `@google/gemini-cli/bundle/gemini.js:30`:
     ```javascript
     const baseDir = process.env["GEMINI_CLI_HOME"] || join(os.homedir(), ".gemini");
     ```
     *Note on R16:* In Gemini CLI, `GEMINI_CLI_HOME` functions as the home directory where `.gemini` is resolved (via `homedir()`), except in `gemini.js:30`, which reads `$GEMINI_CLI_HOME/settings.json` for memory flags. Setting `GEMINI_CLI_HOME` to `homeDir` correctly anchors all Gemini configuration inside `homeDir`.

3. **Gemini CLI 0.72 environment sanitization:**
   Verified in `@google/gemini-cli/bundle/chunk-57FPKB5U.js:392203`:
   Gemini CLI passes `sanitizeEnvironment(process.env)` to stdio MCP servers. Variable redaction removes names matching `/TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL|CREDS|PRIVATE|CERT/i`. A variable named `ORCHEDEV_INSTANCE_ID` does not match this regex and is safely preserved.

4. **Claude Code environment inheritance (Verified):**
   Stdio MCP servers inherit Claude Code's process environment by default. In addition, Claude Code's `--mcp-config` schema supports an explicit `env` map per server:
   ```json
   {
     "mcpServers": {
       "workbench": {
         "command": "node",
         "args": [...],
         "env": {
           "ORCHEDEV_INSTANCE_ID": "<id>"
         }
       }
     }
   }
   ```
   Writing `ORCHEDEV_INSTANCE_ID` into both `spawnEnv` and the Claude MCP configuration file guarantees delivery under all shell/wrapper conditions.

---

## 3. Surgical Implementation Design

### (a) CLI Child Environment Isolation

In `server/terminal_manager.js`, inside `startTerminal()` (around line 1576) prior to `pty.spawn`:
```javascript
// BUG-034: Isolate spawned agent environment when homeDir is not the host OS home
const isIsolatedHome = path.resolve(this.homeDir) !== path.resolve(os.homedir());
if (isIsolatedHome) {
  // Case-insensitive deletion of existing host home and temp variables
  for (const k of Object.keys(spawnEnv)) {
    const upper = k.toUpperCase();
    if (upper === 'HOME' || upper === 'USERPROFILE' || upper === 'GEMINI_CLI_HOME' ||
        upper === 'CLAUDE_CONFIG_DIR' || upper === 'TEMP' || upper === 'TMP') {
      delete spawnEnv[k];
    }
  }

  spawnEnv.HOME = this.homeDir;
  spawnEnv.USERPROFILE = this.homeDir;
  spawnEnv.GEMINI_CLI_HOME = this.homeDir;
  spawnEnv.CLAUDE_CONFIG_DIR = path.join(this.homeDir, '.claude');

  const isolatedTmp = this.tempDir || path.join(this.homeDir, 'tmp');
  try { fs.mkdirSync(isolatedTmp, { recursive: true }); } catch {}
  spawnEnv.TEMP = isolatedTmp;
  spawnEnv.TMP = isolatedTmp;

  if (process.platform === 'win32') {
    spawnEnv.APPDATA = path.join(this.homeDir, 'AppData', 'Roaming');
    spawnEnv.LOCALAPPDATA = path.join(this.homeDir, 'AppData', 'Local');
  }
}
```

**Real-Home Parity Guarantee:**
When `this.homeDir === os.homedir()`, `isIsolatedHome` evaluates to `false`. No environment keys are modified or removed, ensuring byte-for-byte parity for production runs.

---

### (b) Test-Only Stub CLI (`tests/helpers/stub_cli.mjs`, NEW)

Real AI CLIs should not be spawned in UI layout, clipboard, or onboarding tests. A test-only stub CLI emulates terminal behavior without API calls, network requests, or disk pollution.

#### Implementation of `tests/helpers/stub_cli.mjs` (NEW):
```javascript
// tests/helpers/stub_cli.mjs (NEW)
import readline from 'node:readline';

const args = process.argv.slice(2);
const isClaude = args.includes('--mcp-config') || process.env.CLAUDE_CONFIG_DIR;
const isGemini = args.includes('--allowed-mcp-server-names') || process.env.GEMINI_CLI_HOME;

console.log(isClaude ? 'Fake Claude CLI v1.0.0 ready' : isGemini ? 'Fake Gemini CLI v0.72.1 ready' : 'Stub CLI ready');
console.log('Type a prompt or "exit" to quit.');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: true
});

rl.setPrompt('> ');
rl.prompt();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === 'exit' || trimmed === '/exit' || trimmed === 'quit') {
    process.exit(0);
  }
  console.log(`[Echo] ${trimmed}`);
  rl.prompt();
});

rl.on('close', () => process.exit(0));
```

#### Selection Mechanism in `TerminalManager.getTerminalConfig` (R8):
In `server/terminal_manager.js`, lines 1195–1205:
```javascript
let spec = resolveCommand(command);
if (!spec) {
  throw new TerminalInstanceError(`Command '${command}' for terminal '${id}' was not found on this machine`, 'ERR_COMMAND_NOT_FOUND', 400);
}

// BUG-034: Allow test harness to substitute stub executable for real AI CLIs
if (this.cliOverrides && this.cliOverrides[inst.integration]) {
  const stubPath = this.cliOverrides[inst.integration];
  spec = {
    file: process.execPath,
    resolvedPath: stubPath,
    prefixArgs: [stubPath],
    env: {}
  };
}
```
Because `spec.prefixArgs` is initialized to `[stubPath]`, downstream configuration logic continues normally:
- Node heap capping evaluates `isNodeFile = true`.
- Common arguments (`--session-id`, `--resume`) are appended.
- Claude arguments (`--mcp-config`, `--strict-mcp-config`, `--settings`) are appended.
- Gemini arguments (`--skip-trust`, `--approval-mode`, `--policy`, `--allowed-mcp-server-names`) are appended.
The stub CLI receives realistic CLI arguments and environment variables.

---

### (c) Classification of Tests Spawning Real CLIs (R11 & R12)

Every test that starts a terminal process is classified based on grepped evidence:

| Test File & Line Evidence | Spawns Real CLI? | Classification | Proposed Action |
|---|---|---|---|
| `tests/test_terminal_clipboard.js:120-140` (`new WorkbenchServer`, active workspace, browser connects to `/terminals/claude` & `gemini`) | Yes (`claude` & `gemini` ConPTY) | **Stub** | Pass `cliOverrides: { claude: stubPath, gemini: stubPath }` |
| `tests/test_onboarding_ui.js:124-140` (`new WorkbenchServer`, active workspace, browser connects to terminals) | Yes (`claude` & `gemini` ConPTY) | **Stub** | Pass `cliOverrides: { claude: stubPath, gemini: stubPath }` |
| `tests/test_ui_smoke.js:97-100` (`new WorkbenchServer({ blankStart: true })`) | No | **Not affected** | Rejects unconfigured terminal connections (`BLANK_START_REJECT`) |
| `tests/test_activity_usage.js:103-120` (custom profile `echo-agent` -> `node.exe fake_echo_cli.js`) | No | **Not affected** | Already uses `fake_echo_cli.js` |
| `tests/test_named_agents.js:79-105` (`tm.startTerminal('gemini-2')`) | Yes | **Stub** | Pass `cliOverrides: { gemini: stubPath }` |
| `tests/test_hibernate.js:21-25` (`tm.startTerminal('gemini')`) | Yes | **Stub** | Pass `cliOverrides: { gemini: stubPath }` |
| `tests/test_shared_home_cleanup.js:42-48` (`server.terminalManager.startTerminal('gemini')`) | Yes | **Stub** | Pass `cliOverrides: { gemini: stubPath }` |
| `tests/test_claude_hook_shells.js:42-50` (profile `hook-agent` -> `node.exe fake_echo_cli.js`) | No | **Not affected** | Already uses `fake_echo_cli.js` |
| `tests/test_terminal_memory.js:12-40` (`tm.getTerminalConfig('gemini')`) | No | **Not affected** | Static config inspection; does not call `startTerminal` |
| `tests/acceptance/03_target_agents_suite.js:15-40` (legacy live-model acceptance suite) | Yes | **Live-only** | Kept out of `TEST_GATE`; guarded by `ORCHEDEV_LIVE_CLI_TESTS=1` |
| `tests/acceptance/02_terminal_lifecycle_suite.js:45` | Yes | **Live-only** | Kept out of `TEST_GATE`; guarded by `ORCHEDEV_LIVE_CLI_TESTS=1` |
| `tests/test_gemini_resume_resilience.js:257-270` (`tm.restartTerminal('gemini')`) | Yes | **Stub** | Pass `cliOverrides: { gemini: stubPath }` |
| `tests/test_gemini_settings_isolation.js:58-75` | No | **Not affected** | Static file/JSON schema migration test |
| `tests/test_gemini_sleep_mode.js:76-90` | Yes | **Stub** | Pass `cliOverrides: { gemini: stubPath }` |
| `tests/test_approval_and_usage_fixes.js:364-380` | No | **Not affected** | Uses `fake_echo_cli.js` fixture |
| `tests/test_plug_and_play_terminals.js:205-220` | No | **Not affected** | Static profile launch config checks |
| `tests/test_working_directory.js:23-24` (`test_project_1/2`) | No | **Not affected** | Workspace directory switching unit test |
| `tests/test_workspaces.js:353` (`other_root`) | No | **Not affected** | Database CRUD unit test |
| `tests/test_work_queue.js:130` (`workspace`, `ws`) | No | **Not affected** | Queue store unit test |

---

### (d) The Bridge Guard (`serverInstanceId`, `ERR_FOREIGN_INSTANCE`) (R9)

1. **Server Instance ID Generation:**
   In `server/server.js:148`:
   ```javascript
   this.serverInstanceId = crypto.randomUUID();
   ```
   In `server/terminal_manager.js:1580`:
   ```javascript
   spawnEnv.ORCHEDEV_INSTANCE_ID = this.serverInstanceId;
   ```
   *Unconditional assignment:* Overwrites any inherited `ORCHEDEV_INSTANCE_ID` (essential when test servers are launched from within a live OrcheDev terminal).

2. **Claude MCP Configuration Injection:**
   In `server/terminal_manager.js:1259`:
   ```javascript
   const mcpConfig = {
     mcpServers: {
       workbench: {
         command: process.execPath,
         args: this._bridgeArgs(id, inst.primary ? null : inst.role, resolvedCwd),
         env: {
           ORCHEDEV_INSTANCE_ID: this.serverInstanceId
         }
       }
     }
   };
   ```

3. **Bridge Registration Payload:**
   In `server/mcp/workbench_mcp_bridge.js:677`:
   ```javascript
   async function registerWithCoordinator() {
     const result = await coordinatorFetch('/api/intercom/register', 'POST', {
       agentId: AGENT_ID,
       sessionId: SESSION_ID,
       pid: process.pid,
       cliVersion: process.version,
       cwd: BRIDGE_CWD,
       instanceId: process.env.ORCHEDEV_INSTANCE_ID || null, // BUG-034
       capabilities: [ ... ]
     });
     ...
   ```

4. **Server Route Validation (`server/server.js:2592`):**
   ```javascript
   if (pathname === '/api/intercom/register' && req.method === 'POST') {
     try {
       const body = await this._readBody(req, res);
       const data = JSON.parse(body);

       if (data.instanceId && data.instanceId !== this.serverInstanceId) {
         logger.warn('INTERCOM:FOREIGN_INSTANCE_REJECTED',
           `Rejected registration from foreign server instance: expected ${this.serverInstanceId}, got ${data.instanceId}`,
           { agentId: data.agentId, foreignInstanceId: data.instanceId }
         );
         return this._json(res, 403, {
           error: 'Registration rejected: foreign server instance',
           code: 'ERR_FOREIGN_INSTANCE'
         });
       }

       if (!data.instanceId) {
         logger.info('INTERCOM:REGISTRATION_NO_INSTANCE_ID',
           `Agent registration for '${data.agentId}' carries no instanceId (backwards compatibility / strict environment mode)`,
           { agentId: data.agentId }
         );
       }

       const peer = this.intercomService.registerAgent(data);
       res.writeHead(200, { 'Content-Type': 'application/json' });
       res.end(JSON.stringify({ status: 'registered', peer }));
     } catch (e) {
       ...
     }
   }
   ```

5. **Heartbeat Handling:**
   Heartbeats do not require an additional instance ID check. If an agent fails registration (rejected with `403 ERR_FOREIGN_INSTANCE`), it is not in `intercomService.activePeers`. Any subsequent heartbeat call returns `{ status: 'unrecognized_peer' }`, prompting re-registration, which fails again and halts the bridge.

---

### (e) TempDir Harmonization (R10)

1. In `server/server.js:130–132`:
   ```javascript
   this.homeDir = homeDir || os.homedir();
   // BUG-034: Default tempDir to <homeDir>/tmp when home is isolated, avoiding host %TEMP% pollution
   const isIsolatedHome = path.resolve(this.homeDir) !== path.resolve(os.homedir());
   this.tempDir = tempDir || (isIsolatedHome ? path.join(this.homeDir, 'tmp') : os.tmpdir());
   ```
2. Pass `tempDir` to `TerminalManager`:
   In `server/server.js:158`:
   ```javascript
   this.terminalManager = new TerminalManager({
     cwd,
     profileStorePath,
     store: this.store,
     homeDir: this.homeDir,
     tempDir: this.tempDir, // NEW
     serverInstanceId: this.serverInstanceId // NEW
   });
   ```
3. Update `server/terminal_manager.js:664`:
   ```javascript
   _claudeTempFile(prefix, id) {
     const port = this.workbenchPort || 'noport';
     const fileName = id === 'claude' ? `${prefix}_${port}.json` : `${prefix}_${id}_${port}.json`;
     return path.join(this.tempDir, fileName);
   }
   ```
4. Verify `/api/integrations/remove` (`server.js:2331`):
   `/api/integrations/remove` receives `this.tempDir` directly from `WorkbenchServer`. Because `this.tempDir` is `<homeDir>/tmp` in isolated test runs, `integrations_cleanup.js` operates exclusively on isolated temp files, ensuring `test_integrations_cleanup.js` continues to pass cleanly.

---

### (f) Cleanup Script (`scripts/cleanup-test-leftovers.mjs`, NEW) (R13)

Instead of fragile name globs, the script validates `.project_root` provenance:

1. **`~/.gemini/tmp/` Cleanup Logic:**
   - Iterate over each folder `entry` in `~/.gemini/tmp/`:
   - Inspect `path.join(geminiTmp, entry, '.project_root')`.
   - If the file exists, read the recorded path `projectRoot`.
   - Resolve `projectRoot`:
     - Must be inside `os.tmpdir()` (`path.resolve(projectRoot).startsWith(path.resolve(os.tmpdir()))`).
     - Must no longer exist on disk (`!fs.existsSync(projectRoot)`).
   - If both conditions hold, the directory is an orphaned test directory and is slated for removal.
   - If `.project_root` is absent, or points to an existing folder, or points outside `os.tmpdir()`, **skip entirely**.

2. **`~/.gemini/history/` Cleanup Logic:**
   - Iterate over subdirectories in `~/.gemini/history/`.
   - If a subdirectory corresponds to a deleted `~/.gemini/tmp/` entry (by UUID or `.project_root`), slate for removal.

3. **`%TEMP%/orchedev_claude_*_<port>.json` Cleanup Logic:**
   - Match regex `/^orchedev_claude_(?:mcp_config|settings)_(?:[a-z0-9-]+_)?(\d+|noport)\.json$/`.
   - Extract port number. If `noport`, or if a TCP probe to `127.0.0.1:<port>` is refused, slate for removal.

4. **Safety Defaults:**
   - Runs in **dry-run** mode by default, printing matched directories, file counts, and reclaimed space.
   - Requires explicit `--yes` flag to perform deletions.
   - Refuses execution if target path matches `os.homedir()`, current repo checkout, or contains `.git` or `package.json`.

---

## 4. Test Plan

### 4.1 New Integration Suite: `tests/test_cli_env_isolation.js` (NEW)

Covers all assertions with corresponding mutations that produce test failures:

1. **Assertion 1 (Isolated child environment variables):**
   Start `WorkbenchServer` with `makeTempHome()`. Spawn stub terminal.
   Assert: `childEnv.HOME === tempHome`, `childEnv.USERPROFILE === tempHome`, `childEnv.GEMINI_CLI_HOME === tempHome`, `childEnv.TEMP === path.join(tempHome, 'tmp')`.
   *Mutation to FAIL:* Comment out `spawnEnv.GEMINI_CLI_HOME = this.homeDir` in `terminal_manager.js` → `[FAIL] GEMINI_CLI_HOME points inside temp home`.
2. **Assertion 2 (Real home parity - R15c):**
   Start `WorkbenchServer` with default parameters (`homeDir = null`).
   Assert: `spawnEnv` matches `process.env` exactly, with the single expected exception of `ORCHEDEV_INSTANCE_ID`.
   *Mutation to FAIL:* Set `spawnEnv.USERPROFILE = 'C:\\polluted'` when not isolated → `[FAIL] real home runs keep host USERPROFILE unchanged`.
3. **Assertion 3 (Instance ID environment variable - R15a):**
   Assert stub CLI child environment contains `ORCHEDEV_INSTANCE_ID` matching `server.serverInstanceId`.
   *Mutation to FAIL:* Change instance ID assignment to a constant or omit it → `[FAIL] child process receives matching ORCHEDEV_INSTANCE_ID`.
4. **Assertion 4 (Bridge registration guard - R15b):**
   - Register with matching `serverInstanceId` → status `200 registered`.
   - Register with no `instanceId` → status `200 registered` (backwards compatibility).
   - Register with foreign `serverInstanceId: 'foreign-uuid'` → status `403` and `ERR_FOREIGN_INSTANCE`.
   *Mutation to FAIL:* Remove the instance ID check in `server.js` → `[FAIL] foreign server instance registration rejected with 403`.
5. **Assertion 5 (Temp file placement):**
   Assert `tm._claudeTempFile('orchedev_claude_mcp_config', 'claude')` starts with `server.tempDir`.
   *Mutation to FAIL:* Hardcode `os.tmpdir()` in `_claudeTempFile` → `[FAIL] Claude temp file resides inside isolated temp dir`.
6. **Assertion 6 (Cleanup script fake home verification - R15d):**
   Execute `scripts/cleanup-test-leftovers.mjs` against a fake home (`--home <tmp>`, `--temp <tmp>`):
   - In dry-run: asserts candidate directories are detected and zero files are deleted.
   - With `--yes`: asserts only dead `.project_root` directories are deleted; active project directories remain intact.
   - Asserts real user profile is never touched.

---

### 4.2 Test Runner Snapshot Guard (`scripts/lib/real_profile_snapshot.mjs`, NEW) (R14)

A shared snapshot helper protects `scripts/release.mjs TEST_GATE`:

```javascript
// scripts/lib/real_profile_snapshot.mjs (NEW)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export function takeRealProfileSnapshot() {
  const home = os.homedir();
  const tmpDir = os.tmpdir();

  const geminiTmp = path.join(home, '.gemini', 'tmp');
  const geminiHistory = path.join(home, '.gemini', 'history');

  const topLevelTmp = fs.existsSync(geminiTmp) ? fs.readdirSync(geminiTmp) : [];
  const topLevelHistory = fs.existsSync(geminiHistory) ? fs.readdirSync(geminiHistory) : [];

  const hashFile = (p) => {
    if (!fs.existsSync(p)) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  };

  const extensionManifest = hashFile(path.join(home, '.gemini', 'extensions', 'orchedev-workbench', 'gemini-extension.json'));
  const settingsJson = hashFile(path.join(home, '.gemini', 'settings.json'));

  const tempOrchedevFiles = fs.existsSync(tmpDir)
    ? fs.readdirSync(tmpDir).filter(f => f.startsWith('orchedev_'))
    : [];

  return {
    topLevelTmp: new Set(topLevelTmp),
    topLevelHistory: new Set(topLevelHistory),
    extensionManifest,
    settingsJson,
    tempOrchedevFiles: new Set(tempOrchedevFiles)
  };
}

export function diffRealProfileSnapshot(before, after) {
  const newTmp = [...after.topLevelTmp].filter(x => !before.topLevelTmp.has(x));
  const newHistory = [...after.topLevelHistory].filter(x => !before.topLevelHistory.has(x));
  const manifestChanged = before.extensionManifest !== after.extensionManifest;
  const settingsChanged = before.settingsJson !== after.settingsJson;
  const newTempFiles = [...after.tempOrchedevFiles].filter(x => !before.tempOrchedevFiles.has(x));

  return {
    clean: newTmp.length === 0 && newHistory.length === 0 && !manifestChanged && !settingsChanged && newTempFiles.length === 0,
    newTmp,
    newHistory,
    manifestChanged,
    settingsChanged,
    newTempFiles
  };
}
```

Integration into `scripts/release.mjs`:
```javascript
const beforeSnapshot = takeRealProfileSnapshot();
// Run all TEST_GATE test suites...
const afterSnapshot = takeRealProfileSnapshot();
const diff = diffRealProfileSnapshot(beforeSnapshot, afterSnapshot);
if (!diff.clean) {
  console.error('TEST GATE FAILED: Leak detected in real user profile:', diff);
  process.exit(1);
}
```

---

## 5. Risk Analysis & Mitigations

1. **Windows Environment Variable Casing:**
   *Risk:* On Windows, environment variables are case-insensitive, but Node's `process.env` is case-preserving. Multiple casings (`Path`, `PATH`, `UserProfile`, `USERPROFILE`) can coexist.
   *Mitigation:* Iterate over `Object.keys(spawnEnv)`, match `key.toUpperCase()`, and delete all case variants before assigning standardized uppercase keys.
2. **`node-pty` ConPTY Environment Inheritance:**
   *Risk:* If `spawnEnv` omits critical system variables (`SYSTEMROOT`, `COMSPEC`, `PATH`), Windows ConPTY initialization can fail or fall back to system defaults.
   *Mitigation:* `spawnEnv` clones `process.env` first, preserving all standard system executables and DLL paths, only overriding user profile and temp roots.
3. **Claude CLI Authentication in Isolated Environments:**
   *Risk:* Real Claude Code expects credentials in `~/.claude/.credentials.json`. An isolated `CLAUDE_CONFIG_DIR` without credentials triggers an interactive terminal login prompt.
   *Mitigation:* Tests verifying UI, terminal mounting, or layout use `tests/helpers/stub_cli.mjs`. Real Claude CLI is only used in live-model acceptance suites.

---

## 6. Review Items Addressed (R8–R17)

- **R8:** Replaced non-existent `_resolveLaunchSpec` with `TerminalManager.getTerminalConfig()`, designing the stub override to replace `spec` before `isNodeFile` while preserving downstream Claude and Gemini argv appending.
- **R9:** Replaced instance-ID command arg and temp-cwd check with `spawnEnv.ORCHEDEV_INSTANCE_ID = this.serverInstanceId` and verified environment passing in Gemini CLI 0.72 (`sanitizeEnvironment`) and Claude Code (`env` block in MCP config). Updated `/api/intercom/register` route validation to reject foreign IDs with `403 ERR_FOREIGN_INSTANCE`.
- **R10:** Fixed `tempDir` contradiction: `WorkbenchServer` defaults `tempDir` to `<homeDir>/tmp` when `homeDir` is not the host home and passes it to `TerminalManager`.
- **R11:** Documented login screen risks in isolated CLIs and classified tests into stub, live-only, and not affected.
- **R12:** Verified all 19 test suites and temp folder name origins (`test-agents-suite`, `test-term-suite`, `workspace`, `ws`, `test-project-1/2`, `other-root`) with exact file:line evidence.
- **R13:** Redesigned cleanup script to inspect `.project_root` provenance (resolving inside `os.tmpdir()` and non-existent) rather than generic names.
- **R14:** Redesigned snapshot guard in `scripts/lib/real_profile_snapshot.mjs` to compare only top-level directory names and file hashes, avoiding live chat buffer pollution.
- **R15:** Added test plan coverage for (a) stub child env instance ID, (b) correct/missing instance ID registration success, (c) byte-for-byte real-home parity, and (d) cleanup script fake-home verification.
- **R16:** Clarified `GEMINI_CLI_HOME` behavior regarding `homedir()` and `settings.json`.
- **R17:** Included complete review item mapping and requirement traceability matrix.

---

## 7. Requirement Traceability Matrix

| BUG-034 Requirement / Section | Addressed in Section |
|---|---|
| Step 1: Environment variable overrides (`HOME`, `USERPROFILE`, `GEMINI_CLI_HOME`, etc.) | Section 3(a) |
| Step 2: Test stub CLI (`tests/helpers/stub_cli.mjs`) & test selection | Section 3(b) & 3(c) |
| Step 3: Foreign instance guard (`ERR_FOREIGN_INSTANCE` via `ORCHEDEV_INSTANCE_ID`) | Section 3(d) |
| Step 4: Claude temp file isolation under `<homeDir>/tmp/` | Section 3(e) |
| Step 5: Provenance-based cleanup script (`scripts/cleanup-test-leftovers.mjs`) | Section 3(f) |
| Acceptance Criteria: Isolation test suite & mutation proofs | Section 4.1 |
| Acceptance Criteria: Profile snapshot guard in `scripts/release.mjs` | Section 4.2 |
| Acceptance Criteria: Risk analysis & mitigation | Section 5 |
