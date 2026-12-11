# Apollo handoff (started 2026-12-08; section 0 updated 2026-12-09 night)

Read this first in the next session. Apollo = Claude Code terminal in OrcheDev (id `claude`); Atlas = Gemini terminal (id `gemini`).
Project rules live in `CLAUDE.md`, `RELEASING.md`, `BUGS.md`. **Section 0 is the current state**; sections 1–11 are history (older ones describe the old process).

---

## 0. RESUME HERE (2026-12-10)

**Latest (2026-12-11): BUG-044 and BUG-045 committed and pushed to main (d2c3cff, 939196b; 2026-12-11).**
- **BUG-044** (direct prompts):
  - Apollo's design is `docs/design/BUG-044-design.md`; section 10 lists the changes after review. Atlas built it; Apollo fixed the review findings and two design gaps found live.
  - Results: `test_direct_prompts` 105/0; mutations 14/14 caught (runner `<scratchpad>/b44/mut044.cjs`); gate 35 suites, 0 problems.
  - Live check with the real Claude Code: 13/13 (`<scratchpad>/b44/live044.mjs`; run it with cwd = an empty temp folder). Claude must run in a folder it already trusts: a new temp folder shows the trust dialog and Claude exits with "folder isn't trusted".
  - Everything is recorded in BUGS.md (Review / Tests run / Live check).
  - Still owed: the real-Gemini check, and the desktop-app steps 1–5 after a release.
- **BUG-045**: `test_plug_and_play_terminals` inherited the live app's `ORCHEDEV_INSTANCE_ID` and hung. Fixed in the test; 76/0 with the variable set.
- **The gate inside OrcheDev:** until BUG-045 is committed, run it with `env -u ORCHEDEV_INSTANCE_ID`.
- **Clean-up after killed test runs:** a killed run of that suite leaves queued `claude-2` tasks in the repo's `.workbench_tasks.json`; remove them, or later runs fail on FIFO order.
- GEMINI.md: 6 new rules (BUG-044). Ask before committing it.
- Task CORR_1796911873574_3MIUQ timed out (late report sent). Next: check the orchedev.com privacy page after the Netlify redeploy; real-Gemini and desktop-app live checks after the next release.

**v0.9.0 released (2026-12-10 evening, task CORR_1796897467670_S8QUK from Ashish: "commit, push to main and release").** Commits 34fdf12 (BUG-033..043 + onboarding), 2848f2d (notes, README, website), b4d8054 (guards verified on Gemini 0.73.0), f505d23 release: v0.9.0, tag pushed. App check: real server with a temp data folder (`<scratchpad>/release_check.mjs`, never writes %TEMP%/orchedev_session.json): start screen, workspace on the repo, claude+gemini ONLINE, no console errors. GEMINI.md committed and pushed afterwards at Ashish's OK (3ad99ef). **Not committed:** this file, docs/handoff-tools/, the installer preview png, tests/reliability_test_results.json (timing noise). **Next:** watch the CI build; then the real-CLI / installed-app / Mac live checks for 033–043 once Ashish installs 0.9.0, and update the BUGS.md Status lines to "Fixed in 0.9.0".

### 0.1 Process (Ashish, 2026-12-09; replaces the old one)
1. Apollo checks that each bug is real (log, code, a reproduction) before anything else.
2. **Apollo writes every design** in `docs/design/BUG-NNN-design.md`. Atlas does **no** designs.
3. **Atlas only implements**: one `delegate_task` to "Atlas" per bug, pointing at the design. Spell out the scope, the GEMINI.md rules, the exact mutations, and the suites to run. Tell it not to edit other BUGS.md lines or GEMINI.md, and not to commit.
4. **Apollo verifies** when Atlas's report arrives:
   - check that earlier Apollo fixes are still in place (grep);
   - rerun Atlas's suites yourself (its counts have been stale before);
   - review the diff against the design and fix what's wrong;
   - add the missing tests;
   - run the mutations yourself;
   - run the full gate;
   - do the fake-CLI live check;
   - write Review / Tests run (Apollo) / Live check into the bug's BUGS.md entry: append at its end, never change the user's lines, and check that 0 lines were deleted;
   - turn each Atlas mistake into a rule in GEMINI.md → "Design rules".
