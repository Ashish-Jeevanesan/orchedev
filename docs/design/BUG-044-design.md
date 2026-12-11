# BUG-044 design: record prompts typed directly into agent terminals

Author: Apollo, 2026-12-10. Implementer: Atlas. Verifier: Apollo.
Requirements and acceptance criteria are in BUGS.md → BUG-044. This file says **how**. If anything here contradicts BUGS.md, BUGS.md wins: stop and ask through `ask_parent`.

Line numbers were checked against `main` at `4f79c90` (v0.9.1).

---

## 1. Facts this design rests on (checked, not assumed)

1. **Every byte OrcheDev types goes through one function:** `TerminalManager.injectInput(id, text)` (`server/terminal_manager.js:2290`). It writes a bracketed paste, then `\r` after `submitDelayMs`. Its only caller is `WorkDispatcher._inject` (`server/work_dispatcher.js:627`), which every delivery kind uses (`task_timeout_stop`, `report`, `late_report`, `worker_reconnected`, `advice_request`, `advice_answer`, `handoff_prompt`, `turn_nudge`, wake messages).
2. **The two other OrcheDev writes** are `terminalManager.write(id, '1\r')` at `server/server.js:744` and `:1354` (answering a Gemini approval prompt). They are not prompts, but they pass through `write()`, the same function as the user's own keystrokes.
3. **The user's keystrokes** arrive over the terminal WebSocket: `server/server.js:1720` `this.terminalManager.write(terminalId, msg.data)`. Nothing else in the server calls `write()` except fact 2.
4. **Claude:** the `UserPromptSubmit` hook is already installed (`terminal_manager.js:863`). Claude passes JSON on stdin with a `prompt` field. `agent_hook.mjs` currently drops it (`main()`, builds `body` from `message`/`notificationType` only). The hook must **print nothing** for `UserPromptSubmit`: Claude adds a hook's stdout to the model's context.
5. **`/api/agent-events`** reads at most 65 536 bytes (`server/server.js:2703`). A 16 K-character prompt in UTF-8 plus JSON escaping can exceed that.
6. **Gemini chat file** (`~/.gemini/tmp/<slug>/chats/session-*.jsonl`, found with `TranscriptMirror.getGeminiChatPath(cliSessionId, cwd)`): append-only JSONL. A user prompt is a line `{"id","timestamp","type":"user","content":[{"text":"..."}]}`. Tool results are also `type:"user"` but their content parts are `{functionResponse:...}`, with no `text`. The first user record of a session is `<session_context>…`. Lines `{"$set":…}` and `{"$patch":…}` change earlier records; ignore them. **Gemini slash commands are not written to the chat file at all** (checked across every chat file on this machine: 0 user records starting with `/`).
7. **The mirror** copies the Gemini file only 10 s after output stops (`_scheduleDebouncedMirror`, `server.js:665`). Too slow for AC2 (5 s). The prompt reader needs its own tail of the file, with the BUG-040 rule: open `'r'`, read only new bytes, close at once, never lock.
8. **Task clock** (`IntercomService` tick, `server/intercom_service.js:2090–2145`): pauses set `task.humanWaitSince` and `task.pauseReason`, resume adds to `task.pausedMs`. Today the pause/resume is only a `logger.info`, not a task event.
9. **Task events:** `WorkStore.addEvent({correlationId,type,actor,summary})`, summary capped at 2000 chars. `IntercomService._emitEvent` writes the event and broadcasts `workbench_event` to the Activity feed.
10. **Activity feed** (`public/js/activity_view.js`) is live only: it shows what was broadcast since the page loaded. AC9 needs it to load stored direct prompts on start.
11. **Schema:** `WorkStore` `SCHEMA_VERSION = 3`, `CREATE TABLE IF NOT EXISTS` plus idempotent `ALTER`s in `_open()`.
12. **`completeTask`** only checks `task.toAgent === agentId` and the peer session (`intercom_service.js:1817–1831`). A task created directly in `RUNNING` for an agent can be completed by that agent.
13. **The DB** is `~/OrcheDev/data/orchedev.db` (`launcher_main.js:52`), inside the folder "Delete app data" removes (`src-tauri/installer/hooks.nsh:23–50`). Nothing extra is needed for uninstall; a test still proves it (section 8).

---

## 2. New module: `server/direct_prompts.js`

One class, `DirectPromptService`. It owns detection, the echo filter, storage, the steering state and retention. Nothing else decides whether a prompt is direct.

