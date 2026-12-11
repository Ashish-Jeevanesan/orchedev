
### Review (Apollo, 2026-12-09)
The policy, the bound, the overdue log, the safe point and the forced switch follow the design. Atlas relied on BUG-042's `expectReconnect` without adding a second call, as asked. Apollo found and fixed:
1. **A truncated single-line command was not caught (a gap in Apollo's design).** The hidden-text check ran only for two or more lines. A single line Gemini cut off with `…` went down the normal path: in Sleep Mode it ended in `AUTO_APPROVE sleep-mode-all-shell`, and in any mode `git status…` matched the `git-read-only` safe category, although the hidden tail could hold `; rm -rf …`.
   - Fix: **NEW** `isTruncatedLine()` (hidden-lines marker or a trailing `…`). It is used for the single-line body, the multi-line body and the old header form. A truncated command always escalates, with the **NEW** reason `command-truncated`.
   - New tests: P9 (Sleep Mode), P10 (without Sleep Mode, `git status…`), and P11 (control: plain `git status` is still approved).
2. **The quiet check could never fail in the tests.** `_geminiAtSafePoint` compared the faked `this._now()` with `lastOutputAt`, which the PTY stamps in real time. After B2 moved the fake clock 65 s ahead, every check counted as quiet.
   - Fix: the quiet check uses `Date.now()`; the `_now` hook still drives the pending bound.
   - New B3 checks: title ready with output under 1.5 s ago → no safe point and no forced switch; after 1.7 s of real quiet → `FORCED_AFTER_WAIT` logged once.
3. **Missing asserts.** B2 now checks that `SWITCH_OVERDUE` is logged exactly once, not again on the next tick, and that there is no `FORCED_AFTER_WAIT` while working. B2 also waits out the quiet period first, so only the `working` title can block (mutation (d) now fails B2 directly). B5 now runs the real switch at title `action` with an escalated-prompt block on record: forced switch, block cleared, restarted in yolo.
4. **The badge title flipped back.** The `YOLO…` badge's 30 s timer kept the first `info`, so an overdue badge returned to "after the current turn" every 30 s. The timer now restarts on each update. There is no DOM test for `terminal_view.js` badges, so this fix is covered only by the front-end syntax suite (115/0).
5. **Leftovers from killed runs.** Runs that `timeout` killed (one of Atlas's at 18:33 and two mutation runs) left `orchedev_sleep_b_*` folders, plus an orphaned `stub_cli.mjs` (PID 62020) that held one folder open. Apollo stopped that stub and removed the folders. Normal runs leave nothing.

### Tests run (Apollo, 2026-12-09)
- `tests/test_gemini_sleep_mode.js`: 181 passed, 0 failed, on three runs in a row, each exiting with code 0.
- `test_ui_prefs` 47/0, `test_frontend_syntax` 115/0, `test_ui_smoke` 10/0, `test_update_settings` 27/0, `test_gemini_turn_stall` 22/0 (Atlas's change there only replaces fixed waits with `waitFor`).
- Mutations, each restored and checked with grep afterwards:
  - (a) no hidden-marker check → `[FAIL] P2`, `[FAIL] P3`, `[FAIL] S1` (5 in total)
  - (b) no `''` join → `[FAIL] P5 …wrapped dangerous command caught by empty join`
  - (c) no bound → `[FAIL] B2 …overdue: true`, `[FAIL] B2 SWITCH_OVERDUE logged exactly once` (9 in total)
  - (d) `working` counts as a safe point → `[FAIL] B2 Title working is not a safe point`, `[FAIL] B2 No FORCED_AFTER_WAIT while working`
  - (e) no `expectReconnect` → `[FAIL] B4 Task remains RUNNING during forced restart` (3 in total)
  - (f) quiet check on the fake clock → `[FAIL] B3 Title ready with output under 1.5 s ago is not a safe point`, `[FAIL] B3 No forced switch while output is recent`
  - (g) block not cleared → `[FAIL] B5 The escalated-prompt block is cleared when the forced switch starts`
  - single-line truncation check removed → `[FAIL] P9`, `[FAIL] P10`
- GATE_LINE

### Live check
- Fake CLI (CLAUDE.md): B1 to B6 run a real `WorkbenchServer` and a real ConPTY with `tests/helpers/stub_cli.mjs` (OSC titles working/ready/action, echoed output), a real forced restart into `--approval-mode yolo`, and BUG-042's reconnect, with the "…was not run…" notice typed into the relaunched stub (B4).
- Real Gemini CLI: **pending** until after the release. Turn on Sleep Mode in the middle of a task that runs multi-line commands: safe ones need no human prompt, the switch comes at about 5 minutes, and the task finishes.
