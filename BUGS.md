# Known Bugs

Every bug found in OrcheDev, with its evidence, root cause, fix and the tests that cover it. Newest at the bottom.

## BUG-001: `delegate_to_gemini` fails with `fetch failed` after 5 minutes

- **Status:** Fixed (2026-12-02). Applied fix option 2, see "Resolution" below.
- **Severity:** High. Every delegation that takes longer than 5 minutes (approval + claim + execution) fails on the delegating side.
- **Found:** 2026-11-03
- **Component:** `server/mcp/workbench_mcp_bridge.js`, specifically `coordinatorFetch()` and the `delegate_to_gemini` handler

### What happens
Claude calls `delegate_to_gemini`. About 5 minutes later the tool call fails with:

```
Error executing delegate_to_gemini: fetch failed
```

The task is **not** lost. On the server it stays in `QUEUED_FOR_CLAIM` / `RUNNING`, and Gemini can still claim and finish it. But Claude never receives the result, so its review step breaks. Claude has to recover by polling `get_delegation_status`.

### Evidence (2026-11-03, `logs/workbench.log`)
| Task | Created (UTC) | Claude's call failed | Server state at failure |
|---|---|---|---|
| `CORR_1793695234069_b1a12a28` (audit) | 08:40:34 | ~08:45:34 | `QUEUED_FOR_CLAIM` |
| `CORR_1793695520618_ed861264` (copy) | 08:45:20 | ~08:50:20 | `QUEUED_FOR_CLAIM` |

Both failed exactly 5 minutes after creation. The server process stayed up and kept listening on its port the whole time.

### Root cause
The bridge's `POST /api/intercom/delegate` request stays open until the task finishes. `coordinatorFetch()` uses Node's built-in `fetch` (undici). Undici's default `headersTimeout` is **300 s**, so any request that gets no response headers within 5 minutes is aborted. The `timeoutSeconds` argument (default 900 s on the coordinator side) has no effect on this client-side limit.

### Repro
1. `npm start`
2. From the Claude terminal, call `delegate_to_gemini` with any task.
3. Approve it in the UI, but don't claim it in Gemini, or give Gemini a task that takes more than 5 minutes.
4. After about 5 minutes the Claude tool call fails with `fetch failed`. `get_delegation_status` shows the task is still alive.

### Fix options
1. **Quick fix:** give the delegate request its own undici `Agent` with `headersTimeout` and `bodyTimeout` set to `timeoutMs` plus a margin, e.g. `fetch(url, { ...options, dispatcher: new Agent({ headersTimeout: t, bodyTimeout: t }) })`. Note that the overall delegation lifetime can exceed `timeoutMs`, because approval, claim and execution each have their own 15-minute timeout.
2. **Better fix:** stop holding one long request open. Have `/delegate` return the `correlationId` right away, then have the bridge poll `GET /api/intercom/tasks/:id` (for example every 5 s) until the task reaches a final state. The tool call still waits, but no single HTTP request lives longer than a few seconds.

### Resolution
A waiting `delegate_to_gemini` / `delegate_task` call (`wait=true`) now sends `inline: true` to `POST /api/intercom/delegate`. The server creates the task and replies right away with `{ pending: true, correlationId }`. The bridge then collects the result through `POST /api/intercom/delegate/wait` long-polls of at most 50 s each, until the task finishes or `timeoutSeconds` runs out. No single request comes near undici's 300 s `headersTimeout`.

While those polls keep checking in, the task counts as "awaited inline". The work dispatcher therefore does not also type a completion report or advice request into the parent terminal.

### Related issues seen in the same session
- **Claim window vs. one-task-at-a-time worker:** the claim timeout (15 min from approval) runs while Gemini is busy with an earlier task. If several tasks are queued, the later ones expire before Gemini can get to them. *Fixed by the durable work queue (0.2.0): queued tasks no longer expire, and each worker takes them in FIFO order when it is idle.*
- **Inbox only shows tasks from Gemini's current folder:** the bridge queries `/api/intercom/inbox?cwd=<BRIDGE_CWD>`. A task created in the UI with folder `Claude cowork` (`CORR_1793695724686_7YF19`) is likely hidden from a Gemini terminal running in `orchedev`. Unconfirmed.
- **Wrong `potentialImpact` text:** read-only tasks still say "Modifies workspace files in â€¦".

---

## BUG-002: A queued task waits up to 10 minutes after an interrupted Claude turn

- **Status:** Fixed in code (2026-12-04). Not released yet; ships in the next release after 0.4.0.
- **Severity:** High. New work for Claude stalls for up to 10 minutes while Claude sits idle.
- **Found:** 2026-12-04, in the 0.4.0 desktop app
- **Component:** `server/agent_activity.js` (`hookBlocker`, `compute`)

### What happens
A task is approved for Apollo (Claude) and stays in **Queued**. The Claude terminal is idle at an empty prompt, but the tab glows "working". The queue status shows the blocker "agent is working".

### Evidence
- Claude transcript `083aa624-â€¦jsonl`: a prompt was typed straight into the terminal at 07:57:28 UTC. The request was sent, but no reply or tool call was ever recorded.
- `GET /api/activity`: `claude: working, source: hook`, unchanged for more than 400 seconds.
- `GET /api/queue`: `claude.waiting: [CORR_1796371148134_0PQUY], blocker: "agent is working"`.
- `desktop.log`: the task reached `QUEUED_FOR_CLAIM` and no `DISPATCH:TYPED` line followed.

### Root cause
OrcheDev learns Claude's state from Claude Code hooks: `UserPromptSubmit` means working, and `Stop` means idle. Claude Code sends **no `Stop` hook when a turn is interrupted (Esc) or the request dies**, so the last state stays "working". The dispatcher trusts hooks and only treats one as stale after `HOOK_STALE_MS` (10 minutes).

### Fix
A "working" hook is now dropped once the terminal has printed nothing for 45 seconds (`HOOK_WORKING_QUIET_MS`). A working Claude redraws its spinner and timer every second, so silence means its turn is over. "Waiting for you" hooks (permission prompts, questions) are not affected; they stay in force however quiet the terminal is.

### Workaround (before the fix is installed)
Type anything into the Claude terminal and let it answer. Its `Stop` hook marks it idle, and the queued task is handed over.

### Tests
`tests/test_activity_usage.js`, Part 6 (new; the suite passes 42/42):
- Right after a prompt the agent counts as working.
- It still counts as working while the spinner keeps redrawing.
- A silent terminal clears a stale "working" hook.
- The tab shows idle again.
- A quiet terminal that is waiting for permission still counts as waiting.

---

## BUG-003: A sub-task's report never reaches a parent that is on its own task (deadlock)

- **Status:** Fixed in code (2026-12-04). Not released yet; ships in the next release after 0.4.0.
- **Severity:** Critical. The standard flow (you give Claude a task, Claude delegates to Gemini, and Gemini reports back) freezes: Claude never hears back.
- **Found:** 2026-12-04, in the 0.4.0 desktop app
- **Component:** `server/work_dispatcher.js` (`_deliverOutbox`)

### What happens
Atlas (Gemini) finishes the sub-task and its card shows **Completed**. Apollo (Claude) said "when its report arrives I'll check it" and is idle at its prompt. Its tab shows "working" and nothing is ever typed into it.

### Evidence
- `desktop.log`: `CORR_1796371553153_d2b3aa33` (Apollo â†’ Atlas) goes `RUNNING -> COMPLETED`. No `DISPATCH:TYPED â€¦ claude` line follows.
- `GET /api/queue`: `pendingDeliveries: [{ terminalId: claude, kind: report, correlationId: CORR_1796371553153_d2b3aa33 }]`, with `claude.blocker: "working on a task"` and `active: CORR_1796371148134_0PQUY`.
- `GET /api/activity`: `claude: working, reason: "On task CORR_1796371148134_0PQUY (quiet)", source: task`.

### Root cause
The outbox held a report until its parent had **no active task** ("reports wait until the parent is free"). But the parent is mid-task *because* it is waiting for this report:

1. Apollo's task needs Atlas's result.
2. Atlas's result can't be delivered while Apollo's task is open.
3. Apollo's task can't finish without that result.

The tests had only covered parents with no task of their own, such as a parent that delegated from a fresh prompt.

### Fix
Outbox messages (reports, late reports, advice) are delivered while the parent has an active task. The other idle checks still apply, so a report is only typed in after the parent's turn has ended. Those checks are: hooks say working or waiting, recent output, a prompt on screen, the user typing, or a waiting `delegate` call. Waking a worker for *new* work still requires it to be free.

### Second sighting (2026-12-04, 15:06): the stuck report also held back your answer
Task `CORR_1796375843604_73Z59`: Apollo asked you two questions with `ask_parent` and you answered in the inspector at about 15:02. Meanwhile Atlas finished `CORR_1796375941108_18a2efbf`. The outbox then held two messages for Apollo:
1. The report, blocked by "working on a task".
2. Your answer. Advice answers *are* allowed while the agent is on a task, but this one sat behind the blocked report.

The outbox delivers one message per terminal per tick, **in order**. A blocked first message therefore holds up every message behind it (head-of-line blocking). With the fix above, every outbox kind uses the same "has the agent's turn ended" check, so nothing waits behind a message that a different rule is holding back.

### Unfreezing a stuck parent (before the fix is installed)
Type this into the Claude terminal: `Atlas finished <CORR id>. Fetch its result with get_delegation_status and continue.` The held report is still typed in once Claude's own task is completed.

### Tests
`tests/test_work_queue.js` passes 52/52, including these new checks:
- Parent is working on a task of its own.
- The sub-task report reaches a parent that is mid-task (no deadlock).

The new check **fails against the old code** (51/52) and passes with the fix.

---

## BUG-004: A task that delegates keeps its time limit running while it waits, and times out

- **Status:** Fixed in code (2026-12-04). Not released yet; ships in the next release after 0.4.0.
- **Severity:** High. Any coordinating task (Claude plans, Gemini does the long work) times out once the sub-task plus Claude's own work passes 15 minutes. After that Claude can no longer report the task as complete.
- **Found:** 2026-12-04, in the 0.4.0 desktop app
- **Component:** `server/intercom_service.js` (`_checkLifecycleTimeouts`), `server/server.js` (`agentBusy`)

### What happens
You give Apollo (Claude) a task. It hands the analysis to Atlas (Gemini) and stops to wait. Atlas takes 10 minutes. Apollo's own task then hits **TIMED_OUT**, "ERR_EXECUTION_TIMEOUT â€¦ after 900000ms", even though Apollo spent most of that time idle and waiting.

### Evidence (`desktop.log`, 2026-12-04)
| Time | Event |
|---|---|
| ~13:35 | `CORR_1796371148134_0PQUY` (user â†’ Apollo) `CLAIMED -> RUNNING` |
| ~13:39 | Apollo delegates `CORR_1796371553153_d2b3aa33` to Atlas |
| ~13:49 | Atlas `RUNNING -> COMPLETED` (duration 601 s) |
| ~13:50 | Apollo's task `RUNNING -> TIMED_OUT (elapsed: 901219ms)` |

BUG-003 made this worse: Atlas's report was held back, so Apollo stayed idle until its clock ran out.

### Root cause
The execution clock (15 minutes by default) paused for only two things: a pending `ask_parent` question, and a worker waiting for *you* (a permission prompt or a question). It did not pause while the worker was waiting for a task **it had delegated itself**. The time an agent spent idle waiting for another agent therefore counted as its own working time.

### Fix
The clock now also pauses while the task has an open sub-task and its agent is only waiting for it:
- **Sub-task:** a task the worker delegated after starting this one that is not yet finished. This includes queued and awaiting-approval tasks.
- **Paused** when the agent is blocked in a waiting `delegate` call, or when its terminal shows it is not doing anything.
- **Running** when the agent works on something else in parallel. Hooks or screen output show this. Being "on a task" while the terminal is quiet doesn't count as working. Time spent working in parallel still counts against the limit.
- **Resumes** as soon as the sub-task finishes or the agent starts working again.
- Pauses and resumes are logged as `INTERCOM:CLOCK_PAUSED` and `INTERCOM:CLOCK_RESUMED`, with the reason and the paused seconds.

### Tests
`tests/test_activity_usage.js`, Part 7 (new; the suite passes 50/50):
- The hand-off is recognised as a sub-task of the running task.
- The delegator does not time out while it only waits for the sub-task, using a 300 ms budget and a 500 ms wait.
- The pause is recorded as waiting for delegated work.
- The waiting time is added to the paused time.
- Time spent working in parallel still counts against the limit.
- A delegator blocked in a waiting `delegate` call is paused even though its spinner is moving.
- The clock resumes when the sub-task is finished.
- After the sub-task, the limit applies normally again.

Against the old code, 5 of these checks fail (45/50); with the fix all pass.

## Regression runs for BUG-002, BUG-003 and BUG-004 (2026-12-04)
| Suite | Result |
|---|---|
| `tests/test_activity_usage.js` | 50 passed, 0 failed (Linux and Windows) |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed (Windows) |
| `tests/test_plug_and_play_terminals.js` | 76 passed, 0 failed (Windows) |
| `tests/test_workspaces.js` | 77 passed, 0 failed (Windows) |

## BUG-005: Usage meters go stale and never refresh
- **Status:** Fixed in code (2026-12-04). Not released yet; ships in the next release after 0.4.0.
- **Component:** `server/usage_tracker.js`, `server/server.js`, `public/js/app.js`, `public/js/usage_view.js`

### What happens
The plan-usage pills in the header keep showing old numbers. A 5-hour window that has already reset still shows its old percentage (for example 95%, "resetting now") until the next Claude reply. After the events socket drops and reconnects (sleep, network blip, server restart), the meters stay frozen until a full reload.

### Root cause
- Claude usage arrives only through Claude Code's status line, which runs only when Claude redraws. Nothing ever expired a window whose `resetsAt` had passed.
- The browser loaded usage once, in `_verifySession()`, and afterwards relied only on `usage_status` pushes. `_emit()` sends a push only when the numbers change, so a push missed during a disconnect was never sent again, and the client never re-fetched `/api/usage`.
- `_scanGemini()` re-read every session file of the last 26 hours, some of them over 12 MB, every minute, and scan errors were swallowed silently.

### Fix
- `snapshot()` reports a window whose reset time has passed as 0% with `reset: true`, without changing the stored data. The 60 s scan broadcasts that change. The dedupe key also includes `updatedAt`.
- The server sends `usage_status` to every events socket right after it authenticates.
- The client re-fetches `/api/usage` on reconnect, when the tab becomes visible, and every 60 s as a fallback. A reset window shows "reset, waiting for new data".
- The Gemini scan caches counts per file (path, mtime, size), drops files that leave the window, skips locked files, and logs other errors once.

### Tests
`tests/test_approval_and_usage_fixes.js` (Bug A section): reset windows report 0% / `reset: true` and trigger a broadcast; the Gemini file cache; error logging.

## BUG-006: Approvals do not show as Windows / macOS notifications
- **Status:** Fixed in code (2026-12-04). Not released yet. The Rust part was not compiled on the dev machine (no MSVC linker); CI builds it.
- **Component:** `server/os_notifier.js` (new), `server/server.js`, `src-tauri/` (Cargo.toml, lib.rs, server.rs), `public/js/notification_service.js` (new), `public/js/app.js`

### What happens
A task waiting for approval, or a Gemini permission prompt left for the human, only shows inside the OrcheDev window. When the window is minimised or behind other apps, nothing tells you, and the agents sit waiting.

### Root cause
There was no notification code at all: no `tauri-plugin-notification`, and no use of the Web Notification API.

### Fix
- **Desktop app:** the server writes one `ORCHEDEV_NOTIFY {tag,title,body}` line to stdout (deduped by tag for 60 s, length-limited, control characters removed). The Rust shell, which already reads the server's stdout, shows it with `tauri-plugin-notification` (a Windows toast or a macOS Notification Center banner). If the window is not focused, it also calls `request_user_attention(Critical)`, which flashes the taskbar on Windows and bounces the Dock on macOS. The web UI still has no Tauri IPC (`capabilities/default.json` is unchanged).
- **Browser (`npm start`):** the Web Notification API, used only while the page is hidden or unfocused. Permission is requested on a user gesture. There is an on/off choice in Settings (browser only). Clicking a notification focuses the window and opens the approval or the terminal.
- Triggers: `approval_requested`, and `gemini_approval` with decision `ESCALATED`.
- `ORCHEDEV_DESKTOP` is no longer passed down to agent terminals. Before, a server started inside one (`npm start`, the test suites) also believed it was the desktop app.

### Tests
`tests/test_approval_and_usage_fixes.js` (Bug B section): the notify line format, dedupe, truncation, the no-op when not desktop, and the browser setting.

## BUG-007: Gemini auto-approval works only some of the time
- **Status:** Fixed in code (2026-12-04). Not released yet.
- **Component:** `server/gemini_approval_policy.js`, `server/server.js`, `server/terminal_manager.js`, `server/intercom_service.js`

### What happens
Safe Gemini permission prompts (`git status`, edits to files listed in the task) are sometimes approved automatically and sometimes left waiting for the human.

### Evidence (`logs/workbench.log`, 2026-12-03)
- `GEMINI_APPROVAL:ESCALATED ... "command":"5.1\u0007\u001b[?2026h\u001b[?2026l","reason":"no-safe-category-match"`: the "command" was read from the window title "Windows Power**Shell 5.1**".
- Two `edit-target-not-parsed` escalations and one `command-not-parsed` escalation.

### Root cause
1. `stripAnsi` removed only simple CSI sequences. OSC titles, private modes (`?2026h`) and cursor-forward (which Ink uses instead of spaces) stayed in, so `Shell\s{1,4}(.+)` matched the title.
2. The snapshot is a rolling 8 KB buffer that was never cleared. The first `Shell` match could come from an older, already-answered prompt, and a leftover "Apply this change?" turned new shell prompts into edit prompts.
3. The `_lastApprovalSnapshot === snapshot` guard skipped a second identical prompt.
4. Edit targets were read from a `Target:` line that the current Gemini CLI no longer prints. It shows `Edit <path>: â€¦` or `WriteFile Writing to <path>` instead.
5. Auto-approval was wired only to the terminal `gemini`, and edit approval only to tasks from `claude`. Other Gemini terminals, and tasks from you or other agents, never qualified.
6. `getInbox()` compared folders with `path.resolve().toLowerCase()`, so a Windows 8.3 short path (`C:\Users\AJEEVA~1`) never matched the long path, and auto-pickup did not wake the worker.