```js
export class DirectPromptService {
  constructor({ store, intercom, terminals, transcriptMirror, broadcast, getProjectCwd, now = () => Date.now() })
  start()            // 2 s Gemini tail timer (unref), retention prune now + every 24 h (unref)
  stop()
  noteInjected(terminalId, text, at)          // fingerprint of what OrcheDev typed
  noteUserKeystrokes(terminalId, data)        // line buffer, only for slash commands
  recordPrompt(terminalId, { text, at, source })   // 'claude_hook' | 'gemini_chat' | 'keystrokes'
  onAgentState(terminalId, state)             // ends steering when a turn ends
  list({ limit = 200, sinceTs = 0 } = {})
  track(directPromptId)                       // "Track as task"
  prune()
  // read by AgentActivity / task view:
  lastDirect(terminalId)                      // { at, kind } | null
}
```

### 2.1 Fingerprints (AC3)
- `noteInjected` stores `{ norm, at }` per terminal, where `norm = normalize(text)`. Keep at most 20 per terminal and drop entries older than **10 s** (`ECHO_WINDOW_MS = 10_000`).
- `normalize(s)`: `\r\n` and `\r` → `\n`, remove a leading/trailing bracketed-paste marker if present, collapse runs of whitespace to one space, trim.
- A prompt is OrcheDev's when a stored fingerprint for **that terminal** has `at` within 10 s **before** the prompt's time, and `promptNorm === norm`, or one starts with the other's first 200 characters (CLIs may trim or wrap). The matched fingerprint is **removed** (one echo per injection).
- **The prompt's time** is `Date.parse(record.timestamp)` for Gemini (Gemini's own time, not when OrcheDev read the line) and the hook's arrival time for Claude. Do not use read time for Gemini: the reader can lag several seconds.
- `at` in `noteInjected` is the time of the `\r` (after `submitDelayMs`), not the paste.
- **Hook point:** add `onInjected(listener)` to `TerminalManager` (same pattern as `onAnyOutput`), called in `injectInput` right after the `\r` is written, with `(id, clean, Date.now())`. `server.js` wires it to `directPrompts.noteInjected`. Do **not** put the fingerprint call in `WorkDispatcher`: `injectInput` is the choke point (fact 1).

### 2.2 Slash commands and empty submits (AC4)
- Claude's hook may or may not fire for built-in commands; Gemini never records them (fact 6). So commands are taken from the **user's keystrokes**, for both CLIs.
- `noteUserKeystrokes(id, data)` keeps a per-terminal line buffer:
  - printable characters append;
  - `\x7f` and `\b` delete the last character;
  - text between `\x1b[200~` and `\x1b[201~` appends (a paste);
  - any other escape sequence (arrows, history recall, Tab completion) marks the line `uncertain`;
  - `\x03` (Ctrl+C) and `\x15` (Ctrl+U) clear the line;
  - `\r` ends the line: if not `uncertain` and it matches `^\/([A-Za-z][\w:-]*)`, call `recordPrompt(id, { text: '/' + name, at: now, source: 'keystrokes' })`. Then reset the buffer. Non-slash lines are dropped here: the prompt text comes from the hook or the chat file.
- **Wiring:** in `server.js:1720` call `directPrompts.noteUserKeystrokes(terminalId, msg.data)` next to `terminalManager.write`. Do **not** call it inside `TerminalManager.write()`, because the approval answers in fact 2 also use `write()`.
- In `recordPrompt`: text that trims to empty → ignore (no row, no event). Text that starts with `/` → `kind: 'command'`, stored text is only `/name` (first word, max 40 chars), never the arguments. Dedupe: the same command for the same terminal within 5 s is recorded once (the Claude hook and the keystrokes can both report it).

### 2.3 Claude path (AC1)
- `server/hooks/agent_hook.mjs`, for `UserPromptSubmit` only: add `body.prompt = input.prompt.slice(0, 16384)` and `body.promptTruncated = input.prompt.length > 16384` when `input.prompt` is a string. Still print nothing.
- `server/server.js` `/api/agent-events`: raise the body limit to `262144`. After `activity.recordHook(...)`, when `data.event === 'UserPromptSubmit'` and `typeof data.prompt === 'string'`, call `directPrompts.recordPrompt(agentId, { text: data.prompt, truncated: data.promptTruncated === true, at: Date.now(), source: 'claude_hook' })`.
- Turn end for Claude: the `Stop` hook. `AgentActivity` already maps it to `idle`/`waiting`; section 2.6 takes the end of steering from there.

