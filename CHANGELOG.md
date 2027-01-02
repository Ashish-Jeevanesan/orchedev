# Changelog

All notable changes to OrcheDev are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **OpenCode and Google Antigravity terminals.** The New Terminal menu now includes built-in **OpenCode CLI** and **Google Antigravity (`agy`)** profiles, with `WORKBENCH_OPENCODE_BIN` / `WORKBENCH_ANTIGRAVITY_BIN` overrides. Antigravity starts as a generic agent terminal; OpenCode gets the full workbench MCP bridge.

### Fixed
- **OpenCode terminals now receive the OrcheDev MCP tools (BUG-055).** OpenCode v2 keeps MCP configuration in a shared background service, which ignored the per-terminal `OPENCODE_CONFIG` and agent environment, so an OpenCode terminal could not discover peers or delegate work. Each OpenCode terminal now runs its own `opencode --standalone` private server that loads an OrcheDev-owned per-instance config registering the workbench bridge. The generated entry uses the OpenCode v2 schema: native tool exposure (`codemode: false`), the legacy MCP handshake, and an object-form timeout. The session token stays in the process environment rather than the config file, two OpenCode terminals get distinct agent identities and config files, and the config is removed on shutdown or when an exited terminal is closed.

## [0.10.0] - 2026-12-20

### Added
- **Global skills.** Import a skill, review its files and approve the exact version for Claude Code, Gemini CLI and Codex. Enable, update, roll back or remove skills across workspaces; personal and hand-edited copies are preserved.
- **Direct prompts in Activity.** Messages and slash commands you type directly into an agent terminal are recorded locally. You can track a prompt as a task and set how long prompt text is kept.

### Changed
- **Workspaces start empty.** Choose which terminals to open in each new workspace. Switching folders asks before restarting running terminals, and New Task requires a selected agent.

### Fixed
- **Tasks stay visible after reconnects.** Work received while the events connection is down is loaded when it reconnects, without an older workspace snapshot replacing newer task updates.
- **Updated vulnerable dependencies.** Windows process launching and WebSocket dependencies now include fixes for reported security advisories.

## [0.9.1] - 2026-12-10

### Fixed
- **0.9.0 is now available.** Version 0.9.0 was never published, because a new macOS check in the release build failed. That check is fixed, and this release includes everything listed under 0.9.0 below: the welcome and guided tour, a fresh Gemini session per task with handoffs, the Sleep Mode, timeout and Gemini fixes, and the macOS start-up fix.

## [0.9.0] - 2026-12-10

### Added
- **A welcome for new installs.** Four short steps introduce agents and terminals, tasks and delegation, approvals and Sleep Mode, and privacy. The privacy step replaces the old one-time notice: it still lists everything OrcheDev sends and changes on your computer, and (in the desktop app) lets you turn automatic update checks off. Skip takes you straight to the privacy step, so it's never missed.
- **A guided tour.** After the welcome, highlights walk you through the workspace bar, terminal tabs, task list, inspector, Sleep Mode, Settings and the theme button. Use Next/Back or the arrow keys; Esc ends it. Parts of the window you've hidden are skipped, and your panel layout is left as it was.
- **"What's new" after an update.** The first launch after an update shows the release notes for every version since the one you last used. Normal launches show nothing.
- **Settings → "Welcome tour & release notes"** lets anyone, including existing users, start the guided demo on its own, replay the welcome steps followed by the demo, or read the latest release notes. The demo only shows you around and changes nothing.
- **Long Gemini tasks hand off to a fresh session.** Each agent tab shows how full its context is (`ctx 45%`). When it gets large, OrcheDev asks the agent to write a short handoff, restarts it in a fresh session at the next quiet moment, and the task carries on there. If the agent never writes one, OrcheDev writes it from the task and the files changed. The task inspector shows the sessions and handoffs, with a View button.
- **A fresh session for each task.** Settings → Agents sets, per CLI, whether a worker starts each task in a fresh session, every N tasks, or keeps going, plus the handoff threshold. Old Gemini chat history from finished sessions is cleaned up after the number of days you choose (7 by default).

