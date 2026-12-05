# Changelog

All notable changes to OrcheDev are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Keep the computer awake while agents work.** OrcheDev now automatically prevents your computer from entering idle sleep while agent terminals are actively working or waiting on queued tasks (enabled by default in Settings). A subtle indicator in the header shows when sleep prevention is active, and releases cleanly after 60 seconds of continuous idle time without preventing display sleep, lock, or manual sleep.
- **Pick up the next task by hand.** A **Pick up next** button in the terminal header types the oldest waiting task into an idle terminal, even with Auto-run off or after automatic wake-ups gave up. The task inspector has **Hand to <terminal> now** for a specific queued task. OrcheDev still won't type while the terminal is working or a permission prompt is on screen.

### Fixed
- **Terminal scroll decoupling while agents work.** Terminals no longer yank the scroll position back to the bottom when incoming output, timers, or thinking spinners arrive while you are scrolled up reading history. A "↓ New output" pill appears when new output arrives offscreen, and clicking it, pressing End, or scrolling back to the bottom resumes auto-following.
- **Gemini settings isolation.** Gemini CLI terminals now load OrcheDev MCP configuration via an isolated extension in `~/.gemini/extensions/orchedev-workbench` instead of modifying your global `~/.gemini/settings.json`, eliminating file write conflicts and recurring self-heal loops while keeping personal settings completely untouched.
- **Session resuming and OpenAI Codex discovery.** Resuming a session from history now targets the selected agent's terminal rather than hardcoding default terminal IDs, and allows resuming into busy terminals with confirmation. OpenAI Codex CLI session transcripts are now discovered and resumable from the Sessions dialog, and automated test sessions are filtered out from the list.
- **Frozen timers on rejected and unstarted tasks.** Rejecting a task during human review (or cancelling / expiring a task before it starts) now immediately freezes its duration at the time of rejection or cancellation rather than continuously ticking upward against current time.
- **Gemini usage meter accuracy.** The Gemini usage meter in the header now reads the exact quota percentage directly from Gemini CLI's footer (reported by Google for your account) whenever a Gemini terminal is open. When running without an open Gemini terminal, the daily estimate now deduplicates streamed response rewrites and excludes temporary test folders.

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