### 2.4 Gemini path (AC2)
- Timer every 2 s (`start()`), for each instance with `integration === 'gemini'` and `status === 'RUNNING'`:
  1. `sid = terminals.getStatus(id).cliSessionId`; skip if none.
  2. Path cache per terminal `{ sid, path, offset, partial, seenIds:Set, since }`. If `sid` changed or no cache: `path = transcriptMirror.getGeminiChatPath(sid, getProjectCwd())`; start `offset = max(0, size − 1 MiB)`, and when `offset > 0` drop the first (partial) line; `since = max(serviceStartedAt, terminalStartTime)` where `terminalStartTime = terminals.getActivity(id).startTime`.
  3. `fs.openSync(path, 'r')`, `fstat`; if `size < offset` (file rewritten) reset `offset = 0`; read `[offset, size)` in ≤1 MiB chunks; `closeSync` in `finally`. Never `readFileSync` the whole file, never write to it.
  4. Split on `\n`; keep the last unterminated piece in `partial`. For each parsed line with `type === 'user'`, an `id` not in `seenIds`, `Date.parse(timestamp) >= since`, and content text parts (`content.filter(p => typeof p.text === 'string')`, joined with `\n`): skip if the text starts with `<session_context>`; else `recordPrompt(id, { text, at: Date.parse(timestamp), source: 'gemini_chat' })`. Lines with only `functionResponse` parts are tool results: skip.
- `since` is what stops a `/resume` of an old session from replaying its history as "direct prompts".
- Cap `seenIds` at 500 (drop oldest).

