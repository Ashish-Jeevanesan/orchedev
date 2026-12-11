# Privacy policy

_Last updated: 7 December 2026. Applies to the OrcheDev desktop app, `npm start` from source, and orchedev.com._

OrcheDev is a workbench that runs on your own computer. **It has no telemetry, no analytics, no accounts and no servers of its own.** It does not collect, sell or share information about you or your work.

## What OrcheDev sends over the network

| What | When | Where it goes | What is sent |
|---|---|---|---|
| **Update check** (desktop app) | About 20 seconds after start, every hour, when you return to the app, and when you choose **Check for updates** | `github.com` (the project's public releases) | A normal HTTPS request for the latest-release file. GitHub sees your IP address and the request; no personal data, project data or usage data is added. If an update is installed, the installer is downloaded from GitHub the same way. |

Nothing else is sent by OrcheDev itself. The workbench server listens only on `127.0.0.1` (your own computer), and every request to it needs a per-session token.

You can turn automatic update checks off at any time in **Settings → Check for updates automatically**.

## Your AI agents

OrcheDev starts the command-line tools you choose, such as Claude Code, Gemini CLI or OpenAI Codex CLI, in terminals you can see. **Those tools talk to their own providers** (Anthropic, Google, OpenAI) under their own terms and privacy policies, exactly as they do when you run them in any other terminal. OrcheDev does not send anything to those providers itself, and it does not read or forward your sign-in credentials for them.

## What OrcheDev stores on your computer

All of this stays on your computer:

- **`~/OrcheDev`** (`%USERPROFILE%\OrcheDev` on Windows), or the folder in `ORCHEDEV_HOME`: the work-queue database (tasks, their history and reports, and prompts you type directly into agent terminals in the `direct_prompts` table, kept for 30 days by default; you can change this retention or turn off keeping their text in **Settings**), saved workspaces, terminal profiles, settings and logs. OrcheDev never sends these prompts anywhere and never writes them to its log files.
- **In each project folder you open:** a `.workbench_cli_sessions` folder with copies of that project's Claude and Gemini conversations, so you can see and resume them from **Sessions**.
- **Temporary files** in your system temp folder: per-terminal configuration for Claude Code (including the per-session workbench token) and OrcheDev's safety-rules file for Gemini. They are replaced each run.

OrcheDev also **reads** files the agent tools keep in your home folder, only to show them back to you: past conversations (for **Sessions**) and usage logs (for the usage meters).

## Changes OrcheDev makes outside its own folders

- While Gemini terminals run, OrcheDev installs a small Gemini extension at `~/.gemini/extensions/orchedev-workbench` so Gemini can reach the workbench. It removes it when OrcheDev shuts down.
- Once, it removes OrcheDev's own old entries from `~/.gemini/settings.json` (left by earlier versions). Nothing else in that file is changed.
- While agents are working, it asks the operating system not to go to sleep (you can turn this off in **Settings**). The screen may still turn off and lock.

### How each item is removed on uninstall

- **On Windows:** Uninstall via **Settings → Apps → Installed apps → OrcheDev → Uninstall**. The uninstaller removes the app, the Gemini extension, and temporary session files. If you check **Delete the application data**, it also removes `~/OrcheDev`. Project folders and `.workbench_cli_sessions` are your project files and are never deleted.
- **On macOS:** Choose **Remove external integrations** under **Settings** in OrcheDev to remove the Gemini extension and temporary session files, then drag `OrcheDev.app` to Trash. Delete `~/OrcheDev` if you wish to remove your data.

## orchedev.com

The website is hosted by Netlify, which keeps standard server logs (such as IP addresses) under its own privacy policy. The download buttons ask the GitHub API, from your browser, for the latest release. The site uses no cookies, analytics or trackers.

## Contact

Questions or concerns: open an issue at <https://github.com/Ashish-Jeevanesan/orchedev/issues>.

Copyright 2026 Ashish Jeevanesan and contributors.
