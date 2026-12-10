# BUG-035 design: Sleep Mode switches Gemini to YOLO within a bound, and doesn't escalate safe multi-line commands meanwhile

Author: Apollo, 2026-12-09. This replaces Atlas's draft of the same name. **Depends on** BUG-040 (Gemini title state, 3.2), BUG-042 (`expectReconnect`, the planned restart that keeps the task) and BUG-037 (resume the session Gemini really writes).

## 1. Facts
### 1.1 Code today (grep lines)
```
server/server.js:760:  _geminiTerminalIsIdle(id) {                 false while the terminal has a task -> a 50-min task means a 50-min wait
server/server.js:771:  _reconcileGeminiApprovalModes(reason) {
server/server.js:776:      if (this._geminiTerminalIsIdle(id)) {
server/server.js:782:        this._geminiModePending.add(id);           a Set: no start time, no bound
server/server.js:790:      this._geminiModeTimer = setInterval(() => this._reconcileGeminiApprovalModes('turn finished'), 2000);
server/server.js:811:      this._releaseAgentPeer(id, `Switching Gemini approval mode to ${mode}`);   fails a RUNNING task (BUG-042)
server/server.js:638/671/678/713:  sleepMode: this._geminiSleepMode       the prompt watcher already sees Sleep Mode while the switch is pending
server/gemini_approval_policy.js:177:    if (body.length !== 1) return { error: 'multi-line-command' };   runs BEFORE the Sleep Mode branch
server/gemini_approval_policy.js:230:  if (hasChainingOrPiping(command) || DANGEROUS_PATTERNS.some((p) => p.test(command))) {
server/gemini_approval_policy.js:239:  if (sleepMode) {
public/js/terminal_view.js:1007:  _renderApprovalModeBadge(id, status) {
```
### 1.2 How Gemini 0.72.1 hides lines in a box
From the bundle (`chunk-FOPB55J4.js`), shown inside the box:
- `... first ${n} line(s) hidden (${key} to show) ...`
- `... last ${n} line(s) hidden (${key} to show) ...`
- narrow terminals: `... ${n} hidden (${key}) ...`

The text is drawn with `wrap: "truncate"`, so a cut line ends in `…`. Fixture: `tests/fixtures/gemini_prompts/long_replace.txt` has `... first 124 lines hidden (Ctrl+O to show) ...`.

A long **single** command is wrapped over several box lines. Today that also counts as `multi-line-command`.

### 1.3 Fix step 3 already exists
An escalated prompt sets `_geminiApprovalBlocks` (server.js:697). Then:
- `extraWaiting` (server.js:345) makes the agent "waiting", so the task clock pauses (`waitingOnHuman`, server.js:357);
- `broadcastEvent('gemini_approval', ESCALATED)` fires an OS notification (server.js:488).

So nothing new is needed for step 3. Test 4 below only proves it in Sleep Mode.

## 2. Design

### 2.1 Policy: a multi-line shell command in Sleep Mode (gemini_approval_policy.js)
- `extractRequestedCommand(pre, { allowMultiLine })` **NEW** option. With `allowMultiLine` and `body.length > 1`:
  - If any body line matches **NEW** `HIDDEN_LINES_MARKER = /\.\.\.\s+(?:(?:first|last)\s+)?\d+\s+(?:lines?\s+)?hidden\b/i` or ends with `…`: return `{ error: 'multi-line-hidden' }`.
  - Otherwise return `{ command: body.join('\n'), lines: body }`.
- `evaluateShellPrompt(region, sleepMode)` calls `extractRequestedCommand(region.pre, { allowMultiLine: sleepMode })`. For a multi-line result, the existing veto (line 230) is applied to:
  - (a) **every line** on its own;
  - (b) the lines joined with `''`, which rebuilds a token split by wrapping, such as `Remove-Ite` + `m`;
  - (c) the lines joined with `' '`.

  Any hit → `ESCALATE matches-dangerous-pattern`. Otherwise `AUTO_APPROVE` with **NEW** reason `sleep-mode-multi-line`.
- Without Sleep Mode nothing changes: `body.length !== 1` → `multi-line-command`.
- The untrusted-input marker check (`containsUntrustedMarker`) still runs first, unchanged.
- The server logs each Sleep Mode decision as `GEMINI_APPROVAL:SLEEP_APPROVED` (an `AUTO_APPROVE` while `sleepMode`) or `GEMINI_APPROVAL:SLEEP_BLOCKED` (an `ESCALATE` while `sleepMode`). These are in addition to the existing logs, for the acceptance criterion "the log shows how each prompt in the window was handled".

