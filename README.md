<p align="center"><img src="docs/logo.png" alt="OrcheDev" width="112"></p>

# OrcheDev

**Orchestrate with control. Execute with confidence.**

OrcheDev is a local-first, human-supervised orchestration workbench for AI coding agents. It connects visible AI CLI sessions through a shared task coordination layer, allowing developers to delegate work, approve execution, monitor progress, and independently review results.

![OrcheDev workspace](docs/screenshots/workspace-light.png)

## Why OrcheDev?

AI coding agents are powerful, but coordinating several of them safely is hard. OrcheDev gives you a controlled workflow without hiding execution behind background model sessions.

- **Visible execution:** work happens in real interactive CLI sessions that you can watch and type into.
- **Any terminal:** Claude Code, Gemini CLI, OpenAI Codex CLI, OpenCode, Google Antigravity, PowerShell, Command Prompt, or your own command, as many as you need. OpenCode can use OrcheDev tools to find peers and delegate work.
- **Durable work queue:** tasks one agent sends to another are stored on disk and survive restarts.
- **Saved workspaces:** save a project folder with its open terminals, then reopen it later to get the same terminals and its task history back.
- **Global skills:** import and review a skill once, approve its exact version, then enable it for Claude Code, Gemini CLI or Codex across workspaces. Personal and hand-edited copies are preserved.
- **Direct prompts in Activity:** see prompts and slash commands typed into agent terminals, track a prompt as a task, and choose how long prompt text is kept.
- **Start workspaces cleanly:** new workspaces begin without terminals, so you choose what to open and which agent receives each task.
- **Human control:** approve delegations, pause auto-run per terminal, hand a queued task to an idle terminal with **Pick up next**, answer native CLI permission prompts yourself. Approvals also show up as Windows or macOS notifications.
- **Long tasks don't outgrow the context:** each agent tab shows how full its context is. When it gets large, the agent writes a handoff and OrcheDev continues the task in a fresh session. Workers can also start every task in a fresh session.
- **Stays within limits:** OrcheDev keeps itself and its terminals under a memory limit (70% of RAM by default) and pauses new work instead of slowing your computer down.
- **Light or dark:** follow the system, or pick Light or Dark from the header.
- **Independent review:** the delegating agent gets a report and can inspect the worker's changes.
- **Local-first:** the server binds to loopback only, uses a per-session token, and keeps all data on your machine.

## What's new in 0.7

- **Hibernate idle agents.** Optionally stop agent terminals that sit idle, to free their memory. They wake with their conversation when work arrives or you click the tab.
- **Lighter terminals.** Gemini runs as one process with a 4 GB memory limit, Codex runs without its Node launcher, and Claude can optionally load only OrcheDev's tools.
- **Memory per terminal.** Hover over a tab to see how much memory that terminal uses. A terminal that runs out of memory says so.
- **Sleep Mode runs Gemini in YOLO**, with OrcheDev's own deny rules still enforced.

## What's new in 0.6

- **Stays awake while agents work.** Your computer won't idle-sleep while an agent is working or has queued work. The screen can still turn off or lock. Turn it off in Settings.
- **Pick up next.** One click hands an idle terminal its next queued task, even with Auto-run off.
- **Resume past sessions.** The Sessions list shows each CLI's own past sessions, Codex included, and resumes the one you pick in the terminal you choose.
- **Scroll back in peace.** Terminals stay where you scrolled while an agent keeps writing. A **New output** button takes you back down.
- **Gemini leaves your settings alone.** OrcheDev no longer edits `~/.gemini/settings.json`.

## What's new in 0.5

