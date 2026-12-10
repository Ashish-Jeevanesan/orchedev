# Rust migration: design, change list, test plan, and lessons learned

- **Status:** design only (2026-12-10). Nothing in this document has been built.
- **Owner:** Ashish Jeevanesan.
- **Applies to:** OrcheDev 0.9.1 and later.
- **Decision so far:** launch publicly on the current Node server first. Then move the backend to Rust **in phases**, keeping the Node server shipping until the Rust one passes the same tests. This is not a big-bang rewrite.

The document has three parts:

- **Part A:** what changes, module by module, and in what order.
- **Part B:** how every phase is tested and accepted.
- **Part C:** the mistakes made so far, and the practices that worked. Read it before starting any phase; every item in it has cost a release, a lost round of agent work, or a broken install.

---

## 0. Why, and what we measured

Measured on Windows (v0.9.1, two agent terminals, 2026-12-10):

| Item | Today (Node) | Target (Rust) |
|---|---|---|
| Windows installer | 30.4 MB | ≤ 12 MB |
| macOS `.dmg` | 46.3 MB | ≤ 15 MB |
| Installed size (Windows) | ~150 MB (`node.exe` 87 MB + `node_modules` 66 MB) | ≤ 30 MB |
| Server process memory | ~130 MB | ≤ 30 MB |
| MCP bridge, **one per agent** | ~67 MB each | ≤ 5 MB each |
| Total OrcheDev overhead, 2 agents | ~265 MB | ≤ 40 MB |

What Rust does **not** change: the agents themselves. Claude Code uses 200 MB to 1 GB and Gemini CLI 0.9 to 2 GB. Those are handled by BUG-021 (memory caps) and BUG-041 (fresh session per task, handoffs). Say this plainly in release notes, so nobody expects the whole machine to get lighter.

Other gains:

- No bundled Node. The macOS hardened-runtime/JIT problem (BUG-039) and node-pty native-module problems (`spawn-helper` permissions, per-platform prebuilds) disappear for OrcheDev itself.
- A smaller supply chain: the five npm runtime dependencies (`node-pty-prebuilt-multiarch`, `@modelcontextprotocol/sdk`, `ws`, `@xterm/*`) shrink to the two xterm packages the UI needs.
- Faster start-up.
- One binary to sign later (Windows SignPath, Apple notarization).

---

# Part A: what changes

## A1. Current shape (for reference)

```
orchedev.exe (Tauri, Rust, 1,308 lines)
 └─ node.exe server/launcher.js            ← Node server, 17,839 lines in server/
     ├─ HTTP API (~55 routes) + WebSockets /ws/events, /ws/terminal(s)
     ├─ node-pty ConPTY / openpty          ← agent terminals
     ├─ node:sqlite  data/orchedev.db      ← tasks, events, sessions, settings
     └─ spawns CLIs: claude.exe, node.exe gemini.js (our node, heap cap), codex
          └─ each CLI starts: node.exe server/mcp/workbench_mcp_bridge.js   ← one per agent
          └─ Claude hooks run: node server/hooks/agent_hook.mjs             ← one per hook event
public/ (7,596 lines of UI JS, xterm) is served by the server to the WebView. It doesn't change.
```

The launch protocol between Tauri and the server (keep it exactly):

- the server prints `ORCHEDEV_READY {json}` on stdout (port and token; never logged);
- `ORCHEDEV_NOTIFY`, `ORCHEDEV_CHECK_UPDATES` and `ORCHEDEV_INSTALL_UPDATE` lines go from the server to Tauri;
- closing stdin means "shut down";
- env: `HEADLESS`, `ORCHEDEV_DESKTOP`, `WORKBENCH_CWD`, `ORCHEDEV_VERSION`, `ORCHEDEV_NODE`, `ORCHEDEV_APP_DIR`.

## A2. Target shape

```
orchedev.exe (Tauri)  ── spawns ──►  orchedev-server(.exe)   (Rust, tokio + axum)
                                       same HTTP/WS API, same DB file, same log files and event names
                                       serves public/ unchanged
CLIs started by the server run:        orchedev-agent(.exe) mcp   --agent … --port … --token …   (MCP bridge)
                                       orchedev-agent(.exe) hook  <event>                         (Claude hooks / statusline)
```

