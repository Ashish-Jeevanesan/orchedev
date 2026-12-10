# BUG-041 design: worker sessions: a fresh session per task, context monitoring, handoff, and clean-up

Author: Apollo, 2026-12-09. **Builds on** BUG-037 (which chat file a terminal is really writing), BUG-040 (shared-read file access, Gemini title state, turn-end detection) and BUG-042 (`expectReconnect`: a planned restart keeps the task). It is implemented in two parts:
- **Part A**: sessions per task, the store, monitoring, clean-up and UI;
- **Part B**: handoff.

## 1. Facts
- A fresh session started at 10:34 today (`4b2e4648`) sends `"tokens":{"input":154188,"output":38,"cached":151641,…}`, `"model":"gemini-3.8-flash"` after **one** design task. The long session `3da04a9b` reached about 254k per turn and 40 MB.
- The store keeps each task as JSON in `tasks.data`, so new task fields (`phase`, `sessionCount`) need no column. New tables use the existing idempotent `CREATE TABLE IF NOT EXISTS` migration pattern (`work_store.js:26 export const SCHEMA_VERSION = 2;`, migrations in `_open`).
- The dispatcher types the "New task" prompt in `_wakeIdleWorkers` (`work_dispatcher.js:513`: `await this._inject(inst.id, this.buildWakeMessage(head, claimable.length - 1));`). That is the moment a worker is idle **between** tasks.
- A worker reaches OrcheDev mid-task only through MCP calls (`report_progress`, bridge line 594, whose reply goes back into the model's context) or when its turn ends (BUG-040 title `ready`). Text typed while Gemini is working is blocked by `idleBlocker`.

## 2. Part A

### 2.1 Settings (server getSettings / POST, like `hibernateMinutes`)
| key | values | default |
|---|---|---|
| `agents.sessionPolicy.gemini` | `continue` \| `per_task` \| `every_n` | `per_task` |
| `agents.sessionPolicy.codex` | same | `per_task` |
| `agents.sessionPolicy.claude` | same | `continue` |
| `agents.sessionEveryN` | 2–20 | 5 |
| `agents.keepRetiredSessionDays` | 0–90 (0 = delete the mirror copy at once) | 7 |
| `agents.handoffThresholdPct` | 30–90 | 60 |
| `agents.handoffMaxTokens` | 50k–2M | 400,000 |

Settings → Agents gets one group with these fields.

### 2.2 Store (work_store.js), `SCHEMA_VERSION = 3`
```sql
CREATE TABLE IF NOT EXISTS worker_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, terminal_id TEXT NOT NULL, agent TEXT NOT NULL,
  cli_session_id TEXT NOT NULL, generation INTEGER NOT NULL, owned INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT,
  task_count INTEGER NOT NULL DEFAULT 0, last_task_id TEXT,
  model TEXT, last_input_tokens INTEGER, peak_input_tokens INTEGER, file_bytes INTEGER,
  deleted_at INTEGER, mirror_deleted_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_ws_terminal ON worker_sessions (terminal_id, ended_at);
CREATE TABLE IF NOT EXISTS task_handoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, from_session_id TEXT, to_session_id TEXT,
  created_at INTEGER NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, context_tokens INTEGER);
CREATE INDEX IF NOT EXISTS idx_handoff_task ON task_handoffs (task_id, id);
```
- `owned = 0` for a session the **user** moved into (BUG-037 `switch` to a file OrcheDev didn't create). OrcheDev never deletes an unowned session.
- `end_reason`: `new_task` | `context_threshold` | `turn_error` | `user_restart` | `approval_mode_switch` | `app_exit` | `exited`.
- **NEW** store methods: `openWorkerSession`, `endWorkerSession`, `updateWorkerSession`, `listWorkerSessions({ terminalId, retired })`, `addHandoff` and `listHandoffs(taskId)`.
- Task JSON gains `phase` (`working` | `handoff_requested` | `handoff_written` | `restarting` | `resumed`) and `sessionCount`. Every phase change also adds a `task_events` row (`HANDOFF_REQUESTED`, `HANDOFF_WRITTEN`, `WORKER_RESTARTED`, `WORKER_RESUMED`, `SESSION_RETIRED`, `SESSION_FILE_DELETED`).

### 2.3 Session bookkeeping (**NEW** `server/worker_sessions.js`, class `WorkerSessions`)
- `onTerminalStarted(id, cliSessionId, resumed)`: open a row. A resume of the same ID reuses the open row.
- `onSessionSwitched(id, from, to)` (BUG-037's `MIRROR:GEMINI_SESSION_SWITCHED`): end the `from` row with `user_restart`, and open a row for `to` with `owned = 0`.
- `onTaskClaimed(id, taskId)`: increment `task_count`, set `last_task_id`, and the task's `sessionCount++`.
- `onTerminalExited(id, reason)`: end the row.
- These are called from the server listeners that already exist: start, exit, the mirror switch and `task:transition` to `RUNNING`.

### 2.4 A fresh session before a task (work_dispatcher.js)
In `_wakeIdleWorkers`, before typing the wake message (line 513), for an agent terminal whose policy says so (**NEW** `sessions.needsFreshSession(id)`):
- `per_task`: the open row's `task_count >= 1`;
- `every_n`: `task_count >= N`.

If so:
1. end the row with `new_task`;
2. `await terminals.restartTerminal(id, {})`, with no resume, so the CLI gets a new session ID. The approval mode follows the global mode, so Sleep Mode is kept;
3. log `SESSION:FRESH_FOR_TASK` `{ terminalId, taskId, previous }` and `continue` the loop.

The next pass types the wake message once the bridge has registered (`idleBlocker` blocks until then). No task is claimed yet at this point, so nothing can fail. `_releaseAgentPeer` is used with `'fail'` (no task).
- Never in the middle of a turn: `idleBlocker(id)` must be null **before** the restart, as for typing.

### 2.5 Context monitoring
- **NEW** `readGeminiContext(filePath)` in `gemini_active_session.js`: shared read (BUG-040) of the last 512 KB. It returns the last `"tokens":{"input":N…}` and `"model":"…"`, or `null`. With no token record, it falls back to `{ bytes }` only.
- It is called in `_mirrorTerminal` after the mirror, for the terminal's active file (BUG-037). It stores `last/peak_input_tokens`, `model` and `file_bytes` on the session row, and broadcasts `worker_context` `{ terminalId, inputTokens, windowTokens, pct }`.
- **NEW** `CONTEXT_WINDOWS = { default: 1_000_000 }`, overridable by setting `agents.contextWindows` (JSON). Unknown models use `default`.
- Pane: a small `ctx 15%` label next to the tab badges (`terminal_view.js`, next to `_renderApprovalModeBadge`), with a title giving the tokens and model.

### 2.6 Clean-up of retired sessions
**NEW** `sessions.cleanup()` runs at start and hourly (unref'd timer, cleared in `shutdown`). For rows with `ended_at`, `owned = 1` and `deleted_at IS NULL`, whose ID is **not** any running terminal's `cliSessionId` and not in a pairing for a running Claude session:
- delete `~/.gemini/tmp/<slug>/chats/session-*-<id8>.jsonl`, but only after checking that the file's first-line `sessionId` equals the row's ID; set `deleted_at`;
- once `ended_at` is older than `keepRetiredSessionDays`, delete the mirror copy and set `mirror_deleted_at`;
- log `SESSION:FILE_DELETED` `{ path, sessionId, kind: 'cli'|'mirror' }` for each.

Never delete Claude's sessions (the orchestrator), unowned rows, or anything not in the table.

### 2.7 UI
- Task inspector: "Sessions: N · Handoffs: M". Each handoff can be expanded (`GET /api/tasks/:id/handoffs`).
- Settings group (2.1). The pane's `ctx` label (2.5).

## 3. Part B: handoff in the middle of a task
1. **Trigger:** a running task's worker context `pct >= handoffThresholdPct` or `inputTokens >= handoffMaxTokens` → `phase = handoff_requested`, log `HANDOFF_REQUESTED`.
2. **Ask** through every channel that reaches a working Gemini:
   - (a) the next MCP reply to that worker (`report_progress`, `ask_parent`, `get_delegation_status`, …): the server adds `handoffRequested: { correlationId }` to the response, and the bridge appends to its text: "Context is getting large. Call write_handoff for task <id> with: goal, done so far (files changed), what's left, decisions, exact next step. Then stop and wait.";
   - (b) when its turn ends (BUG-040 stall at title `ready`), type the same text instead of the stall nudge.
3. **NEW MCP tool** `write_handoff({ correlationId, content })` (a worker tool; bridge list line 533):
   - 50 ≤ length ≤ 8,192, otherwise an error;
   - only the task's worker may call it;
   - stores a `task_handoffs` row (`source: 'agent'`), sets `phase = handoff_written` and replies "Handoff saved. Stop now; OrcheDev will restart you with it."
4. **Restart** at the next safe point (title `ready` or `action`, quiet for 1.5 s: the same rule as BUG-035):
   - `expectReconnect(id, 'context handoff')` (BUG-042) and `phase = restarting`;
   - end the session row with `context_threshold`;
   - `restartTerminal(id, {})` (a **fresh** session);
   - on re-register, BUG-042's reconnect notice is **replaced** for this reason by: "[OrcheDev] Continue task <id> in this fresh session. Handoff:\n<content>\n\nOriginal instructions:\n<task.instructions>";
   - `phase = resumed`, log `WORKER_RESUMED`.

   The clock is paused from `handoff_written` until the resume (the `reconnect` pause in BUG-042).
5. **No handoff within 10 minutes** of the request, or context ≥ 90% of the window: build one from:
   - the task text;
   - the BUG-036 partial work since the claim baseline (`capturePartialWorkSinceBaseline`);
   - the last `report_progress` message.

   Store it with `source: 'auto_generated'` and restart at the next safe point as in step 4.
6. **Crash in the middle of a handoff:** on start-up, a task that `resumeInterrupted` re-queues keeps its handoffs. `buildWakeMessage` appends the latest handoff when the task has one ("Your previous session left this handoff: …").

### 3.7 Where Part B goes in the code as it is now (Apollo, 2026-12-10, overrides 3.1–3.6 where they differ)
Part A is in place and reviewed (see BUGS.md BUG-041 "Part A review"). Hooks, checked against the code today:
- **Phase.** `task.phase` (`working` | `handoff_requested` | `handoff_written` | `restarting` | `resumed`) is task data, saved like the other task fields (call `intercomService._persist()` after a change; it writes through `store.saveTasks`). Every change also writes a `task_events` row (`HANDOFF_REQUESTED`, `HANDOFF_WRITTEN`, `HANDOFF_AUTO_GENERATED`, `WORKER_RESUMED`). The state machine is not touched.
- **Trigger (3.1).** `WorkerSessions.updateContext(terminalId, ctx)` (`worker_sessions.js:261`, called from `server._mirrorTerminal`) already has `pct` and `inputTokens`. Add a callback `onThreshold(terminalId, ctx)` passed in the constructor; it fires once per session row and task (Apollo, Part B review: a worker that finishes its task instead of writing the handoff keeps the big session, and its next task must be asked again) when `pct >= handoffThresholdPct` or `inputTokens >= handoffMaxTokens` and the terminal has a RUNNING task (`intercomService.getActiveTask(id)`) whose `phase` is `working`/`resumed`. The server sets `phase = handoff_requested` and `task.handoffRequestedAt = Date.now()`. Only for a policy other than `continue`? **No:** the handoff applies under every policy (context does not care about the policy).
- **Ask (3.2a).** In the server's MCP handlers that a worker calls while working (`report_progress`, `ask_parent`, `get_delegation_status`, `wait_for_advice`), when the caller's task has `phase === 'handoff_requested'`, add `handoffRequested: { correlationId }` to the JSON. In `workbench_mcp_bridge.js`, when a tool result has `handoffRequested`, append the text from 3.2 to the text it returns. One shared helper; don't copy the text.
- **Ask (3.2b).** In the BUG-040 stall check (`server.js` around line 1100, `isReadyStall`), when the task's phase is `handoff_requested`, type the handoff text instead of the stall nudge (and don't count it as the nudge). If it was already typed once for this phase, do nothing more there.
- **`write_handoff` (3.3).** Add it to the bridge's **worker** tool list next to `report_progress` (`workbench_mcp_bridge.js:280`), and a server route like the other worker calls. It checks: the task exists, the caller's agentId is `task.toAgent`, the task is CLAIMED/RUNNING, 50 ≤ `content.length` ≤ 8192. Then `store.addHandoff({ taskId, fromSessionId: <current cliSessionId>, toSessionId: null, source: 'agent', content, contextTokens })`, `phase = handoff_written`, and start the clock pause: `if (!task.humanWaitSince) { task.humanWaitSince = now; task.pauseReason = 'handoff'; }` (the reconnect path keeps an existing `humanWaitSince`, `intercom_service.js:1253`, and adds the span to `pausedMs` on re-register, `:1061`). `write_handoff` is also accepted while the phase is still `working` (a worker may hand off on its own).
- **Restart (3.4).** Check on the same tick as the approval-mode reconcile, per terminal: phase `handoff_written` and `this._geminiAtSafePoint(id)` (`server.js:868`; real time, see GEMINI.md). Then, in this order: `phase = restarting`; `intercomService.expectReconnect(id, 'context handoff')` (`intercom_service.js:1166`); `workerSessions.retireSession(id, 'context_threshold')`; `terminalManager.restartTerminal(id, {})` in a `try` (on failure: log `SESSION:HANDOFF_RESTART_FAILED`, set `phase = handoff_written` again so the next tick retries; no tight loop: at most once per 30 s).
- **Resume message (3.4).** On re-register, `intercom_service` emits `task:worker_reconnected` with `reason`, and the dispatcher types `buildWorkerReconnectedMessage(task, reason)` (`work_dispatcher.js:170`). For `reason === 'context handoff'`, `buildWorkerReconnectedMessage` returns the text from 3.4 with the **latest** handoff (`store.listHandoffs(id)`, last row) and the task's full instructions. After it is enqueued: `phase = resumed`, `toSessionId` of the handoff row set to the new `cliSessionId`, `task.sessionCount += 1`, event `WORKER_RESUMED`. The claim moves to the new bridge session already (`intercom_service.js:1069-1070`).
- **Fallback (3.5).** On the same tick: phase `handoff_requested` and (`now - task.handoffRequestedAt >= 10 min` or `ctx.pct >= 90`) → build the text from `task.instructions`, `capturePartialWorkSinceBaseline(task)` (`intercom_service.js`) and the last `report_progress` message; `addHandoff({ source: 'auto_generated', ... })`; `phase = handoff_written`; event `HANDOFF_AUTO_GENERATED`; then the restart above. Use the server's `this._now()` for the 10 min (so a test can move it); keep `_geminiAtSafePoint` on real time.
- **Crash (3.6).** `buildWakeMessage` (`work_dispatcher.js`) appends "Your previous session left this handoff:\n<content>" when `store.listHandoffs(task.correlationId)` is not empty (the latest). A re-queued task whose phase was `handoff_requested`/`handoff_written`/`restarting` gets `phase = working` on re-queue.
- **UI.** The inspector already shows "Handoffs: M" from `task.handoffCount`; set `handoffCount` on each `addHandoff`. A "View" link per handoff opening a read-only dialog with the content (`GET /api/tasks/:id/handoffs` exists).
- **Tests (5, Part B)** go in `tests/test_worker_sessions.js`, with the real server and the stub CLI as A1–A3 do, and **real-looking data** (`chatHeader`, `tokenRecord`, `chatName` helpers at the top of the file): a token record above the threshold is what crosses it (write it into the session's chat file; don't call `onThreshold` by hand). Add **B6**: a failing `restartTerminal` during the handoff restart is logged, the task stays RUNNING and is retried after 30 s (fake `_now`). Mutations to run on the real files: no `expectReconnect` → B3; the resume message without the handoff → B3; `write_handoff` accepts a different agent → B2; no fallback → B4; `buildWakeMessage` without the handoff → B5; no 30 s retry limit → B6.

## 4. Existing behaviour kept
| Behaviour | Kept how |
|---|---|
| Claude (orchestrator) keeps one conversation | policy `continue` by default |
| A task is typed only into an idle worker | the fresh session is started under the same `idleBlocker` rule |
| Approval mode and Sleep Mode across restarts | `restartTerminal` uses the global mode |
| A user `/resume` into an old session | BUG-037 follows it; that row has `owned = 0` and is never deleted |
| Mirror copies (BUG-018 restore) | kept for `keepRetiredSessionDays` |
| The task state machine | unchanged; `phase` is extra data |

## 5. Tests: new `tests/test_worker_sessions.js` (temp HOME, in-memory store, stub CLI)
- **Part A:**
  - A1 `per_task`: two queued tasks → the terminal restarts between them, and each task's claim session ID differs;
  - A2 `continue` → no restart;
  - A3 `every_n = 2` → restart after the second;
  - A4 rows and `task_events` match;
  - A5 `readGeminiContext` on a 3 MB fake chat with token records → the last values, read without a lock (a writer appends at the same time without EBUSY);
  - A6 clean-up deletes only owned, retired, non-running files whose first-line ID matches; an unowned row and the active file survive; the mirror copy is deleted only after N days (fake clock);
  - A7 migration: a v2 DB file opens, gets the tables, and its tasks are intact.
- **Part B:**
  - B1 the threshold is crossed → the next `report_progress` reply contains the handoff request;
  - B2 `write_handoff` validation (too short, wrong agent);
  - B3 handoff written + title `ready` → restart with a fresh ID; the task stays `RUNNING`, and the stub's screen shows "Continue task … Handoff:" with the content and the instructions;
  - B4 no handoff after 10 min (fake clock) → `auto_generated`;
  - B5 restart in the middle of a handoff → the wake message carries the handoff.
- **Mutations:**
  - no `idleBlocker` before the fresh restart → A1 types into a busy stub;
  - clean-up without the first-line check → A6;
  - no `expectReconnect` → B3 FAIL (task failed).
- Add the file to TEST_GATE.
- **Live check:**
  - Part A with the stub (two tasks, two sessions);
  - real Gemini after the release with `handoffMaxTokens` set to 50k: a long task goes through one handoff and completes, and the old chat file is gone afterwards.

## 6. Requirement table
| BUGS.md behaviour / acceptance criterion | Section |
|---|---|
| 1 Session policy per worker (defaults: Gemini/Codex per task, Claude continue) | 2.1 |
| 2 A new task gets a new session; only when idle; wait for the bridge | 2.4, A1–A3 |
| 3 Context monitoring (tokens, window table, file-size fallback, pane) | 2.5, A5 |
| 4 Automatic handoff; `write_handoff`; fallback; clock paused | 3, B1–B4 |
| 5 Clean-up of retired files; keep the mirror for N days; never active or orchestrator files; log each one | 2.6, A6 |
| 6 Errors restart too (turn error + failed nudge) | BUG-040's `TURN_STALLED_AGAIN` → the handoff path (3.4) with `end_reason: 'turn_error'` |
| Work store tables, migration, phases and events | 2.2, A4, A7 |
| UI: sessions/handoffs, context %, settings | 2.5, 2.7 |
| After an OrcheDev restart in the middle of a handoff, resume from the stored phase | 3.6, B5 |
