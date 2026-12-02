# Plug-and-Play Terminals & Bug-Fix Pass — Implementation Report

**Workspace:** `D:\Ashish_P\AI-Tools\custom-OCT`
**Date:** December 1, 2026
**Status:** Implemented and verified (all deterministic suites passing, live UI check done)

## 1. Bug fixes

| # | Problem | Fix |
|---|---------|-----|
| 1 | Activity Feed empty in real browsers: `entry.dataset = …` throws (getter-only) on every event | Removed the assignment in `activity_view.js`; Workstream D mock element now has `dataset: {}` like a real DOM node |
| 2 | Gemini MCP badge OFFLINE: Gemini CLI 0.68+/0.71 no longer loads workspace MCP servers with `--skip-trust` alone | Gemini terminals are spawned with session-scoped `GEMINI_CLI_TRUST_WORKSPACE=true` (still no global trust file written) |
| 3 | Workstream D suite crashed: `dialog_service.js` touched `document` at import time | DialogService initializes its DOM lazily on first use; a newly opened dialog dismisses any superseded one |
| 4 | Legacy `claude_gemini_workflow` guard ran after the headless Gemini client was started | Guard now runs first; failed core init is retryable |
| 5 | `/api/tasks` with `requiresApproval:false`/`headless:true` spawned hidden background model clients | Disabled by default (HTTP 403 `ERR_HEADLESS_DISABLED`); only the legacy live-model acceptance suites opt in via `allowHeadless: true` |
| 6 | Restarting/terminating a terminal left its MCP peer "healthy" for ~15 s, so the replacement bridge hit `ERR_SESSION_CONFLICT` | Workbench releases (disconnects) the peer when it kills the terminal |
| 7 | Unknown terminal id over WebSocket could throw inside the connection handler (process crash risk) | Start errors are caught, reported to the client and the socket is closed with 4004 |
| 8 | Terminate button immediately respawned the terminal (UI reconnected after terminate) | UI no longer reconnects after Terminate; Start brings it back |
| 9 | Meta bar "MCP:" value not refreshed on tab switch (showed ONLINE for an offline Gemini) | Re-rendered on every tab switch |
| 10 | Tab-switch and echo tests lacked the `Origin` header required since Workstream F; `test:all` pointed to a missing file | Tests and script fixed |
| 11 | Hard-coded `claude.exe` / Gemini bundle paths under one user profile | Commands resolved from PATH at runtime (npm `.cmd` shims unwrapped to their JS entry); override with `WORKBENCH_CLAUDE_BIN`, `WORKBENCH_GEMINI_BIN`, `WORKBENCH_CODEX_BIN` |

## 2. Plug-and-play terminals

### Profiles (`server/terminal_profiles.js`)
Built-in presets: **Claude Code, Gemini CLI, OpenAI Codex CLI, PowerShell, Command Prompt**.
Custom profiles (name, command, arguments, integration) are validated and persisted to
`.workbench_profiles.json` (gitignored, atomic writes, corrupt-file backup).

Integration types:

| Integration | Wiring | Can delegate / receive tasks |
|-------------|--------|------------------------------|
| `claude` | per-instance `--mcp-config .workbench/claude_mcp_config_<id>.json` | yes |
| `gemini` | per-instance server entry `workbench-<id>` in `.gemini/settings.json` + `--allowed-mcp-server-names` | yes |
| `codex` | `-c mcp_servers.workbench.command=…` / `-c mcp_servers.workbench.args=[…]` (no files) | yes |
| `env` | `WORKBENCH_AGENT_ID/PORT/TOKEN/PROJECT_CWD/MCP_BRIDGE` env vars for self-configuring tools | yes |
| `none` | nothing — workbench credentials are stripped from the environment | no |

### Instances (`server/terminal_manager.js`)
- Primary `claude` and `gemini` always exist (backward compatible IDs, roles and config files).
- Extra instances get IDs like `claude-2`, `gemini-2`, `codex-1`, `powershell-1`; IDs are never reused within a session; max 16 terminals.
- Gemini config cleanup only prunes the closing instance's own entry and keeps shared files while other Gemini terminals still run.