### Changed
- **Code signing policy reflects current unsigned status.** Windows releases are documented as unsigned after the initial SignPath Foundation application was declined due to early project visibility. OrcheDev plans to reapply once qualifying community adoption is established. Auto-updates continue to be verified via OrcheDev's cryptographic signing key.

### Fixed
- **Sleep Mode switches Gemini to YOLO within a few minutes**, instead of waiting for the current task to finish (once, an hour). Until then, Gemini's prompts are answered the way Sleep Mode would. A command shown cut off with `…` is never approved automatically.
- **A timed-out task stops cleanly.** The worker is told to stop and report what it changed, a late report still reaches you, and the task isn't worked on twice. Time spent waiting for you, for an answer or for a restart no longer counts toward the limit.
- **Gemini no longer stops in the middle of a task** because OrcheDev's chat backup locked its session file. If a Gemini turn ends without reporting, OrcheDev notices and nudges it.
- **Gemini relaunching itself or restarting for Sleep Mode no longer fails the task** it was working on; it continues in the same session, including a session you switched to with `/resume`.
- **macOS: fixes for "the workbench server did not report ready in time".** The app now carries the permissions its bundled Node needs, and if the server stops while starting, the message says why and points to `desktop.log`.
- **Sharp text in the Activity drawer**, on displays scaled to 125% or 150%.
- **A leftover Gemini extension entry** from an earlier run is no longer mistaken for another running OrcheDev.

## [0.8.0] - 2026-12-08

### Added
- **Privacy policy and code signing policy.** `PRIVACY.md` and orchedev.com/privacy.html explain what OrcheDev sends: no telemetry, only the update check to GitHub. They also list what it stores on your computer and what it changes outside its own folders. `CODE_SIGNING_POLICY.md` and orchedev.com/code-signing-policy.html describe how Windows releases will be built and signed through the SignPath Foundation program.
- **Turn off automatic update checks.** Settings → "Check for updates automatically" (on by default). When it's off, OrcheDev makes no network request on its own. **Check for updates now** and the tray's **Check for Updates…** still work.
- **A one-time privacy notice** when the desktop app first opens. It says what OrcheDev sends (only the update check) and what it changes on your computer, and lets you turn update checks off. Settings → Privacy shows it again and opens the privacy policy, code signing policy, license and NOTICE.
- **Remove OrcheDev integrations.** In Settings, this removes OrcheDev's Gemini extension and its temp files, for example before you delete the app on a Mac.

### Changed
- **Task times are easier to read.** Durations move up a unit as they grow: `45.0s`, then `10m 1s`, `1h 3m` and `2d 4h`, instead of `3822.3s`. This applies to the task list, the inspector and the timeline.
- **A branded installer.** The Windows installer now carries the OrcheDev logo on its own file icon and in its window. A side banner appears on the welcome and finish pages, and a header on the other pages. A "before you install" page sums up privacy and what OrcheDev changes on your computer, followed by the license. The Mac disk image opens to an OrcheDev background with an arrow showing where to drag the app. Installed files show "Ashish Jeevanesan and contributors" in their copyright details.
- **OrcheDev is now licensed under the Apache License 2.0** (previously MIT). Copyright 2026 Ashish Jeevanesan and contributors. James Joseph is credited as a contributor in `CONTRIBUTORS.md` and `NOTICE`. A new `NOTICE` file states that the OrcheDev name and logo are not licensed, so modified versions must use their own name.

### Fixed
- **Uninstalling now cleans up.** The Windows uninstaller removes OrcheDev's Gemini extension and temp files. Ticking "Delete the application data" now also deletes your OrcheDev data folder, including one you moved with `ORCHEDEV_HOME`. It never deletes a folder that looks like a project or a drive root.
- **No more OrcheDev errors in your own Gemini sessions** after OrcheDev crashed or was uninstalled. A leftover Gemini extension now stays quiet instead of offering tools that fail.
- **Updates remove files from older versions**, so an old file can no longer break the updated app.
- **Copy and paste work in every terminal.** Ctrl+C copies selected text (and still interrupts when nothing is selected), and Ctrl+V pastes once. In Gemini and other full-screen CLIs, Shift+drag (Option+drag on a Mac) selects text, and a one-time hint explains it.
- **Sleep Mode's safety rules all load again in Gemini CLI 0.72.** Five of them (`.env` files, SSH keys, the `.git` folder, `del /s` and `rd /s`) were being rejected. If Gemini rejects a rule in future, the tab and the Sleep Mode button warn you.
- **The desktop app remembers your theme, panel sizes and dismissed hints** between launches. Before, they reset every time it started.

