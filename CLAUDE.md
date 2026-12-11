# Agent notes for OrcheDev

- To add, cut or ship a release, follow [RELEASING.md](RELEASING.md) exactly.
- When you find or fix a bug, add it to [BUGS.md](BUGS.md) as the next BUG-NNN: what happens, evidence, root cause, fix, and the tests that cover it (with pass counts).
- A fix that touches terminals, sessions or how a CLI is launched is not done until it has been checked against the real CLI (Claude Code, Gemini CLI, Codex) or a fake CLI that behaves like it (full-screen redraws, resize, real exit codes). Tests that only stub `restartTerminal` or copy UI logic into a harness do not count. Record the live check in the BUGS.md entry.

---

# Project memory (complete context, written 2026-12-11 before the dev PC was wiped)

Read this whole section at the start of any session on a new machine. It's the single place that records who, what, where, the decisions, and the state of the work. Details live in the files it links.

## 1. People and roles
- **Ashish Jeevanesan**: author and owner. GitHub `Ashish-Jeevanesan`. Commits use the **repo-local** identity `Ashish Jeevanesan <ashishj0909@gmail.com>`. Set it with `git config user.name` / `git config user.email` **in this repo only**, never globally, and never commit with any other identity.
- **James Joseph**: contributor (22 commits, Nov 2026; about 6% of lines). Credited in `NOTICE`, `CONTRIBUTORS.md`, `package.json`, `Cargo.toml`, README and website. **Not** in any code-signing roles, by Ashish's choice.
- **Agents inside OrcheDev:**
  - **Apollo** = the Claude Code terminal (id `claude`): designs, reviews, verifies.
  - **Atlas** = the Gemini CLI terminal (id `gemini`): implements only.
  - The process is in `docs/HANDOFF-apollo.md` §0.1, and the rules are in `GEMINI.md` → "Design rules".

## 2. What OrcheDev is
- A local-first desktop workbench that runs AI coding-agent CLIs (Claude Code, Gemini CLI, Codex, any terminal) side by side.
- Agents delegate tasks to each other by name through MCP tools and a durable SQLite queue. The human approves and reviews.
- Tagline used on the site and in GitHub: "Plan. Delegate. Execute. Review."
- Website: https://orchedev.com. Netlify builds it from `website/` on every push to `main`. The domain is from Hostinger.
- Repo: https://github.com/Ashish-Jeevanesan/orchedev (public). Licence **Apache-2.0** from 0.7.2, copyright Ashish Jeevanesan and contributors. `NOTICE` keeps the MIT notice for code from before 0.7.2. The OrcheDev name and logo are **not** licensed.
- Motivation: inspired by October.dev (too heavy and choppy). OrcheDev is meant to be lighter and smoother. Its niche against Orca (stablyai/orca, Electron, PostHog telemetry) is human-in-the-loop, **no telemetry**, lightweight.
- Ashish doesn't plan to sell it, but wants it to stay his own creation.

## 3. Architecture (v0.9.1)
- `src-tauri/`: **Tauri 2** shell (Rust, about 1.3k lines).
  - Starts the bundled Node (`binaries/node`) on `app/server/launcher.js`.
  - The server prints `ORCHEDEV_READY {port, token}` on stdout; closing stdin shuts it down.
  - Other server→Tauri lines: `ORCHEDEV_NOTIFY`, `ORCHEDEV_CHECK_UPDATES`, `ORCHEDEV_INSTALL_UPDATE`.
  - Tauri's signed updater uses `latest.json` with minisign `.sig` files.
  - NSIS installer for Windows, DMG for macOS (Apple Silicon only).
  - macOS: `entitlements.plist` with the JIT entitlements; see BUG-039.
- `server/`: **Node 22.5+** server (about 18k lines).
  - Listens on 127.0.0.1 only, port 0, token auth.
  - About 55 HTTP routes, plus WebSockets `/ws/events`, `/ws/terminal(s)`.
  - Terminals through node-pty.
  - Database: `node:sqlite` at `<data>/data/orchedev.db`.
  - Logs: `<data>/logs/workbench.log` and `desktop.log`. The desktop data folder is `~/OrcheDev`.
  - Key files: `server.js`, `terminal_manager.js`, `intercom_service.js` (task state machine), `work_dispatcher.js`, `transcript_mirror.js`, `worker_sessions.js`, `gemini_approval_policy.js` / `gemini_guard_policy.js` (Sleep Mode safety), `mcp/workbench_mcp_bridge.js` (one per agent), `hooks/agent_hook.mjs` (Claude hooks and statusline).
- `public/`: the UI (about 7.6k lines of JS, xterm), served by the server into the WebView.
- **How the CLIs are integrated:**
  - Gemini gets OrcheDev through `~/.gemini/extensions/orchedev-workbench/gemini-extension.json`. Not `settings.json`: Gemini rewrites that file from a snapshot (BUG-013).
  - Claude gets `--mcp-config` and `--settings` files in `%TEMP%` (`orchedev_claude_*_<port>.json`).