- **Approvals find you.** A Windows or macOS notification appears when a task needs your approval or Gemini is waiting on a permission prompt. If OrcheDev is in the background, its taskbar icon flashes or its Dock icon bounces.
- **Light, dark or system.** Switch appearance from the header.
- **Memory limit.** OrcheDev keeps itself and its agents under 70% of your RAM (you can change this). It pauses new work instead of slowing your computer down.
- **Smoother hand-offs between agents.** A report always reaches the agent waiting for it, even while that agent is in the middle of its own task. Time limits pause while an agent only waits for work it handed off.
- **Updates you can see.** The app checks every hour and whenever you come back to it, and Settings has **Check for updates**.

See [CHANGELOG.md](CHANGELOG.md) for every change.

## Download

Installers for Windows (`.exe`) and Apple Silicon Macs (`.dmg`) are on the [Releases page](https://github.com/Ashish-Jeevanesan/orchedev/releases/latest). The desktop app updates itself when a new release is published (see [Desktop app](#desktop-app-windows-and-macos)).

## Quick start (from source)

```bash
npm install
npm start
```

`npm start` launches the server on `127.0.0.1` and opens the workbench in a standalone Chrome or Edge app window, or in your default browser if neither is found. The primary Claude Code and Gemini CLI terminals start when you open their tabs. On macOS you can also double-click `start-workbench.command`.

## Desktop app (Windows and macOS)

OrcheDev also ships as a standalone desktop app. It is a small Rust shell built with [Tauri 2](https://tauri.app) that uses the operating system's own webview (WebView2 on Windows, WKWebView on macOS) instead of bundling a browser. The workbench server runs inside the app on a bundled Node.js runtime, so nothing else needs to be installed except the agent CLIs you want to use.

- **Install:** download `OrcheDev_x.y.z_x64-setup.exe` (Windows) or `OrcheDev_x.y.z_aarch64.dmg` (Apple Silicon Macs) from [Releases](https://github.com/Ashish-Jeevanesan/orchedev/releases/latest).
- **Data:** the queue database, profiles and logs live in `~/OrcheDev` (`%USERPROFILE%\OrcheDev` on Windows). That folder is also the default project folder; use **Browse…** to work in another one. Set `ORCHEDEV_HOME` to use a different folder.
- **Updates:** the app checks for a new release about 20 seconds after it starts, every hour after that, and when you come back to it, unless you turn **Check for updates automatically** off in Settings. It shows **Update available** in the header and asks before installing (and again if agents are still working). You can also use **Check for updates** in Settings or **Check for Updates…** in the tray (menu bar) icon. Updates are signed, and the app refuses an update whose signature doesn't match.
- **Notifications:** approvals that need you show as Windows toasts or macOS notifications, and the taskbar or Dock icon asks for attention when OrcheDev is in the background.
- **Logs:** `~/OrcheDev/logs/desktop.log` has a local timestamp on every line and rotates at 5 MB.
- **Closing the window** stops the workbench and its terminals. Queued work is kept for the next start.

The builds are not code-signed yet, so the first launch shows a warning:
- **Windows:** in the SmartScreen prompt, choose **More info → Run anyway**.
- **macOS:** run `xattr -cr /Applications/OrcheDev.app` once after copying the app from the DMG, then open it. Open Anyway alone may not cover the bundled Node.

### Publishing an update

The full checklist, written so an agent can follow it when you ask it to "add a release", is in [RELEASING.md](RELEASING.md). In short:

1. Add a `## [x.y.z]` section to `CHANGELOG.md`. It becomes the release notes and the text in the update dialog.
2. Run `npm run release -- x.y.z` (or `patch`, `minor` or `major`) on a clean `main`. This bumps the version in `package.json` and `src-tauri/Cargo.toml`, commits, tags `vx.y.z` and pushes.
3. GitHub Actions (`.github/workflows/release.yml`) builds the Windows and macOS installers, signs the update bundles, and publishes the release. Installed apps pick it up at their next check.

The workflow needs the repository secret `TAURI_SIGNING_PRIVATE_KEY`, which holds the contents of the update-signing key (kept outside the repo, in `~/.tauri/orchedev-updater.key`). It also reads `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, which is empty for this key. If that key is lost, installed apps can no longer verify updates and have to be reinstalled by hand, so back it up.

### Building locally

```bash
npm install
npm run desktop:dev     # run the desktop app from source
npm run desktop:build   # build an installer for this machine
```

You need Rust and, on Windows, the Visual Studio C++ Build Tools ([Tauri prerequisites](https://tauri.app/start/prerequisites/)). `desktop:prepare` stages the server, its production dependencies and the Node.js runtime into `src-tauri/`, and must run on the platform you are building for.

## How it works

1. You ask an agent terminal (for example Claude Code) to do something. It splits off work with `delegate_task` (or `delegate_to_gemini`).
2. The task goes into the target terminal's queue. Agent-to-agent tasks are queued straight away. Tasks you create in the UI, or all tasks if you turn approval on in **Settings**, wait for your approval first.
3. When the worker terminal is idle, OrcheDev types a short note into it naming the oldest task. The worker claims it with `claim_task` and does the work in its own visible session.
4. If the worker needs a decision, it calls `ask_parent`. The question is typed into the delegating terminal, which answers with `answer_worker`.
5. The worker finishes with `report_task_completion` or `report_task_failure`. OrcheDev types a report into the delegating terminal, and the worker moves on to its next task in FIFO order.

![Delegation approval sheet](docs/screenshots/approval-sheet.png)

## A typical session

1. Open your project as a workspace with two terminals: **Apollo** running Claude Code and **Atlas** running Gemini CLI.
2. In the task box, write "Users report the usage meters freeze. Find out why and fix it", and send it to Apollo. Approve it on the sheet that appears.
3. Apollo reads the code, then calls `delegate_task` to Atlas: "Read-only analysis: find every place the usage meters are refreshed." Atlas's tab starts to pulse blue.
4. Apollo has nothing else to do, so its time limit pauses while it waits. If Atlas hits a permission prompt it can't auto-approve, Atlas's tab turns amber and you get a notification.
5. Atlas finishes. Its report, with the files it read and its findings, is typed into Apollo as soon as Apollo's turn is over.
6. Apollo checks the findings against the code, then either fixes it or delegates the fix and reviews the diff. You watch every step in the two terminals and can type into either one at any time.

## Plug-and-play terminals

Next to the primary Claude Code and Gemini CLI sessions, the **+ New** button opens any number of extra terminals. You can pick a second Claude Code or Gemini CLI, OpenAI Codex CLI, PowerShell, Command Prompt, or any custom command saved as a profile (stored in `.workbench_profiles.json`).

- Agent terminals get their own workbench MCP bridge and agent id (`claude-2`, `gemini-2`, `codex-1`, …). They can send work to each other with `delegate_task`; `discover_peers` lists who is online.
- Plain shells get no workbench access and no workbench credentials in their environment.
- Extra terminals and their queues are restored after a restart.

![New terminal dialog](docs/screenshots/new-terminal.png)

## Names, activity and usage

- **Names:** each terminal has a name (Atlas, Orion, …). You choose it when you open the terminal, and can rename any terminal by double-clicking or right-clicking its tab. Tell Claude "send the design to Orion and the analysis to Atlas" and it delegates by name. In the task box, lines starting with `@Orion` / `@Atlas` become separate tasks.
- **Activity:** a tab pulses blue while that terminal is working. It glows sunset amber when it is waiting for you; hover over it to see why (for example "Needs your permission to run: npm test" or "Asked you a question").
- **Usage:** the header shows plan usage per provider:
  - Claude: 5-hour and weekly %, with reset times
  - Codex: 5-hour and weekly %
  - Gemini: estimated % of today's requests, against the daily limit set in **Settings**. Gemini CLI doesn't share its real quota, so treat this as a rough guide. The quota in Gemini's own status bar is the accurate one.

  A tab's tooltip also shows how full its context window is.

## Workspaces

OrcheDev starts blank: no terminals run until you open a workspace.

- **Create:** choose **New Workspace**, name it and pick its folder. It opens straight away.
- **Save:** a workspace remembers its folder and the terminals that are open, with each one's name and folder. It saves itself as you open, close or rename terminals. Use **Save** or **Save As…** in the header to save it yourself.
- **Open:** pick a workspace from the start screen, or use **Switch** in the header. OrcheDev moves to its folder, starts its terminals in their saved folders, and lists every task done in that workspace. If a saved folder or terminal type no longer exists, you get a warning and the rest still opens.
- **Close:** stops the terminals and returns to the start screen. Tasks queued for a terminal stay queued until it comes back.

Each task records the workspace that was open when it was created. Deleting a workspace keeps its tasks.

## Work queue

The queue lives in a local SQLite database, `data/orchedev.db`, which is created on first start and resumed after restarts. Set `WORKBENCH_DB_PATH` to store it elsewhere, for example outside a cloud-synced folder. It holds tasks, a per-task event log, and an outbox of notifications that have not yet been delivered.

OrcheDev only types into a terminal when it is safe to:

- the process is running and its MCP bridge is online
- it is not already working on a task, and it is not blocked inside a waiting tool call
- it has produced no output for a few seconds, and you have not typed in it recently
- no permission prompt is visible on its screen

If a terminal sits idle with tasks waiting (for example with Auto-run off), click **Pick up next** in its header, or **Hand to <terminal> now** in the task inspector. This skips the quiet-time checks and Auto-run, but never types while the terminal is working on a task or showing a permission prompt.

Messages to an agent that is mid-task are delivered as soon as its current turn ends, not when its task finishes:

- reports from the agents it delegated to
- answers to questions it asked
- answers you gave in the inspector

So an agent waiting on another agent never deadlocks.

Every task has a time limit (15 minutes by default). The clock pauses while the agent:

- waits for you: a permission prompt, or a question in the inspector
- waits for its parent to answer a question
- only waits for work it delegated

Work the agent does in parallel still counts. A result that arrives after the limit is still passed on to whoever asked.

Each terminal has an **Auto-run** switch to pause automatic pickup. A delegating agent that wants to block until the result arrives can call `delegate_task` with `wait=true`. The result is then collected in short polls, so long tasks no longer time out (BUG-001).

![Work queue in action](docs/screenshots/queue.png)

## Sessions, Sleep Mode and Gemini approvals

- **Sessions** lists past Claude Code, Gemini CLI and Codex conversations and resumes them with the CLI's own `--resume`. It first checks that the session still exists, and it never offers to resume the session a terminal is already running.
- **Gemini approval policy (Sleep Mode off):** Gemini runs with `--approval-mode default`. Safe shell prompts (read-only commands) are auto-approved and logged. A file edit is auto-approved only when it belongs to a task delegated to that terminal and the file is in the task's expected-file list. Anything else waits for you, and the delegating agent sees that the task is blocked on your input.
- **Sleep Mode** is for unattended stretches, such as overnight. While it is on, every Gemini terminal runs with **`--approval-mode yolo`**: Gemini approves its own file edits and shell commands and never stops to ask.
  - **When it switches:** idle Gemini terminals restart right away with their conversation resumed. A terminal that is working, or on a task, switches when it finishes. A prompt already waiting when you turn Sleep Mode on is approved once. Turning Sleep Mode off switches back the same way.
  - **What you see:** Gemini tabs show a **YOLO** badge, and each switch is logged in Activity.
  - **What is still blocked:** OrcheDev starts every Gemini terminal with its own deny-rule policy (`--policy`), which Gemini enforces even in yolo. It refuses:
    - edits to `.env*`, `*.key`, `*.pem`, SSH keys (`id_rsa`, `id_ed25519`, ...) and anything in `.git/`;
    - `rm -rf`, `del /s`, `rd /s`, `Remove-Item -Recurse`, `format <drive>:`, `shutdown`, `reg delete`, `git push --force`, `curl … | sh` and `sudo`.

    Gemini itself also refuses edits outside the workspace folder.
  - **The risk:** apart from those rules, nobody checks what Gemini does while Sleep Mode is on. It can change or delete any other file in the workspace and run any other command, including ones driven by content it read (a web page, a ticket, a file). Use it on work you can review afterwards, ideally in a git repository.
  - Sleep Mode is off at every start.

## Global skills

**Skills** in the header (or Settings → **Global skills**) manages skills that OrcheDev installs for Claude Code, Gemini CLI and Codex.

- **Scope:** a global skill applies to **every workspace** that uses this OrcheDev data folder. OrcheDev copies each approved skill into the CLIs' own skills folders, so those CLIs can also use it when you run them outside OrcheDev.
- **Trust:** a skill's instructions guide your agents, and any scripts it includes can run with your user privileges. Import only skills you trust.
- **Import:** pick a skill folder (the one containing `SKILL.md`), a single `SKILL.md`, or a `.zip` / `.skill` archive. The limits are 200 files and 5 MiB per skill. A folder import leaves out `.DS_Store`, `Thumbs.db`, `desktop.ini`, `.git/` and `__MACOSX/`.
- **Review and approve:** an import only stages the skill; nothing changes for your agents yet. The review shows the description, the full `SKILL.md`, every file with its size, any warnings, and the version's hash. Tick **I have read this skill and its files** and press **Approve**. You approve that exact hash. If someone stages a different version while you're reviewing, OrcheDev refuses the old approval and shows you the new version to review. Approving a new skill turns it on for all three CLIs.
- **Updates:** importing a skill that's already installed stages an update (**Review update**). The approved version keeps running until you approve the update, and your on/off choices are kept. **Discard** throws away a staged version.
- **Switches:** each skill has a main on/off switch and one per CLI (Claude, Gemini, Codex).
- **Roll back** swaps back to the previous approved version. OrcheDev keeps one previous version, so a second Roll back returns you to where you started. **Delete** removes every version and OrcheDev's copies in the CLI folders.
- **Sync:** each skill shows, per CLI, whether its copy is *synced*, *disabled*, *pending*, in *conflict* or in *error*. OrcheDev never overwrites a personal skill with the same name or a copy you edited. These show as conflicts: sort out the file yourself, then press **Retry sync**.
- **Terminals:** after a change, terminals that started earlier are listed as needing a restart. OrcheDev never restarts them for you. Choose the idle ones and press **Restart selected idle terminals** to give them a fresh session; busy terminals can't be chosen and wait until they're idle. A restart starts a fresh conversation in that terminal.
- The **Skills** button shows a count when a skill is waiting for review, there's a conflict, or terminals need a restart.

Developers: the HTTP contract is in [`docs/global-skills-api.md`](docs/global-skills-api.md).

## Appearance

The button in the header cycles between **System**, **Light** and **Dark**. OrcheDev remembers your choice. The task and inspector panes can be resized and collapsed (Ctrl+B / Ctrl+I), and the layout is remembered.

![Dark mode](docs/screenshots/workspace-dark.png)

## Settings

Open **Settings** (the gear in the header) to choose:

- **Tasks one terminal sends to another:** queue automatically, or ask you to approve each one. Tasks you create yourself always show the approval sheet.
- **Memory limit:** 50% to 90% of RAM (70% by default). Above it, new terminals and queued tasks wait until memory frees up. Running agents are never stopped, and a banner offers to restart the terminal using the most memory.
- **Node heap limit (Gemini & Node CLIs):** 2, 4 (default), 6 or 8 GB, or Off. Applies to terminals started after the change.
- **Load only OrcheDev's tools in agent terminals:** starts Claude without the MCP servers from your own Claude settings (off by default).
- **Hibernate idle agents after:** 15, 30 or 60 minutes, or Off (default). A hibernated terminal wakes with its conversation when work arrives or you click its tab.
- **Gemini requests per day:** the daily allowance the Gemini usage estimate is measured against.
- **Notifications** (browser only): system notifications for approvals. The desktop app always shows them.
- **Check for updates automatically** (desktop app): On (default) or Off. When off, the app makes no network request on its own; **Check for updates now** still works.
- **Updates** (desktop app): the installed version, and **Check for updates now**.
- **Global skills:** opens the Global skills window (see [Global skills](#global-skills)).
- **External system integrations:** **Remove external integrations now** removes OrcheDev's Gemini extension and temp files (stop Gemini terminals first). Use it on macOS before you delete the app.

## Architecture

- `server/server.js`: loopback HTTP and WebSocket server, REST API, session token and Origin checks.
- `server/terminal_manager.js` and `server/terminal_profiles.js`: ConPTY / PTY terminal instances, profiles, and per-instance MCP wiring.
- `server/intercom_service.js`: the task state machine (approval → queue → claim → run → complete or fail), advice, and recovery.
- `server/work_store.js` and `server/work_dispatcher.js`: the durable SQLite queue and the dispatcher that wakes idle workers and delivers reports.
- `server/mcp/workbench_mcp_bridge.js`: the MCP stdio bridge each agent CLI talks to.
- `server/agent_activity.js` and `server/hooks/agent_hook.mjs`: what each terminal is doing (working, waiting for you, idle), from Claude Code hooks or the terminal screen.
- `server/usage_tracker.js`: plan usage per provider for the header meters.
- `src-tauri/`: the desktop app shell (Rust, Tauri 2) and its updater.
- `public/`: the web UI (xterm.js terminals, task composer, inspector, activity feed).

MCP configuration never touches your project folder. Claude Code gets a per-terminal config file in the OS temp folder. Gemini CLI gets an isolated extension in `~/.gemini/extensions/orchedev-workbench`, leaving your `~/.gemini/settings.json` completely untouched.

## Testing

```bash
npm run test:all     # core, UI, terminals, MCP bridge, plug-and-play, work queue, acceptance
npm run test:queue   # durable queue, auto pickup, advice, reports, restart resume
npm run test:pnp     # terminal profiles and multi-terminal wiring
npm run test:names   # terminal names, rename, delegating by name, @name lines
npm run test:activity # tab activity states, usage meters, late reports
```

Some legacy suites (`tests/run_all_tests.js`, acceptance suites 3 and 4) drive headless Gemini or Claude sessions. They need working CLI authentication, for example `GOOGLE_CLOUD_PROJECT` for some Gemini accounts.

## Safety principles

- Native CLI permission prompts stay under your control. OrcheDev never types while a prompt is visible. Gemini auto-approval is narrowly scoped and logged.
- Sleep Mode is the one exception, and an explicit, per-run choice that is off at every start. It runs Gemini in yolo, so Gemini approves its own edits and commands. Only OrcheDev's deny rules still apply (secret and key files, `.git/`, destructive commands, edits outside the workspace). Every mode change is logged.
- Agent-to-agent queueing without approval is a setting you can turn off. Work you create in the UI is always approved by you.
- No hidden headless agent sessions in the normal workflow. Every agent runs in a terminal you can see.
- Requesting cancellation is never assumed to mean that execution has stopped.
- Workbench credentials are only given to terminals wired for them, and every request is authenticated.

See `CHANGELOG.md` for what changed in each release and `BUGS.md` for known issues.

## Requirements

- Windows 10/11 (ConPTY) or macOS 11+
- From source: Node.js 22.5 or later (uses the built-in `node:sqlite` module). The desktop app bundles its own Node.js.
- The agent CLIs you want to use, installed and signed in: Claude Code, Gemini CLI, OpenAI Codex CLI

### macOS Prerequisites

When installing OrcheDev on macOS, ensure that **Xcode Command Line Tools** are installed before running `npm install`:
```bash
xcode-select --install
```
This is required because the terminal PTY dependency (`@homebridge/node-pty-prebuilt-multiarch`) compiles native bindings from source on Darwin if prebuilt binaries are unavailable for the specific architecture.

## Uninstalling

- **Windows:** Go to **Settings → Apps → Installed apps → OrcheDev → Uninstall**. The uninstaller removes the app, the temporary session files, and the Gemini extension. Checking **Delete the application data** also removes `~/OrcheDev` (database, workspaces, logs). Your project folders and `.workbench_cli_sessions` are never touched.
- **macOS:** Open **Settings** in OrcheDev and click **Remove external integrations** (under External system integrations), then drag `OrcheDev.app` to the Trash. Delete `~/OrcheDev` if you wish to remove your user data.

## Website

The source of [orchedev.com](https://orchedev.com) lives in [`website/`](website/): plain HTML, CSS and JavaScript with no build step, in the same design language as the app. Netlify deploys it from this repo using [`netlify.toml`](netlify.toml) whenever `website/` changes on `main`. The download buttons always point to the latest GitHub release.

## Documentation

Project architecture, implementation reports, testing notes, and development documentation are maintained in the `research/` directory.

## FAQ

**Does OrcheDev send my code anywhere?**
No. OrcheDev itself only listens on your own computer (`127.0.0.1`) and keeps its data in `~/OrcheDev`. Your agents talk to their own providers exactly as they do when you run them in a normal terminal.

**Do I need API keys?**
No. OrcheDev uses the CLIs you already have installed and signed in: Claude Code, Gemini CLI, Codex. Your existing plans and limits apply.

**Can I use it with only one agent?**
Yes. One Claude Code terminal still gets you named tasks, the queue, approvals, activity glow and usage meters. Add a second agent when you want to hand work off.

**What happens if I close the app while agents are working?**
The terminals stop. Queued tasks, the task history and undelivered reports are kept and pick up again at the next start.

**Why does Windows or macOS warn me when I first open it?**
The installers aren't code-signed yet; see the [code signing policy](CODE_SIGNING_POLICY.md). On Windows choose **More info → Run anyway**. On macOS run `xattr -cr /Applications/OrcheDev.app` once. Open Anyway alone may not cover the bundled Node. Updates are signed with OrcheDev's own key, and the app refuses any update that doesn't match.

**Is it free?**
Yes. The app is free to download, and its source is on GitHub under the Apache License 2.0 (see [License](#license)).

## Privacy and code signing

- [Privacy policy](PRIVACY.md): OrcheDev has no telemetry. The only request it makes on its own is the update check to GitHub.
- [Code signing policy](CODE_SIGNING_POLICY.md): how Windows releases are built and verified. Windows installers are currently unsigned; updates are verified with OrcheDev's own minisign key.

## Contributing

Contributions, bug reports, and suggestions are welcome. Please open an issue before making substantial architectural changes.

## License

Copyright 2026 Ashish Jeevanesan and contributors. Created and maintained by Ashish Jeevanesan, with contributions from James Joseph (see [CONTRIBUTORS.md](CONTRIBUTORS.md)).

OrcheDev is licensed under the [Apache License, Version 2.0](LICENSE). You may use, study, modify and share it under the terms of that license. Copies must keep the copyright notice and the [NOTICE](NOTICE) file, and modified files must say they were changed.

The name **OrcheDev** and the OrcheDev logo identify the official project and are not licensed. Modified versions must use a different name and logo, and must not present themselves as the official OrcheDev. Official releases are published only from this repository and [orchedev.com](https://orchedev.com).

Versions before 0.7.2 were published with an MIT license file. Releases from 0.7.2 onward are under Apache-2.0.

---

**OrcheDev** — a control plane for human-directed AI development.