### 2.2 Bound on the pending switch (server.js)
- `_geminiModePending` becomes a `Map<id, { since, mode, forced: false }>`. The checks keep the same meaning (`.has`, `.delete`, `.size`).
- **NEW** setting `agents.sleepSwitchMaxWaitMinutes`, default **5**, range 1–60. It is read and validated in `getSettings` / the settings POST like `hibernateMinutes` (server.js:953, 2286), and is a number field in Settings → Agents.
- In `_reconcileGeminiApprovalModes`, when a terminal is not idle and `now - since >= bound`, the terminal is **overdue**: on the first overdue tick, log `GEMINI_APPROVAL_MODE:SWITCH_OVERDUE` once. From then on, switch at the next **safe point**.
- **Safe point** (**NEW** `_geminiAtSafePoint(id)`), all of:
  1. `activity.titleState` (BUG-040) is `ready` (between turns) or `action` (a permission prompt is waiting, so its tool has **not** run);
  2. no output for ≥ 1.5 s (`lastOutputAt`);
  3. not `working`. While Gemini's title is Working, a model call or a tool (for example a shell command) is running, and killing it could leave half-done work. A long tool run is not a human wait, so waiting for it is right. BUG-040's stall check covers a turn that never ends.

  At a safe point, log `GEMINI_APPROVAL_MODE:FORCED_AFTER_WAIT` `{ terminalId, waitedMs, titleState, task }`, then call `_switchGeminiApprovalMode(id, desired, 'Sleep Mode: forced after Xm')`.
- `_switchGeminiApprovalMode`, when the terminal has a `CLAIMED`/`RUNNING` task: call `intercomService.expectReconnect(id, 'approval mode switch')` (BUG-042) before `_releaseAgentPeer`. The task stays `RUNNING`, its clock pauses until the bridge re-registers, and the dispatcher types BUG-042's "You were restarted (approval mode switch)… a command that was waiting for approval was not run" notice. The resume uses the session Gemini is really in (BUG-037, `_refreshGeminiSession` at the start of the switch).
- An escalated prompt on screen (`_geminiApprovalBlocks`) no longer blocks the forced switch: title `action` is a safe point. Clear the block when the switch starts.
- Turning Sleep Mode off while pending removes the pending entry, as today (`wrong` no longer contains the terminal).

### 2.3 Pane status (UI)
- **NEW** broadcast `gemini_mode_pending` `{ terminalId, mode, since, overdue }` when an entry is added or becomes overdue, and `{ terminalId, mode: null }` when it is removed.
- `terminal_view.js`: **NEW** `_renderModePendingBadge(id, info)`, next to `_renderApprovalModeBadge`. A `YOLO…` badge (class `badge-ghost`) with the title "Sleep Mode: switching Gemini to YOLO after the current turn (waiting Xm)". After the bound: "…switching at the next safe point". The minutes are refreshed every 30 s from `since`. The badge is removed when the entry goes, and the real `YOLO` badge takes over.

## 3. The incident walked through
1. 12:57: a task is running. 12:58:18: Sleep Mode is turned on, the terminal is busy, so `pending = { since: 12:58:18 }` and the `YOLO…` badge shows.
2. 12:58:13 to 12:58:55: multi-line prompts arrive with `sleepMode` true. Each is approved (`SLEEP_APPROVED sleep-mode-multi-line`) when no line is hidden and no line or join hits the veto. Otherwise it is escalated with a notification and the clock paused, as today.
3. 13:03:18: the bound passes, so `SWITCH_OVERDUE` is logged. At the next moment Gemini's title is Ready or Action Required and output is quiet for 1.5 s:
   - `FORCED_AFTER_WAIT` is logged, then `expectReconnect` is called;
   - the restart uses `--approval-mode yolo --resume <the active session>`;
   - the task stays `RUNNING`, and the "continue" notice is typed;
   - Gemini continues in YOLO.

   The switch is about 5 minutes after Sleep Mode was turned on, not 62.
4. 13:48: no timeout from the switch, because the clock was paused during the restart.

