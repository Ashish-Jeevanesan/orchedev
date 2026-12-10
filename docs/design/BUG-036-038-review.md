# Apollo review of BUG-038 and BUG-036 designs (2026-12-09)

## BUG-038: approved with amendments B1–B4

- **B1. No `await` between reading and writing `gemini-extension.json`.** The design reads the file, awaits a probe (up to the timeout) and then writes what it read, so another server's write in between is lost. Do it in two phases: (1) read the file and probe every foreign entry, giving a set of live ports; (2) **re-read** the file and do the whole read-modify-write synchronously using that set. Same in `shutdownAll()` and the per-terminal cleanup.
- **B2. The per-terminal cleanup (`terminal_manager.js` ~2156–2192) is synchronous.** Don't make it async mid-function. Probe the displaced entry *before* calling it (its callers `terminate()`/`restartTerminal` are async), and pass the result in.
- **B3. Timeout 1000 ms, not 300.** A dead loopback port is refused at once, so only a live-but-busy server costs time. 300 ms could drop a real second server whose event loop is busy (e.g. during startup). Log the probe time.
- **B4. The tests from §4 plus:** a dead entry that is **not** `workbench` (e.g. `workbench-gemini-2`) is handled the same way, and an entry whose port is open but answers non-OrcheDev (a plain `net.createServer` that closes the socket) counts as dead. Do a mutation for each, as usual.

## BUG-036: revise (C1–C9)

- **C1. `IntercomService` has no `terminalManager`** (grep: no match in `intercom_service.js`), and `_checkLifecycleTimeouts()` (~1669) is synchronous, so `await this.terminalManager.injectInput(...)` can't work there. Use the existing seam: the timeout emits `TASK_TIMED_OUT` (`_emitEvent` ~732), and `work_dispatcher.js` already types notices into terminals and knows when a terminal is busy or waiting. Design the stop notice in the dispatcher (a NEW notice type), with its existing retry/undelivered handling. Quote the dispatcher code you build on.
- **C2. Don't break late completions.** `report_task_completion` after a timeout must still reach the parent: the `LATE_COMPLETION_AFTER_TIMEOUT` path (`work_dispatcher.js` ~129) did exactly that for the BUG-034 task last night, and nothing was lost. Keep it working: the worker gets a success response that says "recorded as late; your parent has it". `report_progress` and `ask_parent` may return `ERR_TASK_TIMED_OUT`.
- **C3. Report only the files changed since the task started.** This repo has 30+ uncommitted files from earlier work, so `git status` at timeout would blame the worker for all of them. At claim time, store a NEW snapshot (`git status --porcelain=v1 -z` plus a hash of each listed file). At timeout, report files that are new in the list or whose hash changed. Not a git repo, or git missing → `partialWork: null` with a reason. Cap the list (50 files, 2 KB of text).
- **C4. No `execSync` on the server's event loop.** Use the async `execFile` (no shell) with a 2 s timeout, and run the capture after the transition so it never delays the tick. The parent notice is sent when the capture finishes (or after 3 s without it).
- **C5. Terminal output isn't activity.** Gemini and Claude redraw spinners and timers all the time, so `lastOutputAt` is always recent and every task would be extended. Count only: `report_progress`, any MCP request from that worker's bridge session other than heartbeat (record NEW `lastToolCallAt` per agent in the coordinator), an approval prompt handled for that terminal, or a working-tree change since the last tick (from C3's snapshot). Still once per task.
- **C6. Sleep detection:**
  - (a) Threshold 60 s, not 5 s: the event loop can stall for seconds under load (test gates, big git calls) and that time must still count.
  - (b) Don't add `sleepMs` to a task that has `humanWaitSince` set; the resume adds `now - humanWaitSince`, which already includes the sleep, so it would be counted twice.
  - (c) Apply it **before** the timeout check in the same tick.
  - (d) Also skip heartbeat timeouts in the tick where sleep was detected. `AGENT_HEARTBEAT_TIMEOUT` fired after every sleep on 2026-12-07/08/09; give agents one heartbeat interval to come back.
  - (e) List the other clocks (approval, claim, queue timeouts) and say whether each uses `pausedMs`. If one doesn't, it needs the same offset.
- **C7. The parent's own clock is paused while a subtask runs** (`CLOCK_RESUMED … (subtasks)`). Say what happens to it on the worker's timeout and on a `CLOCK_EXTENDED`.
- **C8. The stop notice is typed into a CLI that may be mid-turn.** Say what Gemini and Claude do with typed text during a turn (it queues as the next prompt). The notice must not tell the worker to undo anything: "Task X timed out. Stop working on it. Don't revert anything. Report what you changed with report_task_completion (it is recorded as late)."
- **C9. Tests:** find how the existing intercom tests fake time (grep `Date.now =` / `now:` in `tests/`), and use the same approach. Add a test for C2 (late completion still reaches the parent), C3 (pre-existing dirty files are not reported), C6b (human-wait task not double-counted) and C6d (no heartbeat timeout after a sleep tick). Mutation for each.

## BUG-036 second review (2026-12-09): approved with amendments D1–D3

- **D1. Baseline details.** Use `git status --porcelain=v1 -z --untracked-files=all`, so that untracked *folders* expand to files (`?? dir/` can't be hashed). For files over 5 MB, store `size:mtimeMs` instead of a sha256. Cap the baseline at 2,000 entries (log `BASELINE_TRUNCATED`; with more, report "too many changes to list").
- **D2. "Working-tree change" as an activity signal is checked only at the moment of the timeout decision**, not every tick (hashing every 2.5 s is too costly). It counts as activity if any file that changed since the baseline has an `mtime` within the last 5 minutes.
- **D3. Live check (CLAUDE.md rule):** the stop notice must be tested by typing it into a running CLI. Use `tests/helpers/stub_cli.mjs` through `cliOverrides` in an integration test: the task times out, and the stub's screen shows the notice text within 5 s. Apollo does the real Gemini check afterwards.