### REST API
- `GET /api/terminal-profiles`, `POST /api/terminal-profiles`, `DELETE /api/terminal-profiles/:id`
- `POST /api/terminals {profileId, label}` → opens an instance (spawned when its tab connects)
- `DELETE /api/terminals/:id` → terminate + remove (primary terminals cannot be removed)
- `GET /api/terminals` now returns every terminal with `label`, `integration`, `role`, `isAgent`, `removable`
- `POST /api/tasks` honours `targetAgent` (must be an open agent terminal; `claude_gemini_workflow` aliases to `gemini`)
- `/api/intercom/peers` adds terminal labels

### MCP bridge roles
`--role delegator|worker|both`. Primary Claude = delegator, primary Gemini = worker (unchanged); every
additional agent terminal = both. New generic tool **`delegate_task {toAgent, instructions, …}`**
(`delegate_to_gemini` kept for compatibility). Self-delegation is rejected at the bridge and coordinator.

### UI
- **+ New** button → choose a profile (unavailable commands are greyed out) and optional tab label, or add a custom profile.
- Dynamic tabs with status dot, MCP badge and close (×) button; scrollable tab strip; tabs restored on page reload.
- Task Composer "Target Agent" lists every open agent terminal; approval modal, toasts and task detail text use the real target name.

## 3. Verification
- New suite `tests/test_plug_and_play_terminals.js` (`npm run test:pnp`): **67/67** — profiles, shim resolution,
  per-instance configs, live PowerShell I/O, env isolation, limits, task routing, headless gate, and a full
  `claude → claude-2` delegation through real MCP bridges.
- Existing deterministic suites all passing (A/B 39, C 43, D 54, E 56, F 37, CWD 33, G 57, H 63, Phase 2 53,
  Phase 2.1 21, MCP 29, Phase 1.1 25, UI integration 10, acceptance 1–2, tab switch, echo, working dir, restart cwd, utils).
- Live UI check in Chrome: both primary MCP badges ONLINE, Activity Feed populating, opened Claude #2 and PowerShell,
  closed a tab, reloaded, dispatched a composer task to `claude-2` and verified the approval modal.
- Codex: launched in the UI; its MCP override parses correctly (`codex mcp list` shows `workbench … --agent codex-1`).
  Codex shows its own one-time "Trust this folder?" prompt, which is left for the user to answer.

Not run (they send real prompts to the models): test_01–08, acceptance 03/04, test_gemini_cli_mcp_claim,
test_claude_cli_mcp_discovery, SpineIT/debug scripts.

## 4. Known limitations / notes
- Anything holding the session token (including agent terminals) can call the REST API; custom profiles can
  launch any local program. This is the same trust boundary as before (loopback + per-launch token).
- Several older suites still read/delete the real `.workbench_tasks.json` (the new suite backs it up and restores it).

## 5. UI redesign (Apple design foundations)

The whole interface was redone following Apple's WWDC design guidance (fluid interfaces, materials, UI typography):

- **Appearance:** follows the system light/dark setting; terminals stay in a dark "well" in both. Respects
  `prefers-reduced-motion`, `prefers-reduced-transparency`, `prefers-contrast: more` and forced colors.
- **Typography:** system UI font (Segoe UI Variable on Windows) with size-specific tracking (tight display titles,
  neutral body, slightly open small caps labels), tabular numbers for timers/counts.
- **Materials & depth:** translucent toolbar, activity sheet, dialogs, toasts and the compact inspector use
  `backdrop-filter` with weight matched to size; content panes are solid cards.
- **Layout:** toolbar (sidebar toggle · workspace chip · agent status pills · connection · inspector toggle · power);
  sidebar (New Task composer + segmented task filters); terminal card (tabs, + New, icon toolbar, quiet meta line);
  inspector (route title, key/value summary, callouts, sections, vertical timeline). Below 1180 px the inspector
  floats over the terminal as a non-blocking panel.
