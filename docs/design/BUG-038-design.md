# BUG-038 Design: Gemini Extension Stale Entry Liveness Probe & Pruning

## 1. Problem Summary & Motivation

On 2026-12-08 at 12:34:43 UTC, upon startup following an application update, OrcheDev logged:
```
[INFO] [TERMINAL:CONFIG_DISPLACED] Gemini extension entry 'workbench' belonged to another OrcheDev server; it is put back when this server is done with it
```
**No other OrcheDev server was running.** Only the single desktop application instance was active on loopback.
The `workbench` entry in `~/.gemini/extensions/orchedev-workbench/gemini-extension.json` was left behind by a previous OrcheDev process that was terminated by the desktop updater without executing a clean shutdown.

### Consequences
1. **Misidentified Ownership:** OrcheDev treated the dead entry as belonging to a live peer server and saved it in `this._displacedGeminiEntries`.
2. **Infinite Resurfacing:** On every Gemini terminal restart (14:00:23, 14:00:40) and upon server exit, OrcheDev restored the dead entry (`CONFIG_RESTORED`), then displaced it again (`CONFIG_DISPLACED`), leaving the dead port permanently in `gemini-extension.json`.
3. **Severe External CLI Stall:** When a developer starts plain `gemini` outside OrcheDev, Gemini CLI reads `gemini-extension.json`, attempts to connect to the dead OrcheDev loopback port, and hangs for the full MCP tool timeout of **15 minutes** (`MCP_TOOL_TIMEOUT_MS`).

---

## 2. Technical Architecture & Verified Codebase Facts

All line numbers and quotes below are verified via grep from `server/terminal_manager.js`.

### 2.1 Current Implementation in `server/terminal_manager.js`

1. **`_isOurGeminiEntry(entry)` (`terminal_manager.js:1462–1473`):**
   ```javascript
   _isOurGeminiEntry(entry) {
     if (!entry || !Array.isArray(entry.args) || !this.workbenchPort || !this.sessionToken) {
       return false;
     }
     const portIdx = entry.args.indexOf('--port');
     const tokenIdx = entry.args.indexOf('--token');
     if (portIdx === -1 || tokenIdx === -1) return false;
     return entry.args[portIdx + 1] === String(this.workbenchPort) &&
            entry.args[tokenIdx + 1] === this.sessionToken;
   }
   ```
2. **Displacement in `_writeGeminiExtension` (`terminal_manager.js:1571–1576`):**
   ```javascript
   const previous = current.mcpServers[serverName];
   if (previous && !this._isOurGeminiEntry(previous) && !this._displacedGeminiEntries.has(serverName)) {
     this._displacedGeminiEntries.set(serverName, previous);
     logger.info('TERMINAL:CONFIG_DISPLACED', `Gemini extension entry '${serverName}' belonged to another OrcheDev server; it is put back when this server is done with it`, { serverName });
   }
   current.mcpServers[serverName] = this._geminiEntry(id, targetCwd);
   ```
   *Flaw:* It displaces any entry not owned by this process unconditionally, without verifying whether the previous server is actually alive.
