# BUG-043 design: sharp text in the Activity drawer and other glass panels

Author: Apollo, 2026-12-10. Reproduced in the real UI (headless Edge over CDP, `Emulation.setDeviceMetricsOverride`). The probe is `<scratchpad>/blur_probe.mjs`, and a "before" screenshot is in `<scratchpad>/bug043/`.

## 1. Facts (measured, not assumed)
A scan of every visible element at rest:
| Scale | State | Finding |
|---|---|---|
| 1.25, 1638×1000 | drawer collapsed | `#activity-drawer` `matrix(1,0,0,1,0,286)` → 286 × 1.25 = **357.5 device px** (half a pixel), plus `will-change: transform` |
| 1.25 / 1.5 | drawer expanded | the translate is 0, but `will-change: transform` stays. At 1638×963 the drawer's top is at **803.75 device px**: the viewport isn't a whole number of device pixels, and the separate layer kept by `will-change` isn't snapped like normal content |
| every scale | always | `#icon-search-wrap` (`workbench.css:1199`, `top: 50%; transform: translateY(-50%)` on a 13 px icon) → −6.5 px = −8.125 / −9.75 device px |
| 1.25 / 1.5 | Settings modal open | clean: `transform: none; filter: none` at rest (`.modal-backdrop.is-open .modal-dialog`) |

- `#icon-drawer-arrow`, `rotate(180deg)`, is pixel-exact and stays as it is.
- The compact task pane's collapsed state (`translateX(calc(100% + 16px))`) has `opacity: 0`, so its text is never visible at rest.
- `.pane-resizer::after` has no text and only shows on hover. Both are out of scope.
- Toasts end their keyframes at `transform: none`.
- `-webkit-font-smoothing: antialiased` on `body` (`:223`) computes to `antialiased`. Chromium only uses it on macOS, so it is not the Windows blur. It is scoped to macOS anyway, so the stylesheet says what it does (section 4).
- The drawer always starts collapsed (`activity_view.js:83 toggleDrawer`), and nothing stores its state.
- In `prefers-reduced-motion` the drawer's transition is `opacity` only (`workbench.css:2794`). A `transform` change is then instant, and **no `transitionend` for `transform` fires**.

## 2. Activity drawer: no transform and no `will-change` at rest
Today the collapsed drawer is a full-height sheet pushed down by `translateY(100% - bar)`. The new design animates with the same transform, but rests without one.

**CSS** (`workbench.css`, section 9):
- `.activity-drawer`: **remove** `will-change: transform`. Everything else stays: the collapsed-state transform is the *start/end point of the animation*.
- **NEW** `.activity-drawer.is-moving { will-change: transform; }`, only while animating.
- **NEW** `.activity-drawer.is-docked { height: var(--drawer-bar-h); transform: none; transition: none; }`. This is the collapsed state at rest: only the header bar, with no transform. It looks the same as today's collapsed state: the header sits at the bottom of the window.
- **NEW** `.activity-drawer.is-docked .drawer-body { visibility: hidden; }`. The hidden feed also leaves the tab order (today it is off-screen but focusable).
- **NEW** `.activity-drawer.no-anim { transition: none; }`, used for one frame when leaving `is-docked`.

**Markup:** `index.html:230` `<footer class="activity-drawer is-docked" …>`. It starts docked, with no first-frame transform.

**JS** (`activity_view.js` `toggleDrawer`), a small state machine with a **generation counter** `this._drawerGen`:
- **Open:**
  1. `gen = ++this._drawerGen`;
  2. if `is-docked`: add `no-anim`, remove `is-docked`, force a reflow (`void drawer.offsetHeight`), then remove `no-anim`. The drawer is now full height at the collapsed translate, which looks the same as before;
  3. add `is-moving`, then `expanded`;
  4. `_settleDrawer(gen)`.
- **Close:** `gen = ++this._drawerGen`; add `is-moving`; remove `expanded`; `_settleDrawer(gen)`.
- **NEW `_settleDrawer(gen)`:**
  - finish once, on whichever comes first: a `transitionend` whose `target === drawer` and `propertyName === 'transform'`, or a fallback timer of the computed `transition-duration` of `transform` (0 when reduced motion leaves it out) plus 150 ms;
  - on finish, if `gen !== this._drawerGen` do nothing (a newer toggle owns the drawer); otherwise remove `is-moving`, and if the drawer is not `expanded`, add `is-docked`;
  - remove the listener and clear the timer.
- `aria-expanded` is still set as today.
- The chevron rotation stays CSS-driven.

## 3. Search icon
`.search-icon-wrap` (`:1199`): replace `top: 50%; transform: translateY(-50%)` with `top: 0; bottom: 0; display: inline-flex; align-items: center;` (it is already `inline-flex`). The icon is centred by layout, which snaps to pixels, with no transform.