- **Motion (`public/js/ui_motion.js`):** instant press feedback; critically damped, interruptible springs (start from
  the live value and velocity) for collapsing panes; 1:1 pane resizing with pointer capture, rubber-banding past the
  limits and velocity hand-off on release (double-click resets, arrow keys resize); dialogs materialize (scale + blur)
  and exit along the mirrored path; the activity feed is a sheet that slides up from its bar; toasts pause on hover.
- **Shortcuts:** Ctrl+B toggles the sidebar, Ctrl+I the inspector; pane sizes/visibility are remembered.

## 6. Durable work queue, auto pickup and reports back to the parent

**Storage.** `data/orchedev.db` (SQLite through Node's built-in `node:sqlite`; local file, gitignored). Created on the
first start, reopened on every later start. Tables: `tasks` (full task JSON + FIFO columns), `task_events` (lifecycle
log), `deliveries` (outbox of messages to type into terminals), `terminals` (extra terminals), `settings`. A damaged
file is moved aside as `orchedev.db.corrupt_<ts>` and a fresh one is created. The legacy `.workbench_tasks.json` is
still written and is imported once into an empty database. Servers started without `dbPath` (tests) use an
in-memory store so they never touch the real queue.

**Queue rules (server `queueMode`).** Tasks one agent sends another are queued immediately (setting
`agentApproval = auto`, changeable in ⚙ Settings; tasks typed in the New Task box still show the approval sheet).
Each worker has a FIFO queue; only its oldest task can be claimed (`ERR_NOT_NEXT_IN_QUEUE`) and only when it is not
already running one (`ERR_WORKER_BUSY`). Queued tasks never expire. Time spent waiting for advice doesn't count
toward the execution timeout.

**Auto pickup (`server/work_dispatcher.js`).** Every 1.5 s, for each agent terminal with Auto-run on: if it has no
running task, its MCP bridge is online, it has been quiet for 3.5 s, the user hasn't typed for 8 s, and no
permission/confirmation prompt is on screen, OrcheDev types an `[OrcheDev] New task …` message naming the head of its
queue (bracketed paste, then Enter). It retries after 2 minutes (max 3) if the task isn't claimed.

**Advice.** Worker tool `ask_parent` (waits up to ~8 min, then `wait_for_advice`). The question is typed into the
parent terminal, which replies with `answer_worker`; the user can also answer in the inspector. If the parent is
blocked inside `delegate_task(wait=true)` on that task, only the inspector is used.

**Reports.** On COMPLETED / FAILED / TIMED_OUT / CANCELLED, a report (state, duration, task, summary, files, tests or
the failure reason) is written to the outbox and typed into the parent when it is idle. Parents waiting inline
(`wait=true`, `delegate_to_gemini`) get the result in the tool call instead.

**Resume.** After a restart: queued tasks keep their order; in-flight tasks are re-queued at their original position
(`resumeCount`); extra terminals, their Auto-run setting and undelivered messages come back.

**UI.** Queue count badge on terminal tabs; "Queue … / Auto-run" switch in the terminal meta bar; task cards show
"Queued #n" and "Needs advice"; the inspector shows the worker's questions with an answer box, wake-up/report
delivery notes and resume count; ⚙ Settings sets the agent-approval policy.

**Tools.** `delegate_task` now queues and returns immediately (`wait: true` to block); new `answer_worker`,
`ask_parent`, `wait_for_advice`. CLIs get a 15-minute MCP tool timeout (Claude `MCP_TOOL_TIMEOUT`, Gemini server
`timeout`, Codex `tool_timeout_sec`).

**Verification.** New suite `tests/test_work_queue.js` (`npm run test:queue`): 45/45 using echo-agent terminals in
real ConPTYs. Full regression: all suites passing. Live with the real CLIs: Claude queued two tasks for Gemini without
approval → Gemini was woken automatically, asked Claude a question via `ask_parent`, Claude answered with
`answer_worker`, Gemini finished, the report was typed into Claude, Gemini then picked up the second task on its own;
a queued task survived a full server restart and was picked up and reported to the new Claude session.