5. **No commit or push until the whole batch (BUG-033 to BUG-042) is resolved.** Then ask Ashish once about committing and pushing. A push to `main` redeploys orchedev.com. Ask separately before committing GEMINI.md. Fetch and merge `origin/main` before any release.

### 0.2 Batch status (all uncommitted in the working tree)
| Bug | State | Still owed |
|---|---|---|
| 033 (website) | done | live check after the push |
| 034 | done; the cleanup script ran (237 items) | installed-app check after the release |
| 035 Sleep Mode → YOLO within a bound, multi-line in Sleep Mode | **verified** (Apollo fixes; recorded in BUGS.md) | real-Gemini check after the release |
| 036 timeouts / heartbeats | verified (Apollo fixes, gate clean) | real-Gemini check after the release |
| 037 Gemini `/resume` session switch | verified | real-Gemini check after the release |
| 038 | done | – |
| 039 macOS (entitlements, spawn-helper, Rust start header) | **verified** (Apollo fixes; recorded in BUGS.md) | Windows dev-build check needs MSVC tools; Mac check after the release |
| 040 mirror EBUSY + turn-stall detection | verified | real-Gemini check after the release |
| 041 worker session lifecycle (feature) | **Part A and Part B verified** (Apollo fixes; worker_sessions 119/0; A 9/9 and B 12/12 mutations; BUGS.md "Part A review", "Part B review") | real-Gemini check (two tasks → two sessions, old chat file deleted; with `handoffThresholdPct` 30 or `handoffMaxTokens` 50k one handoff, Sessions 2 · Handoffs 1) |
| 043 blurry drawer text (CSS transforms) | **verified** (Apollo: S2a slide check, app.js out-of-scope change reverted; 7/7 mutations; BUGS.md) | desktop app at 125%/100% and Mac after the release |
| 042 exit-199 relaunch kept the task | verified (Apollo fixed the plan being deleted at the first disconnect) | real-Gemini check after the release |

**2026-12-10 afternoon:** 041B came back TIMED_OUT (PC slept 31 min; Atlas then sent a late report). Apollo fixed: two handoff passes at once (now `_runGeminiHandoffs` guard), prompt flag never reset, threshold once per row → once per row and task (design text corrected), parent got the write_handoff text from get_delegation_status, prompt text copied (now `server/handoff_text.js`), raw SQL in the dispatcher (now `WorkStore.setHandoffToSession`), restart racing an approval-mode switch. Mutation runner: `<scratchpad>/mut041b.cjs`. Atlas's files before Apollo's fixes: `<scratchpad>/atlas041b/`. Stability 119/0 ×3; gate **34 suites, 0 problems**, snapshots clean. Batch 033–043 is now resolved. **Next: ask Ashish about committing the batch (and GEMINI.md separately).**

Order from here (2026-12-10, later): 041A and 043 verified → gate → **delegate 041B** (design section 3.7; delegated 2026-12-10 11:58 as `CORR_1796884068566_facc0e2b`, 90 min) → verify → ask about the commit. Gate on 041A+043: 34 suites all pass; the only snapshot flag was `orchedev_gemini_guard_policy.toml` written by the installed OrcheDev app when Atlas restarted (not the tests; checked by running the suite alone). Note: `test_ui_smoke`'s BUG-028 first-run checks live in `test_onboarding_ui.js` check 11 (don't re-add them). Don't stop a mutation run with TaskStop: it leaves the file mutated (happened once with activity_view.js; restored). After a gate run, check `git diff --numstat BUGS.md` deletions stay 8. Old order: **041A (delegated 2026-12-09 late, `CORR_1796840271352_1843123a`, 90 min; wake line is now work_dispatcher.js:552) → 041B** → ask about the commit → release (RELEASING.md) → the real-CLI live checks.