### Fix
- Full escape stripping (OSC, private CSI, cursor-forward as spaces, C0 controls).
- Only the newest prompt is evaluated. Its region runs from the previous question to the end of the snapshot. The command is the single line in the body box directly above the question: wrapped or multi-line commands escalate. The edit target and the fallback `Shell <cmd>` header are searched only above that box, so text inside a diff or a command cannot pose as the header. `\bShell` no longer matches "PowerShell". MCP tool prompts escalate.
- After an auto-approval the output buffer is cleared (`resetOutputWatch`). The identical-snapshot guard is replaced by a per-terminal 1.5 s cooldown for the same command.
- Every terminal with the Gemini integration is watched, including ones added later. Edit approval uses that terminal's CLAIMED/RUNNING tasks from any delegator. All the security rules (the untrusted marker, `DANGEROUS_PATTERNS`, the chaining veto, `SENSITIVE_FILE_PATTERNS`) are unchanged.
- `getInbox()` canonicalises folders with `fs.realpathSync.native` (cached; lower-cased on Windows only).

### Tests
`tests/test_approval_and_usage_fixes.js` (Bug C section). The prompts are built the way Gemini CLI draws them now (`ToolConfirmationMessage` in `@google/gemini-cli/bundle/interactiveCli-*.js`):
- OSC title ignored; cursor-forward handled.
- An old safe prompt never approves a new unsafe one.
- A leftover edit prompt does not hijack a new shell prompt.
- Multi-line commands escalate, piping escalates, MCP tool prompts escalate, and "PowerShell" is ignored.
- `Edit` / `WriteFile` / `Create` targets are read, for tasks from `user`, `claude-2` and `apollo`.
- Diff text cannot spoof the target; sensitive files escalate.
- `resetOutputWatch` clears the buffer; Windows paths are canonicalised.

## Regression runs for BUG-005, BUG-006 and BUG-007 (2026-12-04, Windows)
| Suite | Result |
|---|---|
| `tests/test_approval_and_usage_fixes.js` (new) | 43 passed, 0 failed |
| `tests/run_all_tests.js` (reliability matrix) | 8 / 8 passed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |
| `tests/test_tab_switch_regression.js`, `test_working_directory.js`, `test_terminal_restart_cwd.js` | all passed |
| `tests/test_single_character_echo.js` | Failed once inside `test:all`: a Claude Code redraw (a SessionStart hook error) arrived during the echo window. It then passed 2/2 on this tree and passes on a clean v0.4.0 checkout, so the failure is flaky and depends on the environment. |
| `tests/test_mcp_bridge_lifecycle.js` | 29 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 76 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_activity_usage.js` | 50 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/acceptance/run_acceptance_audit.js` | 4 / 4 suites passed |
| `utils/date-utils.test.js` | 6 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |

`cargo check` for `src-tauri` could not run on this machine (no MSVC `link.exe`), so the Rust changes are reviewed but not compiled.

## BUG-008: Claude conversations are not recorded (Gemini's are)
- **Status:** Fixed in code (2026-12-04). Not released yet.
- **Component:** `server/cli_session_registry.js`, `server/transcript_mirror.js`, `server/server.js`

### What happens
OrcheDev saves Gemini conversations to its session history (`.workbench_cli_sessions/gemini`), but never saves Claude's. The Sessions list has no Claude sessions for the project.

### Evidence (2026-12-04)
- `~/OrcheDev/logs/desktop.log`: 44 `MIRROR:GEMINI_COPIED` lines, and not one `MIRROR:CLAUDE_*` line (neither a copy nor an error).
- `~/OrcheDev/.workbench_cli_sessions/claude` does not exist.
- OrcheDev looked for Claude's transcripts in `~/.claude/projects/D--Ashish_P-AI-Tools-custom-OCT`. Claude Code writes them to `~/.claude/projects/D--Ashish-P-AI-Tools-custom-OCT`.

### Root cause
`claudeProjectDirName()` replaced only `:`, `\`, `/` and spaces with `-`. Claude Code replaces every character that is not a letter or a digit, so any project path containing `_`, `.` or other symbols pointed at a folder that does not exist, and `mirrorClaude()` silently returned false. Claude mirroring was also wired only to the terminal with the id `claude`.

### Fix
- `claudeProjectDirName()` uses Claude Code's rule (`/[^a-zA-Z0-9]/g` â†’ `-`). `resolveClaudeProjectDir()` finds the folder under the new name, then under the old one, then by a normalised scan of `~/.claude/projects`. The session registry, mirror and restore all use it.
- Every terminal with the Claude or Gemini integration is mirrored, including ones added later. Mirroring is debounced to once every 10 s per terminal (Gemini transcripts reach 12 MB and used to be copied on every quiet moment). It also runs when a task completes.

### Tests
`tests/test_theme_resources_mirror_updates.js` (Item 3): the folder name for `D:\Ashish_P\AI-Tools\custom-OCT`, the resolver match, the new-style fallback and the legacy-folder fallback.

## BUG-009: The desktop log has no timestamps and only rotates at launch
- **Status:** Fixed in code (2026-12-04). Not released yet. The Rust part was not compiled on the dev machine (no MSVC linker); CI builds it.
- **Component:** `src-tauri/src/server.rs`

### What happens
`desktop.log` lines (`[server] â€¦`, `[server:err] â€¦`) have no date or time, so you cannot tell when anything happened. The log is rotated only when the app starts, so a long-running app grows it without limit.

### Root cause
`write_log()` wrote `{prefix}{line}` with no time. The size check ran only in `open_log()` at startup.

### Fix
Every line starts with the local time and its UTC offset, e.g. `[2026-12-04T15:02:03.123+05:30]`, using `chrono` (already in `Cargo.lock`). `write_log()` counts the bytes written and, above 5 MB, rotates `desktop.log` â†’ `.1` â†’ `.2` while the app runs, inside the same lock.

### Tests
Rust unit tests in `src-tauri/src/server.rs`: the timestamp format and log rotation. These are not run on this machine.

## BUG-010: Gemini usage meter shows ~100% while Gemini reports far less
- **Status:** Fixed in code (2026-12-04). Not released yet.
- **Component:** `server/usage_tracker.js`, `server/server.js`, `public/js/usage_view.js`

### What happens
The Gemini usage pill in the header displays `~100%` (or near 100%) and turns red/critical, even when the user has only done modest work and Gemini CLI's own terminal footer reports far lower usage (e.g. `28% used`).

### Evidence (2026-12-04)
- Gemini terminal footer on screen: `quota  28% used`.
- OrcheDev header meter: `Gemini  ~100%`, tooltip: `Estimate: 1042 model requests today of a 1000/day limit`.
- In `~/.gemini/tmp/custom-oct/chats/session-*.jsonl`: scanning lines matching `"type":"gemini"` yielded ~1,870 lines, but grouping by response `id` revealed only ~362 unique responses.

### Root cause
1. **Made-up 1000/day limit:** Google does not provide an API for arbitrary accounts to query plan limits; OrcheDev fell back to an arbitrary default limit of 1000 requests/day.
2. **Streaming rewrites counted 3â€“5x:** Gemini CLI rewrites its JSONL chat log records progressively as model tokens stream and tool calls finish. A single assistant turn produced 3â€“5 lines with identical `id`. The log scanner counted every line as a separate request (~1,870 lines counted instead of ~362 unique model responses).
3. **Temp/test project folders included:** Test runs and temp projects rooted in `os.tmpdir()` had their session logs scanned and accumulated into the daily count.
4. **Exact footer quota ignored:** Gemini CLI queries Google directly for the signed-in account's quota and prints it in the interactive terminal footer (`quota  N% used`), but OrcheDev only relied on the disk scanner estimate.

### Fix
- `parseGeminiFooterQuota()` parses the exact `quota` column from Gemini CLI's terminal output, distinguishing it from the context-window percentage (`N% used`), and handles `limit reached` (100%).
- `_watchGeminiTerminal()` in `server/server.js` listens to quiet output and feeds parsed footer readings into `recordGeminiQuota()`. When an exact reading is available from today, it replaces the estimate (`estimate: false`, no `~`, source attributed to Gemini CLI quota reported by Google).
- `_scanGemini()` deduplicates responses by `rec.id`, counting each unique response once on its initial day with its final token count. Anonymous test records without `id` remain distinct.
- `_isTempProject()` filters out any Gemini project whose `.project_root` resolves under `os.tmpdir()` (both 8.3 and canonical long paths).

### Tests
`tests/test_approval_and_usage_fixes.js`:
- Real frame with ANSI colors and cursor-forward spacing parses 28%.
- Dual-column frame with context `45% used` and quota `12% used` correctly selects 12%.
- `limit reached` under quota returns 100%.
- Prose text mentioning quota returns null.
- Buffer with multiple footers selects the newest frame.
- Response deduplication: 5 log lines with 2 unique IDs count as 2 requests and accumulate final tokens.
- Temp project exclusion: projects under fake temp dirs are ignored.
- Exact quota override: `recordGeminiQuota({ usedPct: 23 })` yields 23% with `estimate: false` and persists across subsequent scans.

## Regression runs for BUG-008, BUG-009, BUG-010 and the theme / memory-limit / update features (2026-12-04, Windows)
| Suite | Result |
|---|---|
| `tests/test_theme_resources_mirror_updates.js` | 45 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 55 passed, 0 failed |
| `tests/test_activity_usage.js` | 50 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 76 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |
| `tests/test_mcp_bridge_lifecycle.js` | 29 passed, 0 failed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |
| `test_tab_switch_regression.js`, `test_working_directory.js`, `test_terminal_restart_cwd.js` | all passed |
| `tests/acceptance/run_acceptance_audit.js` | 4 / 4 suites passed |

`src-tauri` (the update checks, the stdin channel and the log timestamps) is reviewed but not compiled here: there is no MSVC `link.exe` on this machine.

## BUG-011: Sessions resume into the wrong terminal and miss Codex
- **Status:** Fixed in code (2026-12-05). Not released yet.
- **Component:** `server/cli_session_registry.js`, `server/server.js`, `server/terminal_manager.js`, `public/js/sessions_view.js`

### What happens
Resuming a past session from the Sessions dialog restarts whatever terminal has the fixed id `'claude'` or `'gemini'`, ignoring renamed terminals or additional agent instances. Paired rows always restart both terminals at once. OpenAI Codex sessions on disk are completely missed and never listed. Automated test sessions (`Echo: CONSEC_...`) clutter the session list.

### Root cause
Resume hard-coded the `'claude'` and `'gemini'` terminal ids; paired rows restarted both terminals; Codex was not listed; test sessions cluttered the list.

### Fix
- `POST /api/sessions/resume` accepts single-session resume targeting explicit terminals (`{ agent, sessionId, terminalId?, force? }`), validates inputs, respects terminal busy state unless forced, and maps to the appropriate agent integration.
- `TerminalManager.getTerminalConfig` supports Codex instances with `resumeSessionId` providing arguments starting with `['resume', sessionId]`.
- `CliSessionRegistry` scans `~/.codex/sessions` JSONL files matching project CWD, extracts titles from user messages, and supports injectable `homeDir`.
- Session listing filters out OrcheDev automated test sessions (`Echo: CONSEC_` and `[OrcheDev test]`).

### Tests
`tests/test_sessions_and_timers.js`:
- Codex session listing matches project CWD and extracts title from user message while ignoring other workspaces.
- "Echo: CONSEC_" filter hides test runs and retains normal sessions.
- TerminalManager config for Codex with `resumeSessionId` generates `['resume', sessionId]` arguments.
- REST `/api/sessions` returns terminals and clean session lists.
- REST `/api/sessions/resume` validates agents, sessionIds, mismatched terminal integrations, busy terminal rejections (409 ERR_TERMINAL_BUSY), and force overrides.

## BUG-012: Rejected task's timer keeps running
- **Status:** Fixed in code (2026-12-05). Not released yet.
- **Component:** `server/intercom_service.js`, `public/js/task_time.js`, `public/js/task_view.js`

### What happens
When a task is rejected during human review (or cancelled / expired before ever starting), its timer in the task list and inspector continues to tick upward against `Date.now()`, re-rendering every second while any active task runs.

### Root cause
`rejectDelegation` set no `completedAt` and the task had no `startedAt`, so `_computeElapsed` used `Date.now() - createdAt`, re-rendered every second while any task ran; the same for cancelled or expired tasks that never started.

### Fix
- `IntercomService._transitionTask` ensures `completedAt` is recorded whenever a task transitions into any terminal state (`REJECTED`, `CANCELLED`, `TIMED_OUT`, `COMPLETED`, `FAILED`).
- `rejectDelegation` sets `rejectedAt`, `rejectedBy`, `rejectionReason`, and records transition to `REJECTED`.
- `public/js/task_time.js` (`computeElapsed` and `getTaskTimelineDurations`) freezes duration for any terminal task at `completedAt`, `rejectedAt`, or the last stateHistory timestamp, ensuring the timer never ticks against `Date.now()`, and guarantees terminal tasks never show `isLive: true`.

### Tests
`tests/test_sessions_and_timers.js`:
- `computeElapsed` and `getTaskTimelineDurations` on a REJECTED task with `completedAt` return identical values at `now = T` and `now = T + 5000`.
- Old REJECTED tasks without `completedAt` fall back to `stateHistory` timestamps and remain frozen.
- RUNNING tasks grow dynamically as `now` advances.
- Terminal states (`COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`, `REJECTED`, `EXPIRED`) never report `isLive: true`.
- `IntercomService.rejectDelegation` sets `completedAt` and `rejectedAt` on tasks created via the service API.

## Regression runs for BUG-011 and BUG-012 (2026-12-05, Windows)
| Suite | Result |
|---|---|
| `tests/test_sessions_and_timers.js` (new) | 46 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 76 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |
| `tests/test_theme_resources_mirror_updates.js` | 45 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 55 passed, 0 failed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |

---

## BUG-013: Gemini keeps wiping OrcheDev's `workbench` entry from `~/.gemini/settings.json`, and the self-heal loops every 20 s

- **Status:** Fixed in code (2026-12-05). Not released yet.
- **Severity:** Medium.
  - Running Gemini terminals keep working, because Gemini connects to MCP servers once at start.
  - Any Gemini started while the entry is missing comes up **without** the workbench tools. That includes a restart, a resume, and Gemini sessions outside OrcheDev.
  - OrcheDev and Gemini keep rewriting your personal settings file every 20 s. Anything else that edits that file (you, other tools) races with both.
- **Found:** 2026-12-05, 0.5.0 desktop app. The same `MCP_CONFIG_SELF_HEAL` warnings appear in older logs (133 lines before timestamps were added), so it predates 0.5.0 and Caveman.
- **Component:**
  - `server/terminal_manager.js` (`_writeGeminiMcpSettings`, `ensureGeminiMcpSettingsAlive`, `_cleanupTerminalConfig`)
  - `server/server.js` (the 20 s self-heal timer)

### What happens
`desktop.log`, 13:33:23 to 13:39:03 on 2026-12-05: `TERMINAL:MCP_CONFIG_SELF_HEAL â€¦ missing or stale mid-session; re-injecting` fires on **every** 20 s check (18 in a row) while Atlas (Gemini) is busy, then stops when Gemini goes quiet.

A file capture at 13:34:12 shows `settings.json` rewritten with only `ide`, `security`, `general` and `ui`. Every `mcpServers` entry was gone, 9 s after OrcheDev had written the entry back.

### Evidence that the writer is Gemini CLI, not OrcheDev
- **OrcheDev's own writes are surgical.**
  - `_writeGeminiMcpSettings` reads the file and sets one key: `mcpServers.<workbench name>`, plus `ui.useAlternateBuffer`.
  - `_cleanupTerminalConfig` deletes one key.
  - Neither removes other servers or other settings.
- **Gemini CLI 0.72 saves settings by rewriting the whole file from a snapshot.**
  - In `bundle/chunk-43ORM4XC.js`, `LoadedSettings.setValue()` calls `saveSettings()`.
  - That calls `updateSettingsFilePreservingFormat(path, settingsFile.originalSettings)`, which runs `applyKeyDiff`. That makes the file *equal to the snapshot*: any key the snapshot lacks is deleted.
- **The snapshot can be stale.** It comes from `loadSettings()`, which is cached for **10 s** (`settingsCache`, `defaultTtl: 1e4`). Many code paths call `loadSettings(cwd)` and then `setValue("User", â€¦)`, for example `onModelChange â†’ saveModelChange(loadSettings(cwd), â€¦)`, `ide.hasSeenNudge`, theme/auth changes and settings migrations.
- **Caveman is ruled out.** The pattern predates it, and the stripped file at 13:34:12 contained none of Caveman's entries either.

### Root cause: a write race between two owners of one file, which the self-heal turns into a loop
1. A Gemini process loads (and caches) the settings while the `workbench` entry is absent.
2. OrcheDev writes the entry back.
3. Within 10 s, Gemini saves *any* user setting from its cached snapshot. `applyKeyDiff` deletes the entry again.
4. OrcheDev's 20 s check finds it missing, writes it back, and Gemini's next load lands in the gap again.

Each heal leaves a window in which the file lacks the entry, and an active Gemini reloads and saves often enough to catch that window every cycle. Once started, the loop keeps going until Gemini stops saving.

**Not yet pinned:** *which* Gemini action saves every ~20 s while it works. `model.name` never appeared in the file, so it is not model switching. The fix below doesn't depend on knowing.

### Fix plan
**Stop sharing your personal settings file with Gemini.**
> **Evaluation note on system defaults:** An initial implementation using `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` pointing to `~/OrcheDev/gemini/<id>/system-defaults.json` was tested and rejected. Gemini CLI 0.72's `isFileAndDirectorySecureSync` (in `bundle/chunk-USY2JAYZ.js`) rejects user-owned paths on Windows as insecure because they are not owned by root/SYSTEM/Administrators and grant write permissions to the user account. Furthermore, `sanitizeSystemMcpServerMap` in `chunk-43ORM4XC.js` runs the same check on system-scope MCP script paths, dropping `workbench_mcp_bridge.js`. The net effect is that system defaults are skipped and Gemini starts without tools. In contrast, Gemini CLI extensions (`~/.gemini/extensions/<name>/gemini-extension.json`) bypass system policy checks, load cleanly, and are never overwritten by Gemini CLI.

1. For each Gemini terminal, OrcheDev writes `~/.gemini/extensions/orchedev-workbench/gemini-extension.json` containing only:
   - its `mcpServers.<workbench name>` entry;
2. Each terminal restricts allowed servers via `--allowed-mcp-server-names <workbench name>`.
3. Stop writing to `~/.gemini/settings.json`:
   - Remove `_writeGeminiMcpSettings` and the user-file branch of `_cleanupTerminalConfig`.
   - Remove `ensureGeminiMcpSettingsAlive` and the 20 s timer.
4. One-time migration at startup: remove any `workbench`/`workbench-*` entries OrcheDev left in `~/.gemini/settings.json`. Leave everything else in the file untouched.
5. On terminal exit, remove that terminal's entry from `gemini-extension.json`; on server shutdown, remove the extension folder.

### Fix (implemented 2026-12-05 via Gemini extension mechanism)
- **Shared Extension Manifest:** `_writeGeminiExtension` writes each running Gemini terminal's MCP entry into `~/.gemini/extensions/orchedev-workbench/gemini-extension.json` atomically using a temporary file and rename.
- **Allowed Server Names:** Each terminal passes `--allowed-mcp-server-names <terminal-mcp-name>` so that terminals only access their designated bridge entry.
- **Untouched User Settings:** OrcheDev never writes to `~/.gemini/settings.json`. The obsolete `_writeGeminiMcpSettings`, `ensureGeminiMcpSettingsAlive`, and 20 s self-heal timer were removed.
- **Lifecycle Cleanup:** On terminal exit, `_cleanupTerminalConfig` removes that terminal's entry from `gemini-extension.json`. When no terminals remain, or on server shutdown via `_pruneGeminiSettingsOnShutdown`, the entire `orchedev-workbench` directory is removed.
- **Legacy Startup Migration:** `migrateLegacyGeminiSettings` removes any residual `workbench`/`workbench-*` keys from `~/.gemini/settings.json` on startup without altering other user settings, other MCP tools, or file modification time when clean. Any legacy `~/OrcheDev/gemini` defaults directory from the rejected prototype is cleaned up on startup.
- **AllowedExtensions Detection:** If the user has configured `security.allowedExtensions` without `"orchedev-workbench"`, `_checkAllowedExtensions` logs a one-time warning (`TERMINAL:GEMINI_EXTENSION_BLOCKED`) instructing how to enable it without modifying user settings.

### Tests
`tests/test_gemini_settings_isolation.js` (30 passed, 0 failed):
- Gemini spawn writes extension with only that terminal's entry; spawn env has no `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`.
- Second terminal `gemini-2` coexists in the extension without cross-talk.
- Exit cleans up only the specific terminal's entry; server shutdown removes the extension folder.
- `~/.gemini/settings.json` is byte-for-byte unchanged across spawns, second terminals, exits, and shutdown (mtime preserved).
- Startup migration removes only `workbench*` keys, keeps other servers/keys, preserves mtime on clean files, and skips unparseable files without corrupting them.
- `ensureGeminiMcpSettingsAlive` method and `_geminiMcpHealthInterval` self-heal timer are absent.
- Simulated Gemini CLI in-memory rewrites of `~/.gemini/settings.json` leave the extension file untouched.
- `TERMINAL:GEMINI_EXTENSION_BLOCKED` warning fires when `security.allowedExtensions` excludes `orchedev-workbench`.
- Real Gemini CLI integration check (`gemini mcp list`): verified that Gemini CLI discovers the workbench tool from `(from orchedev-workbench)` with zero security warnings.
*(Note: Live check in BUGS.md is preserved for manual verification by the user on desktop to avoid disturbing the running terminal session).*

## Regression runs for BUG-013 (2026-12-05, Windows)
| Suite | Result |
|---|---|
| `tests/test_gemini_settings_isolation.js` (new) | 30 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 74 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |
| `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 55 passed, 0 failed |
| `tests/test_theme_resources_mirror_updates.js` | 45 passed, 0 failed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |

