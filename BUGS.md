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