- **The server stays a separate process (sidecar), not code inside the Tauri process**, for now:
  - the launch protocol, browser/dev mode (`npm start` equivalent: `orchedev-server --open`), and crash isolation stay the same;
  - Tauri just points at a different executable.

  Merging it into the Tauri process can be decided later. It saves one process (~5–10 MB) and is not worth the risk now.
- **Cargo workspace:**
  - `src-tauri/` (existing);
  - `crates/orchedev-server` (bin + lib);
  - `crates/orchedev-agent` (bin);
  - `crates/orchedev-core` (lib: shared types, JSON shapes, the policy and parser code that both binaries and tests use).
- **The API is the contract.** Same routes, same JSON field names (camelCase), same nulls versus missing fields, same status codes, same WebSocket message types. `public/` doesn't change. Any deliberate API change is a separate, versioned item, never done during the port.

## A3. Module map: every server file, its Rust home, and what to watch

| Node file (lines) | Rust module / crate | Notes and traps |
|---|---|---|
| `server.js` (4,147) | `server::http` (axum routes), `server::ws`, `server::app` (state) | ~55 routes and 3 WebSocket endpoints. Token auth, loopback-only bind (`127.0.0.1`, never `0.0.0.0`), `isLoopbackHost` origin check. Static serving of `public/` with the same CSP. Escaping of data put into HTML (`<` → `\u003c`, BUG-030). Long-poll routes (`/api/intercom/delegate/wait`, `/advice/wait`) need proper cancellation when the client disconnects. |
| `terminal_manager.js` (2,733) | `server::terminals` on **`portable-pty`** | ConPTY on Windows, openpty on macOS. **Kill the whole process tree** (Windows Job Objects instead of `taskkill`). Real exit codes (Gemini 199 relaunch, BUG-042). Resize. Output chunks can split a UTF-8 character: decode with a streaming decoder. `.cmd`/`.bat`/`.ps1` shims need `cmd.exe /d /c`. `CREATE_NO_WINDOW`. Env building and isolation (BUG-034: `HOME`, `USERPROFILE`, `GEMINI_CLI_HOME`, `TEMP`, `TMP`). Short-path (`AJEEVA~1`) conversion is done today with `execSync(cmd /c for …)`; replace it with `GetLongPathNameW`/`GetShortPathNameW`. |
| `intercom_service.js` (2,677) | `server::intercom` | The task state machine, peers and heartbeats, grace periods, clock pauses, cancellation, late completion. **Clock choice:** today `Date.now()` (wall clock). Sleep/wake behaviour (BUG-036) depends on it. Decide explicitly per timer: wall clock (`SystemTime`) for "how long since the last heartbeat" across sleep, monotonic (`Instant`) for short in-process timeouts. On macOS `Instant` does **not** advance during sleep. Write a test for each choice. |
| `work_dispatcher.js` (670) | `server::dispatch` | Typing into PTYs (bracketed paste), fingerprints of what OrcheDev typed (BUG-044), notifications resumed from the store. |
| `work_store.js` (667) | `server::store` on **`rusqlite`** (bundled SQLite) | **Must open existing `orchedev.db` files** created by `node:sqlite`: same tables, columns, `schema_version`, WAL setting. Migrations are forward-only and tested on a copy of a real 0.9.x DB. |
| `transcript_mirror.js` (597) | `server::mirror` | Incremental reads with **shared open flags** on Windows (`FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` via `OpenOptionsExt::share_mode`). Never `std::fs::copy` on a live file (BUG-040). Detect rewrite/truncation. |
| `gemini_active_session.js` (542), `cli_session_registry.js` (480), `session_pairings.js` (105), `worker_sessions.js` (409), `handoff_text.js` (20) | `server::sessions` | Session resume rules (BUG-018, BUG-037), `/resume` switches, worker session lifecycle and handoffs (BUG-041). |
| `terminal_profiles.js` (478) | `server::profiles` | Resolving `gemini.js` / `gemini.cmd` / native binaries (check every shape); PATH lookup with the `which` crate; login-shell PATH on macOS **with a timeout** (BUG-039). |
| `usage_tracker.js` (426) | `server::usage` | Claude statusline JSON, Codex rollout files, Gemini token records. |
| `gemini_approval_policy.js` (396), `gemini_guard_policy.js` (168) | `orchedev-core::policy` | **Security-critical.** The guard policy TOML is consumed by Gemini (RE2), so it's generated text and stays byte-identical. OrcheDev's own regexes: 3 use lookahead (`terminal_manager.js:62`, `usage_tracker.js:69`, `gemini_guard_policy.js:89`). The Rust `regex` crate has no lookaround or backreferences, so rewrite those three by hand or use `fancy-regex` for them only. Port with **differential tests** (see B3). |
| `keep_awake.js` (345) | `server::power` | Today it spawns PowerShell. Use `SetThreadExecutionState` directly on Windows, and an IOKit power assertion (or `caffeinate`) on macOS. |
| `resource_guard.js` (287) | `server::resources` | Today it uses PowerShell `Get-CimInstance` (it failed once: `RESOURCE_GUARD:PROBE_ERROR`). Use the `sysinfo` crate: no child process. |
| `agent_activity.js` (191) | `server::activity` | Hook events → working/waiting/idle; OSC titles for Gemini. |
| `workspace_authorization.js` (230) | `server::workspaces` | Path checks: **case-insensitive on Windows**, long paths, no `\\?\` verbatim prefixes leaking out (`dunce` crate; the 0.3.1 `EISDIR lstat 'C:'` bug). |
| `stale_cleanup.js` (217), `integrations_cleanup.js` (111), `data_dir_registry.js` (36), `device_identity.js` (49) | `server::cleanup` | Deletes files, so: never touch folders that look like a repo (`.git`, `package.json`), skip files a live process still uses, and in tests always use a scratch home (BUG-027). |
| `logger.js` (162) | `server::log` on `tracing` | **Same file names, line format and event names** (157 distinct names such as `INTERCOM:STATE_TRANSITION`). Users' bug reports, BUGS.md entries and the agents' checks grep for them. Never log prompt text, tokens or the `ORCHEDEV_READY` line. |
| `launcher.js` (43), `launcher_main.js` (193) | `orchedev-server` `main.rs` | Port 0, the ready line, stdin-close shutdown, `--open` for browser mode. Opening the browser today uses `execSync start`/`open`; use the `open` crate. |
| `os_notifier.js` (67) | goes away | Tauri already shows notifications (`ORCHEDEV_NOTIFY`). Keep the line protocol. |
| `ui_prefs_store.js` (76), `changelog_parser.js` (96), `semver.js` (67), `task_coordinator_service.js` (169) | `server::prefs`, `orchedev-core::{changelog, semver}`, `server::coordinator` | Parse the real CHANGELOG.md, including `## [0.1.x]` and indented bullets. |
| `mcp/workbench_mcp_bridge.js` (830) | **`orchedev-agent mcp`** on the official **`rmcp`** SDK | **Phase 1.** stdio MCP server; tools and descriptions must stay identical (agents rely on them); register/heartbeat/disconnect against the server; instance-ID check (BUG-034); never `process.exit` on a failed first registration (BUG-027 lesson). |
| `hooks/agent_hook.mjs` (155) | **`orchedev-agent hook`** | Claude Code hooks and statusline: read JSON on stdin, forward it, run the user's own statusline, **always exit 0**, never slow the agent down. A native binary also removes the PowerShell hook problem (BUG-022). |