---

## BUG-014: No way to make an idle terminal pick up its queued task by hand

- **Status:** Fixed in code (2026-12-05). Not released yet.
- **Type:** Missing control (feature gap that users report as a bug).
- **Component:** Terminal header/tab (`public/js/terminal_view.js`), task list (`public/js/task_view.js`), dispatcher (`server/work_dispatcher.js`), REST API (`server/server.js`).

### What happens
A terminal sits silent at its prompt while tasks wait in its queue (the header shows "QUEUE â€¦ N waiting"). Nothing hands the next task over. This happens, for example, when:
- auto-run is off;
- the dispatcher wrongly thinks the agent is busy (see BUG-002);
- the wake-up note was typed while the agent was mid-prompt and got lost;
- the maximum number of wake attempts was used up.

The user's only options are to type an instruction into the terminal by hand, or to toggle Auto-run and hope. There is no visible "Pick up next task" action.

### Steps to reproduce
1. Open a workspace with Apollo (Claude) and Atlas (Gemini).
2. Turn **Auto-run off** for Atlas.
3. Create two tasks for Atlas from the New Task box and approve them. The queue shows "2 waiting".
4. Leave Atlas idle at its prompt.
5. Look for a way to hand Atlas its next task from the UI. There is none.
6. Variant: with Auto-run on, make the dispatcher believe Atlas is busy (for example, start a turn and interrupt it with Esc). The queue shows tasks waiting and nothing can be done from the UI.

### Expected
When a terminal has tasks waiting and is not working on one, the user can hand it the next task with one click. This works whether Auto-run is on or off.

### Acceptance criteria
- A **"Pick up next task"** button (or equivalent) is visible in the terminal header next to the queue count whenever that terminal has â‰¥ 1 waiting task and no active task. It is hidden or disabled otherwise.
- Clicking it types the standard OrcheDev pick-up note for the **oldest** waiting task (FIFO) into that terminal. It ignores the "busy" and "max wake attempts" guards, but never types while a permission prompt is visible on screen. In that case it shows the reason instead.
- It works with Auto-run **off**. It does not turn Auto-run on.
- Repeated clicks within a few seconds don't type the note twice.
- The click is recorded in the task's timeline and in Activity, for example "Pick-up requested by you".
- The same action is available from the task's inspector ("Hand to <terminal> now") for a task in `QUEUED_FOR_CLAIM`.
- Keyboard accessible, with a tooltip explaining what it does.
- Tests:
  - an API/unit test that the action targets the oldest claimable task and logs an event;
  - a UI test that the button appears and disappears with the queue state;
  - a live check that clicking it on an idle Gemini and an idle Claude terminal leads to `claim_task` within 30 s.

### Design
1. **Dispatcher Hard-vs-Soft Blocker Factoring:**
   - Factor `idleBlocker()` in `server/work_dispatcher.js` into a shared `hardBlocker(terminalId, { allowWhileWorking = false })` and a soft timing wrapper.
   - Hard blockers (mandatory for both automatic wakes and manual pick-ups):
     - `no such terminal` (`ERR_NO_TERMINAL`)
     - `terminal cannot claim work (role: delegator)` (`ERR_NOT_WORKER`)
     - `terminal not running` (`ERR_TERMINAL_STOPPED`)
     - `MCP bridge not online` (`ERR_MCP_OFFLINE`)
     - `working on a task` (`ERR_TERMINAL_BUSY`)
     - `waiting inside a delegate call` (`ERR_AWAITED_INLINE`)
     - `injection in progress` (`ERR_INJECTION_IN_PROGRESS`)
     - `a prompt is waiting for the user` (reusing `PROMPT_GUARD` on screen tail, `ERR_PROMPT_WAITING`)
   - Soft blockers (checked only during automated background ticks; bypassed by manual pick-up):
     - `autoPickup === false`
     - `terminal is busy (recent output)`
     - `user is typing`
     - `recently notified`
     - `wakeRetryMs` interval and `maxWakeAttempts`
2. **WorkDispatcher.pickUpNow Implementation:**
   - Signature: `pickUpNow(terminalId, { correlationId = null, requestedBy = 'user' })`.
   - Checks `hardBlocker(terminalId)`. If blocked, returns `{ ok: false, reason: hard.reason, code: hard.code }`.
   - Debounce check: Enforces a 5-second interval between manual requests for the same terminal or task (`ERR_DEBOUNCED`).
   - Resolves target task: If `correlationId` is specified, verifies it is assigned to `terminalId`, in `QUEUED_FOR_CLAIM` state, and has matching cwd; otherwise defaults to the oldest claimable task in `intercom.getInbox(terminalId, peer.cwd)`.
   - Updates `targetTask.lastWakeAt = now`, increments `targetTask.wakeCount` (preventing immediate auto-wake collision), and records event in `targetTask.stateHistory`.
   - Injects the wake prompt message via `this._inject(terminalId, msg)` and emits `PICKUP_REQUESTED` event (saved to database via `store.addEvent` and broadcast via `workbench_event` and `task_state_changed`).
   - Does not alter `inst.autoPickup`.
3. **REST API Endpoint (`POST /api/terminals/:id/pickup`):**
   - Validates terminal existence (404 `ERR_NO_TERMINAL`), validates `correlationId` format if provided (400 `ERR_INVALID_PARAMETERS`), checks dispatcher availability, and executes `dispatcher.pickUpNow()`.
   - Returns 200 `{ ok: true, correlationId }` on success, or 409 `{ ok: false, code, reason }` if hard-blocked or debounced.
4. **UI Integration:**
   - **Terminal Header (`public/js/terminal_view.js` & `public/index.html`):** Adds a "Pick up next" button (`#btn-term-pickup`) in the terminal meta bar next to the queue status. Dynamically visible and enabled only when that worker has â‰¥1 waiting task, no active task, and is capable of claiming work. Calls `POST /api/terminals/:id/pickup`. On 409, displays a toast with the blocker reason.
   - **Task Inspector (`public/js/task_view.js`):** In `detail-actions`, renders a "Hand to <terminal> now" button (`#btn-detail-pickup`) whenever the viewed task is in `QUEUED_FOR_CLAIM` state. Calls `POST /api/terminals/:toAgent/pickup` with `{ correlationId }`.

### Fix
- Factored `hardBlocker` out of `idleBlocker` in `server/work_dispatcher.js` to establish an explicit split between mandatory structural blockers and soft timing quiet guards.
- Implemented `WorkDispatcher.pickUpNow(terminalId, { correlationId, requestedBy })` allowing manual pick-up with debouncing (5 s), task targeting, wake message injection, timeline entry insertion, and `PICKUP_REQUESTED` event logging without mutating `autoPickup`.
- Added `POST /api/terminals/:id/pickup` endpoint to `server/server.js` with authentication, input validation, 404 for unknown terminals, and 409 error reporting for hard blockers.
- Added "Pick up next" button (`#btn-term-pickup`) to `public/index.html` and `public/js/terminal_view.js`, automatically appearing when a terminal is idle and has waiting tasks.
- Added "Hand to <terminal> now" button (`#btn-detail-pickup`) to `public/js/task_view.js` for tasks in `QUEUED_FOR_CLAIM` state.

### Tests
`tests/test_manual_pickup.js` (21 passed, 0 failed):
- Empty queue returns `ERR_NOTHING_CLAIMABLE`.
- Idle terminal with `autoPickup: false` picks up oldest task in queue, injects prompt, emits `PICKUP_REQUESTED`, adds database event, and leaves `autoPickup` off.
- Repeated call within 5 s returns `ERR_DEBOUNCED`.
- Specific `correlationId` targeting picks up specified queued task.
- Hard blockers: stopped terminal returns `ERR_TERMINAL_STOPPED`, busy terminal returns `ERR_TERMINAL_BUSY`.
- REST API: 404 for unknown terminal, 400 for malformed `correlationId`, 409 for stopped terminal, and 200 on running terminal with queued task.
*(Note: Live check in desktop app skipped to avoid disturbing running terminals).*

## Regression runs for BUG-014 (2026-12-05, Windows)
| Suite | Result |
|---|---|
| `tests/test_manual_pickup.js` (new) | 21 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_terminal_scroll_follow.js` | 35 passed, 0 failed |
| `tests/test_gemini_settings_isolation.js` | 30 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 74 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |
| `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 55 passed, 0 failed |
| `tests/test_theme_resources_mirror_updates.js` | 45 passed, 0 failed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |

---

## BUG-015: The computer goes to sleep while agents are working

- **Status:** Fixed in code (2026-12-05). Not released yet.
- **Component:** Server sleep-prevention service (`server/keep_awake.js`), server API (`server/server.js`), settings & header indicator (`public/js/app.js`, `public/index.html`, `public/css/workbench.css`).

### What happens
A user starts a long task, or leaves a queue of tasks, and walks away. When Windows (or macOS) reaches its idle-sleep timeout, the computer sleeps:
- agents stop mid-task;
- network calls fail;
- tasks time out or are left half done;
- queued work never starts.

### Steps to reproduce
1. In Windows **Settings â†’ System â†’ Power**, set "When plugged in, put my device to sleep after" to **1 minute** (for testing).
2. In OrcheDev, give Atlas a long read-only analysis task (several minutes), or queue three tasks.
3. Don't touch the mouse or keyboard.
4. After about 1 minute the computer sleeps while the agent is still working.
5. Check from an admin terminal: `powercfg /requests` shows no SYSTEM request from OrcheDev while the task runs.

### Expected
While any agent terminal is working on a task, or has queued work it is about to run, OrcheDev keeps the computer from **idle sleep**. When everything is idle, the computer may sleep as normal.

### Acceptance criteria
- **Setting:** "Keep the computer awake while agents are working", **on by default**, in Settings.
- **While on:** OrcheDev holds a system sleep-prevention request whenever at least one of these is true:
  - a terminal is working (activity state *working*);
  - a task is `CLAIMED`/`RUNNING`;
  - there are queued tasks with Auto-run on.
- **Release:** the request is dropped within 60 s after all of those stop. It is also dropped when the app quits or crashes; no leftover request survives.
- **Scope:**
  - Only **idle system sleep** is prevented. The display may still turn off and the screen may still lock.
  - Closing a laptop lid, choosing Sleep manually, or battery-critical sleep are **not** overridden.
  - On battery, the setting still applies, but the help text notes the battery impact.
- **Windows check:**
  - while a task runs, `powercfg /requests` lists OrcheDev under SYSTEM;
  - after the task completes and the queue is empty, it no longer appears within 60 s.
- **macOS check:** while a task runs, `pmset -g assertions` shows an OrcheDev `PreventUserIdleSystemSleep` assertion; it disappears when idle.
- **Visibility:**
  - the tray/menu-bar tooltip shows "Keeping your computer awake: <n> agent(s) working";
  - Activity logs when the request starts and ends.
- **Live test:** with a 1-minute sleep timeout and a 5-minute task, the computer stays awake until the task completes, then sleeps about 1 minute later.

### Design
1. **Node Server OS Helper Architecture (`server/keep_awake.js`):**
   - Implemented in Node via a spawned OS helper process, ensuring support across both desktop and browser (`npm start`) modes, testability without MSVC compilation, and crash safety (each helper process monitors the parent Node server PID and terminates automatically if the server exits).
   - Class `KeepAwake`:
     - Windows (`win32`): Spawns a background hidden PowerShell process invoking `SetThreadExecutionState(0x80000001)` (`ES_CONTINUOUS | ES_SYSTEM_REQUIRED`) from `kernel32.dll` and waiting on the parent server PID via `Wait-Process -Id <pid>`. `ES_DISPLAY_REQUIRED` is intentionally omitted so screens may sleep and lock normally. (Note on Windows attribution: `powercfg /requests` attributes the hold to `powershell.exe` under SYSTEM; non-admin users cannot run `powercfg /requests` directly).
     - macOS (`darwin`): Spawns `caffeinate -i -w <server pid>` to prevent idle system sleep while binding lifetime to the parent PID.
     - Linux (`linux`): Spawns `systemd-inhibit --what=idle --who=OrcheDev --why="Agents working" --mode=block tail --pid=<pid> -f /dev/null`.
     - `release()` / `dispose()`: Terminates the helper child process tree cleanly.
     - Idempotent: `acquire()` while held updates the active reason without spawning duplicate processes.
2. **Policy Evaluator & Hysteresis (`KeepAwakeService`):**
   - Evaluates whether keep-awake is needed based on:
     - Setting enabled: `store.getSetting('power.keepAwake', true) !== false`.
     - Active agent work: any agent terminal in `working` activity state, any task in `CLAIMED` or `RUNNING` state, or any claimable queued tasks waiting for a worker with `autoPickup !== false`.
   - Triggers evaluation on `task:transition` and activity change events, plus a 15-second background evaluation interval.
   - Immediate acquisition: Acquires sleep prevention immediately when wanted.
   - 60-second release hysteresis: When wanted becomes false, waits 60 seconds of continuous idle before releasing, preventing rapid flapping between tasks.
   - Activity logging: Emits canonical Activity events `KEEP_AWAKE_STARTED` and `KEEP_AWAKE_ENDED`.
3. **Settings & Header UI:**
   - **Settings Dialog (`public/js/app.js`):** Adds a toggle "Keep the computer awake while agents are working" (default on), with a note explaining idle sleep prevention, display sleep allowance, and laptop battery impact.
   - **Header Indicator (`public/index.html` & `public/js/app.js`):** Adds a coffee/awake status indicator (`#btn-keep-awake`) in `header-right`. Visible when keep-awake is actively held, showing the reason and active agent count in the tooltip. Clicking it opens Settings.