### 0.2c Compiling the real Tauri crate on this machine (2026-12-10)
- Run `<scratchpad>/rcheck.sh`. It runs `cargo check --tests` on the real `src-tauri` with stand-in `cl`/`lib`/`rc` (`<scratchpad>/fakebin`, which write empty objects and valid empty archives), `vswhom_stub.obj`, `rust-lld` and the libraries in `~/.xwin`. Result: 0 errors, 0 warnings. A planted type error in `server.rs` failed the check, so it really covers the file.
- It can't link or run the crate's own tests (`ring` is empty), nor the `#[cfg(unix)]` code. Ashish: don't delete `~/.xwin`; it is needed for this.
- The 043 probe for the real UI (DPR scan, screenshots) is `<scratchpad>/blur_probe.mjs` / `blur_before.mjs`.

### 0.2b BUG-039: verified (2026-12-09, late)
- Atlas's Rust tests ran on a copy, so Apollo moved the std-only start-up code into **NEW** `src-tauri/src/startup.rs` and tested the real file. Fixes and counts are in BUGS.md (BUG-039 Review). Gate: **33 suites, 0 problems**.
- **Rust tests here:** this machine has no `cl.exe`, so the whole Tauri crate can't build (`ring`). The scratch crate `<scratchpad>/startup-test` includes `startup.rs` by `#[path]` and links with `rust-lld` and the libraries in `~/.xwin` (Atlas downloaded them without asking; told Ashish). `server.rs` is not compiled locally: the release build compiles it.
- Open for Ashish: keep or delete `~/.xwin` (2.3 GB) and `~/.gemini/tmp/xwin`; and add a push-time CI job running `cargo test` (Windows and macOS), so a Rust compile error shows up before a release.