## [0.7.1] - 2026-12-07

### Fixed
- **OrcheDev 0.7.0 was stuck on "Loading workspace…" and never opened.** A mistake in one of the app's page scripts stopped the whole window from loading, so no workspace or terminal could start. The app now opens normally.
- Every release is now checked for this: the release can't be published unless every page script loads cleanly and the app opens in a test browser without errors.

## [0.7.0] - 2026-12-07

### Added
- **Hibernate idle agents.** In Settings, "Hibernate idle agents after" (off by default; 15, 30 or 60 minutes) stops an agent terminal that has been idle with nothing waiting, which frees its memory. It wakes with the same conversation when a task or report arrives for it, or when you click its tab. A tab shows "Hibernating — click to wake" meanwhile.
- **See each terminal's memory.** Hover over a terminal's tab to see how much memory it and its helper processes use. Activity notes when a terminal passes 1 GB and 2 GB. If a terminal runs out of memory, its tab says so, with a message telling you how to raise the limit. It is not restarted in a loop.
- **Load only OrcheDev's tools in Claude terminals.** In Settings, "Load only OrcheDev's tools in agent terminals" (off by default) starts Claude without the MCP servers from your own Claude settings. That saves memory if you run local MCP servers.

### Changed
- **Sleep Mode runs Gemini in YOLO.** Sleep Mode now starts every Gemini terminal with `--approval-mode yolo`, so Gemini no longer stops at file-edit or shell prompts while you're away. Idle Gemini terminals restart right away with their conversation resumed, and busy ones switch when their current turn or task ends. Turning Sleep Mode off switches them back to normal approvals. Gemini tabs show a **YOLO** badge, and each switch is logged in Activity. Sleep Mode is still off at every start. **Risk:** while it is on, Gemini can edit any file in the workspace and run any command except those OrcheDev blocks (see Security).

### Security
- **Hard limits for Gemini, in every mode.** OrcheDev now starts Gemini with its own deny-rule policy, which Gemini enforces even in YOLO. It blocks:
  - edits to `.env` files, `*.key`, `*.pem`, SSH keys and the `.git` folder;
  - destructive commands such as `rm -rf`, `del /s`, `format`, `git push --force` and `curl … | sh`.

### Fixed
- **Codex terminals run as one process.** OrcheDev now starts Codex's own program directly, without its npm launcher, which saves a node process of about 50 MB per Codex terminal. This applies to Codex installed with npm.
- **Gemini terminals use less memory.** Gemini now runs as one process with a 4 GB memory limit, instead of two processes allowed to grow to half your RAM. Change the limit, or turn it off, under Settings → "Node heap limit (Gemini & Node CLIs)". It applies to terminals started after the change. If Gemini restarts itself (for example after you sign in), OrcheDev starts it again in the same session.
- **Gemini edit prompts with long diffs.** OrcheDev now finds the file name in Gemini's edit prompt even when the diff fills the screen. Before, an edit to an expected file in a delegated task could still wait for you, logged as "edit-target-not-parsed".
- **Claude terminal drawn at half width.** After a restart, a resume or a workspace switch, the Claude terminal no longer draws at 80 columns with overlapping text and typing in the middle of the screen.
- **Resuming a Gemini session no longer kills it.** Sessions marks the session a terminal is running as **Current** and hides empty ones. A session that has disappeared gives a clear message instead of stopping the terminal. If a resume still fails, the terminal starts fresh and tells you why.
- **Claude terminals report working, waiting and idle again.** OrcheDev's Claude hooks failed on Windows when Claude Code ran them in PowerShell ("SessionStart:startup hook failed"). Activity was only guessed from the screen, and Claude's plan usage wasn't shown. The hooks now run without a shell, and the status line works in PowerShell, Git Bash and cmd.
- **A second OrcheDev no longer cuts off the first one's tools.** Before, closing a second OrcheDev (or running the test suite) could delete the Gemini extension and Claude config files that a running OrcheDev's terminals use for their workbench tools. Each OrcheDev now keeps its own Claude files, and puts back another running OrcheDev's Gemini entry when it closes.

