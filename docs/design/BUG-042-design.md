# BUG-042 design: a worker that restarts (exit 199, or a restart OrcheDev planned) keeps its task

Author: Apollo, 2026-12-09. BUG-035's forced YOLO switch and BUG-041's per-task restarts need the "planned restart" path defined here.

## 1. Legit: from the live log
```
14:57:48.488 INTERCOM:AGENT_DISCONNECTED  gemini (mcp_gemini_1796738447600_24aa63e2)
14:57:48.497 RUNNING -> FAILED  "Agent 'gemini' disconnected during execution"
14:57:49.572 TERMINAL:EXIT code=199
14:57:49.573 TERMINAL:GEMINI_RELAUNCH  (resumes 3da04a9b)
```
The bridge's disconnect (`POST /api/intercom/disconnect`, sent when Gemini's MCP child shuts down) arrives about 1 s **before** the exit code is known. The task was failed 9 ms after it.

## 2. Code today (grep lines)
```
server/intercom_service.js:1113:  disconnectAgent({ agentId, sessionId }) {      -> peer OFFLINE, then failTask() for every CLAIMED/RUNNING task of the agent
server/intercom_service.js:972:  registerAgent({ agentId, sessionId, pid, cliVersion, cwd = null, capabilities = [] }) {
server/intercom_service.js:1681:    if (!peer || (sessionId && peer.sessionId !== sessionId)) {   (completeTask checks the CURRENT peer session; no claimedBySession check)
server/server.js:2670:        const ok = this.intercomService.disconnectAgent(data);   (bridge route)
server/server.js:854:  _releaseAgentPeer(agentId, reason) {                     -> disconnectAgent
server/server.js:177:    this.terminalManager.onGlobalExit((id) => {             -> _releaseAgentPeer(id, 'Terminal process exited')
server/server.js:811:      this._releaseAgentPeer(id, `Switching Gemini approval mode to ${mode}`);
server/server.js:1774:          this._releaseAgentPeer(termId, 'Terminal restarted by user');
server/terminal_manager.js:20:const GEMINI_RELAUNCH_EXIT_CODE = 199;
server/terminal_manager.js:2089:        listener(id, exitCode, signal);     (global exit listeners get the exit code)
```
Other callers of `_releaseAgentPeer` (close, terminate, workspace switch or close, remove instance) are deliberate stops. They keep failing the task.

## 3. Design

### 3.1 Intercom (intercom_service.js)
- `disconnectAgent({ agentId, sessionId, tasks = 'grace' })` gains **NEW** `tasks`: `'grace' | 'fail'`.
  - `'fail'`: today's behaviour.
  - `'grace'`: for each `CLAIMED`/`RUNNING` task of the agent:
    - set **NEW** `task.reconnectWaitUntil = now + this.timeouts.workerReconnectGraceMs` (**NEW**, default 90,000);
    - set `task.reconnectReason` (default "MCP connection closed");
    - log `INTERCOM:WORKER_RECONNECT_WAIT` `{ correlationId, agentId, graceMs }`;
    - persist.

    No `failTask`.
- **NEW** `expectReconnect(agentId, reason)`: marks that the next disconnect of this agent is planned. `disconnectAgent` then uses `'grace'` with that reason, even when called with `'fail'`. The mark lives 60 s.
- **NEW** `abandonReconnect(agentId, error)`: every task of the agent in a reconnect wait is failed now with `error`, and `reconnectWaitUntil` is cleared. It returns the count.
- `_checkLifecycleTimeouts`, execution branch: **before** the `waitingOnHuman` check, if `task.reconnectWaitUntil`:
  - `now > reconnectWaitUntil` → `failTask` "worker did not reconnect within 90 s (<reason>)";
  - otherwise pause the clock with the same `humanWaitSince` / `pausedMs` mechanism (`pauseReason = 'reconnect'`) and `continue`.

  So a task waiting for a reconnect never times out (BUG-036).
- `registerAgent` (a new session for the same `agentId`), after the new peer is stored, for each task of the agent with `reconnectWaitUntil`:
  - clear it and resume the clock (fold the pause into `pausedMs`);
  - set `task.toSessionId = task.claimedBySession = <new session>`;
  - log `INTERCOM:WORKER_RECONNECTED` `{ correlationId, agentId, downMs }`;
  - emit **NEW** event `task:worker_reconnected` `{ task, reason }`.

  The peer's status becomes `BUSY`.

### 3.2 Server (server.js)
- The bridge route (2670) passes `tasks: 'grace'`: a bridge that goes away might come back.
- `_releaseAgentPeer(agentId, reason, { tasks = 'fail' } = {})` passes `tasks` through. The user actions (close, restart, terminate) and workspace stops keep `'fail'`, as today. A user restart fails the task at once, as the bug asks.
- **Exit listener (177)** becomes `(id, exitCode) =>`:
  - `exitCode === 199` and the terminal is a Gemini one with `noRelaunch` (OrcheDev relaunches it): call `_releaseAgentPeer(id, 'Gemini relaunching (exit 199)', { tasks: 'grace' })`;
  - otherwise: `_releaseAgentPeer(id, 'Terminal process exited')`, then `intercomService.abandonReconnect(id, "Agent '<id>' exited (code N) during execution")`. This catches a crash whose bridge disconnect came first and put the task into grace.
  - A planned restart (`expectReconnect` mark still set) is not abandoned.