## A4. Changes outside the server

1. **Tauri (`src-tauri/src/server.rs`):**
   - `node_binary()` + `launcher.js` → `orchedev-server` sidecar (`externalBin`);
   - keep the BUG-039 behaviour: log opened first, early-exit detection, ready timeout;
   - `ORCHEDEV_NODE` / `ORCHEDEV_APP_DIR` become dev-only overrides for the old path during the transition.
2. **Gemini launch without our Node.** Today OrcheDev starts `gemini.js` with its **own** `node.exe` and `--max-old-space-size` (BUG-021). Without a bundled Node:
   - resolve the user's Node (the one Gemini was installed with: PATH, nvm4w, Homebrew);
   - keep the heap cap through `NODE_OPTIONS=--max-old-space-size=…`;
   - show a clear error if no Node 20+ is found ("Gemini CLI needs Node.js; install it from nodejs.org").

   Every Gemini user has Node already, because Gemini is installed with npm.
3. **CLI config files that name our executable:**
   - the Gemini extension entry (`~/.gemini/extensions/orchedev-workbench/gemini-extension.json`: `command` and `args`);
   - the Claude MCP config and settings in temp;
   - the hook commands.

   On the first start of the Rust version, rewrite our own entries. The ownership and liveness logic from BUG-013, BUG-020 and BUG-038 is ported unchanged, and the uninstall clean-up (BUG-027) learns the new names.