## [0.6.0] - 2026-12-05

### Added
- **Your computer stays awake while agents work.** While an agent is working, or has queued work it is about to run, OrcheDev stops your computer from going to sleep on its own. The screen can still turn off or lock, and closing the lid or choosing Sleep still works. A header icon shows when it's on, and you can turn it off in Settings.
- **Pick up next.** If a terminal sits idle with tasks waiting, click **Pick up next** in its header to hand it the oldest one, even with Auto-run off. The task inspector has **Hand to <terminal> now** for a specific task. OrcheDev still won't type while the terminal is busy or showing a permission prompt.
- **Resume Codex sessions.** The Sessions list now includes past OpenAI Codex sessions too.

### Changed
- **Gemini leaves your settings alone.** OrcheDev no longer edits `~/.gemini/settings.json`. It connects Gemini through its own small extension in `~/.gemini/extensions/orchedev-workbench`, which it removes when it closes. On first start it removes the old OrcheDev entries from your settings file and leaves everything else as it is.

### Fixed
- **Scrolling up while an agent works.** Terminals no longer jump back to the bottom every time an agent writes or its spinner updates. A **New output** button appears while you're scrolled up; click it, press End or start typing to go back down.
- **Resuming a session.** Picking a session in the Sessions list now resumes exactly that session, in the terminal you choose, instead of always restarting the default Claude and Gemini terminals together. If that terminal is busy, OrcheDev asks first. Test sessions no longer clutter the list.
- **Rejected tasks' timers.** A task you reject (or one cancelled before it started) now stops its timer instead of counting up forever.
- **Gemini tools disappearing.** New Gemini terminals no longer start without OrcheDev's tools because Gemini had removed them from its settings.
- **Gemini usage meter.** The Gemini meter no longer shows close to 100% when you have used far less. With a Gemini terminal open, it shows the same figure Gemini reports for your account.

## [0.5.0] - 2026-12-04

### Added
- **Approval notifications.** When a task needs your approval, or Gemini is waiting on a permission prompt, the desktop app shows a Windows or macOS notification. If OrcheDev is not in front, the taskbar icon flashes or the Dock icon bounces. In a browser you can turn on browser notifications in Settings.
- **Light and dark mode switch.** A button in the header switches between System, Light and Dark. Your choice is remembered.
- **Memory limit.** OrcheDev keeps itself and its terminals under 70% of your computer's RAM (you can change this in Settings). Near the limit a banner warns you. At the limit, new terminals and queued tasks wait, and the banner offers to restart the terminal using the most memory. Running agents are never stopped.
- **Check for updates in the app.** The desktop app now checks for a new release every hour and when you come back to it, shows an "Update available" button in the header, and has **Check for updates** in Settings. It always asks before installing, and asks again if agents are still working.

### Changed
- The desktop log (`desktop.log`) now starts every line with the local date and time, and it also rotates at 5 MB while the app runs, not only at launch.

### Fixed
- Claude conversations were not saved to OrcheDev's session history in project folders whose path contains `_`, `.` or other symbols (Gemini conversations were). They are now saved for every Claude terminal.
- The usage meters in the header froze. They now refresh on their own, after reconnecting and when you come back to the window, and a window that has reset shows 0% instead of its old number.
- Gemini's safe permission prompts were only sometimes approved automatically. They are now read reliably, for every Gemini terminal and for tasks from anyone, with the same safety rules as before.
- Gemini's report never reached Claude when Claude had handed part of its own task to Gemini, so both agents sat idle. Reports are now delivered as soon as the agent waiting for them finishes its turn.
- After a Claude turn was interrupted, OrcheDev kept treating Claude as busy for up to 10 minutes and held its queued tasks. Claude now counts as free once its terminal has been quiet for 45 seconds.
- A task timed out while its agent waited for work it had handed to another agent. Its time limit now pauses while it only waits for that sub-task, and runs again when the sub-task finishes or the agent works on something else in the meantime.

## [0.4.0] - 2026-12-03