- `_switchGeminiApprovalMode` (811) calls `intercomService.expectReconnect(id, 'approval mode switch')` before `_releaseAgentPeer`. Today it only runs when the terminal is idle. BUG-035 makes it run in the middle of a task.

### 3.3 Dispatcher (work_dispatcher.js)
- **NEW** handler for `task:worker_reconnected`: `_enqueue({ terminalId: task.toAgent, correlationId, kind: 'worker_reconnected', message })` with **NEW** `buildWorkerReconnectedMessage(task, reason)`:
  - "[OrcheDev] You were restarted (<reason>) while working on task <id>. Continue it where you stopped and report with report_task_completion when done."
  - When the reason is `'approval mode switch'`, add: "A command that was waiting for approval was not run; run it again if you still need it."

## 4. The incident walked through
1. 14:57:48.488: the bridge disconnect is `'grace'`, so the task stays `RUNNING`, with `reconnectWaitUntil` set to 14:59:18 and `WORKER_RECONNECT_WAIT` logged.
2. 14:57:49.572: exit 199 on a `noRelaunch` Gemini, so the exit listener uses `'grace'`. Nothing is abandoned.
3. About 14:57:52: the relaunched Gemini's bridge registers a new session. The log shows `WORKER_RECONNECTED`, the clock resumes (about 4 s paused) and the dispatcher types the "continue" notice.
4. Gemini resumes `3da04a9b`, so it has the context, continues and reports. There is one task and no re-delegation.

## 5. Existing behaviour kept
| Behaviour | Kept how |
|---|---|
| A user restart, close or terminate fails the task at once | `_releaseAgentPeer` defaults to `'fail'` |
| A crash (exit ≠ 199) fails the task | the exit listener calls `abandonReconnect`. The task fails about 1 s later than today, with the exit code in the error |
| A worker that never returns fails | the grace deadline in `_checkLifecycleTimeouts` |
| Stale-session security on reports | unchanged: `completeTask` and `reportProgress` check the current peer session, which is the new one after re-registering |
| Heartbeat OFFLINE marking | unchanged; it doesn't fail tasks today and won't |
| BUG-036 timeouts | a task waiting for a reconnect is paused and doesn't time out |

## 6. Tests: new `tests/test_worker_reconnect.js`
- **Unit**, `IntercomService` with an in-memory store:
  - 1.1 a `'grace'` disconnect, then the same agent re-registers with a new session → `RUNNING`, `WORKER_RECONNECTED`, the pause is added to `pausedMs`, and `completeTask` with the new session succeeds;
  - 1.2 no re-register, the deadline passes (`workerReconnectGraceMs: 200`) → `FAILED` with "did not reconnect";
  - 1.3 a `'fail'` disconnect → `FAILED` at once (as today);
  - 1.4 `abandonReconnect` → `FAILED` at once with the given error;
  - 1.5 `expectReconnect`, then a `'fail'` disconnect → still grace;
  - 1.6 a task in a reconnect wait doesn't time out even past its budget.
- **Server**, real `WorkbenchServer`, stub CLI as `gemini` (`tests/helpers/stub_cli.mjs`), a task `RUNNING` on it:
  - 2.1 the stub runs `exit 199`, OrcheDev relaunches it, its bridge re-registers → the task is still `RUNNING`, and the stub's screen shows the "[OrcheDev] You were restarted" notice;
  - 2.2 the stub runs `exit 1` → the task is `FAILED` with "exited (code 1)" within about 2 s;
  - 2.3 a user restart through `POST /api/terminals/gemini/restart` → `FAILED` at once.
  - If the stub can't register an MCP bridge, 2.1 registers through `POST /api/intercom/register` with a new session after the relaunch, as the bridge would. Say which in the report.
- **Mutations:**
  - (a) the bridge route uses `'fail'` → 1.1 / 2.1 FAIL;
  - (b) no `abandonReconnect` in the exit listener → 2.2 FAIL;
  - (c) no clock pause for the reconnect → 1.6 FAIL.
- Add the file to TEST_GATE.
- **Live check:**
  - (1) 2.1 with the stub (real PTY, real server);
  - (2) the real Gemini, the next time it relaunches itself (for example `/auth`, which caused the 14:57 exit): the task survives and the log shows `WORKER_RECONNECT_WAIT` → `WORKER_RECONNECTED`.

## 7. Requirement table
| BUGS.md fix step / acceptance criterion | Section |
|---|---|
| Grace period with the clock paused, `WORKER_RECONNECT_WAIT` | 3.1, tests 1.1 and 1.6 |
| Same agent back in time → `RUNNING`, `WORKER_RECONNECTED`, one notice | 3.1, 3.3, tests 1.1 and 2.1 |
| No return / exit ≠ 199 / user restart → fail as today | 3.1, 3.2, tests 1.2–1.4, 2.2 and 2.3 |
| Don't double-handle: BUG-036 timeouts, BUG-041 planned restarts | 3.1 (pause), `expectReconnect` (3.1, 3.2) |