### 2.5 Recording (`recordPrompt`)
Order:
1. empty → return; command → section 2.2;
2. echo filter (2.1) → matched: `logger.debug('DIRECT:ECHO_SKIPPED', …, { terminalId, chars })`, return;
3. `task = intercom.getActiveTask(terminalId)` (CLAIMED or RUNNING);
4. store row (section 3). Text: capped at 16 384 chars, `truncated = 1` if cut; `null` when retention is 0;
5. `logger.info('DIRECT:PROMPT', 'Direct prompt to <id> (<n> chars)', { terminalId, chars, kind, taskId })` — **never** the text (AC10);
6. broadcast `workbench_event` through `intercom._emitEvent` **without** `correlationId` (so it doesn't add a task event twice): `eventType: 'USER_DIRECT_PROMPT'`, `agentId: 'user'`, `summary: 'You → <Name> (direct)'` or `'You ran /compress'`, `details: { directPrompt: <row as JSON> }`. `<Name>` = the terminal's display name (`terminals.getInstance(id).name || id`);
7. if `task` and `kind === 'prompt'`: `store.addEvent({ correlationId: task.correlationId, type: 'USER_DIRECT_PROMPT', actor: 'user', summary: text ?? '(text not kept)' })`, then start steering (2.6). A command does not start steering and does not add a task event.

### 2.6 Steering and the clock (AC5, AC6)
- Start: `task.steeringSince = at` (if not already set), `task.steeringPromptId = row.id`, `intercom._persist()`, broadcast `task_state_changed` with the task. The task view shows **"You're steering"** while `task.steeringSince` is set.
- `IntercomService` tick, in the execution branch, **after** the reconnect block and the `adviceStatus`/handoff `continue`s, **before** `waitingOnHuman`:
  ```js
  const steering = task.steeringSince && this.pauseClockWhileSteering !== false;
  ```
  treat it exactly like `waitingOnHuman` with `reason = 'user_steering'`. On the pause transition also `_emitEvent({ eventType: 'TASK_CLOCK_PAUSED', correlationId, agentId: 'user', summary: 'Time limit paused: you are steering' })`; on the resume transition, when the previous `pauseReason` was `user_steering`, `_emitEvent({ eventType: 'TASK_CLOCK_RESUMED', … summary: 'Time limit resumed after <n>s (you were steering)' })`. Do not add these events for the existing reasons (out of scope).
- `pauseClockWhileSteering` is a property on `IntercomService` (constructor option like `taskTimeoutExtension`, `intercom_service.js:343,390`). `server.js` sets it from the store at start-up and again in `/api/settings` when the setting changes.
- End of steering, `onAgentState(id, state)`:
  - `AgentActivity` gets an optional `onStateChange(id, prevState, nextState)` callback, called in `tick()` when the state changes. `server.js` wires it to `directPrompts.onAgentState`.
  - End when `nextState === 'idle'` **and** the agent was seen `working` since `steeringSince` (track a `sawWorking` flag per task), or when `idle` persists 60 s after `steeringSince` with no `working` seen (the prompt went nowhere).
  - Also end when the task leaves CLAIMED/RUNNING, and after a hard cap of **30 min** (checked on the 2 s timer) so a lost turn-end can't freeze a clock forever. Log `DIRECT:STEERING_CAPPED` when the cap fires.
  - Ending: `delete task.steeringSince`, `delete task.steeringPromptId`, `_persist()`, broadcast `task_state_changed`. The intercom tick then resumes the clock on its next pass.
  - `waiting` (a permission prompt mid-turn) does **not** end steering.

### 2.7 "Track as task" (AC8)
- `POST /api/direct-prompts/:id/track`.
  - Row not found → 404. Row `kind === 'command'` → 400.
  - Row already has `tracked_task_id` → 200 `{ task, alreadyTracked: true }`, nothing created.
  - Row has a `task_id` (it happened during a task) → 400 `ERR_ALREADY_IN_TASK`; the UI does not show the button for those.
  - The agent has an active task now → 409 `ERR_WORKER_BUSY`.
- New `IntercomService.createTrackedTask({ agentId, text, directPromptId, cwd })`: build the task the same way `createDelegation` does for `fromAgent: 'user'` (reuse it with `requiresApproval: false`, then move the task straight to `RUNNING` through `_transitionTask` with `claimTime = startedAt = now`; do not hand-build a second task shape). `instructions` = the prompt text, or `'(direct prompt; text not kept)'` with retention 0. Mark `task.trackedFromDirectPrompt = directPromptId`. Event `TASK_TRACKED_FROM_DIRECT` (actor `user`).
- Set `tracked_task_id` in the same request, in one store transaction with the check, so a double click can't create two tasks.
- The agent doesn't know the task id, so enqueue a delivery (`kind: 'tracked_task_notice'`) through the existing outbox (the dispatcher types it when the agent is idle):
  `[OrcheDev] The work you just did (or are doing) for the user's direct prompt is now tracked as task <ID>. When it is finished, call report_task_completion with correlationId "<ID>" and a short report.`
  It goes through `injectInput`, so it is fingerprinted and never recorded as direct.

### 2.8 Navigator (tab tooltip)
- `AgentActivity.compute` adds `direct: { at, kind }` to the snapshot when `directPrompts.lastDirect(id)` is newer than the last `noteInjected` for that terminal and less than 30 min old.
- `public/js/terminal_view.js` (tooltip built around line 1220): when `a.direct` is set and the state is `working` or `idle`, add a line `Direct prompt · <relative time>` ("just now" under 60 s, else "<n> min ago" / "<n> h ago"; `task_time.js` has only `formatDuration`, so add a small `formatAgo(ms)` there and use it).

### 2.9 Retention and settings (AC10, AC11)
- Settings (server `getSettings()` + `/api/settings` validation, same style as the others):
  - `pauseClockWhileSteering` (store key `tasks.pauseClockWhileSteering`, boolean, default **true**);
  - `directPromptRetentionDays` (store key `privacy.directPromptRetentionDays`, integer 0–365, default **30**).
- `prune()` at `start()` and every 24 h: delete `direct_prompts` rows with `ts < now − days·86 400 000`; for the same age, set `summary = '(text removed after N days)'` on `task_events` rows of type `USER_DIRECT_PROMPT`. With `0`: delete nothing by age, but new rows store `text = NULL` and the task event says `(text not kept)`. Changing the setting to 0 also blanks the text of existing rows (the user asked not to keep text).
- Settings UI: two controls in the existing Settings panel, next to the other agent/privacy settings, with one-line help each. The Settings dialog is built in `public/js/app.js` (see the `sessionEveryN` field around line 469 and the save at line 658); add the two fields there the same way.

---

## 3. Work store

- `SCHEMA_VERSION = 4`.
- In `SCHEMA` and (for existing DBs) in `_open()` as `CREATE TABLE IF NOT EXISTS`:
  ```sql
  CREATE TABLE IF NOT EXISTS direct_prompts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    terminal_id     TEXT NOT NULL,
    agent           TEXT NOT NULL,      -- integration: claude | gemini | codex
    cli_session_id  TEXT,
    ts              INTEGER NOT NULL,
    kind            TEXT NOT NULL,      -- prompt | command
    text            TEXT,               -- NULL when retention is 0
    chars           INTEGER NOT NULL,
    truncated       INTEGER NOT NULL DEFAULT 0,
    source          TEXT NOT NULL,      -- claude_hook | gemini_chat | keystrokes
    task_id         TEXT,
    tracked_task_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_direct_ts ON direct_prompts (ts);
  ```
- Methods: `addDirectPrompt(row) → id`, `getDirectPrompt(id)`, `listDirectPrompts({ limit, sinceTs })` (newest last, as the feed appends), `setDirectPromptTracked(id, taskId)` (returns false when already set: `UPDATE … WHERE id = ? AND tracked_task_id IS NULL`, check `changes`), `pruneDirectPrompts(beforeTs)`, `clearDirectPromptText()`, `redactDirectPromptEvents(beforeTs, summary)`. Prepared statements in `_prepare()` like the rest. No raw SQL outside `work_store.js` (GEMINI.md rule from BUG-041B).

---

## 4. HTTP API (all behind the existing session-token check)

| Method | Path | Result |
|---|---|---|
| GET | `/api/direct-prompts?limit=200` | `{ items: [row…] }` newest last |
| POST | `/api/direct-prompts/:id/track` | section 2.7 |

---

## 5. UI

### 5.1 Activity feed (`public/js/activity_view.js`, `public/index.html`)
- New chip `<button class="filter-chip" data-sev="DIRECT">Direct</button>` after "Errors".
- `_classifyEventCategory` (`activity_view.js:158`): return `'DIRECT'` for `USER_DIRECT_PROMPT` as the **first** check. The existing filter logic then works unchanged.
- Rendering a `USER_DIRECT_PROMPT` entry (`details.directPrompt` present):
  - summary line "You → Atlas (direct)" or "You ran /compress";
  - for prompts, a text block with the first 200 characters, then a **Show all** button that swaps in the full text (and "Show less"). Text goes in with `textContent`, never `innerHTML`;
  - when `text` is null: "(text not kept)";
  - a **Track as task** button only when `kind === 'prompt'`, `task_id` is null and `tracked_task_id` is null. Click → POST track; on success replace it with the task chip (`activity-corr-chip`, already clickable); on `alreadyTracked` do the same; on 409 toast the error.
  - an entry that happened during a task shows that task's chip.
- On start (where `app.js` creates `ActivityViewController`), `GET /api/direct-prompts?limit=200` and add each as an entry, using `eventId: 'DP_' + row.id` so a live broadcast of the same row (same `eventId`) is not added twice. `_emitEvent` therefore gets `eventId: 'DP_' + row.id` for these broadcasts: add an optional `eventId` parameter to `_emitEvent` (defaults to the current random one).

### 5.2 Task view (`public/js/task_view.js`)
- Timeline: `USER_DIRECT_PROMPT` → label **"You stepped in"**, the text (200 chars + Show all, same as the feed); `TASK_CLOCK_PAUSED`/`TASK_CLOCK_RESUMED` → existing event row style.
- Status: while `task.steeringSince` is set, show **"You're steering"** next to the state badge.
- Find where timeline event types map to labels and add these there; don't add a second renderer.

### 5.3 Tab tooltip
Section 2.8.

---

## 6. Privacy text
- `PRIVACY.md` "What OrcheDev stores on your computer": in the `~/OrcheDev` bullet, after "the work-queue database (tasks, their history and reports)", add: "prompts you type directly into agent terminals (kept for 30 days by default; you can change this or turn off keeping their text in **Settings**)". Add one sentence: "OrcheDev never sends these prompts anywhere and never writes them to its log files."
- `website/privacy.html`: the same text in the matching place. `tests/test_website_policy_links.js` may compare the two: run it.

---

## 7. Files

| File | Change |
|---|---|
| `server/direct_prompts.js` | **NEW** (section 2) |
| `server/hooks/agent_hook.mjs` | forward `prompt` for `UserPromptSubmit` |
| `server/terminal_manager.js` | `onInjected(listener)`, emitted in `injectInput` after `\r` |
| `server/server.js` | construct/start/stop the service; wire `onInjected`, ws keystrokes, `/api/agent-events` (limit + prompt), `AgentActivity.onStateChange`; settings; the two endpoints |
| `server/agent_activity.js` | `onStateChange` callback; `direct` in the snapshot |
| `server/intercom_service.js` | `user_steering` pause in the tick; `pauseClockWhileSteering`; `createTrackedTask`; optional `eventId` in `_emitEvent` |
| `server/work_store.js` | schema v4, table, methods |
| `public/index.html`, `public/js/activity_view.js`, `public/js/app.js`, `public/js/task_view.js`, `public/js/terminal_view.js`, Settings panel file | section 5 |
| `public/css/*` | only what the new elements need |
| `PRIVACY.md`, `website/privacy.html` | section 6 |
| `tests/test_direct_prompts.js` | **NEW** (section 8) |
| `tests/test_ui_smoke.js` | AC12 |
| `scripts/release.mjs` | add `node tests/test_direct_prompts.js` to `TEST_GATE` |

Out of scope: Codex (no reader yet; the code must not break when a Codex terminal exists), changing the existing clock reasons, the mirror.

---

## 8. Tests: `tests/test_direct_prompts.js`

Real `WorkbenchServer` with a temp home and temp DB, `tests/helpers/stub_cli.mjs` as the CLI (see `tests/test_worker_reconnect.js` and `tests/test_gemini_session_switch.js` for the set-up, the fake Gemini project dir and chat file, and peer registration). No real AI CLI, nothing under the real `~`. Numbered checks, each printing `[PASS]`/`[FAIL]`, exit code = failures.

1. **Claude prompt, no task (AC1, AC7):** POST `/api/agent-events` `{agentId:'claude', event:'UserPromptSubmit', prompt:'please check the logs'}` → one row (`kind prompt`, `source claude_hook`, `task_id null`), one `USER_DIRECT_PROMPT` broadcast (capture the WS) within 2 s, no task event anywhere.
2. **Hook script:** run the real `server/hooks/agent_hook.mjs --event UserPromptSubmit` with `{"prompt":"x"}` on stdin against the test server; assert a row appears **and the script's stdout is empty**.
3. **Gemini prompt (AC2):** a Gemini terminal on the stub, with its `cliSessionId` set to the fake chat file's session; append a `type:"user"` text record with the current timestamp → row within 5 s, `source gemini_chat`. Append a `functionResponse`-only user record and a `<session_context>` record → no rows. Append a record whose timestamp is before the terminal start → no row.
4. **Echo filter (AC3), both paths:** make the dispatcher type a real task into the stub (a queued task + auto pickup, so it goes through `_inject` → `injectInput`). Then send the same text as a Claude hook prompt / Gemini user record dated within 10 s of the `\r` → **no** row. The same text dated 15 s later → **a** row. (Use real waiting or an injectable clock on the service, but compare against the service's own `noteInjected` times; GEMINI.md rule: don't compare a fake clock to real timestamps.)
5. **Commands and empty (AC4):** send `/compress now\r` over the terminal WebSocket → one row `kind command`, `text '/compress'` (no `now`). Same command again via the Claude hook within 5 s → still one row. An empty `\r` → nothing. A line with an arrow key before `\r` (`/model\x1b[A\r`) → nothing. A paste `\x1b[200~/clear\x1b[201~\r` → `/clear`. The approval answer path (`write(id,'1\r')` from server code) → nothing.
6. **During a task (AC5):** task RUNNING on the Gemini terminal; a direct prompt → task event `USER_DIRECT_PROMPT` actor `user` with the text; `task.steeringSince` set; `task_state_changed` broadcast.
7. **Clock (AC6):** with the setting on, after the prompt the intercom tick pauses with `pauseReason 'user_steering'` and a `TASK_CLOCK_PAUSED` event; drive `onAgentState('gemini','working')` then `'idle'` → steering ends, `TASK_CLOCK_RESUMED`, `pausedMs` grew by the paused time. A task whose budget would have expired during the steering is **not** timed out. With the setting off → no pause, and the same task **does** time out.
8. **Steering ends without a turn:** idle for 60 s with no `working` → ends; 30-min cap → ends and logs `DIRECT:STEERING_CAPPED` (injectable clock).
9. **Track as task (AC8):** a direct prompt with no task → POST track → a RUNNING task for that agent with the prompt as instructions, `tracked_task_id` set, a `tracked_task_notice` delivery queued. Second POST → `alreadyTracked: true` and the task count unchanged. Two concurrent POSTs → one task. The agent's `report_task_completion` (through the registered peer) → COMPLETED. A prompt that happened during a task → 400. Agent busy → 409.
10. **Restart (AC9):** stop the server, start a new one on the same DB → `GET /api/direct-prompts` returns the rows; the task's events still include `USER_DIRECT_PROMPT`.
11. **Log (AC10):** read the test's `workbench.log`; none of the prompt texts used in this file appear; `DIRECT:PROMPT` lines do.
12. **Retention (AC10, AC11):** setting 0 → a new row has `text NULL` and existing rows' text is cleared; the task event says `(text not kept)`. Setting 1 day and a row with `ts` 2 days old → `prune()` deletes it and redacts its task event. `start()` prunes.
13. **Migration:** create a DB with the v3 schema (copy the v3 `SCHEMA` text into the test as a fixture, or open a DB built before this change), add a task, open it with the new `WorkStore` → `direct_prompts` exists, `schema_version` 4, the task is intact.
14. **Body limit:** a 16 384-character prompt of `é` (2 bytes each) reaches the server and is stored; 20 000 characters from the hook are stored as 16 384 with `truncated 1`.
15. **Delete app data:** the DB path is inside the data folder the uninstaller removes (assert `path.relative(dataDir, dbPath)` doesn't start with `..`), same as BUG-027's test style.

`tests/test_ui_smoke.js` (AC12): seed two direct prompts (one 500 chars), open the UI, click "Direct" → only those entries visible; the long one shows 200 chars and "Show all" expands it; the Track button is present on the no-task one.

**Mutations Atlas must run and report** (back up, mutate, run, restore, grep the mutation is gone):
- (a) `recordPrompt` skips the echo filter → check 4 FAILs;
- (b) the fingerprint uses read time instead of the Gemini record's timestamp → check 4 FAILs (make the reader lag on purpose in the test);
- (c) `noteUserKeystrokes` keeps command arguments → check 5 FAILs;
- (d) the tick ignores `steeringSince` → check 7 FAILs;
- (e) `setDirectPromptTracked` without `tracked_task_id IS NULL` → check 9 FAILs;
- (f) `logger.info('DIRECT:PROMPT'…)` includes the text → check 11 FAILs;
- (g) the Gemini reader starts at offset 0 without the `since` rule → check 3 FAILs.

**Suites to run after the change** (report the real counts from this run): `test_direct_prompts`, `test_ui_smoke`, `test_onboarding_ui`, `test_frontend_syntax` (or whatever checks `public/js` syntax in TEST_GATE), `test_activity_usage`, `test_timeout_notify`, `test_work_queue`, `test_worker_reconnect`, `test_worker_sessions`, `test_transcript_mirror`, `test_gemini_turn_stall`, `test_website_policy_links`.

---

## 9. Live check (Apollo, before calling it done)
Per CLAUDE.md: against the real Claude Code (this machine) and a fake Gemini that behaves like it, then the installed-app steps in BUGS.md after the release:
- start the dev server on a temp data folder, open a Claude terminal, type a prompt by hand → Activity "You → Apollo (direct)"; `/compact`-style command → "You ran /…"; nothing in `workbench.log`.
- queue a task to the Claude terminal; its injected text is **not** recorded; type a correction during the task → "You stepped in", "You're steering", clock paused then resumed at Stop.

---

## 10. Changes after review and the live check (Apollo, 2026-12-10)

Two gaps in this design, found by the live check against the real Claude Code (2.1):

1. **Claude's hook wraps a long paste** as `<pasted_content id="…">…</pasted_content id="…">`. OrcheDev types everything as a bracketed paste, so its long messages (reports, task text) missed the echo filter. `recordPrompt` now unwraps that wrapper first (`unwrapPastedContent`), for the echo filter and for the stored text.
2. **A short steered turn can fall between two 2.5 s intercom ticks**, so the clock was never paused. The pause now starts in `_startSteering` (`IntercomService.beginSteeringPause`) and ends in `_endSteering` (`endSteeringPause`); the tick keeps the pause while steering lasts.

And one gap in section 2.6: during a task, AgentActivity reports a quiet Gemini as "working (on task, quiet)", never idle, so steering would have lasted the 30-min cap. `server.js` passes `getAgentState`, which maps that fallback to idle, and the 2 s timer checks the turn state (`_checkSteeringCaps` → `onAgentState`). A prompt typed while the agent is already working counts as "seen working" from the start.