### Added
- **Saved workspaces.** Save a project folder together with the terminals you have open. Later, open it from the start screen or with **Switch** in the header: OrcheDev moves to that folder, starts the same terminals in their own folders and lists every task done in that workspace. A workspace saves itself as you open, close or rename terminals, and the header also has **Save**, **Save As…** and **Close**.

### Changed
- OrcheDev now starts with a blank start screen listing your saved workspaces. No terminals run until you open or create one.
- Each new task records the workspace it was created in, so the task list shows the open workspace's work. Your existing tasks are kept when you upgrade.

## [0.3.1] - 2026-12-03

### Fixed
- The Windows desktop app failed to start, showing `EISDIR: illegal operation on a directory, lstat 'C:'`. Windows gave the app its install folder as a `\\?\C:\…` path, which Node.js cannot start a script from. The app now converts such paths to ordinary paths before starting the server.

## [0.3.0] - 2026-12-03

### Added
- **Desktop app for Windows and macOS.** A Tauri 2 (Rust) shell uses the system webview and runs the workbench server on a bundled Node.js runtime. It adds a tray (menu bar) menu, starts a single instance, shows a splash screen while the server starts, and keeps data in `~/OrcheDev`.
- **Signed auto-updates from GitHub Releases.** The app checks at start, every 6 hours, and on demand. It asks before installing and restarts into the new version.
- Release pipeline: `npm run release -- x.y.z` tags a version. GitHub Actions then builds the Windows (NSIS) and macOS (Apple Silicon DMG) installers and publishes the release with update metadata.
- **Named terminals.** Every terminal has a name (Atlas, Orion, …). You choose it when you open the terminal, and can rename any terminal, including the two main ones, by double-clicking or right-clicking its tab. Agents delegate by name (`delegate_task` with toAgent "Orion"), each agent is told its own name, and `discover_peers` lists every terminal with its CLI, status and current work. Names survive restarts; tasks keep working across renames because each terminal also keeps a fixed id.
- **Split work from the task box with @names.** Lines that start with `@Orion …` and `@Atlas …` become one task each, and any text before the first name is shared by all of them.
- **Tab activity.** A tab pulses blue while its terminal is working. It turns sunset amber while the terminal waits for you (a permission prompt, a question, or a decision on a task), and its tooltip says why. Claude Code reports this through hooks OrcheDev adds to each Claude terminal; other CLIs are read from the screen.
- **Plan usage meters** in the header:
  - Claude: 5-hour and weekly use with reset times, from Claude Code's own status-line data. Your own status line keeps working.
  - Codex: the same windows, from its session logs.
  - Gemini: an estimate of today's requests against a daily limit you set in Settings.
  - Each tab's tooltip also shows its context-window use.

### Changed
- The header's per-terminal status pills are replaced by the usage meters; terminal state is shown on the tabs.

### Fixed
- Shutting down from the UI left the server process running, because open browser connections kept the HTTP server from closing.
- MCP bridges now start with the same Node.js binary as the server instead of whatever `node` is on `PATH`.
- Tasks assigned to Claude Code from the composer could never be picked up: the primary Claude terminal had no `claim_task` tool, but OrcheDev still typed the hand-over into it and re-announced it later, interrupting the conversation. The primary Claude terminal now both delegates and takes work. A terminal that can only delegate is no longer offered work, and delegating to one is refused.
- A hand-over is typed again only if the agent never reacted to the first one.
- A worker's result that arrives after its task timed out is now passed to the delegating terminal as a late report. Before, it was only stored on the task.
- A task's time limit pauses while the worker is waiting for you (a permission prompt or a question), so a locked PC no longer times work out.
- OrcheDev no longer types into a Claude terminal that its hooks report as busy or waiting.
- The task inspector now says why a queued task hasn't been handed over yet (terminal busy, you were typing, a prompt is open, auto-run off, …) and when it was handed over.

## [0.2.0] - 2026-12-02