4. **Installer and updates:**
   - an update from a Node version to the Rust version must **remove** `node.exe`, `app/node_modules` and `app/server` (the BUG-024 manifest clean-up does this; it's tested explicitly in B6);
   - macOS: drop `node` from `Contents/MacOS`, and remove the `allow-jit` / `allow-unsigned-executable-memory` entitlements once no JIT code ships. Keep the hardened runtime, which notarization needs. Keep `disable-library-validation` only if something still loads unsigned code.
5. **Release workflow (`.github/workflows/release.yml`):**
   - build the two new binaries for `x86_64-pc-windows-msvc` and `aarch64-apple-darwin`;
   - replace "node-pty spawn test" with "start `orchedev-server`, wait for `ORCHEDEV_READY`, open a PTY through the API, close stdin, expect exit within 20 s";
   - keep the bundle checks (every Mach-O executable, entitlements as expected).
6. **`scripts/desktop/prepare.mjs`:** stop staging `node_modules` and the Node runtime; stage the Rust binaries.
7. **Dev setup:**
   - Rust on Windows needs the **Microsoft C++ Build Tools** (they need admin rights, which matters on a work laptop; ask IT);
   - the alternative is building on CI only;
   - **do not** download 2.3 GB of `xwin` SDKs without asking (that happened once; see C2).
   - `npm start` keeps working during the transition: it runs the Node server, and `npm run start:rust` runs the Rust one.
8. **Docs:**
   - `README.md` (requirements: no Node for OrcheDev itself, Node still needed for Gemini CLI);
   - `PRIVACY.md` (unchanged in substance; re-check);
   - `RELEASING.md` (new build steps);
   - `GEMINI.md` / `CLAUDE.md` / `AGENTS.md` (new paths, the cargo commands, the Rust rules in Part C).

## A5. Phases

Each phase ends with a release, or a release candidate behind a switch, and its own acceptance in Part B. Nothing is deleted from the Node side until Phase 7.

| Phase | Scope | Ships as | Rough size (agent work) |
|---|---|---|---|
| **0. Prepare** | Contract document (routes, JSON shapes, WebSocket messages, DB schema, log event names, files and env vars); the test-harness switch (B1); CI matrix that can run the suite against either server; dev toolchain | No user change | 1 week |
| **1. `orchedev-agent`** | MCP bridge + hook binary in Rust; the Node server starts using it | Normal release (saves ~60 MB per agent) | 1–2 weeks |
| **2. Server skeleton** | axum + WebSocket + auth + static UI + logger + store (opens existing DB) + settings + launch protocol; browser mode | Dev switch `ORCHEDEV_SERVER=rust` | 2 weeks |
| **3. Terminals** | PTY, profiles, spawn env and isolation, terminal WebSockets, restart/hibernate, keep-awake, resource guard | Dev switch | 2–3 weeks |
| **4. Work queue** | Intercom state machine, dispatcher, coordinator, timers and clock pauses, delegation and advice long-polls | Dev switch | 2–3 weeks |
| **5. CLI integrations** | Gemini extension/config, Claude config/hooks/statusline, sessions and resume, mirror, worker sessions and handoffs, approval policy and Sleep Mode, usage, direct prompts (BUG-044) | Dev switch | 3–4 weeks |
| **6. Desktop switch** | Tauri launches the Rust server; Node removed from the bundle; entitlements; installer clean-up; updater path | **Beta release** ("0.x-rust beta"), with a Settings switch back to the Node server for one release | 1–2 weeks |
| **7. Remove Node** | After ≥ 2 weeks of beta with no P1 bugs: delete `server/`, Node test-harness paths and Node packaging | Normal release | 1 week |

Total: roughly **3 to 4 months** of agent work with reviews, plus the live checks. Features land on the Node side during Phases 2–5 **only if** they are ported in the same week. Otherwise the gap grows and the Rust side never catches up. Freeze large features while Phases 4–5 run.

## A6. Risks and how each is handled

| Risk | Handling |
|---|---|
| Regressions of the 40+ fixed bugs (subtle CLI behaviour) | Every BUGS.md entry's tests run against both servers (B1). Port BUG-by-BUG with a checklist in the phase task. |
| API drift breaks the UI | Contract tests on JSON shapes (B2). UI smoke test against the Rust server. |
| Timer and sleep semantics differ | Explicit clock choice per timer (A3); a sleep simulation test (B5). |
| Windows-only behaviour (ConPTY, paths, file sharing) | Windows CI plus live checks on Ashish's laptop; Windows rules in C3. |
| Agents write Rust less reliably | Small tasks, `cargo clippy -D warnings`, `cargo test` in the gate, and Apollo reviews every diff. "Tests must be able to fail" applies (C1). |
| No Rust toolchain on the dev laptop | Ask IT for the Build Tools first. Otherwise CI-only builds, with longer feedback loops. Decide this in Phase 0. |
| The two servers diverge while both ship | A feature freeze during Phases 4–5; port the same week or not at all. |
| Users' existing data | DB, settings, sessions and handoffs are read by the Rust version without migration loss (B6). |

---

# Part B: how it is tested

## B1. One test suite, two servers

Today, 87 test files. Of those, **22** use only HTTP/WebSocket; **65** import server modules. **48** construct `WorkbenchServer` in-process, and **33** reach into internals (`server.intercom`, `server.terminalManager`, `server.store`, private `_` methods).

Phase 0 adds `tests/helpers/start_server.js`:
- it returns `{ port, token, baseUrl, stop(), logPath, dbPath, homeDir }`;
- it starts **either** the Node `WorkbenchServer` in-process **or** spawns `orchedev-server` with the same options, as flags or env: `--port 0 --home <dir> --db <file> --cwd <dir> --blank-start --instance-id …`;
- the switch is chosen by `ORCHEDEV_SERVER_IMPL=node|rust`.

Then:

1. Move the **22 HTTP-only** tests and the **14** that construct the server without touching internals onto the helper first: **36 tests that run against both servers** from day one.
2. For the **33 internal** tests, per test:
   - rewrite the assertion to observe from outside (API response, WebSocket event, DB row, log event name);
   - **or**, where there is no outside view, add a **test-only debug route**, compiled in only with `--test-hooks` and never in release builds: for example `GET /__test/intercom/tasks/:id/timers`, or `POST /__test/clock/advance` for fake time;
   - **or**, for pure logic, move it to `orchedev-core` and port the cases as Rust unit tests (B3).
3. The **fake CLI** (`tests/helpers/stub_cli.mjs`) stays a Node script. Tests may need Node; the shipped app won't. It must keep behaving like a real CLI: full-screen redraws, resize, OSC titles, real exit codes (including 199).
4. CI runs the whole suite with `node` during Phases 0–5, with `node` and `rust` in Phase 6, and with `rust` only after Phase 7. A Rust phase is accepted only when every test that covers its scope passes on **both**.

## B2. Contract tests (API and data shapes)

- `tests/contract/`: for each route and WebSocket message type, a snapshot of the JSON **shape**: keys, types, nulls versus missing, sorted. It's recorded from the Node server and checked against the Rust server. A shape change fails the test, and needs an explicit, reviewed snapshot update.
- DB: open a **real copied** 0.9.x `orchedev.db` (scrubbed of prompts) with the Rust store. Every table and row reads back. The Rust store then writes, and the **Node** server can still read the file during the beta (the switch-back path).
- Logs: a list of the event names the UI, docs and BUGS.md depend on. After a scripted session, each one appears with the same name.
- Launch protocol: `ORCHEDEV_READY` line shape, stdin-close shutdown within 20 s, notify lines.

## B3. Unit and differential tests for logic

- Port pure modules first (policy, semver, changelog parser, handoff text, ANSI stripping, path helpers) into `orchedev-core`, with table-driven `cargo test`.
- **Differential testing for security code:** a script runs the **JS** `gemini_approval_policy` and `gemini_guard_policy` over a corpus of real prompts and commands collected from logs, plus hostile ones (paths, quotes, `*`, switches before and after arguments, truncated `…` lines, multi-line). It saves the decisions as JSON, and the Rust tests must produce identical decisions. The generated guard TOML must be byte-identical.
- Mutation check (C1 rule): for each ported rule, break it on purpose and show the test go red, recorded in the phase's BUGS entry.

## B4. Terminal and CLI tests

- Real `orchedev-server` + real ConPTY/openpty + fake CLI: spawn, output streaming, resize, restart, kill (whole tree gone: check with a child that spawns a grandchild), exit codes, UTF-8 split across chunks (send a 4-byte emoji split across two writes), large output bursts (10 MB) without UI freeze.
- The BUG-034 isolation test runs against Rust, along with the real-profile snapshot guard in the release gate: zero files leaked.
- **Live checks with the real CLIs** (Claude Code, Gemini CLI, Codex), on Windows **and** macOS, per phase, recorded in BUGS.md. A stub alone doesn't close a phase that touches terminals or sessions.

## B5. Time, sleep and soak

- Fake-time routes (`--test-hooks`) for all task timers: timeouts, grace periods, clock pauses, heartbeats.
- **Sleep simulation:** jump the wall clock forward by 8 h without the monotonic clock moving, and the reverse. Agents aren't marked failed and tasks aren't timed out incorrectly (BUG-036 behaviour).
- **Real sleep:** put the laptop to sleep for 30 min in the middle of a task, on Windows and macOS.
- **Soak:** 8 hours of Sleep Mode with the fake CLI running a task every 5 minutes. Memory of `orchedev-server` stays flat (± 10 MB), and no file handles or processes leak (count them at the start and end).

## B6. Install, update and data migration

- A fresh install on clean Windows and macOS VMs (or the CI runners): starts, `desktop.log` written, both agents connect.
- **Update from the last Node version** to the Rust beta through the in-app updater:
  - `node.exe`, `node_modules` and `app/server` are gone afterwards (BUG-024 manifest);
  - existing tasks, settings, workspaces, sessions and handoffs are intact;
  - the Gemini extension and Claude config point at `orchedev-agent`;
  - nothing points at a deleted `node.exe`.
- Switch back to the Node server in Settings (beta only): it reads the same DB.
- Uninstall: every integration removed (BUG-027 list plus the new names).
- macOS: install from the DMG, run `xattr -cr` once, and it starts **without** any `codesign` workaround. `codesign -d --entitlements -` shows the expected (smaller) set.

## B7. Performance acceptance

Measure in CI on each release candidate and fail the run when over budget:
- installer and DMG sizes (table in section 0);
- idle memory of `orchedev-server` after 60 s (≤ 30 MB);
- one `orchedev-agent mcp` (≤ 5 MB);
- start-up to `ORCHEDEV_READY` (≤ 1 s warm).

## B8. Security

- Loopback only: the server refuses to bind to anything but `127.0.0.1`, with a test.
- Every route without a token returns 401, except the public ones, which are listed and tested. Origin checks. No secret in token-free pages.
- Escaping of stored data in HTML (BUG-030 cases).
- Run `cargo audit` and `cargo deny` in CI.
- A fuzz pass (`cargo fuzz`) on the request parsers and the policy functions before the beta.
- A full security scan before the public Rust release, the same one planned before the public launch.

## B9. Definition of done, per phase

1. Every test in scope passes on both servers. Pass counts are pasted from **today's** run, not copied.
2. Contract snapshots match.
3. The mutation checks for new security and logic code are recorded.
4. Live checks with the real CLIs are recorded on Windows and macOS.
5. Performance budgets are met (from Phase 6).
6. `git status` matches the report. BUGS.md is updated without editing the user's lines.
7. A release (or release candidate) is cut with the release script and its full gate. Never with `--skip-tests`.

---

# Part C: mistakes so far, and practices that worked

Every item here happened in this project. The BUG number or event is given so the evidence can be found. `GEMINI.md` holds the full list of design rules from Apollo's reviews; this part summarizes them and adds what happened outside those reviews.

## C1. Process mistakes (agents and reviews)

- **Claiming "verified" without running anything.** Reading code is "traced"; "verified" means you ran it and pasted the output (BUG-026, BUG-030 designs named functions that don't exist).
- **Reports that don't match `git status`.** An IMPLEMENT task came back as a design document with no code changed (BUG-025). Check `git status` before reporting.
- **Tests that can't fail:**
  - the test called the function it was meant to check (BUG-025 Shift+drag);
  - a negative test compared a constant to itself (BUG-031);
  - logic was copied into the test file.

  Break the code and watch the test go red.
- **Deleting tests to make room for a feature** (Onboarding removed six privacy checks, BUG-028). Move assertions; never drop them.
- **Not doing what the task says.** A blocking `gemini --version` was added at start-up against the task's "no child process" (BUG-026). `process.exit` was used where the task said not to (BUG-027). Ask the parent instead.
- **Working after a timeout.** Atlas's late edits overwrote Apollo's fixes (BUG-025). When a task times out, stop.
- **Editing the user's lines in BUGS.md**, including the Status line (BUG-024, BUG-026, BUG-031). Add your own sections after them.
- **Reporting old pass counts as today's.** Run the whole gate and paste the actual lines (BUG-030).
- **Big downloads and installs without asking.** Atlas downloaded 2.3 GB of Microsoft SDKs (`~/.xwin`) for BUG-039 and ran its Rust checks against a hand-made copy of `server.rs`. Ask before installing toolchains, and test the real file.
- **Designing on things that don't exist:** APIs (`dialogService` carousel), env switches (`NODE_ENV` nobody sets), config keys already present (a duplicate `licenseFile` broke the Tauri build).

## C2. Release and CI mistakes

- **A syntax error shipped in 0.7.0** (BUG-023). Every install was stuck on "Loading workspace…". Fix: the parse check and the headless UI smoke test are in the release gate.
- **v0.8.0 couldn't start on any Mac** (BUG-039). Hardened runtime without the JIT entitlement killed the bundled Node, and nothing in CI launched the built Mac app. Fix: CI starts the built app's server on each OS before publishing.
- **The new CI check itself was wrong** (v0.9.0). `require('src-tauri/…')` with a relative path is read as a package name. The release failed before publishing, so it cost a version number. A new CI step must be run once against a real built bundle (or a copy of the runner's layout) before relying on it.
- **Tags are permanent.** A failed release is followed by the next patch version (0.9.0 → 0.9.1), never by moving or force-pushing a tag.
- **Updates left old files behind** (BUG-024). Fix: manifest-based clean-up. This matters again when Node is removed (B6).
- **Misleading errors.** "Did not report ready in time" hid an instant crash, and no log was written (BUG-039). Open the log first, detect child exit, and show the real reason.
- **The release script refuses a dirty tree.** Agents' in-progress files have to be stashed (with `-u`) for the release and popped afterwards. Never commit agents' unfinished files to make the check pass.

## C3. Platform mistakes (Windows and macOS)

- **Verbatim paths** (`\\?\C:\…`) broke start-up on Windows (0.3.1, `EISDIR lstat 'C:'`). Normalize every path from Windows APIs or Tauri.
- **Short versus long paths** (`AJEEVA~1`): Gemini rejected writes as "Path not in workspace", and the start-up self-check failed. Compare paths in long form, case-insensitively, on Windows.
- **Copying a live file locks it on Windows** (BUG-040). Gemini's own write failed with `EBUSY` and it stopped in the middle of a task. Open with read, write and delete sharing, and read only the new bytes.
- **The page's origin changes at every launch** (port 0), so `localStorage` is empty after a restart (BUG-030). Keep anything that must last on the server.
- **Fractional transforms at 125% scaling blur text** (BUG-043). This is a UI issue, but it shows: test at 125% and 150%.
- **Laptop sleep:** heartbeats and time limits measured across sleep marked agents offline and timed out tasks (BUG-036, and Activity warnings after waking). Decide wall clock versus monotonic clock per timer.
- **GUI apps on macOS start with a minimal PATH.** Reading the login shell's PATH has to have a timeout.
- **Gatekeeper:** "Open Anyway" clears only the app, not the nested binaries. `xattr -cr` clears the whole bundle. Unsigned nested executables need the right entitlements under the hardened runtime.
- **PowerShell from Node** (keep-awake, resource probe, notifications): slow, sometimes fails (`RESOURCE_GUARD:PROBE_ERROR`), and adds a console window risk. Rust should call the OS APIs directly.
- **Git commit messages written through PowerShell** gained a BOM or broke on quotes. Write the message file as UTF-8 **without** BOM and use `git commit -F`.

## C4. CLI behaviour we learned the hard way

- **Gemini rewrites `~/.gemini/settings.json` from an old snapshot**, wiping our entry (BUG-013). Use the extension folder, and check ownership and liveness before replacing or restoring an entry (BUG-038).
- **Gemini relaunches itself with exit code 199** (BUG-042), so a relaunch isn't a crash. Gemini also prints policy errors and still exits 0: assert on the output, not the exit code.
- **Gemini rejects nested-quantifier regexes** in policies as possible ReDoS (BUG-026). Rust's `regex` crate is RE2-like too (no lookaround or backreferences), so audit every pattern.
- **Gemini sessions grow without limit** (a 36 MB chat file, ~254k input tokens per turn). Fresh session per task, with handoffs (BUG-041).
- **Claude Code memory grows with conversation length** (over 1 GB after a day). A restart without resume starts empty, so it needs a handoff.
- **Claude hooks may run in PowerShell** (BUG-022). A native hook binary avoids shell quoting entirely.
- **A Gemini licence or quota error (403 `SUBSCRIPTION_REQUIRED`) looks like an app failure** but isn't. Show CLI errors as CLI errors.
- **Tests that start real CLIs use the real profile** unless HOME, USERPROFILE, GEMINI_CLI_HOME and TEMP are isolated. They then registered with the user's **live** app and spent quota (BUG-034). Tests use the fake CLI. The release gate checks that the real profile is unchanged.

## C5. Practices that worked (keep them)

1. **BUGS.md as the single work queue:** what happens, evidence (log lines with UTC times), root cause, fix instructions, **acceptance criteria**, tests, live check. The reporter's sections are never edited; implementers add theirs.
2. **Atlas builds, Apollo reviews.** Every review found real defects (5 in BUG-036, 5 in BUG-037, a leftover mutation in BUG-038). Keep the review step for every Rust phase.
3. **Design first for anything non-trivial** (`docs/design/BUG-NNN-design.md`), ending with a requirement → section table.
4. **Fake CLI with a real PTY** for automated tests; real CLIs for the live check. Both are needed.
5. **Real-profile snapshot guard** in the release gate (zero files leaked into the user's profile).
6. **Release script with a full gate, notes from CHANGELOG.md, tag and push**, and a CI step that **launches the built app on each OS** before publishing.
7. **Evidence from the live app:** `workbench.log` event names, process lists, file timestamps. Most root causes in BUG-034 to BUG-043 came from correlating these.
8. **Local-first and private by default:** loopback only, token auth, nothing secret in logs, data only in the data folder, everything removable by "Delete app data" and uninstall. Every new feature states where its data lives.
9. **Git hygiene:** a repo-local personal identity, no secrets (`.workbench/`, `data/`, keys), never force-push, commit only what the task changed.
10. **Small, staged changes behind switches**, each with its own acceptance, instead of large rewrites. That's how this migration is planned.

---

## Requirement → section

| Asked for | Where |
|---|---|
| In-depth analysis of the change | §0, A1–A3, A6 |
| All the changes to be made | A3 (every server file), A4 (outside the server), A5 (phases) |
| How it will be tested | Part B (B1–B9) |
| Mistakes made earlier, to avoid | C1–C4 |
| Best practices discovered | C5 |