### 0.3 BUG-035: done (2026-12-09, 20:10)
- Review, Tests run and Live check are recorded at the end of the BUG-035 entry in BUGS.md (0 lines deleted). The draft `docs/handoff-tools/BUG-035-review-draft.md` is now only a copy and can be deleted.
- Gate after the 035 fixes: **33 suites, 0 problems**, snapshots clean (`test_gemini_sleep_mode` 181/0).
- What Apollo fixed (details in BUGS.md, BUG-035 "Review (Apollo)"):
  1. **Design gap (Apollo's):** a single command line truncated with `…` was not caught. `git status…` matched a safe category, so it was approved even without Sleep Mode. Fix: **NEW** `isTruncatedLine()` in `server/gemini_approval_policy.js`, and the **NEW** reason `command-truncated` for single, multi-line and header forms. Tests P9, P10, P11.
  2. `_geminiAtSafePoint` compared the fake `_now()` with the real `lastOutputAt`, so the quiet check could never fail. It now uses `Date.now()`. New B3 negative checks.
  3. Stronger B2: `SWITCH_OVERDUE` logged once, waits out the real quiet period so only `working` blocks. Stronger B5: a real forced switch at title `action` with an escalated block on record, and the block is cleared.
  4. `public/js/terminal_view.js`: the badge's 30 s timer kept stale `info`; it now restarts on each update. There is no DOM test, so only the syntax suite covers it.
  5. An orphaned `stub_cli.mjs` from a killed test run held a temp folder open. It was stopped and the `orchedev_sleep_b_*` leftovers removed. A run killed by `timeout` leaves stub processes running: after a killed run, check with `Get-CimInstance Win32_Process` for `stub_cli`.
- Mutations (a)–(g) plus the truncation check were all caught (listed in BUGS.md). `test_gemini_sleep_mode` passed 181/0 on three runs in a row; ui_prefs 47, frontend_syntax 115, ui_smoke 10, update_settings 27, turn_stall 22.
- GEMINI.md got three more rules: fake clock vs real timestamps, test the behaviour not the helper, timer callbacks reading stale state.
- **2026-12-09 late: BUG-039 delegated** to Atlas (`CORR_1796827037343_3bdfd359`, timeout 60 min). The design's line references were checked and match. `cargo` is installed here, so T1–T5 and mutations (a)/(b) can run locally. When the report arrives, verify it with the 0.1 step 4 checklist and also run `cargo test` / `cargo build` myself.
- (old note) **Next: delegate BUG-039** to Atlas (`docs/design/BUG-039-design.md`). It is Rust, CI and macOS: Atlas can't run the macOS parts, so require Rust unit tests T1–T5 (`cargo test` if a toolchain exists, otherwise say so) and the CI check step. The Mac live check waits for Ashish's Mac after the release.

### 0.4 How to verify (tools and lessons)
- **Gate:** `node docs/handoff-tools/gate.mjs "$(pwd -W)" tests/test_gemini_sleep_mode.js tests/test_gemini_resume_resilience.js > <scratchpad>/gate.out 2>&1`, run in the background. It runs every TEST_GATE suite in `scripts/release.mjs` (31 now) plus the extras, and diffs the real profile (`scripts/lib/real_profile_snapshot.mjs`) after each one. It ends with "N suites, M problem(s)". It is a dev helper kept beside this handoff: untracked, and don't commit it unless Ashish wants it.
- Last gate result: **33 suites, 0 problems** (after BUG-035, 2026-12-09 20:10).
- Current counts:
  - `test_worker_reconnect` 45;
  - `test_gemini_session_switch` 29;
  - `test_gemini_turn_stall` 22;
  - `test_transcript_mirror` 14;
  - `test_gemini_sleep_mode` 181 (after 035 and Apollo's additions);
  - `test_gemini_resume_resilience` 30;
  - `test_activity_usage` 50;
  - `test_timeout_notify` 30;
  - `test_work_queue` 52;
  - `test_hibernate` 18.
- **Mutation runs:** back up the file, mutate it, run the test into a file (`> out 2>&1`), then restore it. **Never pipe a mutation script into `head`**: SIGPIPE killed it mid-run once and left `if (false)` in `intercom_service.js`. After each batch, grep that the mutation text is gone.
- **Windows/node-pty:** killing a ConPTY before its output worker starts hangs `process.exit`. Tests must wait for the stub's first output (`>`) before shutdown or restart.
- **Escape mangling:** `\n` and `\u` inside heredoc'd JS turn into real line breaks. Use the Edit tool, `String.fromCharCode(10)`, or a script file. Some files mix CRLF and LF, so line-based patching (split on `/\r?\n/`) is safer than string anchors.
- **Fake CLI:** `tests/helpers/stub_cli.mjs` supports `title working|ready|action` (OSC titles), `apierror …`, `exit N` (199 = relaunch), resume/argv probes, and echoes input as `[Echo] …`. It has no MCP bridge: register peers through `POST /api/intercom/register` (see `test_worker_reconnect.js`) or `intercomService.registerAgent(...)`.

### 0.5 Uncommitted files to keep in mind
- `GEMINI.md`: about 20 new "Design rules" from this batch. **Ask before committing it.**
- `docs/design/*.md` (all of Apollo's designs), `docs/HANDOFF-apollo.md`, the new tests, `server/gemini_active_session.js`, `tests/helpers/stub_cli.mjs`.
- **Never commit** `Claude outputs/installer-artwork-preview.png`. During `npm run release`, move it to the scratchpad and put it back afterwards.

### 0.6 Do not
- install updates on the running app (it hosts this session);
- read the workbench server token from `~/.claude.json` (the classifier denied it; don't work around that);
- delete `%TEMP%\orchedev_claude_mcp_config_<port>.json`, `orchedev_claude_settings_<port>.json` or `orchedev_session.json`: the running app and Claude use them. Old test folders were cleaned with Ashish's OK on 2026-12-09;
- run `scripts/cleanup-test-leftovers.mjs --yes` again without Ashish's OK;
- poll `ask_parent` in loops;
- report pass counts that weren't run in the current session;
- share Ashish's email anywhere.

---

## 1. Where things stand

| Item | State |
|---|---|
| v0.8.0 | Released (`263dec8`), CI green: exe + sig, dmg, app.tar.gz + sig, latest.json. Rust (`updates.rs`) and NSIS hooks compiled in CI. |
| BUG-024…028, 030 | Shipped in v0.8.0. Status lines updated to "Fixed in 0.8.0" (uncommitted; the user said "don't commit now"). |
| BUG-031 | Done and live (`16d8b68`, `11be04b`). orchedev.com shows the SignPath sentence. |
| BUG-029 | Blocked: only after SignPath Foundation approves the application (submitted 2026-12-08). |
| BUG-032 | Owner-only (enable 2FA on GitHub/SignPath). Only remind the user. |
| `GEMINI.md` | Has uncommitted rule edits (BUG-031 rules + repaired `<` escape rule). Ask before committing. |
| `Claude outputs/installer-artwork-preview.png` | Untracked, the user's. Never commit; it blocks `npm run release` (dirty tree) → move it to scratchpad during release and put it back. |

### Live checks still owed (need the user to install 0.8.0 themselves; the installed app was 0.7.1)
Do **not** install the update on the running app yourself: it restarts OrcheDev, which hosts this session.
- BUG-024: update A→B leaves no stale files.
- BUG-025: Ctrl+C / Ctrl+V in terminals; Shift-select hint.
- BUG-026: Gemini guards badge, no "Unsafe regex" warnings.
- BUG-027: uninstall with and without "Delete the application data" (data-dir guards, registry key removed).
- BUG-028: "Check for updates automatically" switch really stops the Rust check; first-run privacy notice; installer/disclosure pages.
- BUG-030: theme + layout survive a relaunch (port changes every launch).
Record each result in that bug's "Live check" section.

### Known gaps (told the user, not fixed)
- `test_gemini_sleep_mode`, `test_terminal_scroll_follow`, `test_pty_size_sync` are not in `TEST_GATE`.
- Gate today: 23 `node` entries in `scripts/release.mjs` `TEST_GATE`.

---

## 2. My (Apollo's) mistakes — don't repeat

1. **Text tools mangle escapes.** Write/Edit/python heredocs turned `'<'` into `<`, and `` into a raw char. In BUG-030 this produced a broken escape (the test caught it); it also garbled the rule text in GEMINI.md. → Build backslashes with `String.fromCharCode(92)` (see `server/ui_prefs_store.js`), and grep the file after writing any escape.
2. **Python edits with long anchors failed** ("substring not found") and wasted a turn. → Read the exact lines, then use the Edit tool with a short unique anchor.
3. **Wrote a test that deleted the real `%TEMP%\orchedev_session.json`** (integrations cleanup test pointed at the real temp dir). → Every destructive test uses its own temp dir passed as an option (`tempDir`, `homeDir`).
4. **Kept polling `ask_parent` / `wait_for_advice` in loops.** The answer is typed into the terminal anyway. → Ask once, wait once, then end the turn and say what's pending.
5. **Ran `git fetch && …` chained right after the user said "A"** — the user rejected that tool call. The push still worked. → Keep git steps simple and separate; if a call is rejected, don't re-run it verbatim. (Memory still says: fetch + merge origin/main before `npm run release`.)
6. **CDP smoke-test pitfalls** (`tests/test_ui_smoke.js`, headless Edge):
   - hash-only navigation doesn't reload → use `Page.reload`;
   - `index.html` has static `.modal-dialog` elements → check *visible* modals, not presence;
   - clearing sessionStorage loses the token → go to `about:blank`, then the token URL.
7. **Release blocked by an untracked file** (the preview png). → Check `git status` before `npm run release`.
8. **Reported pass counts from earlier runs** once. → Only report numbers from a run done now; paste the output line.

## 3. Atlas's mistakes (all now rules in GEMINI.md) — check these on every review

- Kept editing after a task timed out and overwrote my fixes (user had to stop it).
- `process.exit(0)` in the MCP bridge instead of going quiet when orphaned.
- Duplicate key in `tauri.conf.json` (JSON.parse accepts, serde rejects → build fails). Test `duplicateJsonKeys` now guards it.
- Start-up gating on argv instead of env (`ORCHEDEV_DESKTOP=1` + `.manifest.json`).
- Spawned child processes without an `error` handler.
- Destructive test against the real `%TEMP%`.
- First-run notice stored in localStorage (lost every launch — new port = new origin), and read `this.settings` before it was loaded.
- BUG-030: no validation and no escaping of stored prefs in a page served without a token → stored XSS. Fixed in `ui_prefs_store.js`.
- Design claimed "VERIFIED" for functions that don't exist (`_restoreLayout`, `_persistLayout`, …). Real layout: `{sidebar:{width,open}, inspector:{width,open}}` from `LayoutController._persist()` (`ui_motion.js`), runs on `pointerup`.
- Deleted the user's text in BUGS.md; in BUG-031 rewrote the user's Status line and moved its sections above "What happens".
- Reported stale pass counts; didn't run the whole gate (broke 3 checks in `test_terminal_clipboard.js`).
- BUG-031: skipped requested tests (sitemap, footer) and wrote "negative tests" that compared a constant with itself.

**Review checklist for Atlas output:** diff every "Do NOT X" in the task against the diff; tick the bug's Tests list line by line; mutate the real file and show a FAIL; run the full `TEST_GATE`; diff BUGS.md for removed user lines.

## 4. Decisions that didn't work out (and what replaced them)

- **localStorage for desktop UI prefs** → failed (port 0 → new origin every launch). Replaced by server-side prefs (`POST /api/ui-prefs`, injected into `index.html` as `window.__ORCHEDEV_UI__` before first paint).
- **NSIS `PREUNINSTALL` hook** → wrong (runs before the app-running check). Use `POSTUNINSTALL`; delete only exact temp files, `RMDir` (non-recursive) for the extension, guarded data-dir delete (len > 3, not system dirs, no `.git`/`package.json`, requires `data\orchedev.db`).
- **Broad `Delete $TEMP\orchedev_*`** → rejected; exact names / narrow patterns only.
- **Editing Gemini `settings.json` on cleanup** → rejected; Gemini owns that file (BUG-018 write race). Never edit it.
- **Letting Atlas self-report test results** → not trustworthy; always rerun myself.

## 5. Approved ideas / decisions

- Atlas designs + implements, Apollo verifies; mistakes → GEMINI.md rules.
- Server-side UI prefs: only 4 keys (`orchedev.theme`, `orchedev.layout.v1`, `orchedev.notifyApprovals`, `orchedev.hint.shiftSelect`), allowlist-validated on write **and** read, 4 KB body limit, `<`/U+2028/U+2029 escaped.
- Update auto-check switch mirrored to `<data>/state/update_settings.json` (desktop only); Rust `is_auto_check_enabled` gates stale/blocking checks (manual check always allowed).
- `/api/open-link` with allowlisted IDs only (privacy, code signing, licence, notice).
- `/api/integrations/remove` returns 409 while Gemini runs; keeps files of live/owned ports.
- Orphaned MCP bridge: empty tool list, "OrcheDev is not running." errors, no heartbeat, no stderr.
- Website change = push `main` (Netlify redeploys); no app release needed. User approved "commit, push and release if needed" for BUG-031.
- Release v0.8.0 approved ("yes, go ahead with A and B").

## 6. Tests that failed (and why) — don't repeat the cause

| Test | Failure | Cause / fix |
|---|---|---|
| `test_ui_prefs.js` | escape check failed | tool mangled `<` → fixed with `fromCharCode(92)` |
| `test_terminal_clipboard.js` | 3 hint checks failed after BUG-030 | hint moved to `uiPrefs`; checks now use `(await import('/js/ui_prefs.js')).uiPrefs` |
| `test_ui_smoke.js` | false positives / lost token | see mistake 6 |
| `test_integrations_cleanup.js` (first version) | deleted the real session file | now uses its own `tempDir` |
| `test_website_policy_links.js` mutation | `[FAIL] #download contains "SignPath Foundation"` (18/1) | intended — proves the test works |

Current counts (2026-12-08): website_policy_links 21, frontend_syntax 103, ui_prefs 47, terminal_clipboard 35, update_settings 27, installer_hooks 24, integrations_cleanup 16, ui_smoke 16, mcp_bridge_orphan 9. Rerun before quoting.

## 7. Next steps

1. Done: BUG-024…028/030 Status lines say "Fixed in 0.8.0" (not committed yet).
2. Ask whether to commit `GEMINI.md`.
3. When the user has installed 0.8.0: run the live checks in §1 and record them.
4. When SignPath approves: BUG-029 (signing in the release pipeline; then remove the SmartScreen note on the website).
5. Optionally add the three missing suites to `TEST_GATE` (ask first).

## 8. Onboarding feature (2026-12-08, uncommitted)
- Design: `docs/design/ONBOARDING-design.md` (section 8 = Apollo's required changes, overrides 1–7). Atlas built it in two tasks (first timed out at 51 min; the user chose "Let Atlas continue").
- Code: `server/semver.js`, `server/changelog_parser.js`, `/api/onboarding/{status,dismiss,changelog}` in server.js, `dialogService.steps()`, `public/js/guided_tour.js`, app.js `_checkOnboarding` / `startWelcomeFlow` / `showWhatsNew` / `isAnyModalOpen`, CHANGELOG.md bundled via `prepare.mjs`. State keys: `onboarding.completed`, `onboarding.lastSeenVersion`, `notice.privacyAcknowledged`.
- Atlas mistakes caught: privacy disclosure dropped; wrong modal classes; unstyled What's New; `layout.hide()` doesn't exist; write-before-validate; pinned `0.8.0` in tests; **deleted 6 BUG-028 smoke checks** (Apollo ported them into `test_onboarding_ui.js` check 11). Rules added to GEMINI.md.
- Tests: onboarding_parser 34, onboarding_api 68, onboarding_ui 41 (mutation: `isAnyModalOpen` → false fails check 9), whole gate green. CHANGELOG has an `[Unreleased]` entry for it.
- Still to do: look at it in the real desktop app after the next release (visual check of the tour card position on small windows).

## 9. Bugs 033–038 (2026-12-08/09, uncommitted)
- All six analysed and legit; "Analysis (Apollo)" sections added in BUGS.md. BUG-037 root cause: a manual `/resume` at 12:35 UTC moved Gemini into the 2026-12-07 session `61542a00` (43 MB); OrcheDev tracks only the launch `--session-id`.
- **BUG-033** (website/docs unsigned wording): implemented by Atlas, reviewed and extended by Apollo ("What will be signed", macOS ad-hoc). website_policy_links 39/0. **Waiting for Ashish's OK to commit the 5 files and push** (the push redeploys orchedev.com); then do the live check.
- **BUG-034** (test CLI isolation): implemented. Apollo fixed the inherited `ORCHEDEV_INSTANCE_ID` leak and `test_manual_pickup` (ROOT). Whole gate run with real-profile snapshots: all clean. Live check done with the real Gemini. `scripts/cleanup-test-leftovers.mjs`: dry run only, 235 candidates; `--yes` needs Ashish's OK. Follow-up: stub for shared_home_cleanup / gemini_resume_resilience / gemini_sleep_mode.
- Designs + reviews: `docs/design/BUG-033-design.md`, `BUG-034-design.md`, `BUG-033-034-review.md` (R1–R17, A1–A9).
- Next: Atlas designing BUG-038 + BUG-036 (`CORR_1796804857247_4ef9d9db`), then BUG-035 (keep the multi-line safety rule, see the Analysis) and BUG-037.
- Open question to Ashish: log "task FAILS when Gemini relaunches itself (exit 199)" as BUG-039?
- Lessons: a laptop sleep times out tasks (now in BUG-036). The gate helper lives in the scratchpad (`gate.mjs`): parse `TEST_GATE` and snapshot each suite. Escape mangling bit me twice more: use `pathToFileURL` / `fileURLToPath`, never regexes with backslashes, in heredocs.

## 10. State on 2026-12-09 (afternoon): batch BUG-033 to BUG-042, nothing committed
- **Workflow changed (Ashish):** Apollo writes every design itself; Atlas only implements; Apollo verifies. **No commit or push until the whole batch is resolved**, then commit it all together (memory: commit-after-all-bugs).
- Done in the working tree:
  - **033** (website, needs a live check after the push);
  - **034** (installed-app check after the release);
  - **036**: Apollo fixed the heartbeat after sleep, the missing baseline, D2 activity for clean files, dead `touchToolActivity`, and `shutdown()` not awaiting git calls and chained saves (`_trackGit`). Gate: 32 suites, 0 problems, snapshots clean. Real-Gemini check after the release;
  - **038**.
- Cleanup script run with `--yes` (Ashish's OK): 237 items deleted, recorded under BUG-034.
- **Designs by Apollo** in `docs/design/`:
  - `BUG-037` (replaces Atlas's draft);
  - `BUG-040`;
  - `BUG-042` (new, logged by Apollo; exit-199 relaunch fails the task);
  - `BUG-035` (replaces Atlas's draft);
  - `BUG-039` (macOS);
  - `BUG-041` (feature, Parts A and B).
- Dependency order: **040+037 → 042 → 035 → 041** (A, then B). 039 is independent (Rust/CI; the macOS check needs Ashish's Mac after the release).
- In progress: Atlas implementing **037 + 040** (`CORR_1796814677337_38d1e768`). Next: delegate 042, then 035, then 039, then 041A and 041B, one at a time, each reviewed against its design and its mutations.
- Facts worth keeping:
  - Gemini title states: Ready ◇, Action Required ✋, Working ✦;
  - hidden-lines markers `... first/last N lines hidden (…) ...`, or the narrow `... N hidden (…) ...`;
  - `logs.json` keeps the launch ID after `/resume`;
  - every resume writes `$set.sessionId`, then `$patch`, then `$set.lastUpdated`;
  - `copyFileSync` on Windows blocks a concurrent appender (32,587 EBUSY in 8 s).

## 11. State on 2026-12-09 (evening)
- **037 and 040 verified** by Apollo. Review, Tests run and Live check are recorded under both bugs in BUGS.md.
  - Apollo fixed: its own "picker still open" design flaw (`RESUME_SETTLE_MS`, `settled`), the small-file re-copy in `syncLiveFile`, stall false alarms while a worker waits on a sub-task or `ask_parent`, and the large-resume lookup's 8-character prefix match.
  - Tests strengthened: the nudge is typed and submitted, a 40 MB mirror copy runs during writes, log asserts, the never-seen second `/resume` (3.3).
  - Gate: 32 suites, 0 problems, snapshots clean.
  - The real-Gemini checks for 036, 037 and 040 are pending until after the release.
- Lesson: node-pty hangs `process.exit` on Windows if a ConPTY is killed before its output worker starts. Tests must wait for the first output (added to GEMINI.md).
- GEMINI.md got seven new rules (test data must look real, compare only the bytes you saved, assert what the user sees, and so on). It is uncommitted: ask before committing it.
- **042 verified** (Apollo fixed: the `expectReconnect` plan was deleted at the first disconnect, so every approval switch mid-task failed the task; new test 2.4; Part 1 clean-up on throw). Gate: 33 suites, 0 problems.
- In progress: Atlas implementing **035** (`CORR_1796820672924_e2e582a1`). Next: 039, 041A, 041B.
- Ashish OK'd it, so the 7 old `orchedev_*` test folders in %TEMP% are deleted. KEEP `orchedev_claude_mcp_config_<port>.json`, `orchedev_claude_settings_<port>.json` and `orchedev_session.json`: the running app and Claude use them (they are on the process command lines).