- **Features shipped:**
  - named agents;
  - activity glow;
  - usage meters;
  - Sleep Mode (Gemini YOLO with guard policy);
  - Hibernate;
  - memory caps;
  - fresh session per task, with handoffs and context %;
  - chat mirror;
  - onboarding, guided tour and "What's new";
  - direct-prompt recording (BUG-044);
  - privacy toggle for update checks.

## 4. Setting up a fresh machine
1. Install Git, **Node.js 22.5+** (nvm-windows was used before: `C:\nvm4w\nodejs`), Chrome or Edge (the UI tests need one; set `CHROME_PATH` if it's unusual), the Rust toolchain plus **Microsoft C++ Build Tools** (only to build the Tauri app locally; CI builds releases anyway), and the agent CLIs: `npm i -g @google/gemini-cli` and Claude Code (native installer, `~/.local/bin/claude`).
2. `git clone https://github.com/Ashish-Jeevanesan/orchedev.git`, then **set the repo-local identity** (section 1), then `npm install`.
3. Run from source: `npm start` (browser mode). Tests: `node tests/<file>.js`. The release gate is the `TEST_GATE` list in `scripts/release.mjs`.
4. Gemini sign-in:
   - if `GOOGLE_CLOUD_PROJECT` points Gemini at an organisation's Code Assist licence, a 403 `SUBSCRIPTION_REQUIRED` means that licence lapsed, not an OrcheDev bug;
   - for a personal setup, leave `GOOGLE_CLOUD_PROJECT` unset and sign in with a personal Google account (`/auth`).
5. Install the desktop app from the latest GitHub release if you want the packaged version. Its data folder is `~/OrcheDev`.

## 5. Secrets and keys (names and places only; never put values in the repo or in chat)
- **Updater signing key:** `~/.tauri/orchedev-updater.key` on the old PC, with an empty password.
  - The same key is stored as the GitHub Actions secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, so CI releases keep working without the local file.
  - **Keep an offline backup** (password manager or encrypted drive). If this key is lost, installed apps can never auto-update again; every user would have to reinstall by hand. The public key is in `tauri.conf.json`.
- Never commit: `.workbench/`, `data/`, `.gemini/`, session files, tokens, profiles, `*.key`.
- Future: an Android release signing key (mobile plan) goes in GitHub secrets. The Apple Developer account (US$99/yr) is needed for macOS notarization and iOS.

## 6. Releasing (summary; `RELEASING.md` is the authority)
- Write notes under `## [Unreleased]` in `CHANGELOG.md` and commit them.
- Then run `npm run release -- --dry-run`, then `npm run release -- patch|minor`. That runs the full gate, bumps every version file, commits `release: vX`, tags and pushes.
- GitHub Actions (`.github/workflows/release.yml`):
  - builds Windows (x64 NSIS) and macOS (aarch64 DMG);
  - checks update signing and that every file parses;
  - on macOS, **starts the built app's Node and server and waits for `ORCHEDEV_READY`**;
  - then publishes the release with `latest.json`.
- The script refuses a dirty tree: `git stash push -u -- <agents' in-progress files>`, release, then `git stash pop`. Never commit unfinished agent files just to pass that check.
- **Tags are permanent.** A failed release gets the next patch number (0.9.0 failed in CI, so it was 0.9.1). Never move or force-push a tag. Never force-push at all.
- Commit messages written from PowerShell: write the message file as UTF-8 **without** BOM and use `git commit -F`.
- Commit trailer used by Claude sessions: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: <session url>`.
- Release history: 0.3.x → 0.4.0 → 0.5.0 → 0.6.0 → 0.7.0 (broken UI, BUG-023) → 0.7.1 → 0.8.0 (Mac didn't start, BUG-039) → 0.9.0 (not published; CI check bug) → **0.9.1 (current, 2026-12-10)**. BUG-044 and BUG-045 are on `main` after 0.9.1 and not released yet.

## 7. Platform notes users hit
- **Windows:** installers are **unsigned**, so SmartScreen shows "More info → Run anyway". SignPath Foundation **declined** the application on 2026-12-08 (not enough public visibility). Decision: stay unsigned and reapply after the launch builds reputation. Certum Open Source (about €69/yr, shows "Open Source Developer, <name>") is the paid fallback. Azure Artifact Signing doesn't take individuals outside the US and Canada. Paid SignPath is too expensive.
- **macOS:** not notarized. Users run `xattr -cr /Applications/OrcheDev.app` once; "Open Anyway" alone doesn't clear the bundled binaries.
  - v0.8.0 crashed on every Mac (`Trace/BPT trap: 5`: hardened runtime without the JIT entitlement). The 0.8.0 workaround was `codesign --force --deep --sign - /Applications/OrcheDev.app`, rerun after each update.
  - Fixed from 0.9.0 (entitlements, plus a CI start check). Still to confirm: a clean 0.9.1 DMG install on the test Mac starts with no `codesign` step.
- **Gemini licence:** see section 4.

## 8. Bugs and work state (2026-12-11)
- `BUGS.md` is the single work queue: BUG-001 to BUG-045. BUG-029 (SignPath CI signing) and BUG-032 (GitHub 2FA) were **removed** at Ashish's request; he handles them outside the app.
- **BUG-001 to BUG-030:** fixed and released by 0.8.0.
- **BUG-031 and BUG-033 to BUG-043:** fixed and released in 0.9.x. Some Status lines still say "Open" and need updating to "Fixed in 0.9.0". Real-CLI and installed-app live checks are still owed for 036, 037, 041 and 042, and the Mac check for 039.
- **BUG-044** (record prompts typed directly into terminals) and **BUG-045** (a test inheriting `ORCHEDEV_INSTANCE_ID`): committed to `main` (`d2c3cff`, `939196b`), not released yet. Still owed: the real-Gemini check, and the desktop steps after the next release.
- Agents' working notes: `docs/HANDOFF-apollo.md` (§0 = current state) and `docs/handoff-tools/`.
- Designs for each bug are in `docs/design/BUG-NNN-design.md`.

## 9. Decisions and roadmap
- **Public launch**: Claude AI community, LinkedIn, X, Threads, Reddit, Hacker News and others, **after** the features feel complete **and** a proper security scan. Planned "launch kit" (posts per platform, list of subreddits) after that scan.
- **Rust backend**: planned **after** the launch, in phases. Phase 1 is a Rust MCP bridge and hook binary. The Node server keeps shipping until Rust passes the same tests. Full plan, test strategy and lessons learned: `docs/design/RUST-MIGRATION-design.md`.
- **Mobile approvals**: an Android app first (iOS later), approve and reject only.
  - **Tailscale only, no relay**: the listener binds to the Tailscale IP only.
  - **Passkey** login (RP ID `orchedev.com`, via `assetlinks.json`), with **24-hour sessions**.
  - Assumes a **personal laptop**.
  - Plan: `docs/design/MOBILE-APPROVALS-design.md`.
- **Proposed, not yet logged** (waiting for Ashish's go-ahead):
  - **"Pause all"**: stop agents mid-step and hold the queue without quitting (about 2–3 days of agent work).
  - **"Save and power off / resume"**:
    - close while idle: quit;
    - close while busy: Save and power off (stop agents at once, auto-generated handoff for each running task, record CLI session IDs), or Power off without saving;
    - next start: "Resume where you left off?" Resume (resume the CLI session if its file exists and is a sane size, else fresh session plus handoff; tasks continue rather than restart) or Start fresh;
    - crash recovery the same way;
    - everything stays local.

    About 1.5–2 weeks, reusing BUG-041's auto-handoff (`server/server.js`, `source: 'auto_generated'`), session resume (BUG-018, BUG-037) and re-queue on restart (`resumeInterrupted`).

    Why not just resume CLI session IDs: that alone (about 3–5 days) would still re-type tasks from the start, resume huge sessions (36 MB Gemini chats, 1 GB Claude memory) and fail when a session file has vanished.
- **Idea parked:** a read-only mobile web page (PWA). It was replaced by the Android plan above.
- Caveman (a plugin) was removed from Ashish's machine earlier; nothing in OrcheDev depends on it.

## 10. Lessons that cost real time (full list: `RUST-MIGRATION-design.md` Part C and `GEMINI.md` design rules)
- CI must **launch the built app** on every OS before publishing (0.7.0, 0.8.0). A new CI check must itself be run against a real build (0.9.0).
- Tests must never touch the real profile, the real `%TEMP%` or the live app. Isolate HOME, USERPROFILE, GEMINI_CLI_HOME and TEMP; use the stub CLI; the gate has a real-profile snapshot guard (BUG-027, BUG-034).
- Windows:
  - never copy a live file (it locks it: BUG-040, EBUSY);
  - normalize `\\?\` and short 8.3 (`ABCDEF~1`) paths;
  - compare paths case-insensitively;
  - port 0 means a new origin each launch, so `localStorage` is lost (BUG-030).
- Sleep and wake affects heartbeats and timeouts (BUG-036): choose wall clock or monotonic clock deliberately.
- Gemini behaviours:
  - rewrites `settings.json` (BUG-013);
  - exit code 199 means it relaunched itself (BUG-042);
  - rejects nested-quantifier regexes (BUG-026);
  - its sessions grow without limit (BUG-041);
  - a 403 licence error isn't ours.
- Process: "VERIFIED" means it ran. Reports must match `git status`. A test must be able to fail (mutation-check it). Never edit the user's lines in BUGS.md. Stop work after a timeout. Ask before big downloads or installs (an agent once pulled 2.3 GB of `xwin` SDKs into `~/.xwin`).