### Added
- **Durable work queue.** Agent-to-agent tasks are stored in a local SQLite database (`data/orchedev.db`, built-in `node:sqlite`, WAL mode). The database is created on first start and resumed after a restart, including queued tasks, the event log and undelivered notifications. Set `WORKBENCH_DB_PATH` to keep it somewhere else.
- **Automatic pickup.** An idle worker terminal is told about the oldest task in its queue (FIFO). It is not interrupted while it works, and it gets the next task when it finishes. OrcheDev only types into a terminal that is quiet: no recent output, no recent typing from you, no visible permission prompt, and not waiting inside a tool call.
- **Advice and reports.** A worker can ask the delegating terminal a question mid-task (`ask_parent`, `wait_for_advice`; the parent replies with `answer_worker`). When the task ends, a completion or failure report is typed into the delegating terminal.
- **Plug-and-play terminals.** The **+ New** button opens any number of extra terminals: Claude Code, Gemini CLI, OpenAI Codex CLI, PowerShell, Command Prompt, or a custom command saved as a profile. Each agent terminal gets its own MCP bridge and can delegate with `delegate_task`. Plain shells get no workbench access.
- Per-terminal **Auto-run** switch. **Settings** sheet to turn approval back on for agent-to-agent tasks.
- **Session history and resume** for Claude Code and Gemini CLI conversations (`--session-id` / `--resume`), with pre-flight checks for files that cloud sync has not downloaded yet. *(from main)*
- **Gemini approval policy and Sleep Mode.** Scoped, logged auto-approval of Gemini's own shell prompts. Blocked prompts are surfaced to the delegating agent. *(from main)*
- Cross-device transcript mirroring, persistent device identity, multi-writer-safe task and pairing files, and macOS support (folder picker, CLI lookup, `start-workbench.command`). *(from main)*
- `CHANGELOG.md`, screenshots in `docs/screenshots/`, and new test suites: `test:pnp`, `test:queue`.

### Changed
- **UI redesign.** Light and dark themes follow the system. The new layout has resizable, collapsible task and inspector panes (Ctrl+B / Ctrl+I), translucent bars and sheets, and spring-based motion.
- Agent-to-agent tasks are queued without an approval prompt by default. Tasks you create in the UI still need approval.
- Claude MCP configs are written to the OS temp folder, one file per Claude terminal. Gemini MCP entries are written to the user-level `~/.gemini/settings.json`, one entry per Gemini terminal (`workbench`, `workbench-<id>`). A Gemini entry is restored automatically if Gemini CLI rewrites that file mid-session. Nothing is written into the project folder.
- On shutdown, only OrcheDev's own entries are removed from `~/.gemini/settings.json`. Changes Gemini CLI saved while the workbench was running are kept.
- `CLAUDE_BIN` and `GEMINI_BUNDLE_PATH` are honoured next to `WORKBENCH_CLAUDE_BIN` and `WORKBENCH_GEMINI_BIN`. Command lookup also checks the usual global npm and Homebrew folders.

### Fixed
- **BUG-001:** a waiting `delegate_to_gemini` / `delegate_task` call failed with `fetch failed` after 5 minutes. The result is now collected through short polls (see `BUGS.md`).
- Queued tasks expired while a worker was busy with an earlier one. They now wait as long as needed.
- Gemini MCP stayed OFFLINE with Gemini CLI 0.68+ (workspace trust).
- The legacy headless `/api/tasks` endpoint ran before its guard. It is now disabled unless explicitly enabled.
- Dialogs, activity feed and modal backdrop bugs found in the audit.

### Removed
- The 15-second Gemini auto-pull timer from main. The work dispatcher covers every worker terminal, Gemini included.
- `public/js/pane_layout.js`. The redesigned layout controller (`ui_motion.js`) replaces it.

## [0.1.x] - 2026-11-04 to 2026-11-10 (main)
- Resizable and collapsible panes. Self-locating launchers.
- Scoped auto-approval for Gemini prompts. Event-driven handover to Gemini.
- Session history with real resume for Claude and Gemini.
- Configs moved to the OS temp folder and user profile. Self-healing Gemini MCP registration. Stale project-level Gemini settings are neutralised.
- Cross-device transcript mirroring, device identity, multi-writer safety, pre-flight hydration checks, Sleep Mode, CRLF transcript parsing, macOS prerequisites.

## [0.1.0] - 2026-11
- Phase 3 workbench: ConPTY interactive sessions for Claude Code and Gemini CLI, MCP stdio bridges, an intercom task state machine with human approval, a task inspector, an activity feed, and workspace authorization.
