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
- **Wrong `potentialImpact` text:** read-only tasks still say "Modifies workspace files in …".

---

## BUG-002: A queued task waits up to 10 minutes after an interrupted Claude turn

- **Status:** Fixed in code (2026-12-04). Not released yet; ships in the next release after 0.4.0.
- **Severity:** High. New work for Claude stalls for up to 10 minutes while Claude sits idle.
- **Found:** 2026-12-04, in the 0.4.0 desktop app
- **Component:** `server/agent_activity.js` (`hookBlocker`, `compute`)

### What happens
A task is approved for Apollo (Claude) and stays in **Queued**. The Claude terminal is idle at an empty prompt, but the tab glows "working". The queue status shows the blocker "agent is working".

### Evidence
- Claude transcript `083aa624-…jsonl`: a prompt was typed straight into the terminal at 07:57:28 UTC. The request was sent, but no reply or tool call was ever recorded.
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
- `desktop.log`: `CORR_1796371553153_d2b3aa33` (Apollo → Atlas) goes `RUNNING -> COMPLETED`. No `DISPATCH:TYPED … claude` line follows.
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
You give Apollo (Claude) a task. It hands the analysis to Atlas (Gemini) and stops to wait. Atlas takes 10 minutes. Apollo's own task then hits **TIMED_OUT**, "ERR_EXECUTION_TIMEOUT … after 900000ms", even though Apollo spent most of that time idle and waiting.

### Evidence (`desktop.log`, 2026-12-04)
| Time | Event |
|---|---|
| ~13:35 | `CORR_1796371148134_0PQUY` (user → Apollo) `CLAIMED -> RUNNING` |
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
4. Edit targets were read from a `Target:` line that the current Gemini CLI no longer prints. It shows `Edit <path>: …` or `WriteFile Writing to <path>` instead.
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
- `claudeProjectDirName()` uses Claude Code's rule (`/[^a-zA-Z0-9]/g` → `-`). `resolveClaudeProjectDir()` finds the folder under the new name, then under the old one, then by a normalised scan of `~/.claude/projects`. The session registry, mirror and restore all use it.
- Every terminal with the Claude or Gemini integration is mirrored, including ones added later. Mirroring is debounced to once every 10 s per terminal (Gemini transcripts reach 12 MB and used to be copied on every quiet moment). It also runs when a task completes.

### Tests
`tests/test_theme_resources_mirror_updates.js` (Item 3): the folder name for `D:\Ashish_P\AI-Tools\custom-OCT`, the resolver match, the new-style fallback and the legacy-folder fallback.

## BUG-009: The desktop log has no timestamps and only rotates at launch
- **Status:** Fixed in code (2026-12-04). Not released yet. The Rust part was not compiled on the dev machine (no MSVC linker); CI builds it.
- **Component:** `src-tauri/src/server.rs`

### What happens
`desktop.log` lines (`[server] …`, `[server:err] …`) have no date or time, so you cannot tell when anything happened. The log is rotated only when the app starts, so a long-running app grows it without limit.

### Root cause
`write_log()` wrote `{prefix}{line}` with no time. The size check ran only in `open_log()` at startup.

### Fix
Every line starts with the local time and its UTC offset, e.g. `[2026-12-04T15:02:03.123+05:30]`, using `chrono` (already in `Cargo.lock`). `write_log()` counts the bytes written and, above 5 MB, rotates `desktop.log` → `.1` → `.2` while the app runs, inside the same lock.

### Tests
Rust unit tests in `src-tauri/src/server.rs`: the timestamp format and log rotation. These are not run on this machine.

## Regression runs for BUG-008, BUG-009 and the theme / memory-limit / update features (2026-12-04, Windows)
| Suite | Result |
|---|---|
| `tests/test_theme_resources_mirror_updates.js` (new) | 45 passed, 0 failed |
| `tests/test_approval_and_usage_fixes.js` | 43 passed, 0 failed |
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