3. **Restoration on Per-Terminal Termination (`terminal_manager.js:2168–2176`):**
   ```javascript
   const displaced = this._displacedGeminiEntries.get(serverKey);
   if (displaced) {
     current.mcpServers[serverKey] = displaced;
     this._displacedGeminiEntries.delete(serverKey);
     logger.info('TERMINAL:CONFIG_RESTORED', `Put back another OrcheDev server's '${serverKey}' entry in ${extPath}`);
   } else {
     delete current.mcpServers[serverKey];
   }
   ```
4. **Restoration on Server Shutdown (`terminal_manager.js:2382–2394`):**
   ```javascript
   const restored = [];
   for (const key of ourKeys) {
     if (restore.has(key)) {
       current.mcpServers[key] = restore.get(key);
       restored.push(key);
     } else {
       delete current.mcpServers[key];
     }
   }
   if (restored.length) {
     logger.info('TERMINAL:CONFIG_RESTORED', `Put back another running OrcheDev server's entries (${restored.join(', ')}) in ${extPath}`);
   }
   ```
   *Flaw:* Re-injects dead entries into `gemini-extension.json` on shutdown, ensuring dead entries persist forever.

---

## 3. Surgical Design

### 3.1 Loopback Liveness Probe

A port check alone is insufficient because OS ephemeral ports are frequently reassigned to unrelated local processes. An entry is only considered "alive" if its port answers OrcheDev's loopback health endpoint with HTTP 200 `{ status: 'ok' }` within a 300 ms budget.

#### Implementation (NEW exported helper in `server/terminal_manager.js`):
```javascript
/**
 * BUG-038 (NEW): Extract port and token from a Gemini extension entry args array.
 */
export function parseEntryPortAndToken(entry) {
  if (!entry || !Array.isArray(entry.args)) return null;
  const portIdx = entry.args.indexOf('--port');
  const tokenIdx = entry.args.indexOf('--token');
  if (portIdx === -1 || portIdx + 1 >= entry.args.length) return null;
  const port = parseInt(entry.args[portIdx + 1], 10);
  if (isNaN(port) || port <= 0 || port > 65535) return null;
  const token = tokenIdx !== -1 && tokenIdx + 1 < entry.args.length ? entry.args[tokenIdx + 1] : null;
  return { port, token };
}

/**
 * BUG-038 (NEW): Probe whether an OrcheDev server is actively listening on a loopback port.
 * Checks HTTP GET http://127.0.0.1:<port>/api/health within timeoutMs (default 300ms).
 */