## 4. Existing behaviour kept
| Behaviour | Kept how |
|---|---|
| Without Sleep Mode, a multi-line command always goes to the human | `allowMultiLine` only when `sleepMode` |
| Untrusted-input marker, dangerous patterns and chaining are vetoed in Sleep Mode | still checked, now on every line and on both joins |
| Edit and skill prompts are not widened by Sleep Mode | the shell path only |
| An idle terminal switches at once | unchanged (`_geminiTerminalIsIdle` → switch) |
| A prompt already waiting when Sleep Mode turns on is approved once | unchanged (`_onGeminiSleepModeChanged`) |
| BUG-018: never resume another or an empty session | the switch path is unchanged, using BUG-037's resolved ID |
| BUG-019: guard rules (`.env`, keys, `.git`, destructive) in YOLO | unchanged; Gemini's policy file is loaded in YOLO as well |

## 5. Tests: extend `tests/test_gemini_sleep_mode.js`
- **Policy**, pure `evaluate()` on screen text built like the fixtures:
  - P1 Sleep Mode, two safe lines → `AUTO_APPROVE sleep-mode-multi-line`;
  - P2 Sleep Mode, a `... first 12 lines hidden (Ctrl+O to show) ...` line → `ESCALATE multi-line-hidden`;
  - P3 the narrow form `... 12 hidden (Ctrl+O) ...` → escalate;
  - P4 a line ending in `…` → escalate;
  - P5 `Remove-Ite` / `m` wrapped → escalate (the `''` join);
  - P6 a second line `git push | tee x` → escalate (chaining on one line);
  - P7 Sleep Mode **off**, two safe lines → `multi-line-command` (unchanged);
  - P8 the real fixture `long_replace.txt` is still not auto-approved in Sleep Mode.
- **Bound and safe point**, a real `WorkbenchServer`, stub CLI as `gemini` (with BUG-040's `title` command), a `RUNNING` task, the bound set to 1 minute, the clock faked through a `now` hook on the server (**NEW** `this._now = () => Date.now()`, used by the pending code):
  - B1 Sleep Mode on with title `working` → pending, no switch, `gemini_mode_pending` broadcast;
  - B2 the clock moves past the bound with title still `working` → `SWITCH_OVERDUE`, still no switch;
  - B3 title `ready` and quiet for 1.5 s → `FORCED_AFTER_WAIT`, then a restart with `--approval-mode yolo` (seen with the stub's argv probe);
  - B4 the task is still `RUNNING` after the restart (BUG-042), and the stub's screen shows the "approval mode switch" notice;
  - B5 title `action` past the bound → switches (an escalated prompt doesn't block);
  - B6 Sleep Mode off while pending → no switch, and the badge event clears.
- **Step 3 in Sleep Mode**, S1: an escalated prompt (P2) while a task runs → `humanWaitSince` set and an OS-notification `gemini_approval` `ESCALATED` broadcast.
- **Mutations:**
  - (a) remove the hidden-marker check → P2 / P3 FAIL;
  - (b) remove the `''` join → P5 FAIL;
  - (c) no bound → B3 FAIL;
  - (d) allow `working` as a safe point → B2 FAIL;
  - (e) no `expectReconnect` → B4 FAIL.
- **Live check:**
  - (1) the stub run above (real PTY, real server, real restart);
  - (2) real Gemini, after the release: turn on Sleep Mode in the middle of a task that runs multi-line commands. No human prompt for safe ones, the switch is at about 5 minutes, and the task finishes.

## 6. Requirement table
| BUGS.md fix step / acceptance criterion | Section |
|---|---|
| While the switch is pending, treat Sleep Mode as on, but keep the multi-line safety (Apollo's analysis) | 2.1, P1–P8 |
| Log `SLEEP_APPROVED` / `SLEEP_BLOCKED` | 2.1 |
| Bound (default 5 min), forced at a safe point, `FORCED_AFTER_WAIT`, resume the same session | 2.2, B1–B5, BUG-037 |
| A task running during the forced switch continues | 2.2 (BUG-042 `expectReconnect`), B4 |
| An escalated prompt in Sleep Mode: notify, blocked, clock paused | 1.3 (exists), S1 |
| Pane: "switching Gemini to YOLO after the current turn (waiting Xm)" | 2.3, B1, B6 |
| Never waits longer than the bound | 2.2. The exception is a single tool call that runs longer: it is waited for on purpose, and BUG-040 catches a stall |
