# BUG-040 design: a mirror that never locks the live chat file, and noticing when Gemini stops mid-task

Author: Apollo, 2026-12-09. Ships together with BUG-037: that fix makes the mirror follow the big file Gemini is really writing.

## 1. Legit: reproduced
`scratchpad/ebusy.mjs`, 2026-12-09: a child process appends lines to a 40 MB file (as Gemini does) for 8 s, while the parent copies it every 20 ms.

| Copy method | Writer appends OK | Writer EBUSY/EPERM |
|---|---|---|
| `fs.copyFileSync` (today's mirror) | 8,239 | **32,587** |
| `openSync(src,'r')` + `readSync` (shared read) | 14,314 | **0** |

`CopyFileW` opens the source without write sharing. Node's `fs.openSync(…, 'r')` shares read, write and delete. Gemini 0.72.1 doesn't retry a failed chat write: its turn ends with `✕ [API Error: EBUSY …]`.

## 2. Code today (grep lines)
```
server/transcript_mirror.js:54:      fs.copyFileSync(sourceFile, destFile);        mirrorClaude: live file, runs while Claude writes
server/transcript_mirror.js:89:      fs.copyFileSync(mirroredFile, localFile);     restoreClaude: before Claude starts, keep
server/transcript_mirror.js:171:      fs.copyFileSync(sourceFile, destFile);       mirrorGemini: live file
server/transcript_mirror.js:295:      fs.copyFileSync(mirroredFile, targetChatPath); restoreGemini: before Gemini starts, keep
server/terminal_manager.js:1872:    ptyProcess.onData((data) => {
server/terminal_manager.js:2157:  getActivity(id) {
server/server.js:345:      extraWaiting: (id) => {
server/server.js:585:    this.terminalManager.onQuietOutput(id, () => this._scheduleDebouncedMirror(id));
server/server.js:282:    this._geminiSleepMode = false;
server/server.js:478:          this.osNotifier.notify({                  (inside broadcastEvent, per event type)
server/work_dispatcher.js:114:    if (to === DelegationState.TIMED_OUT && task.toAgent && this._isAgentTerminal(task.toAgent)) {
server/intercom_service.js:1684 / 1876 / 2330:  peer.lastToolCallAt = …   (claim, progress/advice, completion)
```
- `extraWaiting(id)` (agent_activity.js:31) returns a reason, and the agent then counts as **waiting**. `waitingOnHuman` (server.js:357) then **pauses the task clock**, and the pane shows the reason. Existing machinery, reused.
- Gemini's window title carries its state. Its own settings text says: "status icons (Ready: ◇, Action Required: ✋, Working: ✦)" (`dynamicWindowTitle`, default `true`, gemini-cli bundle). Fixtures have `\x1b]0;✦  Working… (ws_cap)` and `\x1b]0;✋  Action Required (…)`.

## 3. Design

### 3.1 Shared-read, append-only mirror (transcript_mirror.js)
- **NEW** `syncLiveFile(src, dst)`, used at lines 54 and 171 instead of `copyFileSync`. The restores at 89 and 295 stay as they are.
  1. `fd = fs.openSync(src, 'r')`, `size = fstat(fd).size`. Read `head` = the first 4 KB.
  2. State per `dst`, in memory (**NEW** `this._liveSync: Map<dst, { offset, head }>`). With no state and `dst` existing: if `dst`'s first 4 KB equal `head` and `dst.size <= size`, set `offset = dst.size`; otherwise `offset = 0`.
  3. If `size < offset` or the head changed (Gemini rewrote the file): a full re-copy. Read `src` in 1 MB chunks through `fd` into `dst + '.tmp'`, then rename over `dst`. Log `MIRROR:RESYNCED` `{ file, bytes }`.
  4. Otherwise, if `size > offset`: append bytes `[offset, size)` in 1 MB chunks to `dst` (`openSync(dst, 'a')`). Log `MIRROR:GEMINI_APPENDED` (or `MIRROR:CLAUDE_APPENDED`) `{ file, added, total }`. The existing `*_COPIED` log is kept for the first copy only.
  5. Always close `fd` in `finally`. Set `offset = size`.
- The "already up to date" check (mtime and size) stays in front, so nothing is read when nothing changed.
- No back-off timer is needed: nothing is locked any more, and the mirror is synchronous, so two copies can't overlap in one process. (This replaces fix step 2 of the bug, which assumed the lock stays.)
- A half-written last line is fine: bytes are appended in order, and the rest follows on the next run.

### 3.2 Gemini title state (terminal_manager.js)
- In `onData` (line 1872), for Gemini terminals only: keep a 200-character carry buffer, and match `/\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g`. From the **last** title in the chunk, the first non-space character gives the state: `◇` ready, `✋` action, `✦` working, anything else ignored.
  - Store **NEW** `terminalRecord.geminiTitleState` and `geminiTitleAt` (set only when the state changes).
  - `getActivity()` (line 2157) also returns `titleState` and `titleAt`.

### 3.3 Noticing a stopped turn (server.js)
- **NEW** `_checkGeminiTurnEnd(id)`, registered in `_watchGeminiTerminal` as one more `onQuietOutput` listener, and also called every 2 s from a **NEW** server interval for Gemini terminals (unref'd, cleared in `shutdown`), so a stall is noticed even with no output. (`AgentActivity.start()` ticks every 1 s, `agent_activity.js:38`. The check is kept out of it so `compute()` stays free of side effects.)
- A **stall** is all of:
  - the agent has a task in `RUNNING` (`intercom.getActiveTask(id)`);
  - `titleState === 'ready'` for ≥ 5 s;
  - `titleAt > task.startedAt`;
  - the agent's `peer.lastToolCallAt` is older than `titleAt` (no MCP call since the turn ended).
- The error text is the last match of `/✕ \[API Error: ([^\]\n]{1,300})/` in `getScreenTail(id, 2500)` with ANSI stripped. If there is none: "ended its turn without reporting".
- On a new stall (**NEW** `this._geminiStalls: Map<id, { task, at, error, nudged }>`):
  - log `GEMINI:TURN_ABORTED` `{ terminalId, task, error }` (error found) or `GEMINI:TURN_ENDED_WITHOUT_REPORT`;
  - `broadcastEvent('gemini_turn_stalled', { terminalId, task, error })`, plus a new branch in `broadcastEvent`'s `osNotifier` block: title "`<name>` stopped while working on a task", body = the error text or "ended its turn without reporting";
  - `extraWaiting` (server.js:345) also returns `Gemini stopped (<error>) while on task <id>. Type "continue" in its terminal` for a stalled terminal. That shows on the pane and pauses the clock through `waitingOnHuman`.
- **Sleep Mode** (`this._geminiSleepMode`), once per task:
  - queue a delivery through the dispatcher (**NEW** kind `turn_nudge`, **NEW** `buildTurnNudgeMessage`): "[OrcheDev] Your last turn ended (<error>) before you reported task <id>. Continue it where you stopped, then call report_task_completion.";
  - set `nudged = true`;
  - if the same task stalls again after the nudge: no second nudge; log `GEMINI:TURN_STALLED_AGAIN`, notify, and stay waiting.
- **Clear** the stall (log `GEMINI:TURN_RESUMED`) when any of these happen: `titleState` becomes `working` after `at`, the agent makes an MCP call (`lastToolCallAt > at`), or the task leaves `RUNNING`.
- Not done here: `/compress` of big sessions (fix step 4). BUG-041 (a new session per task, plus handoff) removes the cause, so it belongs there.

## 4. Existing behaviour kept
| Behaviour | Kept how |
|---|---|
| The mirror's content equals the source | append-only plus full re-copy on a rewrite; test 1.1 compares bytes |
| A restore before start still copies the whole file | lines 89 and 295 unchanged |
| The approval-prompt waiting reason (`_geminiApprovalBlocks`) | `extraWaiting` checks it first, then stalls |
| The dispatcher doesn't type into a busy agent | the nudge uses the normal queue; a stalled agent is idle, so it gets it |
| BUG-036 timeout and late reports | a stall only applies to `RUNNING`; the clock pause uses the same `humanWaitSince` path, which is already tested |
| Claude terminals | title tracking and stall checks are for Gemini only; Claude only gets the shared-read mirror |

## 5. Tests
- **`tests/test_transcript_mirror.js` (NEW):**
  - 1.1 a child process appends to a 40 MB file for 5 s while the mirror runs every 20 ms: the writer sees **0** EBUSY/EPERM and the final mirror is byte-equal to the source;
  - 1.2 the source is truncated and rewritten: the mirror re-syncs (`MIRROR:RESYNCED`) and is equal again;
  - 1.3 a second sync with nothing new reads nothing (the mtime check);
  - 1.4 the same for `mirrorClaude`;
  - mutation: put `copyFileSync` back → 1.1 FAIL (busy > 0).
- **`tests/test_gemini_turn_stall.js` (NEW):**
  - real `WorkbenchServer`, stub CLI as `gemini` (extend `tests/helpers/stub_cli.mjs` with `title <ready|working|action>`, which prints the real OSC title, and `apierror <text>`, which prints `✕ [API Error: <text>]`);
  - give it a RUNNING task:
    - 2.1 title working→ready plus the error line → `GEMINI:TURN_ABORTED` and the activity reason contains the error;
    - 2.2 the clock pauses (`humanWaitSince` set);
    - 2.3 with Sleep Mode on, exactly one `turn_nudge` is typed into the stub;
    - 2.4 title back to working → `TURN_RESUMED` and the clock resumes;
    - 2.5 a second stall after the nudge → no second nudge, `TURN_STALLED_AGAIN`;
    - 2.6 Sleep Mode off → no nudge, a notification event only;
    - 2.7 an MCP call after the title change → no stall;
    - 2.8 no RUNNING task → no stall.
  - Mutations: no title tracking → 2.1; nudge without the `nudged` flag → 2.5; stall without the `lastToolCallAt` check → 2.7.
- Add both files to TEST_GATE.
- **Live check (BUGS.md):**
  - (1) the stub CLI run above (real PTY, real server);
  - (2) real Gemini, after the release: a long task with a session over 30 MB, then `workbench.log` shows `MIRROR:GEMINI_APPENDED` and no `EBUSY`;
  - (3) real Gemini: press Esc mid-task (Gemini shows "Request cancelled" and returns to Ready). OrcheDev shows "stopped" within about 10 s, and in Sleep Mode types one nudge.

## 6. Requirement table
| BUGS.md fix step / acceptance criterion | Section |
|---|---|
| Never lock the live file; copy only what's new; re-copy on a rewrite | 3.1, tests 1.1–1.3 |
| Same for the other live `copyFileSync` (Claude, line 54); restores unchanged | 3.1, test 1.4 |
| Back off / no overlapping copies | 3.1 (not needed without a lock; synchronous) |
| Notice an API error / a return to idle without `report_*`; `GEMINI:TURN_ABORTED`; clock paused; attention plus notification | 3.2, 3.3, tests 2.1, 2.2, 2.6 |
| Sleep Mode: one nudge, escalate if it fails again | 3.3, tests 2.3, 2.5 |
| `/compress` for large sessions | moved to BUG-041 |
| No `EBUSY` with a 30 MB+ session; incremental appends in the log; shown within about 10 s | 3.1, 3.3, live check |