export async function probeServerLiveness(port, timeoutMs = 300) {
  if (!port || typeof port !== 'number' || port <= 0 || port > 65535) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return false;
    const body = await res.json();
    return body && body.status === 'ok';
  } catch {
    return false;
  }
}
```

---

### 3.2 Async Call Sites & Sync Start Timing

Because `_writeGeminiExtension` is synchronous and called during `getTerminalConfig()`, the liveness check runs **asynchronously before** the synchronous write path:

1. **Startup Prune in `WorkbenchServer.start()` (`server/server.js:400`):**
   `WorkbenchServer.start()` is `async`. Immediately after `this.server.listen()` allocates the port:
   ```javascript
   this.allocatedPort = this.server.address().port;
   this.terminalManager.setWorkbenchConnection({
     port: this.allocatedPort,
     sessionToken: this.sessionToken
   });

   // BUG-038: Asynchronously prune dead extension entries before pre-preparing configs
   await this.terminalManager.probeAndCleanStaleGeminiExtension();

   if (this.prePrepare) {
     for (const id of ['claude', 'gemini']) { ... }
   }
   ```
   - **Normal startup impact:** If `gemini-extension.json` is absent or already owned by this server, `probeAndCleanStaleGeminiExtension()` completes in 0 ms.
   - **Stale startup impact:** If a dead entry exists, the probe times out in ~300 ms, logs `CONFIG_STALE_DROPPED`, and prunes the entry before any terminal or CLI launches.
   - **Live multi-server startup impact:** If another OrcheDev server is running, `/api/health` returns HTTP 200 in ~5 ms. The live entry is saved in `_displacedGeminiEntries` and logged as `CONFIG_DISPLACED`.

2. **Clean Displaced Entries Method in `TerminalManager` (NEW):**
   ```javascript
   async probeAndCleanStaleGeminiExtension() {
     const extPath = this._geminiExtensionPath();
     if (!fs.existsSync(extPath)) return;

     let current = null;
     try {
       current = JSON.parse(fs.readFileSync(extPath, 'utf8'));
     } catch { return; }

     if (!current || !current.mcpServers) return;

     let modified = false;
     for (const [serverName, entry] of Object.entries(current.mcpServers)) {
       if (this._isOurGeminiEntry(entry)) continue;

       const info = parseEntryPortAndToken(entry);
       const isAlive = info ? await probeServerLiveness(info.port, 300) : false;

       if (!isAlive) {
         delete current.mcpServers[serverName];
         this._displacedGeminiEntries.delete(serverName);
         modified = true;
         logger.info('TERMINAL:CONFIG_STALE_DROPPED',
           `Dropped dead Gemini extension entry '${serverName}' (port ${info?.port || 'unknown'} is not listening)`,
           { serverName, port: info?.port }
         );
       } else if (!this._displacedGeminiEntries.has(serverName)) {
         this._displacedGeminiEntries.set(serverName, entry);
         logger.info('TERMINAL:CONFIG_DISPLACED',
           `Gemini extension entry '${serverName}' belonged to another OrcheDev server; it is put back when this server is done with it`,
           { serverName, port: info?.port }
         );
       }
     }

     if (modified) {
       const extDir = this._geminiExtensionDir();
       if (Object.keys(current.mcpServers).length === 0) {
         try { fs.rmSync(extDir, { recursive: true, force: true }); } catch {}
         logger.info('TERMINAL:CONFIG_UNLINKED', `Removed empty Gemini extension directory after dropping dead entries: ${extDir}`);
       } else {
         const tmpFile = path.join(extDir, `gemini-extension.json.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}`);
         fs.writeFileSync(tmpFile, JSON.stringify(current, null, 2), 'utf8');
         fs.renameSync(tmpFile, extPath);
       }
     }
   }
   ```

3. **Shutdown Verification in `TerminalManager.shutdownAll()` (`terminal_manager.js:2382`):**
   `shutdownAll()` is already `async`. Before restoring any displaced entry:
   ```javascript
   const restored = [];
   for (const key of ourKeys) {
     if (restore.has(key)) {
       const entry = restore.get(key);
       const info = parseEntryPortAndToken(entry);
       const isAlive = info ? await probeServerLiveness(info.port, 300) : false;

       if (isAlive) {
         current.mcpServers[key] = entry;
         restored.push(key);
       } else {
         delete current.mcpServers[key];
         logger.info('TERMINAL:CONFIG_STALE_DROPPED',
           `Dropping dead OrcheDev entry '${key}' on shutdown instead of restoring it (port ${info?.port} is dead)`,
           { serverKey: key, port: info?.port }
         );
       }
     } else {
       delete current.mcpServers[key];
     }
   }
   ```
4. **Per-Terminal Teardown in `TerminalManager.terminate(id)` (`terminal_manager.js:2168`):**
   When `terminate(id)` runs, if `displaced` exists:
   Extract port; if `await probeServerLiveness(info.port, 300)` is true, put it back (`CONFIG_RESTORED`). If dead, drop it (`CONFIG_STALE_DROPPED`).

---

### 3.3 Walkthrough of Real Incident (2026-12-08 12:34:43 UTC)

1. **Before Fix:**
   - Previous OrcheDev had port 54321. App update terminated it abruptly without clean shutdown.
   - `gemini-extension.json` was left holding `--port 54321`.
   - New OrcheDev started on port 59818.
   - New server inspected `mcpServers.workbench` (`port 54321`). `_isOurGeminiEntry` returned `false`.
   - Logged `TERMINAL:CONFIG_DISPLACED` and stored dead entry in memory.
   - On shutdown, wrote dead port 54321 back to disk.
2. **With Fix:**
   - New OrcheDev starts on port 59818.
   - In `server.start()`, `probeAndCleanStaleGeminiExtension()` extracts port 54321.
   - `probeServerLiveness(54321, 300)` probes `http://127.0.0.1:54321/api/health`.
   - Connection refused (port 54321 is dead). Returns `false`.
   - Logs `TERMINAL:CONFIG_STALE_DROPPED` ("Dropped dead Gemini extension entry 'workbench' (port 54321 is not listening)").
   - Deletes stale `workbench` entry from `gemini-extension.json`.
   - Does NOT store in `_displacedGeminiEntries`.
   - On shutdown, `ourKeys` has `workbench`. No displaced entry exists. Deletes `workbench`.
   - If no other servers are active, `gemini-extension.json` is unlinked and deleted.
   - Plain `gemini` outside OrcheDev launches cleanly without hanging.