## 4. Font smoothing, scoped to macOS
- `workbench.css:223`: move `-webkit-font-smoothing: antialiased` from `body` to `html.os-mac body`.
- **NEW** `platformHtmlClass(platform)` in `server/ui_prefs_store.js` returns `'os-mac'` for `'darwin'`, otherwise `''`.
- In `server.js`, where `index.html` is served (`~3435`, the BUG-030 injection), when the class is non-empty, replace `<html lang="en">` with `<html lang="en" class="os-mac">`.
  - Do this whether or not prefs exist: today the replace only runs when there are prefs.
  - The server and the window are on the same machine (loopback only), so the server's platform is the window's.
  - Keep the plain-file fallback.

## 5. Modals and sheets
No change: the scan shows the open modal at rest with `transform: none; filter: none`. The test in section 6 keeps it that way.

## 6. Tests: extend `tests/test_ui_smoke.js` (already in TEST_GATE)
- **NEW** an in-page scan function, used for every state. For each element that is visible (`display` ≠ none, `visibility` ≠ hidden, `opacity` > 0, has client rects), report:
  - a `transform` that is not `none`, unless it is a pure translate whose x·dpr and y·dpr are whole numbers (±0.01), or a 180° rotation (`matrix(-1,0,0,-1,0,0)`);
  - `will-change` containing `transform`;
  - `filter` containing `blur`.

  The assert is "no issues", and the failure detail lists them.
- For each of **1.25 at 1638×963** and **1.5 at 1280×800**, set `Emulation.setDeviceMetricsOverride`, then `Page.reload` (a hash-only navigation doesn't reload: see the handoff), and wait for the app. Then:
  - S1 at load: scan clean; the drawer has `is-docked`; the header's bottom is `innerHeight` (±1); the feed is `visibility: hidden`;
  - S2 `toggleDrawer(true)`, wait until `is-moving` is gone (at most 2 s): scan clean; `expanded`, not `is-docked`; height > the bar height;
  - S3 `toggleDrawer(false)`, settle: scan clean; `is-docked`;
  - S4 fast toggles `true → false → true` within 50 ms, then wait 1 s: `expanded`, **not** `is-docked`, height > the bar height, scan clean;
  - S5 `openSettings()`, wait for `.modal-backdrop.is-open` and then 600 ms: scan clean; close it.
- S6 reduced motion: `Emulation.setEmulatedMedia({ features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })`, then `toggleDrawer(true)` and `toggleDrawer(false)`. Each settles within 1 s, and it ends `is-docked` with the scan clean. Reset the media afterwards.
- S7 font smoothing: on a non-mac server, `document.documentElement.classList.contains('os-mac')` is false and the computed `webkitFontSmoothing` of `body` is not `antialiased`.
- `tests/test_ui_prefs.js`: `platformHtmlClass('darwin') === 'os-mac'`; `''` for `'win32'`, `'linux'` and `undefined`.
- **Mutations** (on the real files; run and restore each one):
  - (a) put `will-change: transform` back on `.activity-drawer` → S1 FAIL;
  - (b) don't add `is-docked` when settling → S3 FAIL;
  - (c) no fallback timer → S6 FAIL;
  - (d) no generation check → S4 FAIL;
  - (e) `.search-icon-wrap` back to `translateY(-50%)` → S1 FAIL;
  - (f) `platformHtmlClass` returns `'os-mac'` always → S7 FAIL.
- `node tests/test_ui_smoke.js`, `test_ui_prefs.js`, `test_frontend_syntax.js`, `test_onboarding_ui.js` and `test_terminal_clipboard.js` (they drive the same page), then the full gate.

## 7. Live check
- **Now:** the same probe and screenshot at 1.25 after the fix, next to `before_collapsed_125.png`. Scan: no issues.
- **After the release:** the desktop app on the 125% laptop panel and a 100% monitor. Drawer collapsed and expanded, and after moving the window between monitors: the chips and the header are as sharp as the toolbar.

## 8. Requirement table
| BUGS.md item | Section |
|---|---|
| Drop the permanent `will-change` | 2 (`is-moving` only) |
| No sub-pixel collapsed position; no transform at rest | 2 (`is-docked`), S1/S3 |
| Modals/sheets end at `transform: none; filter: none` | 5, S5 |
| `-webkit-font-smoothing` only on macOS | 4, S7 |
| 11 px text weight ≥ 500 on glass | already met: `.filter-chip` is weight 500 (`workbench.css` ~630) at 11 px in `.segmented-sm`, and Clear (`.btn-xs`) is 12 px at 500. No change |
| Tests at 1.25 and 1.5 | 6 |
| Found by the scan, not in the report: search icon | 3 |