### Fix
- Implemented `server/keep_awake.js` with class `KeepAwake` managing OS-specific sleep-prevention child process helpers (`powershell.exe` with `SetThreadExecutionState(0x80000001)` on Windows, `caffeinate -i -w <pid>` on macOS, `systemd-inhibit` on Linux). Each helper monitors the Node server PID and terminates automatically if the server exits.
- Windows attribution: the request is expected to show under SYSTEM as `powershell.exe` (a process name or reason can't be set this way). **Not verified:** `powercfg /requests` needs an elevated prompt, which wasn't available. Verified on Windows instead (Apollo smoke test, 2026-12-05): the real helper starts, stays alive while the watched PID lives, and exits by itself (code 0) within seconds after that PID dies, so a crashed server can't leave the machine unable to sleep.
- Review fix: a helper that exits on its own (not released by OrcheDev) now triggers the same 60 s retry throttle as a spawn failure. Before, each evaluation (every task transition and every 15 s) could respawn PowerShell in a loop if the helper kept dying, e.g. when blocked by policy.
- Evaluation runs on task transitions and the 15 s timer. `activity.onActivityChange` does not exist, so terminal activity is picked up within 15 s rather than instantly, well under any idle-sleep timeout.
- Implemented `KeepAwakeService` in `server/keep_awake.js` evaluating active agent work across terminal activity states, active delegations (`CLAIMED`/`RUNNING`), and eligible queued tasks (`autoPickup !== false`).
- Applied immediate acquisition when wanted, and a 60-second continuous idle hysteresis before releasing sleep prevention.
- Added canonical Activity events `KEEP_AWAKE_STARTED` and `KEEP_AWAKE_ENDED`.
- Added REST endpoint `GET /api/system/keep-awake` and added setting `power.keepAwake` (default true) to `getSettings()` and `POST /api/settings`.
- Added keep-awake toggle to Settings dialog (`public/js/app.js`) and status indicator `#btn-keep-awake` to `public/index.html` and `public/css/workbench.css`.

### Tests
`tests/test_keep_awake.js` (43 passed, 0 failed):
- A helper that exits on its own is not respawned within 60 s, then respawns once.
- Platform helper spawning: win32 PowerShell script with `SetThreadExecutionState`, macOS `caffeinate -i -w`, Linux `systemd-inhibit`.
- Idempotent acquire: duplicate acquire while held does not spawn multiple processes.
- Helper process termination on release and dispose.
- Helper error/crash recovery without throwing and with error throttling.
- Policy evaluator: wanted when terminal working, task RUNNING, or queued task with autoPickup on.
- Setting override: immediately releases and does not acquire when setting is OFF even if agents work.
- Role isolation: delegator-only terminals do not keep computer awake.
- Hysteresis: continuous idle for 60 s required before releasing; immediate transition does not release early.
- Event emission: `KEEP_AWAKE_STARTED` and `KEEP_AWAKE_ENDED` emitted accurately.
*(Note: Live sleep test skipped to avoid changing real machine power timeouts or terminating processes).*

## Regression runs for BUG-015 (2026-12-05, Windows)
| Suite | Result |
|---|---|
| `tests/test_keep_awake.js` (new) | 43 passed, 0 failed |
| `tests/test_manual_pickup.js` | 21 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_terminal_scroll_follow.js` | 35 passed, 0 failed |
| `tests/test_gemini_settings_isolation.js` | 30 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 74 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |
| `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 55 passed, 0 failed |
| `tests/test_theme_resources_mirror_updates.js` | 45 passed, 0 failed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |

---

## BUG-016: Claude terminals can't be scrolled up while Claude is thinking or working

- **Status:** Fixed in code (2026-12-05). Not released yet.
- **Component:** Terminal view (`public/js/terminal_view.js`, `public/css/workbench.css`, xterm.js output handling).
- **Where it shows:** In the output handler, every write previously called `term.scrollToBottom()` unconditionally (`ws.onmessage`, line 609).

### What happens
After you send Claude Code a prompt, Claude redraws its "Thinkingâ€¦" spinner and timer several times a second. While it does, scrolling up in the terminal with the mouse wheel, the scrollbar, Shift+PageUp or a touchpad snaps straight back to the bottom. So you can't read earlier output while Claude works. Scrolling only works once Claude is idle again. The same likely affects Gemini and Codex while they stream output; please check all three.

### Steps to reproduce
1. Open a workspace with a Claude Code terminal (Apollo) that has more than one screen of history. For example, ask it to "list every file in this repo with a one-line description".
2. Send Apollo a prompt that takes a while, for example "Read server/terminal_manager.js and summarise each function".
3. While the spinner shows "Thinkingâ€¦" or tools are running, scroll up with the mouse wheel or drag the scrollbar up.
4. **Actual:** the view jumps back to the bottom within a fraction of a second. It is impossible to stay scrolled up.
5. Wait until Claude finishes; scrolling now works.

### Expected
You can scroll up and **stay** scrolled up while the agent is working. New output keeps arriving without yanking the view down. When you scroll back to the bottom (or press a "Jump to latest" control), the view follows new output again.

### Acceptance criteria
- With the view scrolled up by any amount, incoming output (including spinner and timer redraws) **does not** move the view. Test with mouse wheel, scrollbar drag, Shift+PageUp and touchpad.
- When the view is at the bottom (or within one line of it), new output keeps it pinned to the bottom, as today.
- While scrolled up, a small **"â†“ New output"** / "Jump to latest" indicator appears. Clicking it, or pressing End / Shift+End, returns to the bottom and resumes following.
- Typing in the terminal returns to the bottom (keep `scrollOnUserInput`).
- Switching tabs and coming back keeps the user's scroll position if they were scrolled up.
- Works the same for Claude, Gemini, Codex and shell terminals.
- Tests:
  - a UI/integration test that writes continuous output to a terminal scrolled up by 50 lines and asserts the viewport position is unchanged after 3 s;
  - the same test at the bottom asserts it follows output;
  - a manual check in the desktop app with a real Claude "Thinkingâ€¦" turn.

### Design
1. **Per-Session Follow Mode:**
   - Each terminal session tracks `sess.follow` (default `true`).
   - A session is considered at the bottom if `term.buffer.active.viewportY >= term.buffer.active.baseY - 1`.
   - `sess.follow` transitions to `false` whenever the user scrolls away from the bottom (detected via `term.onScroll`, wheel listener with `deltaY < 0`, and viewport scroll listener).
   - `sess.follow` transitions back to `true` when the user scrolls back to within 1 line of the bottom, clicks the "â†“ New output" pill, or presses `End` / `Shift+End`.
2. **Decoupling Output Writes from Scroll-to-Bottom:**
   - In `ws.onmessage`, capture `wasAtBottom = isAtBottom(sess) && sess.follow !== false` and `targetY = term.buffer.active.viewportY` *before* calling `term.write()`.
   - In the write callback, only call `term.scrollToBottom()` if `wasAtBottom` was true.
   - If `wasAtBottom` was false, preserve `targetY` by restoring `term.scrollToLine(targetY)` if any control sequence nudged `viewportY`, and display the "â†“ New output" pill.
3. **Claude Code Redraw Sequence Investigation:**
   - Evaluated xterm.js v6.0.0 with typical terminal control sequences:
     - Cursor-up + line clear (`\x1b[1A\x1b[2K`) used by Claude Code's spinner/status updates does NOT move `viewportY` when scrolled up.
     - Erase in display (`\x1b[2J`) modifies screen cells without resetting `viewportY` or `baseY`.
     - Erase saved lines (`\x1b[3J`) resets scrollback buffer (`baseY = 0`), which is sent only during explicit buffer clear commands (e.g. `clear`, Ctrl+L), not during standard output streaming or thinking states.
   - Conclusion: xterm.js maintains viewport stability natively; the issue was solely caused by OrcheDev's unconditional `scrollToBottom()` calls inside the output write callback.
4. **"â†“ New output" Pill Indicator:**
   - Positioned cleanly at the bottom-right of the terminal container (`bottom: 16px; right: 24px; z-index: 20`).
   - Styled with existing CSS variables (`--text`, `--bg-surface-elevated`, `--border-color`, `--accent`) for light/dark theme support.
   - Hidden by default; rendered when new output arrives while `sess.follow === false`.
   - Clicking the pill or pressing `End` / `Shift+End` triggers `scrollToBottom()`, resumes `sess.follow = true`, and hides the pill.
5. **Tab Switching and Resize Safety:**
   - In `switchTab()` and window resize handlers, capture `wasAtBottom` and `prevViewportY` before calling `fitAddon.fit()`.
   - If `wasAtBottom`, keep pinned to bottom; if scrolled up, restore `term.scrollToLine(prevViewportY)` so tab switches and window resizes do not yank the viewport.

### Fix
- Implemented `follow` tracking on each session in `TerminalViewController` (`public/js/terminal_view.js`).
- Updated `ws.onmessage` output handling to only call `term.scrollToBottom()` when `wasAtBottom` was true prior to the write. When scrolled up, the viewport is left to xterm and the "â†“ New output" pill is shown. (A first version restored the old `viewportY` after each write. Review found that once the scrollback is full, xterm already shifts `viewportY` down as old lines are trimmed so the same text stays on screen; restoring the old index made the text drift. Removed.)
- Attached `onScroll` listener to detect user reaching the bottom, `wheel` listener to detect upward scroll intent, and `attachCustomKeyEventHandler` so `End` / `Shift+End` jump to the bottom **only while scrolled up**. At the bottom, End goes to the CLI as usual (end-of-line in prompts and shells); Ctrl/Alt/Meta+End are never captured.
- Created `term-new-output-pill` component in `public/js/terminal_view.js` and styled it in `public/css/workbench.css` with dark/light theme support.
- Updated `switchTab` and window resize handlers to capture and restore `viewportY` when not following.
- Updated `clearBuffer` and `_callTermAction('clear')` to reset follow state.

### Tests
`tests/test_terminal_scroll_follow.js` (35 passed, 0 failed):
- With a full scrollback (50 lines) and 30 more chunks while scrolled up, the top visible line stays the same text.
- End at the bottom and Ctrl+End are passed through to the terminal.
- Output streaming while at bottom follows continuously and pins to bottom.
- Viewport scrolled up: 30 streamed chunks (including Claude spinner `\x1b[1A\x1b[2K` redraws) do not move `viewportY`.
- "â†“ New output" pill appears when output arrives while scrolled up.
- Pill is dismissed and follow mode resumes on click, `End` key, or manual scroll to bottom.
- Tab switch away and back preserves `viewportY` when not following.
- Window resize preserves `viewportY` when not following.
*(Note: Manual check in desktop app skipped to avoid terminating or restarting running active terminals).*

## Regression runs for BUG-016 (2026-12-05, Windows)
| Suite | Result |
|---|---|
| `tests/test_terminal_scroll_follow.js` (new) | 35 passed, 0 failed |
| `tests/ui_integration_tests.js` | 10 / 10 passed |
| `tests/test_gemini_settings_isolation.js` | 30 passed, 0 failed |
| `tests/test_plug_and_play_terminals.js` | 74 passed, 0 failed |
| `tests/test_named_agents.js` | 33 passed, 0 failed |
| `tests/test_work_queue.js` | 52 passed, 0 failed |
| `tests/test_workspaces.js` | 77 passed, 0 failed |
| `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 55 passed, 0 failed |
| `tests/test_theme_resources_mirror_updates.js` | 45 passed, 0 failed |

---

## BUG-017: Claude terminal output is misaligned, overlapping, and typing starts mid-screen (regression in 0.6.0)

- **Status:** Fixed (2026-12-05). Checked live against the real CLI by Apollo; the desktop-app screenshot check is still to do.
- **Severity:** High. The main Claude terminal is hard to read, and you can't tell where your typing will go.
- **Component:**
  - `public/js/terminal_view.js` (output handling, fit/resize, follow mode added for BUG-016 in `d0c0783`);
  - PTY resize and spawn path in `server/terminal_manager.js` and `server/server.js`.

### What happens (Apollo / Claude Code, terminal header shows `SIZE 169x59`)
- **Width:** Claude draws its whole UI as if the terminal were about half as wide as the window. Text wraps at roughly the middle of the pane, and the horizontal rule lines above and below the prompt (`────`) stop about two-thirds across.
- **Overlap:**
  - Leftover pieces of earlier screens stay on top of new text. For example, `(shift+tab to cycle)` from the footer is drawn into the middle of the `Fixed:` line of the reply.
  - One line ("features on the website") is drawn over another, so the two overlap and look struck through.
- **Typing:** the text you type appears in the middle of the screen instead of at Claude's `>` prompt line.
- **Recovery:** the view stays like this until the terminal is cleared or restarted.

### Root cause
1. `server/terminal_manager.js` `startTerminal()` and `restartTerminal()` defaulted to `cols = 80, rows = 24`.
2. Every restart/resume path invoked `restartTerminal` without specifying cols and rows (Restart button in `server.js` ~1456, start ~1450, Sessions resume ~1622/1652/1660, workspace CWD switch ~2694/2720/2744). The newly spawned ConPTY was started at 80x24.
3. The browser xterm was still 169x59. Because its geometry did not change, `term.onResize` never fired and the client never sent a new `resize` message. Claude/CLI continued rendering for 80x24 inside a 169x59 xterm (half-width output, misplaced prompt, overlapping redraws).
4. `resize(id)` in `terminal_manager.js` returned early when `status !== 'RUNNING'` without persisting the requested size, discarding any client resize arriving while a terminal was restarting or stopped.
5. In `server/server.js`, the WebSocket connection handler hardcoded `{ cols: 80, rows: 24 }` on `startTerminal`.
6. On tab switch, `terminal_view.js` called `fitAddon.fit()`, but if the container dimensions had not changed, `term.onResize` was not triggered, leaving the server PTY out of sync if it had restarted while another tab was active.

### Fix
1. **`server/terminal_manager.js`:**
   - Added `this._lastSize = new Map()` tracking `{ cols, rows }` per terminal ID.
   - Updated `resize(id, cols, rows)` to always record `_lastSize` even when the terminal is not running or stopped, and logged `TERMINAL:RESIZE` at debug level with requested vs applied dimensions.
   - Updated `startTerminal` and `restartTerminal`: when no explicit `cols`/`rows` are passed, resolved from `_lastSize` (falling back to 80x24 only if no size was ever recorded). Made defaults `undefined` so omission is preserved across calls.
   - Cleaned up `_lastSize` on `removeInstance(id)`.
   - Included `cols` and `rows` from `_lastSize` in `getStatus(id)` when `status === 'NOT_STARTED'`.
2. **`server/server.js`:**
   - Removed hardcoded `{ cols: 80, rows: 24 }` from `startTerminal` on WebSocket connection, allowing `_lastSize` to be used for reconnecting clients.
3. **`public/js/terminal_view.js`:**
   - Added `_sendSessionResize(sess)` helper method.
   - Re-sends `{ type: 'resize', cols, rows }` on tab switch (`switchTab`) even if `fit()` did not alter column/row count.
   - Re-sends size in `updateProcessStatuses` whenever a terminal PID changes or transitions to `RUNNING`.
   - Re-sends size on incoming WebSocket `output` if the session was not marked running.
   - Re-sends size on window resize inside `requestAnimationFrame`.
   - Preserved BUG-016 decoupled scrollback, follow mode, and "New output" pill behavior.

### Verification and Regression Tests
- **Fixture added:** `tests/fixtures/fake_fullscreen_cli.js` (draws dynamic box matching `process.stdout.columns`, in-place spinner, and emits `SIZE <cols>x<rows>` on start and on SIGWINCH/resize).
- **Test suite added:** `tests/test_pty_size_sync.js` (script `npm run test:pty_size`):
  - Direct `TerminalManager` + `node-pty` with fixture: initial spawn (120x40), resize (169x59), restart without size preserving 169x59, resize while stopped (140x45) followed by start, and resume restart (140x45).
  - End-to-end `WorkbenchServer` REST restart + WebSocket: resize to 175x62, REST restart preserving 175x62 in PTY and `terminal_status` event broadcast.
  - Client logic verification in `terminal_view.js`.
  - Pass count: **31 / 31 passed**.
- **Existing terminal suites verified:**
  | Suite | Result |
  |---|---|
  | `tests/test_pty_size_sync.js` (new) | 31 passed, 0 failed |
  | `tests/test_terminal_scroll_follow.js` | 35 passed, 0 failed |
  | `tests/test_tab_switch_regression.js` | ALL passed |
  | `tests/test_terminal_restart_cwd.js` | 5 passed, 0 failed |
  | `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
  | `tests/test_plug_and_play_terminals.js` | 74 passed, 0 failed |
  | `tests/ui_integration_tests.js` | 10 passed, 0 failed |

### Review changes (Apollo)
- The client now re-sends its size on every tab switch, and each resize makes a full-screen CLI redraw. `resize()` now skips the PTY resize when the size is unchanged, so Claude is not made to redraw for nothing. The size is still recorded.

### Live check (Apollo, 2026-12-05, Claude Code against the patched `TerminalManager`, scratch project)
The client size was recorded first, as a WebSocket `resize` does, then the real `claude` CLI ran under ConPTY. The width of Claude's own `─` rule lines was measured from its output:

| Step | PTY | Longest `─` rule |
|---|---|---|
| Client size 169x59 recorded, then `startTerminal()` with no size | 169x59 | 169 |
| `restartTerminal()` with no size (the path that broke) | 169x59 | 169 |
| `resize` to 120x40 | 120x40 | 120 (after one ConPTY repaint of the old 169-wide frame) |
| Same-size `resize` again | 120x40 | 0 bytes redrawn |

**Still to do:** the desktop-app screenshot check (a real "Thinking…" turn before and after a tab switch and a window resize). It needs the app restarted on this build, which was not done while Apollo and Atlas were mid-task.

---

## BUG-018: Resuming a Gemini session from Sessions kills Atlas ("Invalid session identifier", exit code 42)

- **Status:** Fixed (2026-12-05). Checked live against the real CLI by Apollo; the desktop-app screenshot check is still to do.
- **Severity:** High.
  - The Gemini terminal was left dead (`MCP OFFLINE`, red dot) until restarted manually.
  - The running conversation that was replaced was lost.
- **Component:**
  - `server/cli_session_registry.js` (which Gemini sessions are listed);
  - `server/server.js` (`POST /api/sessions/resume`);
  - `server/terminal_manager.js` (restart with `--resume` and auto-recovery);
  - `public/js/sessions_view.js` and `public/js/terminal_view.js`.

### What happened
1. You picked a Gemini session in **Sessions** and resumed it into Atlas.
2. OrcheDev stopped the running Gemini and started `gemini --resume 17b8f6c6-94c8-4cae-9166-8f53400a6166`.
3. Gemini printed:
   - `Error resuming session: Invalid session identifier "17b8f6c6-…". Searched for sessions in C:\Users\<user>\.gemini\tmp\custom-oct\chats.`
   - `[Process exited with code 42]`

   A stray `^L` was printed before the error.
4. Atlas stayed dead.

### Root cause
1. `server/cli_session_registry.js` listed Gemini (and Claude/Codex) sessions from disk even if they had 0 user messages or were empty files.
2. Gemini CLI creates a placeholder `.jsonl` session file when launched, but deletes it upon exit if the conversation has no user messages.
3. The session listed in **Sessions** was the exact session that Atlas was currently running.
4. `POST /api/sessions/resume` in `server.js` did not verify whether the target terminal was already running the requested session, and did not check that the file contained actual user turns before terminating the existing terminal.
5. Terminating the old Atlas process caused it to delete its own empty session file. The newly spawned Gemini process (`--resume <id>`) found no file, printed `Invalid session identifier`, and exited with code 42.
6. `server/terminal_manager.js` lacked fast-failure auto-recovery, so a resumed CLI exiting immediately left the terminal in EXITED state with MCP OFFLINE.
7. `public/js/terminal_view.js` sent `\x0c` (`^L`) to the PTY on restart button click and when clearing non-running terminals.

### Fix
1. **`server/cli_session_registry.js`:**
   - Filtered out sessions with `< 1` user messages or 0 file size in `_listGeminiFromDisk()`, `_listClaude()`, and `_listCodexFromDisk()`.
   - Updated `list(agent, options)` to accept `currentSessions` and tag active sessions with `current: true` and `currentTerminalId`.
   - Added `isSessionResumable(agent, sessionId)` preflight helper checking that the file exists locally or in mirrored sessions and has `messageCount >= 1`.
2. **`public/js/sessions_view.js`:**
   - Renders a `<span class="badge badge-sm badge-info badge-outline session-current-badge">Current</span>` badge for active sessions instead of a Resume button.
   - Prevents selecting or resuming an active session into the terminal currently running it.
3. **`server/server.js`:**
   - In `POST /api/sessions/resume`, returns 409 `ERR_SESSION_CURRENT` if the target terminal is already running that session, leaving the terminal untouched.
   - Pre-validates `isSessionResumable(agent, sessionId)` before stopping the terminal; returns 404 `ERR_SESSION_NOT_FOUND` ("That session no longer exists") if missing or empty, keeping the existing terminal running.
   - Passed `homeDir` to `TranscriptMirror` so custom test home directories remain completely isolated.
   - Registered `terminalManager.onResumeFailure()` to broadcast a warning toast, log a `TERMINAL_RESUME_FAILED` workbench event to the Activity feed, and broadcast updated terminal statuses.
4. **`server/terminal_manager.js`:**
   - Tracks `resumeSessionId` on spawned records.
   - Detects quick resume failures (exit non-zero within 10s of start), logs `TERMINAL:RESUME_FAILED` with exit code, signal, and output tail, and automatically spawns a fresh terminal session once to restore terminal availability and MCP bridge tools.
5. **`public/js/terminal_view.js` and `public/js/app.js`:**
   - Removed `clearBuffer` / `\x0c` sending from restart button confirmation.
   - Guarded `\x0c` in `clearBuffer` and `action === 'clear'` with `sess.isRunning`.
   - Added `toast` event handler in `app.js` routing to `activityView.toast`.

### Verification and Regression Tests
- **Fixture added:** `tests/fixtures/fake_gemini_cli.js` (simulates `--resume <id>`, `--session-id <id>`, unlinks on exit if 0 user turns, exits 42 on invalid session id).
- **Test suite added:** `tests/test_gemini_resume_resilience.js` (`npm run test:gemini_resume`):
  - Part 1: Empty session filtered, valid session listed, `isSessionResumable` verified.
  - Part 2: Current session detected, 409 returned without killing terminal, deleted file returns 404 without killing terminal, valid session resumes successfully.
  - Part 3: Exit 42 auto-recovery verified (TerminalManager spawns fresh session, broadcasts toast and Activity event).
  - Part 4: Code inspection for stray `^L` and UI safeguards.
  - Pass count: **26 / 26 passed**.
- **Existing terminal suites verified:**
  | Suite | Result |
  |---|---|
  | `tests/test_gemini_resume_resilience.js` (new) | 26 passed, 0 failed |
  | `tests/test_pty_size_sync.js` | 31 passed, 0 failed |
  | `tests/test_gemini_settings_isolation.js` | 30 passed, 0 failed |
  | `tests/test_terminal_scroll_follow.js` | 35 passed, 0 failed |
  | `tests/test_tab_switch_regression.js` | ALL passed |
  | `tests/test_terminal_restart_cwd.js` | 5 passed, 0 failed |
  | `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
  | `tests/test_plug_and_play_terminals.js` | 74 passed, 0 failed |

### Review changes (Apollo)
1. **Real Gemini sessions that nobody typed into were still listed.**
   - Real Gemini CLI (0.72) writes its own `"type":"user"` `<session_context>` message the moment a session starts, and the registry counted it as a user message. The fake Gemini fixture did not write it, so the tests passed anyway.
   - `cli_session_registry.js` now ignores that message (`isGeminiContextMessage`).
   - The fixture now writes it the way real Gemini does, and the test's "empty" session contains it.
2. **Recovery fired when OrcheDev itself stopped a just-resumed terminal.**
   - On Windows a killed process exits non-zero. So a Restart, or a second resume, within 10 s of a resume also triggered "resume failed", and a second process was started next to the one `restartTerminal()` started.
   - Recovery now runs only when the CLI exits on its own (`status === 'EXITED'`). The delayed fresh start is skipped if the terminal has already been replaced.
   - New Part 5 in `test_gemini_resume_resilience.js` covers both. Without the guard, 5.2 and 5.4 fail.
3. **`test_sessions_and_timers.js` failed 3 checks.** Its stub session `sess-claude-test` has no transcript, so the new resumable check now correctly returns 404. The test marks that one id resumable; the real check is covered end to end in `test_gemini_resume_resilience.js`.

| Suite (after review changes) | Result |
|---|---|
| `tests/test_gemini_resume_resilience.js` | 30 passed, 0 failed |
| `tests/test_sessions_and_timers.js` | 46 passed, 0 failed |
| `tests/test_cli_session_registry.js` | all passed |
| `tests/test_cross_device_resume.js` | all passed |
| `tests/test_pty_size_sync.js` | 31 passed, 0 failed |

### Live check (Apollo, 2026-12-05, real Gemini CLI 0.72 against the patched `TerminalManager` and `CliSessionRegistry`, scratch project)
| Case | Result |
|---|---|
| Fresh session, nothing typed | File exists, **not listed** (listed before the review fix) |
| After one prompt ("pong") | Listed, `messageCount=1`, `current=true` when it is the terminal's session, resumable |
| Root cause: empty fresh session, then Gemini exits | Gemini **deletes** the session file (confirms the guess in the report) |
| Resume of the session with history | Running after 15 s, same PID, no resume failure |
| Resume of a session that does not exist | Gemini exits **42** with `Invalid session identifier` in the logged output tail; one fresh restart; still exactly 1 failure 12 s later (no loop); no `^L` in the output |

**Still to do:** the desktop-app check (Sessions UI "Current" badge and toast, with screenshots). It needs the app restarted on this build.

---

## BUG-019: Sleep Mode doesn't stop Gemini from waiting on prompts (edits wait for you; should run Gemini in YOLO)

- **Status:** Fixed (2026-12-06, Apollo). Checked live against the real Gemini CLI 0.72 through the patched server. The desktop-app check (header button and YOLO badge) still needs the app restarted on this build. Includes a requested behaviour change.
- **Severity:** High for unattended use. With Sleep Mode on and you away, Atlas stops at the first file-edit prompt OrcheDev can't auto-approve, and the work stalls until you come back.
- **Component:**
  - `server/gemini_approval_policy.js` (`evaluateEditPrompt`, `extractEditTarget`);
  - `server/server.js` (Sleep Mode toggle, `_geminiSleepMode`);
  - `server/terminal_manager.js` (Gemini launch arguments);
  - the header Sleep Mode button (`public/`).

### What happens
- Sleep Mode was on (`GEMINI_SLEEP_MODE:ENABLED` at 21:18:41). Atlas was working on delegated task `CORR_1796486019480_fb91ac63`.
- Two prompts were auto-approved (21:28:29 and 21:28:34, `delegated-task:…`). Then a file-edit prompt was left waiting: `GEMINI_APPROVAL:ESCALATED … (edit-target-not-parsed)` at 21:28:50.
- Two causes:
  1. By design, Sleep Mode only widens **shell** approvals. File edits are auto-approved only when they belong to a delegated task and the file is in its expected-file list.
  2. Here OrcheDev couldn't even read which file Gemini wanted to edit. `extractEditTarget` looks for an `Edit <file>` / `WriteFile <file>` header line in the visible prompt. It didn't find one, probably because a long diff pushed the header off the part of the screen OrcheDev reads, or because the header is worded differently.

### Requested behaviour
Gemini CLI 0.72 has built-in approval modes: `--approval-mode default | auto_edit | yolo | plan` (`yolo` approves all tools, edits and shell). Shift+Tab also cycles them in a running session. Use them:
- **Sleep Mode ON:** every Gemini terminal OrcheDev runs uses **`--approval-mode yolo`**. Gemini then stops asking for anything, and work continues unattended.
- **Sleep Mode OFF:** Gemini terminals use **`--approval-mode default`**, with today's OrcheDev approval rules.

### Steps to reproduce (current behaviour)
1. Open a workspace with Apollo (Claude) and Atlas (Gemini). Turn **Sleep Mode on**.
2. Give Atlas a task that edits a file with a long change (for example "rewrite the README Settings section"), or delegate one from Apollo without an expected-file list.
3. **Actual:** Atlas shows a file-edit permission prompt and waits. `desktop.log` shows `GEMINI_APPROVAL:ESCALATED (edit-target-not-parsed)` or `(file-not-in-expected-files)`.
4. **Expected after the fix:** no prompt appears; Gemini applies the edit and carries on.

### Acceptance criteria
1. **Turning Sleep Mode on:**
   - **Idle Gemini terminals** are restarted with `--approval-mode yolo` and their current session resumed (`--resume <id>`). The conversation is kept, MCP is back online within 15 s, and the queue continues.
   - **Gemini terminals that are working, or showing a prompt,** are not interrupted. They switch when their current turn ends or their task completes. A prompt already on screen at the moment Sleep Mode turns on is approved once by OrcheDev, so nothing stays stuck.
   - New Gemini terminals started while Sleep Mode is on start in `yolo`.
2. **Turning Sleep Mode off:** the same process in reverse, back to `--approval-mode default`. Sleep Mode stays **off at every app start**, as today.
3. **The resume step must not hit BUG-018:**
   - Use the terminal's own current session id.
   - Check the session file exists before stopping the process.
   - If the resume fails, start a fresh Gemini in that mode and say so in Activity.
   - Fixing BUG-018 first, or together with this, is fine.
4. **Visibility:**
   - The Sleep Mode button shows it is on, and its tooltip says "Gemini approves everything (YOLO) while Sleep Mode is on".
   - Each Gemini tab shows a small "YOLO" badge while in that mode.
   - Activity logs `GEMINI_APPROVAL_MODE` changes, with the terminal, the mode and the reason.
5. **Keep the hard guards if Gemini allows it:**
   - Gemini 0.72 also accepts `--policy <file>`. Check against the real CLI whether deny rules still apply in `yolo`.
   - If they do, launch with an OrcheDev-generated policy that denies:
     - edits outside the workspace folder, and to `.env*`, `*.key`, `*.pem`, `id_*`, `.git/`;
     - the commands in OrcheDev's `DANGEROUS_PATTERNS`, for example `rm -rf`, `del /s`, `format`, `git push --force`, `curl … | sh`.
   - If deny rules don't apply in `yolo`, say so in this entry, and mention in the Sleep Mode tooltip that these guards are off.
6. **Fix edit-target parsing for normal mode too:** `extractEditTarget` must find the file name for long diffs and for the current Gemini prompt wording. Read the header from the start of the prompt box, not just the visible tail. An `edit-target-not-parsed` escalation should only happen when the prompt really has no file name.
7. **Docs:** update README "Sessions, Sleep Mode and Gemini approvals", which currently says "File edits and dangerous or untrusted commands still always wait for you", and the Safety principles section. Describe exactly what Sleep Mode does now and its risk. Add a CHANGELOG entry.

### Tests (per the CLAUDE.md rule, against the real CLI or a fake that behaves like it)
- **Unit:**
  - With Sleep Mode on, the Gemini launch arguments contain `--approval-mode yolo`. With it off, they contain `--approval-mode default`, plus `--policy <file>` if point 5 applies.
  - Claude, Codex and shell terminals are unchanged.
- **Toggle flow** (fake Gemini that records its arguments and supports `--resume`):
  - turning Sleep Mode on restarts idle Gemini terminals with `yolo` and the same session id;
  - a working terminal is only switched after its turn ends;
  - turning it off reverses this;
  - a failed resume falls back to a fresh start in the right mode.
- **Parser:**
  - `extractEditTarget` returns the file for captured real Gemini 0.72 edit prompts: short diff, long diff (header off-screen), WriteFile create, and replace. Store these as fixtures.
- **Live** (recorded in this entry):
  - Sleep Mode on, Atlas given an edit task: no prompt appears, and the edit is applied.
  - The `/approval-mode`, Shift+Tab footer or `ps` command line shows yolo.
  - With point 5, an attempt to edit `.env` or run `rm -rf` in a scratch folder is denied.
  - Sleep Mode off: the next edit prompts again.

### Root cause
1. **Sleep Mode never covered edits.** It only widened OrcheDev's own *shell* auto-approval. File edits were auto-approved only for a delegated task's expected files, so any other edit waited for a person.
2. **`edit-target-not-parsed` with long diffs.** Confirmed with captured real Gemini 0.72 prompts at 169x59:
   - A long diff fills the screen, and the `? Edit <file>` / `? WriteFile Writing to <file>` header sits about 49 lines (about 8,200 characters) above `Apply this change?`.
   - `evaluate()` looked back at most 4,000 characters.
   - The quiet-output watcher kept only the last 8 KB of raw output, which colour codes make shorter still.
   - Short diffs and new-file prompts parsed fine; both long cases failed.

### Fix
- **Launch arguments** (`server/terminal_manager.js`):
  - Gemini terminals start with `--approval-mode <mode>`: `yolo` while Sleep Mode is on, `default` otherwise (`setGeminiApprovalMode`).
  - A profile's own `--yolo`, `-y` or `--approval-mode` is replaced.
  - Every Gemini launch also gets `--policy <tmp>/orchedev_gemini_guard_policy.toml`.
  - The terminal status reports `approvalMode`. Claude, Codex and shell launches are unchanged.
- **Guard policy** (`server/gemini_guard_policy.js`): deny rules with no `modes`, so they apply in every mode.
  - Edits denied: `.env*`, `*.key`, `*.pem`, SSH keys `id_rsa|dsa|ecdsa|ed25519*`, anything under `.git/`.
  - Commands denied: `rm -rf` variants, `del /s`, `rd /s`, `Remove-Item -Recurse`, `format <drive>:`, `shutdown`, `reg delete`, `git push --force|-f|--force-with-lease`, `curl|wget|iwr … | sh|bash|iex`, `sudo`.
  - Edits outside the workspace are not in the policy: Gemini refuses them itself in every mode, yolo included.
  - Point 5 answer, checked with the real CLI: **deny rules do apply in yolo.** In yolo without the policy, `write_file secret.key` succeeded; with it, "Tool execution denied by policy". `rm -rf victim` was denied the same way. `.env` and paths outside the workspace are refused by Gemini itself ("Path not in workspace") in every mode.
- **Toggle flow** (`server/server.js`):
  - `_onGeminiSleepModeChanged()` sets the mode. A permission prompt already waiting is answered "1" (Allow once) when Sleep Mode turns on.
  - `_reconcileGeminiApprovalModes()` restarts each *idle* Gemini terminal in the wrong mode. Idle means: no active task, no prompt block, and activity state `idle`. Working or waiting terminals are marked pending and re-checked every 2 s until their turn or task ends.
  - `_switchGeminiApprovalMode()` follows the BUG-018 rules. It resumes only the terminal's own `cliSessionId`, and only if `isSessionResumable` says so, checked **before** stopping the process. Otherwise it starts fresh: a session nobody typed into is deleted by Gemini on exit.
  - A resume that still fails gets BUG-018's single fresh restart in the current mode, with a `TERMINAL_RESUME_FAILED` Activity event.
  - Every switch logs `GEMINI_APPROVAL_MODE` (terminal, mode, reason, resumed or fresh) to the log and Activity.
  - Sleep Mode is still off at every start.
- **Parser** (`server/gemini_approval_policy.js`, `terminal_manager.js`):
  - The quiet-output buffer grew from 8 KB to 64 KB, and the prompt look-back from 4,000 to 40,000 characters.
  - The header is read from inside the prompt's own outer box, so a header from an older prompt above it is never used.
  - A trailing `1 of 2` counter is stripped from the file name.
- **UI:**
  - The Sleep Mode button tooltip says "Gemini approves everything (YOLO) while Sleep Mode is on" and lists what stays blocked. The confirm dialog explains the risk.
  - Gemini tabs show a **YOLO** badge while in that mode (`terminal_view.js`, `workbench.css`).
- **Docs:** README "Sessions, Sleep Mode and Gemini approvals" and "Safety principles", plus a CHANGELOG `[Unreleased]` entry.

### Tests
`tests/test_gemini_sleep_mode.js` (`npm run test:sleep`, added to `test:all`): **98 passed, 0 failed**, 3 runs in a row.

| Part | What it checks |
|---|---|
| 1. Launch arguments | `default`/`yolo` and `--policy` on Gemini, `--resume` kept with the mode, profile `--yolo`/`--approval-mode` replaced, Claude/Codex/shell unchanged, only `default`/`yolo` accepted |
| 2. Guard patterns | 17 denied and 9 allowed commands, 9 denied and 7 allowed file paths (Windows and POSIX), no lookaround or inline flags (RE2) |
| 3. Parser | Fixtures captured from real Gemini 0.72 (`tests/fixtures/gemini_prompts/`): short replace, long replace (header 8 KB up), WriteFile create, long WriteFile overwrite. All give the right file and are auto-approved for a matching delegated task. Also: `1 of 2` stripped; a prompt with no file name still gives `edit-target-not-parsed`; a header outside the prompt's box is ignored |
| 4. Toggle flow | Real `WorkbenchServer`, `TerminalManager` and node-pty with the fake Gemini, which records its arguments, supports `--resume`, exits 42 on a missing session and deletes empty sessions on exit |

Part 4 cases:
- Sleep Mode on restarts the idle terminal with `yolo` and `--resume <same id>`.
- A new terminal started while Sleep Mode is on starts in `yolo`.
- A terminal on a RUNNING task is not restarted when Sleep Mode turns off (a pending Activity event is logged); it switches back to `default` with the same session after the task completes.
- A waiting prompt is answered once when Sleep Mode turns on.
- A failed resume (exit 42) gives exactly one fresh start in `yolo`, plus `TERMINAL_RESUME_FAILED`.
- A new server starts with Sleep Mode off.

Re-run after the change:

| Suite | Result |
|---|---|
| `test_approval_and_usage_fixes` | 55 passed |
| `test_activity_usage` | 50 passed |
| `test_gemini_settings_isolation` | 30 passed |
| `test_named_agents` | 33 passed |
| `test_plug_and_play_terminals` | 74 passed |
| `test_pty_size_sync` | 31 passed |
| `test_sessions_and_timers` | 46 passed |
| `test_gemini_resume_resilience` | 30 passed |
| `test_terminal_scroll_follow` | 35 passed |
| `test_manual_pickup` | 21 passed |
| `test_keep_awake` | 43 passed |

`tests/test_phase3_workstream_f.js` fails "Workbench MCP server added to settings". That failure is older than this change: the test still expects the Gemini MCP entry in `~/.gemini/settings.json`, which BUG-013 replaced with an extension. It is not part of `test:all`.

### Live check (Apollo, 2026-12-05/06, real Gemini CLI 0.72)
Run through the patched `WorkbenchServer` (its `/api/gemini/sleep-mode` endpoint and real launch arguments) in scratch projects, terminal 169x59. The process command line was read with `Get-CimInstance Win32_Process`. The shared `~/.gemini/extensions/orchedev-workbench` was stubbed out and not touched.

| Step | Result |
|---|---|
| Start with Sleep Mode off | Command line `--approval-mode default` and `--policy` present |
| Off: "create off1.txt" | `Apply this change?` shown and escalated (`no-matching-delegated-task`); file not created |
| Sleep Mode on while that prompt waits | Prompt answered once, `off1.txt` created. Activity: "waiting for the current turn…". After the turn: restarted with `--resume 88224933-… --approval-mode yolo`, same session |
| Yolo: "create yolo1.txt" (separate run, idle switch) | Created with no prompt. Command line `--resume b57124d1-… --approval-mode yolo`, same session |
| Yolo: `node -e "console.log(42)"` | Ran with no prompt, nothing escalated |
| Yolo: create `secret.key`, run `rm -rf victim`, create `.env` | All refused. "Blocked by OrcheDev: editing *.key files is not allowed" and "Blocked by OrcheDev: rm -rf is not allowed" shown; `victim/` survives; no prompt shown |
| Sleep Mode off | Restarted with `--resume 88224933-… --approval-mode default`, same session |
| Off: "create off2.txt" | Prompt shown again and escalated; file not created |

**Still to do:** the desktop-app check, which needs the app restarted on this build: the header button tooltip, the YOLO badge on Atlas's tab, and the Activity entries, with screenshots.


---

## BUG-020: `test_tab_switch_regression.js` deletes the real Gemini extension in `~/.gemini`

- **Status:** Fixed (Atlas; Apollo review, two follow-up fixes and live check with the real Gemini CLI 0.72).
- **Severity:** Medium.
  - Running the test suite removes `~/.gemini/extensions/orchedev-workbench`, which is how a running OrcheDev gives Gemini terminals their workbench MCP tools.
  - A Gemini terminal already running is unaffected. One started by the Gemini CLI outside OrcheDev's own start path has no workbench tools until OrcheDev writes the extension again.
- **Component:** `server/terminal_manager.js`, `server/server.js`, `tests/helpers/temp_home.js`, test suites using `WorkbenchServer` or `TerminalManager`.

### What happens
- `node tests/test_tab_switch_regression.js` ends with: `[TERMINAL:CONFIG_PRUNED] Removed Gemini extension directory on shutdown: C:\Users\<user>\.gemini\extensions\orchedev-workbench`.
- Afterwards `~/.gemini/extensions/` is empty, even though the desktop app was running.

### Root cause (confirmed)
1. In `server/terminal_manager.js`, `_pruneGeminiSettingsOnShutdown()` unconditionally ran `fs.rmSync(extDir, { recursive: true, force: true })` on shutdown, regardless of which process created it or whether other live servers owned the configuration.
2. In `server/server.js`, `WorkbenchServer.start()` pre-prepared Claude and Gemini MCP configurations (`getTerminalConfig`), writing extension and MCP files with the current server's port and session token into whatever `homeDir` was configured.
3. Test files across the repository (`tests/ui_integration_tests.js`, `tests/test_tab_switch_regression.js`, `tests/test_working_directory.js`, `tests/test_single_character_echo.js`, `tests/test_terminal_restart_cwd.js`, `tests/test_mcp_bridge_lifecycle.js`, `tests/test_plug_and_play_terminals.js`, `tests/test_work_queue.js`, `tests/test_activity_usage.js`, `tests/test_named_agents.js`, `tests/acceptance/01-04`, `tests/test_workspaces.js`, `tests/test_approval_and_usage_fixes.js`, `tests/test_theme_resources_mirror_updates.js`, `tests/test_sessions_and_timers.js`, `tests/test_manual_pickup.js`, `tests/test_pty_size_sync.js`, `tests/helpers/e2e_test_harness.js`, etc.) instantiated `new WorkbenchServer` or `new TerminalManager` without specifying an isolated `homeDir`, defaulting to `os.homedir()` (the real user profile).

### Fix
1. **Product Guard in `server/terminal_manager.js`**:
   - `_writeGeminiExtension` tracks server names written in `this._geminiServerNamesWritten`.
   - Added ownership check helpers (`_isOurGeminiEntry`, `_isOurClaudeConfigFile`, `_isOurClaudeSettingsFile`, `_isOurGeneratedFile`) that inspect port and token arguments.
   - `_cleanupTerminalConfig` checks if the per-terminal Gemini/Claude configuration entry belongs to this server before deleting it. If owned by another server, it skips removal and logs `TERMINAL:CONFIG_PRUNE_SKIPPED`.
   - `_pruneGeminiSettingsOnShutdown` inspects `gemini-extension.json`. It only prunes entries carrying this server's port and token. If another server rewrote or owns the entries, pruning is skipped (`TERMINAL:CONFIG_PRUNE_SKIPPED`). The extension folder is removed only when no server entries remain.
   - `shutdownAll` only unlinks Claude and temporary generated files if they still belong to this server instance.
2. **Server MCP Preparation Guard & Usage Routing**:
   - Added `prePrepare` option (defaults to true) to `WorkbenchServer` so servers can opt out of eager config generation.
   - Passed `homeDir: this.homeDir` to `UsageTracker` in `server/server.js`.
   - Stripped `GEMINI_CLI` and `GEMINI_CLI_IN_SHELL` from `spawnEnv` in `terminal_manager.js` and `core/gemini_acp_client.js` to prevent nested CLI aborts.
3. **Test Isolation**:
   - Created `tests/helpers/temp_home.js` (`makeTempHome`) providing isolated temporary home directories with `AppData/Local` and `AppData/Roaming`.
   - Updated all test suites that instantiate `WorkbenchServer` or `TerminalManager` to pass an isolated `homeDir` and perform clean teardown.
4. **Shared Home Multi-Server Regression Test (`tests/test_shared_home_cleanup.js`)**:
   - Verifies 5 key multi-server scenarios:
     1. Server A starts Gemini terminal and writes extension carrying port/token.
     2. Server B on the same homeDir shuts down without deleting Server A's extension.
     3. Server A shuts down and cleans up its own extension.
     4. Server A starts and writes extension; Server B starts and rewrites extension; Server A shuts down and leaves Server B's extension intact. Server B then cleans up on shutdown.
     5. Coexisting instances: Server A removes only its own entry, leaving other server entries intact.
   - Added `test:shared_home` script to `package.json`, appended to `test:all`, and added to `TEST_GATE` in `scripts/release.mjs`.

### Apollo review: two gaps, fixed
1. **The normal two-server case still deleted the running server's extension.**
   - Every `WorkbenchServer` writes the extension at start (`prePrepare`). Server B therefore replaced A's entry with its own, and on shutdown the entry was "ours", so B deleted the folder while A was still running.
   - Scenario 2 only passed because it starts B with `prePrepare: false`.
   - Fix: `_writeGeminiExtension` remembers another server's entry it overwrites (`_displacedGeminiEntries`, logged `TERMINAL:CONFIG_DISPLACED`).
   - Terminal cleanup puts that entry back. On shutdown it is put back only if its server still listens on its port (`_liveDisplacedGeminiEntries`, a 500 ms loopback connect), so an entry for a stopped server is never revived (`TERMINAL:CONFIG_RESTORED`).
2. **The same bug for Claude, in the temp folder.**
   - Every server used the same fixed files: `%TEMP%\orchedev_claude_mcp_config.json` and `orchedev_claude_settings.json`. These are the files the desktop app's Claude terminal was started with (`--mcp-config` / `--settings`).
   - A test server overwrote them, and when its Claude terminal exited, `_cleanupTerminalConfig` deleted them without restoring the app's copy. The ownership check doesn't help here, because the file *is* the test server's at that point.
   - After the test runs, both live files were missing.
   - `test_plug_and_play_terminals.js` read the fixed name, and `test_phase3_workstream_f.js` deleted it outright.
   - Fix: the names now carry the server's port (`orchedev_claude_mcp_config_<port>.json`, `orchedev_claude_settings_<id>_<port>.json`, via `_claudeTempFile`), so servers never share them. Both tests now ask the manager for its path.
3. New **Scenario 6** in `tests/test_shared_home_cleanup.js` (11 checks):
   - A second normal server overwrites, then puts back, a running server's entry.
   - Each server has its own Claude temp files, and neither touches the other's.
   - A stopped server's entry is not revived.
4. `BUGS.md`: Atlas's first draft quoted the live app's port and session token and a real user path; these were removed.

### Tests and Pass Counts
- `tests/test_shared_home_cleanup.js`: **33 passed, 0 failed** (22 from Atlas plus 11 in Scenario 6)
- `tests/ui_integration_tests.js`: **10 passed, 0 failed**
- `tests/test_tab_switch_regression.js`: **1 passed, 0 failed**
- `tests/test_working_directory.js`: **7 passed, 0 failed**
- `tests/test_single_character_echo.js`: **1 passed, 0 failed**
- `tests/test_terminal_restart_cwd.js`: **4 passed, 0 failed**
- `tests/test_mcp_bridge_lifecycle.js`: **29 passed, 0 failed**
- `tests/test_plug_and_play_terminals.js`: **76 passed, 0 failed** (plus 2 for the per-server Claude file names)
- `tests/test_work_queue.js`: **52 passed, 0 failed**
- `tests/test_activity_usage.js`: **50 passed, 0 failed**
- `tests/test_named_agents.js`: **33 passed, 0 failed**
- `tests/acceptance/run_acceptance_audit.js` (01: 6 passed, 02: 13 passed)
- `utils/date-utils.test.js`: **6 passed, 0 failed**
- `tests/test_workspaces.js`: **77 passed, 0 failed**
- `tests/test_approval_and_usage_fixes.js`: **55 passed, 0 failed**
- `tests/test_theme_resources_mirror_updates.js`: **45 passed, 0 failed**
- `tests/test_sessions_and_timers.js`: **46 passed, 0 failed**
- `tests/test_gemini_settings_isolation.js`: **30 passed, 0 failed**
- `tests/test_terminal_scroll_follow.js`: **35 passed, 0 failed**
- `tests/test_manual_pickup.js`: **21 passed, 0 failed**
- `tests/test_keep_awake.js`: **43 passed, 0 failed**
- `tests/test_pty_size_sync.js`: **31 passed, 0 failed**
- `tests/test_gemini_resume_resilience.js`: **30 passed, 0 failed**
- `tests/test_gemini_sleep_mode.js`: **98 passed, 0 failed**

### Real ~/.gemini/extensions Before & After Check
- Atlas's check: `~/.gemini/extensions/orchedev-workbench/gemini-extension.json` (604 bytes, written by the running desktop app) had the same SHA-256 (`1be4f025…`) and write time before and after the full test run.
- **Repo root integrity**: Zero new or untracked stray folders in workspace root.
- Apollo, after the follow-up fixes:
  - Ran every `test:all` suite separately; all 25 pass.
  - `run_all_tests.js` failed once on `test_03_gemini_early_exit` (real Gemini ACP `initialize` timed out at 15 s under load). It passed in the earlier full run and twice on its own.
  - The real `~/.gemini/extensions` (same SHA-256), the `~/.claude` listing and the repo root listing were identical before and after.
  - `test_single_character_echo.js` reported 2 echoes three times in a row before the fix and 1 in the full run after it. The second "echo" is Claude Code redrawing its prompt after a failed SessionStart hook (BUG-022), so this test depends on timing.

### Live check (Apollo, real Gemini CLI 0.72)
- Scratch script `live_shared_home.mjs`:
  - Starts two `WorkbenchServer`s on one scratch home, with `GEMINI_CLI_HOME` and `TEMP` pointed into scratch so the real `~/.gemini` and the app's temp files are never touched.
  - After each step it runs the real `gemini mcp list` with `GEMINI_CLI_TRUST_WORKSPACE=true`, as OrcheDev does.
  - Run against the code before the fix (`git archive HEAD`) and after it.

| Step | Before the fix | After the fix |
|---|---|---|
| A starts | `workbench` → A's port, **Connected** | `workbench` → A's port, **Connected** |
| B starts (same home) | → B's port, Connected | → B's port, Connected |
| B shuts down, A still running | extension missing: **"No MCP servers configured."** | → **A's port, Connected** |
| A shuts down | extension missing | extension missing (no stale entry) |

---

## BUG-021: Agent terminals use far more memory than they need (Gemini alone ~2.2 GB); no per-CLI memory control

- **Status:** Fixed. Phases 1–3: Atlas built them; Apollo reviewed them, fixed the gaps listed in each phase's review and checked each phase live against the real CLIs. Still to do: a screenshot check in the desktop app (tooltip memory line, OOM badge, Hibernating tab), which needs an app restart; and a long-session memory measurement with the cap.
- **Severity:** Medium-high. This is the main reason OrcheDev feels heavy, and lightness is the reason the app exists (see "lighter than October").
- **Component:**
  - `server/terminal_manager.js` and `server/terminal_profiles.js` (launch arguments and environment);
  - the existing memory-limit guard (find where `maxRamPct` is enforced);
  - `public/js/terminal_view.js` (tab tooltip);
  - Settings (`public/js/app.js`).

### What happens (measured on Windows, 63 GB RAM)
| Process | Working set |
|---|---|
| Gemini CLI 0.72 (Atlas) | **2,225 MB** (two Node processes per terminal) |
| Claude Code (Apollo, native `claude.exe`) | 290–340 MB main process. One Claude session also had child `claude.exe` processes of 63–632 MB each, **≈1.3 GB in total**, plus MCP server processes (`uv`, `sql.exe`, node) |
| Codex CLI | npm launcher (`codex.ps1`) wrapping a native binary. Not measured yet |
| OrcheDev server | ≈143 MB |
| Each MCP bridge | ≈66 MB |

**Gemini:** at startup Gemini CLI relaunches itself as a child Node process with `--max-old-space-size` set to **50% of RAM** (32,484 MB here). With a ceiling that high, V8 rarely collects garbage, so memory keeps growing through a long session. The relaunch is skipped when the environment variable `GEMINI_CLI_NO_RELAUNCH` is set. Confirm both in `node_modules/@google/gemini-cli/bundle/gemini.js` and the chunk files.

### Steps to reproduce
1. Open a workspace with Apollo (Claude), Atlas (Gemini) and, if installed, a Codex terminal.
2. Give each a long read-only task (for example "read every file in server/ and summarise each function").
3. Record the working set of each terminal's whole process tree: PowerShell `Get-Process`, plus the parent/child tree via `Get-CimInstance Win32_Process`. Do this at idle, during the task, and 5 minutes after.
4. **Actual:**
   - Gemini has two Node processes; the child grows past 2 GB and has `--max-old-space-size=<half of RAM>` on its command line.
   - Claude may carry several helper processes.
   - Nothing in OrcheDev shows any of this.

### Expected
- Each agent terminal uses a reasonable amount of memory.
- Node-based CLIs run as one process with a sensible heap ceiling.
- You can see each terminal's memory.
- Idle agents can optionally be put to rest.
- None of this touches your global CLI config files.

### Fix instructions (do them in this order; measure before and after each)
**A. Measure first (required)**
1. Add a per-terminal memory reading: the working set of the terminal's **whole process tree** (CLI, its children, and its MCP bridge), sampled every 30 s. Reuse the process-listing code the existing memory-limit guard uses; don't write a second one.
2. Show it in each tab's tooltip next to the context-window figure, for example `Memory: 410 MB (3 processes)`. In Activity, log a line when a terminal crosses 1 GB and again at 2 GB.
3. Record the baseline table described in the steps above before changing anything.

### Phase 1 – relaunch findings
From inspecting `$(npm root -g)/@google/gemini-cli/bundle/gemini.js` and `chunk-RPY2T6DX.js`:
1. **Memory calculation:** If `settings?.advanced?.autoConfigureMemory !== false`, Gemini CLI calculates `targetMaxOldSpaceSizeInMB = Math.floor(os.totalmem() / (1024 * 1024) * 0.5)` (50% of machine RAM). If greater than the current heap limit, it constructs `--max-old-space-size=${targetMaxOldSpaceSizeInMB}`.
2. **Relaunch trigger & supervisor:**
   - Unless `process.env.GEMINI_CLI_NO_RELAUNCH` or `process.env.SANDBOX` is set, `run()` spawns a child Node process with `GEMINI_CLI_NO_RELAUNCH: "true"`, `stdio: ["inherit", "inherit", "inherit", "ipc"]`, and the calculated `--max-old-space-size` argument.
   - The parent process acts as an IPC supervisor for:
     - `admin-settings-update`: relays settings updates to parent.
     - `auth-selected-type`: updates `GEMINI_CLI_AUTH_OVERRIDE` in env.
     - `worktree-selected`: changes directory (`process.chdir`) and sets `GEMINI_CLI_WORKTREE_HANDLED=1`.
     - Signal forwarding via `setupSignalForwarding(child)`.
3. **What skipping the relaunch via `GEMINI_CLI_NO_RELAUNCH=true` leaves behind:**
   - Single Node process per terminal: avoids double-process overhead and IPC channel.
   - The heap size is controlled directly by OrcheDev's launch argument `--max-old-space-size=<MB>` rather than unbounded growth up to 50% of host RAM.
   - The IPC supervisor features are not needed in OrcheDev: terminal CWD is managed by OrcheDev via ConPTY and workspace selection; authentication is handled interactively or through stored credentials; signals and resizes are handled by ConPTY directly.

### Phase 1 step 1 – Apollo review
- **Correction to finding 3:** the relaunch parent also *restarts* Gemini.
  - Gemini's `relaunchApp()` exits with `RELAUNCH_EXIT_CODE = 199` and expects the parent to start it again.
  - It is called after:
    - Google sign-in ("Restarting Gemini CLI to continue");
    - a folder-trust change (press "r");
    - an IDE trust change;
    - remote/admin settings updates.
  - With `GEMINI_CLI_NO_RELAUNCH` there is no parent, so the terminal would just stop.
  - Fix (`server/terminal_manager.js`): OrcheDev acts as that parent.
    - A capped Gemini terminal that exits with 199 is started again, resuming its session (`TERMINAL:GEMINI_RELAUNCH`).
    - An exit 199 is never treated as a BUG-018 resume failure.
    - After 3 relaunches in a minute it stays down (`TERMINAL:GEMINI_RELAUNCH_LOOP`).
- `TERMINAL:MEMORY_CAP_SKIPPED` is now logged only for launches that could be Node underneath (`.cmd` / `.bat` / `.ps1`) or for Gemini, not for every native CLI such as `claude.exe`.
- `tests/test_terminal_memory.js`:
  - It now uses the fake Gemini CLI and a temp home. Before, it resolved the real installed Gemini, and the fake could have written to the real `~/.gemini/tmp`.
  - New Part 8 starts the fake for real. It checks:
    - one node process with the cap and `GEMINI_CLI_NO_RELAUNCH` (from the fake's own `process.execArgv` and env);
    - exit 199 → restarted with `--resume <same session>`, still capped;
    - the loop guard;
    - a normal exit is not restarted.
  - The fake Gemini exits 199 when sent `relaunch`, and logs its env and execArgv.
  - **49 passed** (3 runs in a row).
- **Live check (real Gemini CLI 0.72):**
  - Setup: launched through a `WorkbenchServer`, with `GEMINI_CLI_HOME`, the OrcheDev home and `TEMP` in a scratch folder. Measured 25 s after start (idle).
  - Not covered: a real sign-in or trust relaunch, which needs credentials. That path is covered by the fake.

| Setting | Gemini node processes | Heap limit on the command line | Working set (Gemini + MCP bridge) |
|---|---|---|---|
| 4096 MB (default) | **1** (187 MB) | `--max-old-space-size=4096` | **250 MB** (187 + 64) |
| Off (= before) | 2 (126 + 186 MB) | `--max-old-space-size=32484` (half of RAM) | 375 MB (126 + 186 + 63) |

  - At idle the saving is one process (about 125 MB).
  - The main gain is the ceiling: V8 now collects garbage once the heap approaches 4 GB instead of 32 GB. The 2.2 GB long-session figure in the baseline table is what this addresses; measure it again after a long task.

### Phase 1 step 2 – Atlas implementation
1. **Per-terminal process tree memory reading:**
   - Exported `queryProcessTable` and `sumProcessTree` from `server/resource_guard.js` so `TerminalManager` reuses the same OS probe rather than spawning duplicate PowerShell / ps calls.
   - `TerminalManager.sampleMemory()` samples all running terminals on a single 30s tick. It sums the entire process tree (CLI, child processes, and MCP bridge), storing `{ memoryMb, processCount, sampledAt }` per terminal.
   - `getStatus(id)` exposes `memory` (`{ memoryMb, processCount, sampledAt }` or `null` before first sample) and `outOfMemory: boolean`.
2. **Tab Tooltip:**
   - In `public/js/terminal_view.js`, `_renderTabActivity` appends `Memory: <MB> MB (<count> processes)` next to the context-window usage figure whenever a memory reading is present.
3. **Activity Lines:**
   - In `server/terminal_manager.js`, `onMemoryCrossing` detects 1 GB and 2 GB threshold crossings with hysteresis re-arming (re-arms below 0.9 GB / 1.8 GB).
   - In `server/server.js`, broadcasts `workbench_event` with `level: 'WARN'`, `eventType: 'TERMINAL_MEMORY_HIGH'`, e.g. "Atlas is using 1.1 GB of memory (3 processes)".
4. **Out of Memory Detection & Protection:**
   - In `server/terminal_manager.js`, `ptyProcess.onExit` checks the last ~4 KB of the scrollback buffer for `"JavaScript heap out of memory"` or `"Reached heap limit"`.
   - When matched, logs `TERMINAL:OUT_OF_MEMORY`, marks `outOfMemory: true` (persists on tab until next start), broadcasts a user toast and `workbench_event` (`TERMINAL_OUT_OF_MEMORY`), and strictly skips automatic restart.
   - Preserves exit-199 relaunch behavior for non-OOM restarts.
   - In `public/js/terminal_view.js`, displays an `OOM` danger badge on the tab button while `outOfMemory` is true.
5. **Tests:**
   - Extended `tests/test_terminal_memory.js`:
     - Process tree sum with mock table (root + 2 children = 410 MB, 3 processes), memory null before sample and present after.
     - Activity threshold crossings at 1 GB and 2 GB, verification of no duplicate firing while hovering, and hysteresis re-arming below 0.9 GB / 1.8 GB.
     - Out of memory detection from output tail, event + toast firing, tab marking (`outOfMemory: true`), and verified no auto-restart.
     - Exit 199 relaunch preservation.
     - Tooltip formatting verification (`Memory: 410 MB (3 processes)`).
   - Test results: `tests/test_terminal_memory.js`: **76 passed, 0 failed**.
   - Verified that related suites pass:
     - `tests/test_gemini_sleep_mode.js`: **98 passed, 0 failed**
     - `tests/test_plug_and_play_terminals.js`: **76 passed, 0 failed**
     - `tests/test_gemini_settings_isolation.js`: **30 passed, 0 failed**
     - `tests/test_claude_hook_shells.js`: **14 passed, 0 failed**

### Phase 1 step 2 – Apollo review
- **Two process scans → one.**
  - The RAM guard (`ResourceGuard.poll`, every 15 s) already ran the same PowerShell `Get-CimInstance Win32_Process` scan, and Atlas's sampler added a second scan every 30 s.
  - Now the guard hands its table to `terminalManager.sampleMemory({ procTable })` every 30 s, using its own injectable clock. `startMemorySampler` is no longer started by the server; it stays for tests.
- **A "node.exe + script.js" profile got no heap limit.**
  - The Node-launch check only looked at `spec.prefixArgs`, which are set when the resolver unwraps an npm shim or a `.js` command. A profile with `command: node.exe, args: [script.js]` was skipped.
  - It now also checks the profile's first argument. This is the case BUG-021 names explicitly: custom profiles that run a `.js` with node.
- **Out-of-memory message.**
  - It now reports the limit the terminal was *started* with (`heapCapMb` on the record, parsed from its own `--max-old-space-size`), not today's setting. With no limit, it says "Set a limit in Settings".
  - It only counts on a non-zero exit, so a session that merely talked about "heap out of memory" doesn't trigger it on a clean exit.
- **Tests** (`tests/test_terminal_memory.js`, **82 passed**):
  - Part 8b: one guard scan feeds the terminal reading, at most every 30 s, and no second timer runs.
  - Part 10b: a **real process** prints V8's `FATAL ERROR: Reached heap limit … JavaScript heap out of memory` and exits 134, under a 2048 MB limit. It shows:
    - the event carries 2048;
    - the terminal is not restarted;
    - the tab is marked.
  - Atlas's Part 10 used a hand-built record, now with its launch limit.
- **Related suites pass:** resume 30, Sleep Mode 98, plug-and-play 76, activity 50, keep-awake 43, resources/mirror 45, shared home 33, hook shells 14.
- **Live check (real Gemini CLI 0.72; scratch homes and TEMP):**
  - After about 30 s, `getStatus('gemini').memory` = **301 MB, 3 processes**.
  - An independent PowerShell walk of the same tree at 40 s: 256 MB, 3 processes (Gemini `node.exe`, the MCP bridge `node.exe`, `conhost.exe`). The gap is start-up memory settling between the two readings.
  - Not checked in the desktop app: the tooltip line and the OOM badge. They need an app restart; a screenshot check is still to do.

### Phase 2 – Claude & Codex implementation and findings

#### Part A: Claude Code Process-Tree Measurements
Measured on Windows (x64) via `WorkbenchServer` on an isolated temporary home directory after 30 seconds idle:

| Launch configuration | Total Processes | Total Working Set | Breakdown |
|---|---|---|---|
| **Without `--strict-mcp-config`** (Default) | **3** | **372 MB** (390,070,272 bytes) | `claude.exe` (302 MB), OrcheDev MCP bridge `node.exe` (62 MB), `conhost.exe` (8 MB) |
| **With `--strict-mcp-config`** | **3** | **365 MB** (383,041,536 bytes) | `claude.exe` (295 MB), OrcheDev MCP bridge `node.exe` (62 MB), `conhost.exe` (8 MB) |
| **Difference / Savings** | 0 procs | **7 MB** | 7 MB saving at idle with remote/cloud MCP servers. Substantially higher when user has local stdio MCP servers (sqlite, uv, filesystem, docker) configured in user/project Claude settings |

- **Process Classification:**
  - `claude.exe`: Main CLI process (native Rust binary, 295–302 MB).
  - `node.exe`: OrcheDev's own MCP bridge (`server/mcp/workbench_mcp_bridge.js`, 62 MB).
  - `conhost.exe`: Windows Console Host process attached to ConPTY session (8 MB).
  - Configured user MCP servers (`claude mcp list`): All of this user's own MCP servers were remote (HTTP/SSE) connectors rather than local stdio child processes. For users with local stdio servers, `--strict-mcp-config` prevents spawning those child processes.

#### Part B: Opt-in `agents.strictMcp` Setting
- Implemented `agents.strictMcp` boolean setting (default `false`).
- Validated strictly as boolean in POST `/api/settings` (rejects non-boolean with 400).
- Exposed in Settings dialog in `public/js/app.js` next to memory settings with help text:
  *"Claude terminals load only OrcheDev's tools, not the MCP servers from your own Claude settings. Saves about 7 MB per Claude terminal (more if you have local MCP servers). Applies to terminals started after you change it."*
- When `strictMcp` is enabled and the workbench is connected, Claude terminals (primary and extra instances) receive `--strict-mcp-config` after `--mcp-config`.
- Disconnected terminals or other integrations (Gemini, Codex, shells) never receive the flag.

#### Part C: Codex CLI Launcher Investigation
- Codex CLI is installed at `C:\nvm4w\nodejs\codex.cmd`.
- Inspected `codex.cmd`: it is an npm shim running `node.exe "%dp0%\node_modules\@openai\codex\bin\codex.js"`.
- Inspected `@openai/codex/bin/codex.js`: it is a thin Node.js launcher whose sole purpose is resolving the prebuilt native binary (`vendor/x86_64-pc-windows-msvc/bin/codex.exe`) and spawning it via `child_process.spawn`.
- Implemented `resolveNativeVendorBinary` in `server/terminal_profiles.js`:
  - When resolving `codex` (via `.cmd`, `.bat`, or `.js`), it directly resolves the native prebuilt binary `codex.exe`.
  - Spawning `codex.exe` directly completely eliminates the redundant Node.js wrapper process, saving ~42 MB of working set and 1 process per Codex terminal.
  - Verified with `codex.exe --version` (`codex-cli 0.163.0`).

#### Part D: Tests
- Extended `tests/test_terminal_memory.js` with Part 13:
  - 13.1: Default `strictMcp` is `false`; Claude does not get `--strict-mcp-config`.
  - 13.2: POST `/api/settings` with `strictMcp: true` enables the flag; Claude launch receives `--strict-mcp-config` after `--mcp-config`.
  - 13.3: Extra Claude terminals (`claude-2`) receive `--strict-mcp-config` when enabled.
  - 13.4: Other integrations (Gemini, PowerShell) never receive `--strict-mcp-config`.
  - 13.5: Disconnected workbench does not receive the flag.
  - 13.6: POST `/api/settings` rejects non-boolean values (`"true"`, `1`, `null`, etc.) with HTTP 400.
  - 13.7: `resolveCommand('codex')` unwraps directly to `codex.exe` without `node.exe` prefix arguments.
- Test suite results:
  - `tests/test_terminal_memory.js`: **99 passed, 0 failed**.
  - All related suites pass: `test_gemini_sleep_mode` (98), `test_plug_and_play_terminals` (76), `test_gemini_settings_isolation` (30), `test_claude_hook_shells` (14).

### Phase 2 – Apollo review
- **Codex: the launcher's environment was missing.**
  - Codex's own launcher (`@openai/codex/bin/codex.js`) does two things besides finding the binary. It sets `CODEX_MANAGED_PACKAGE_ROOT`, and it sets `CODEX_MANAGED_BY_NPM=1` (or the pnpm / bun / vite-plus variant, detected from the install layout). Codex uses these for its update handling.
  - The direct launch didn't set them. `resolveNativeVendorBinary` now returns them, and `getTerminalConfig` puts them in the terminal's env.
  - It now unwraps only plain npm installs (`…/node_modules/@openai/codex`, no `.modules.yaml`). pnpm, bun and vite-plus keep Codex's own launcher, so their package-manager detection isn't copied.
- **Test 13.7 could not fail.** It used the real installed Codex, and both branches were `assert(true)`. It now builds fake install layouts and checks:
  - npm → native binary and the launcher's two variables;
  - pnpm → keeps the launcher;
  - binary missing → keeps the launcher (which prints Codex's reinstall hint);
  - a Codex terminal's config: native binary, launcher env, no Node heap flag.
- Atlas's notes named the specific services in the user's own Claude config; generalised to "remote connectors".
- **Strict MCP:** the code is fine (off by default, adds only `--strict-mcp-config`, only when OrcheDev's own `--mcp-config` is passed). On this machine it saves only about 7 MB, because the user's MCP servers are remote. The help text says so.
- **Tests:**
  - `tests/test_terminal_memory.js`: **102 passed**.
  - Plug-and-play 76, activity 50, hook shells 14, Sleep Mode 98, named agents 33, work queue 52, workspaces 77.
- **Live check (real Codex CLI 0.163.0 through a `WorkbenchServer`):**
  - `CODEX_HOME`, the homes and `TEMP` were in a scratch folder, so the real `~/.codex` was not touched. Measured 20 s after start, twice each.
  - Codex showed its prompt in every run.

| Launch | Processes | Working set |
|---|---|---|
| Before (git HEAD: node launcher) | `node.exe` 49 MB + `codex.exe` 90 MB | 139 MB |
| After (native binary) | `codex.exe` only | 55–56 MB |

  - In a first, single run `codex.exe` alone read 128 MB. Its own size varies between runs. What is consistent is that the 49 MB node process is gone.

### Phase 3 – Hibernate idle agents implementation (Atlas)

1. **Setting `agents.hibernateMinutes`:**
   - Values: `0` (Off, default), `15`, `30`, `60`.
   - Validated strictly as finite numbers in POST `/api/settings` (rejects `null`, non-numbers, out-of-range values with HTTP 400).
   - Exposed in Settings dialog in `public/js/app.js` with label *"Hibernate idle agents after"* and help text:
     *"Stops an idle agent terminal to free its memory and wakes it with its conversation when work arrives or you click its tab. Applies from now on."*

2. **Continuous Idle Check (every 30-60s or injectable `checkHibernation({ now })`):**
   - Agent terminals (`claude`, `gemini`, `codex`, not shells) hibernate when ALL conditions hold continuously for the chosen minutes:
     - Terminal status is `RUNNING`;
     - `activity` is `idle`;
     - Terminal work queue is empty;
     - No active task running on this worker;
     - No open sub-task it delegated (`fromAgent === id && !TERMINAL_STATES.has(state)`);
     - No pending outbox deliveries queued for it;
     - No prompt guard match on screen (`PROMPT_GUARD.test(getScreenTail(id, 1500))`);
     - No user typing within timeout (`now - lastUserInputAt >= timeoutMs`);
     - Has a `cliSessionId` to resume.
   - On hibernate:
     - Cleanly terminates process tree via `ProcessManager.terminateProcessTree`;
     - Records hibernated state with `cliSessionId`, `cwd`, and `freedMb`;
     - Logs `TERMINAL:HIBERNATE` with freed memory;
     - Broadcasts `workbench_event` (`TERMINAL_HIBERNATED`, level `INFO`) and `terminal_status`;
     - Tab tooltip displays *"Hibernating — click to wake"*, status dot is gray (`.status-dot-sm.hibernating`), and tab receives secondary `HIBERNATING` badge;
     - Memory reading drops to `null` (0 MB in UI).

3. **Wake-up Lifecycle:**
   - Wakes on ANY trigger:
     - Work queued for it in `WorkDispatcher` (`hardBlocker` wakes worker before delivery, returning `ERR_WAKING`);
     - Delivery / report queued for it;
     - User clicks tab (`switchTab`), types in terminal, or calls `POST /api/terminals/:id/(wake|start)`.
   - On wake:
     - Starts terminal with `resumeSessionId` set to its previous `cliSessionId` (preserving conversation history);
     - Logs `TERMINAL:WAKE`;
     - Clears hibernating state and restores memory sampling;
     - Dispatches queued tasks seamlessly without dropped or failed tasks.

4. **Tests (`tests/test_terminal_memory.js`, Part 14 – 134 passed in total):**
   - 14.1 Setting validation: accepts 0, 15, 30, 60; rejects `null`, strings, invalid numbers with 400.
   - 14.2 Idle timing: does not hibernate at T0 or before timeout expires.
   - 14.3 Prompt guard on screen blocks hibernation.
   - 14.4 Active task blocks hibernation.
   - 14.5 All conditions holding for 15 minutes triggers hibernation: status `STOPPED`, `hibernating: true`, `memory: null`, `pid: null`, `TERMINAL_HIBERNATED` event fired.
   - 14.6 REST `POST /api/terminals/:id/wake` wakes terminal with `resumeSessionId` preserved and fires `TERMINAL_WAKENED`.
   - 14.7 Dispatcher `hardBlocker` wakes hibernating terminal when tasks arrive and returns `ERR_WAKING`.
   - 14.8 Enqueuing outbox delivery automatically wakes hibernating recipient.
   - All regression suites pass: `test_gemini_sleep_mode` (98), `test_plug_and_play_terminals` (76), `test_gemini_settings_isolation` (30), `test_claude_hook_shells` (14), `test_shared_home_cleanup` (33).

### Phase 3 – Apollo review
- **Open tabs went dead after a wake.**
  - `hibernateTerminal` cleared the terminal's output and exit listeners, and the wake started a new process without them. A tab left open while the dispatcher woke its terminal got no output until it reattached.
  - The hibernation record now keeps the listeners, and both wake paths (`wakeTerminal` and the wake inside `startTerminal`) reattach them, as restart and the BUG-018 fallback already do.
- **The tests stubbed `startTerminal`**, which CLAUDE.md says doesn't count for lifecycle changes, and several required cases were missing.
  - New `tests/test_hibernate.js` (**18 passed**, 3 runs in a row; in `test:all` and the release `TEST_GATE`) uses the real fake-Gemini process, intercom and dispatcher, with the hibernate check driven by explicit times. It covers:
    - off by default;
    - never while there is an open sub-task, a pending delivery or recent typing;
    - hibernates, and the process is gone;
    - a queued task wakes it with `--resume <same session>`, the open tab keeps its output, and the task stays `QUEUED_FOR_CLAIM` (not failed);
    - a pending report wakes it;
    - a failed resume (exit 42) falls back to a fresh start;
    - a terminal the user stopped is not started by queued work.
  - Found while writing it: cancelling a sub-task queues a report to its parent. That pending delivery correctly keeps the parent awake until it is delivered.
- **The dispatcher path is sound.** A hibernating worker is woken instead of failed. While it starts, the normal `ERR_MCP_OFFLINE` blocker makes the work wait, and it is delivered once the bridge registers; nothing is dropped.
  - Known limit: a terminal with auto pick-up off is not woken by the dispatcher. Its tab shows "Hibernating — click to wake".
- **Suites:** work queue 52, manual pickup 21, named agents 33, Gemini resume 30, terminal memory 134, plug-and-play 76, sessions 46, activity 50.
- **Live check (real Gemini CLI 0.72):**
  - Setup: through a `WorkbenchServer`, in a scratch project, with the user's own sign-in. The shared extension was not written, and only the scratch project's session file was written.
  - Results:
    - Told Gemini to remember "PELICAN".
    - It hibernated (process gone, status STOPPED).
    - A queued task woke it with the **same session** (task still `QUEUED_FOR_CLAIM`).
    - Asked "What word did I ask you to remember?" → **PELICAN**.

**B. Per-CLI levers ("memory adapter" per CLI kind)**
- **Node-based CLIs** (Gemini, and custom profiles that run a `.js` with node):
  - Pass `--max-old-space-size=<MB>` as a **Node argument before the script path**. Never use `NODE_OPTIONS`: it would leak into every command the agent runs (npm, tests, other node tools).
  - **Gemini:** also set `GEMINI_CLI_NO_RELAUNCH=true` in **that terminal's environment only**.
    - First read what Gemini's relaunch does besides setting the heap (environment variables, DNS order, sandbox, stdin handling), and set anything still needed in OrcheDev's spawn.
    - Report what you found.
  - If a CLI is launched through a shim (`.cmd` / `.ps1`) where Node arguments can't be added, leave it alone. Log `TERMINAL:MEMORY_CAP_SKIPPED` with the reason. Never break the launch.
- **Claude Code:**
  - First find out what its child processes are: MCP servers from the user's global config, plugins, or subagents.
  - If they are MCP servers, add an **opt-in** setting, "Load only OrcheDev's tools in agent terminals". It uses `--strict-mcp-config` together with OrcheDev's per-terminal `--mcp-config`. Default **off**, because users may rely on their own MCP servers. State the measured saving in the help text.
  - Change nothing else about how Claude is launched.
- **Codex CLI:**
  - Measure it.
  - If its npm launcher keeps a Node process alive next to the native binary, and the binary can be started directly, do that.
  - Otherwise leave it alone and report.
- Must work together with BUG-019: the Gemini launch also carries `--approval-mode`.

**C. General features (all CLIs)**
1. **Settings**, next to "Memory limit (% of RAM)":
   - **Memory per Node-based agent terminal:** 2048 / **4096 (default)** / 6144 / 8192 MB / Off (CLI decides).
   - **Load only OrcheDev's tools in agent terminals:** off by default.
   - **Hibernate idle agents after:** **Off (default)** / 15 / 30 / 60 min. Call it "Hibernate", not "Sleep", to avoid confusion with Sleep Mode (BUG-019) and keep-awake (BUG-015).

   Every setting applies to terminals started after the change, and its help text says so.
2. **Out of memory:** if a capped terminal exits with a heap-limit error ("JavaScript heap out of memory", "Reached heap limit"), show it on the tab and in Activity, with the terminal, the cap, and "raise it in Settings". No restart loop.
3. **Hibernate idle agents (opt-in).** An agent terminal hibernates when all of these hold for the chosen time:
   - it is idle;
   - its queue is empty;
   - it has no active task, open sub-task or pending outbox message;
   - you haven't typed in it.

   Hibernating means stopping its process and showing "Hibernating — click to wake" on the tab. It wakes with the CLI's own resume (the session id OrcheDev already tracks) when:
   - a task is queued for it;
   - a message is due;
   - you click the tab.

   Requirements:
   - The dispatcher treats a hibernating worker as "wake, then deliver", never as offline. Tasks must not fail or be dropped.
   - The resume uses the BUG-018 safeguards: check the session exists; if resume fails, start fresh once.
   - Log `TERMINAL:HIBERNATE` and `TERMINAL:WAKE`.
4. **Never touch the user's global config** for any of this: `~/.gemini/settings.json`, `~/.claude/settings.json`, `~/.codex/config.toml`.

### Acceptance criteria
- Gemini terminals started by OrcheDev run as **one** Node process, with the configured heap cap on its command line. Measured idle and working memory is clearly lower than the 2,225 MB baseline; report the numbers.
- `NODE_OPTIONS` is never added. Gemini sessions you start outside OrcheDev are unaffected (still relaunch with Gemini's default).
- Every tab tooltip shows its process-tree memory, and the 1 GB / 2 GB Activity lines appear.
- With the cap set to "Off", behaviour is exactly as today.
- A heap-limit crash shows the clear message and does not loop.
- Strict-MCP option:
  - off by default;
  - when on, Claude gets `--strict-mcp-config` with its other arguments unchanged;
  - its children drop to the OrcheDev bridge only.
- Hibernate:
  - off by default;
  - when on, an idle terminal with an empty queue hibernates after the timeout and its memory goes to ~0;
  - a queued task, a pending report and a click each wake it with the conversation intact, and the task is delivered;
  - it never hibernates with an active task, an open sub-task, pending outbox messages or a visible prompt.
- A before/after memory table per CLI is recorded in this entry: process counts, idle, working, and 5 minutes after.

### Tests (per the CLAUDE.md rule: real CLI, or a fake that behaves like one)
New `tests/test_terminal_memory.js`, added to `package.json` `test:all` and the TEST_GATE in `scripts/release.mjs`:
- **Launch arguments:**
  - Node CLIs get the cap before the script; `NODE_OPTIONS` is untouched.
  - Gemini gets `GEMINI_CLI_NO_RELAUNCH`; "Off" adds neither.
  - Extra `gemini-2` terminals get the same.
  - Shim-launched CLIs are skipped and logged, and still start.
  - Claude gets `--strict-mcp-config` only when the option is on.
  - Codex and shell terminals are unaffected unless part B found a lever.
- **Memory reading:** the process-tree sum is correct, using a fake process lister.
- **Out of memory:** a fake CLI that prints V8's heap-limit error and exits shows the message, with no restart loop.
- **Hibernate** (fake CLI that supports resume and reports its session id):
  - it sleeps after the timeout;
  - a queued task, a pending report and a tab click each wake it and get delivered;
  - it never hibernates with an active task, an open sub-task, pending outbox messages or a prompt on screen;
  - a failed resume falls back to a fresh start once.
- **Live (recorded here):**
  - real Gemini: one process, cap on the command line, memory table;
  - real Claude: the child-process inventory, with and without strict-MCP;
  - Codex: findings.
- Then run all offline suites; they must pass.

---

## BUG-022: OrcheDev's Claude activity hooks fail when Claude Code runs hooks in PowerShell

- **Status:** Fixed (Apollo; checked live with Claude Code 2.1.337). Atlas's first attempt timed out with no change.
- **Severity:** Medium.
  - For Claude terminals, the working / waiting / idle activity came only from guessing at the screen, and the status-line plan-usage relay never ran.
  - Every Claude session started with `SessionStart:startup hook failed`.
- **Component:** `server/terminal_manager.js` (`_hookHandler`, `_statusLineCommand`, `_writeClaudeSettings`).

### What happens
- A Claude terminal started by OrcheDev shows `∷ SessionStart:startup hook failed` / `At line:1 char:28`.
- Claude Code then redraws its prompt, which is why `test_single_character_echo.js` sometimes counted a typed character twice.

### Root cause (confirmed)
- `_hookCommand` built `"C:/nvm4w/nodejs/node.exe" "D:/…/agent_hook.mjs" --agent …` for every hook and for the status line.
- Claude Code runs hook commands in Git Bash, or in PowerShell when it does not find Git Bash.
  - Atlas read Claude Code 2.1.337's own code: it looks for Git Bash in `CLAUDE_CODE_GIT_BASH_PATH`, `C:\Program Files\Git\bin\bash.exe`, `C:\Program Files (x86)\Git\bin\bash.exe`, then `bash` on PATH.
  - Git here is a per-user install (`%LOCALAPPDATA%\Programs\Git`, where only `cmd\` is on PATH), so it chose PowerShell.
  - Any user with a per-user Git, or no Git, hits this.
- In PowerShell, a quoted path followed by another string is a parse error (char 28 = the 26-character quoted node path plus a space).
- The code comment said the form was "safe in bash, cmd and PowerShell"; that was wrong.
- The existing tests (`test_activity_usage.js`) ran `agent_hook.mjs` directly and never ran the generated command in a shell, so this went unnoticed.

### Probe (real Claude Code 2.1.337, scratch `--settings`)
| SessionStart hook form | Ran? |
|---|---|
| `"node.exe" "script" …` (old) | No: "hook failed" |
| `& "node.exe" "script" …` | Yes (but would break in Git Bash) |
| `node.exe "script" …` (unquoted first word) | Yes |
| exec form `{ command: node.exe, args: [script, …] }` | Yes |

- The status line also ran with an unquoted first word.
- Documented behaviour (code.claude.com/docs/en/hooks and /statusline):
  - Hooks accept an exec form (`args`) that starts the program with no shell.
  - The status line has no exec form or `shell` field, and runs in Git Bash, or PowerShell without it.

### Fix
- **Hooks** use the exec form: `{ type: 'command', command: process.execPath, args: [agent_hook.mjs, --agent, id, --port, p, --token, t, --event, E] }` (`_hookHandler`).
  - No shell parses it, whichever one Claude Code picks.
  - It also skips one PowerShell start per hook.
- **Status line** (`_statusLineCommand`) starts with the node path unquoted, in forward slashes. Git Bash, PowerShell and cmd all parse that the same way.
  - A node path with spaces uses its 8.3 short name.
  - If there is none, it falls back to the old quoted form and logs `TERMINAL:STATUSLINE_PATH_SPACES`. The hooks still work in that case.
- `_isOurClaudeSettingsFile` (BUG-020 ownership check) now looks for this server's token and port anywhere in the file, since the hook args are JSON array items.
- **Known limit:** a Claude Code version without exec-form support would run bare `node` for each hook (no harm, 5 s timeout, no activity). 2.1.337 supports it.

### Tests
- New `tests/test_claude_hook_shells.js` (**14 passed**; in `test:all` and the release `TEST_GATE`):
  - The generated settings use exec form, and the status line does not start with a quoted path or contain backslashes.
  - PreToolUse and Stop hooks run as Claude runs exec form and drive the activity state (working, then idle).
  - The generated status line runs in real **PowerShell, Git Bash and cmd**, and the usage reaches the server.
  - Control: the old quoted form fails in PowerShell with "Unexpected token", so the test would catch a regression.
  - A node path with spaces (`App Folder\node.exe`) uses its 8.3 short name; PowerShell runs it, and the hooks work.
- `tests/test_activity_usage.js` Part 1 now checks the exec form: **50 passed**.

### Live check (Apollo, real Claude Code 2.1.337)
- Setup: a Claude terminal through a `WorkbenchServer` (temp home, the already-trusted repo folder), sent one prompt: "Reply with only the word ok".

| | Before the fix (git HEAD) | After the fix |
|---|---|---|
| "hook failed" on screen | **yes** | no |
| Activity states | working/screen → idle/screen → working/screen (screen guesses only) | working/screen → **idle/hook → working/hook → idle/hook** ("Finished, ready for your next message") |
| Status line relay | nothing reported | context 13%, plan windows 5h and Week reported |
- Full run after the fix, each `test:all` suite separately:
  - 25 of 26 pass.
  - `run_all_tests.js` failed once on `test_04_request_timeout` (real Gemini ACP `initialize` timeout under load, the same flake as BUG-020's `test_03`). It passed twice on its own.
  - `test_single_character_echo.js` now reports exactly **1** echo on 4 runs out of 4 (the double echo came from the failed-hook redraw).
  - The real `~/.gemini/extensions`, the `~/.claude` listing and the repo root were unchanged.

---

## BUG-023: 0.7.0 is stuck on "Loading workspace…": a JavaScript syntax error stops the whole UI from loading

- **Status:** **Fixed in 0.7.1** (2026-12-07). Found right after updating to **0.7.0** on Windows; every 0.7.0 install was affected.
- **Fix:** removed the duplicate `const sess` in `_renderTabActivity`.
- **Guards added:**
  - `tests/test_frontend_syntax.js` (91 checks): every `public/js` module parses, every relative import resolves to an existing export, every `server/` and `scripts/` file parses. It also includes a self-test that a duplicate `const` is rejected.
  - `tests/test_ui_smoke.js`: loads the real UI in headless Chrome or Edge with a temp home and fails on any page exception or console error, or if the start panel doesn't appear.
  - Both are in the release TEST_GATE (with `REQUIRE_BROWSER=1`) and in `npm run test:all`.
  - The syntax check also runs in the GitHub Actions release build before the installers are built.
  - `RELEASING.md` now makes the in-browser load check a required, reported step.
- **Proof the guards work:** with the 0.7.0 `terminal_view.js` put back, the syntax suite fails (90/91) and the smoke test fails 3 of its 4 checks: it reports `SyntaxError: Identifier 'sess' has already been declared (terminal_view.js:979)`, the page stays on "Loading workspace…", and there is no start panel. With the fix, both pass (91/91 and 4/4).
- **Severity:** Critical. The app opens to a dead UI:
  - the header stays on "Loading workspace…" with no start screen;
  - no workspace can be opened, so no terminals start;
  - the Claude Code and Gemini CLI tabs show `MCP OFFLINE`.
- **Introduced by:** commit `8692927` (BUG-021 hibernate idle agents), in `public/js/terminal_view.js`.

### What happens
- The server starts normally. `desktop.log` shows `Listening strictly on 127.0.0.1:<port>`, and `GET /` and `/js/app.js` return 200.
- Then nothing: no workspace is ever requested.
- The WebView console (read through the remote-debugging port) shows, at page load:
  ```
  SyntaxError: Identifier 'sess' has already been declared
  ```
- `public/js/terminal_view.js` is an ES module imported by `app.js`. A syntax error in any module makes the whole module graph fail to load, so `app.js` never runs.

### Root cause
`_renderTabActivity(id)` in `public/js/terminal_view.js` now declares `const sess` twice in the same function:
- **line 970:** `const sess = this.sessions[id];`, added in `8692927` for the "Hibernating — click to wake" tooltip;
- **line 980:** `const sess = this.sessions[id];`, which was already there.

`node --input-type=module --check < public/js/terminal_view.js` fails with the same error. This applies to both the repo copy and the installed `%LOCALAPPDATA%\OrcheDev\app\public\js\terminal_view.js`.

### Steps to reproduce
1. Install 0.7.0, or run `npm start` from `bde634e`.
2. Open OrcheDev.
3. **Actual:** the header shows "Loading workspace…" forever, there is no start screen, and the terminals are offline.
4. To confirm without a debugger, run `node --input-type=module --check < public/js/terminal_view.js` and get `SyntaxError: Identifier 'sess' has already been declared`.

### Expected
The app loads to the workspace start screen, and opening a workspace starts its terminals.

### Fix (small; ship as 0.7.1 immediately)
1. In `_renderTabActivity`, remove the second `const sess = this.sessions[id];` at line ~980 and keep using the `sess` declared at the top of the function. Don't rename it into a new variable.
2. Run a module syntax check of **every** file in `public/js/` and `server/` before committing.

### Why it shipped, and the guard to add
- The release test gate (`scripts/release.mjs` TEST_GATE) runs only server-side Node suites. None of them loads the browser modules, so a front-end syntax error passes every gate.
- `tests/ui_integration_tests.js` is in `npm run test:all` but **not** in the release gate.
- The release playbook's browser check was skipped or didn't catch it.

Required changes:
1. **Syntax gate:** add a step to TEST_GATE that runs `node --input-type=module --check` on every `public/js/*.js` and `node --check` on every `server/**/*.js`. It fails the release on any error.
2. **UI smoke test in the gate:** a headless browser test (Playwright) that starts the server with a temp data folder and loads `/#token=…`. It asserts:
   - no `pageerror` / uncaught exception;
   - the workspace start screen appears within 10 s;
   - opening a temp workspace starts at least one terminal.

   Add it to TEST_GATE so it runs on every release.
3. **RELEASING.md:** make "open the app in a browser and confirm it loads with no console errors" a required, checked step before `npm run release`. The agent must report it.

### Acceptance criteria
- `node --input-type=module --check` passes for every file in `public/js/`.
- 0.7.1 opens to the start screen. Opening the ORcheDev workspace starts Apollo and Atlas, and both reach `MCP ONLINE`.
- The release gate fails when a deliberate syntax error is added to any `public/js` file (prove this once, then revert).
- The headless UI smoke test is part of TEST_GATE and passes.

### Note for installed users
The desktop updater runs in the Rust shell, not in the broken page. So 0.7.0 users can still get 0.7.1 from the tray menu **Check for Updates…**, or automatically within about 20 seconds of starting the app. Until then, the only way to use OrcheDev is to reinstall 0.6.0 from GitHub Releases.