---

## 4. Test Plan

Extend `tests/test_shared_home_cleanup.js` with dedicated BUG-038 test scenarios. All tests run in isolated temp homes (`makeTempHome()`), never touching `~/.gemini`.

### 4.1 Test Scenarios to Add

1. **Test 1 (Dead entry dropped at startup):**
   - Seed `extPath` with `mcpServers.workbench` pointing to an unbound dead port (e.g., port 64991).
   - Start `WorkbenchServer` with `homeDir: tmpHome`.
   - Assert server logs `TERMINAL:CONFIG_STALE_DROPPED`.
   - Assert server does NOT log `TERMINAL:CONFIG_DISPLACED`.
   - Assert `gemini-extension.json` now carries this new server's active port and token.
2. **Test 2 (Dead entry dropped on shutdown):**
   - Displace an entry for a second server that was alive at startup, then shut down that second server.
   - Shut down the primary server.
   - Assert primary server logs `CONFIG_STALE_DROPPED` on exit instead of `CONFIG_RESTORED`.
   - Assert `gemini-extension.json` does not exist (unlinked because 0 entries remain).
3. **Test 3 (Live second server entry preserved and restored):**
   - Start Server A on port A.
   - Start Server B on port B.
   - Server B displaces Server A's entry, logging `CONFIG_DISPLACED` (because Server A responds HTTP 200 on `/api/health`).
   - Shut down Server B.
   - Assert Server B logs `CONFIG_RESTORED` and restores Server A's entry to `gemini-extension.json`.
   - Server A is still healthy.

### 4.2 Mutation Tests

| Target Code | Mutation | Expected Test Failure |
|---|---|---|
| Startup probe in `probeAndCleanStaleGeminiExtension` | Comment out `probeServerLiveness`; always consider previous entry alive | `[FAIL] startup drops dead entry (logged CONFIG_DISPLACED instead of CONFIG_STALE_DROPPED)` |
| Liveness validation on shutdown in `shutdownAll` | Comment out shutdown liveness check; restore unconditionally | `[FAIL] shutdown drops dead entry (restored dead port 64991 to extension file)` |
| Exit cleanup when nothing live owns entry | Comment out file unlinking on shutdown | `[FAIL] gemini-extension.json is removed on clean exit when no live servers remain` |

---

## 5. Requirement Traceability Matrix

| BUG-038 Requirement / Item | Addressed in Section |
|---|---|
| Fix 1: Port and token parsing from entry arguments | Section 3.1 (`parseEntryPortAndToken`) |
| Fix 2: `/api/health` 300ms loopback liveness probe | Section 3.1 (`probeServerLiveness`) |
| Fix 3: Async call site integration without slowing normal start | Section 3.2 |
| Fix 4: Drop dead entry and log `CONFIG_STALE_DROPPED` | Section 3.2 (`probeAndCleanStaleGeminiExtension`) |
| Fix 5: Remove workbench entry on exit when nothing live owns it | Section 3.2 (`shutdownAll`) |
| Acceptance Criteria 1: Shows `CONFIG_STALE_DROPPED`, not `CONFIG_DISPLACED` | Sections 3.2 & 4.1 |
| Acceptance Criteria 2: Clean exit unlinks file unless live server exists | Sections 3.2 & 4.1 |
| Tests: Extend BUG-013/020 tests in temp home with mutations | Section 4 |
