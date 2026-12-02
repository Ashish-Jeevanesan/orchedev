# Changelog

All notable changes to OrcheDev are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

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
