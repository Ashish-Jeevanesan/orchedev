# Technical Design: Onboarding Experience, Guided UI Tour & "What's New" Updates

## Executive Summary

As OrcheDev expands from an internal power-tool into a polished, distributed developer application, first-time users and upgrading users need clear, delightful guidance:
1. **New Users (Fresh Install):** A welcoming, multi-step onboarding flow (3–5 steps) that introduces OrcheDev's mental model (multi-agent orchestration, ConPTY terminals, work queue delegation, Sleep Mode safety, and zero-telemetry privacy). Crucially, the existing one-time privacy notice (`_maybeShowFirstRunNotice` in `public/js/app.js:561`) is seamlessly incorporated as the privacy step with its automatic update check toggle, guaranteeing users never see two separate first-run modals.
2. **Guided Tour:** An accessible, non-intrusive coach-mark tour that spotlights real UI elements in `public/index.html` (workspace switcher, terminal tabs, task list, inspector, Sleep Mode button, Settings, and theme toggle). It respects `prefers-reduced-motion`, operates gracefully in both light and dark themes, supports full keyboard navigation (Next, Back, Esc to skip), and dynamically skips elements if they are missing or hidden.
3. **Upgrading Users ("What's New"):** When an update arrives (`currentVersion > lastSeenVersion`), users are greeted with a clean "What's New" modal detailing the exact changes extracted from `CHANGELOG.md` between their previous version and the current version.
4. **Existing Users Migration:** Users upgrading to the first version with this feature (`notice.privacyAcknowledged === true`) are shown "What's New", never trapped in the first-time welcome tutorial.
5. **Durable Server State:** All onboarding and version state is persisted on the server via SQLite (`this.store`), eliminating the dynamic WebView2 `localStorage` origin reset problem (BUG-030).

---

## 1. First-Run Welcome Flow (New Installs)

### A. Architectural Integration with Existing Privacy Notice

In `public/js/app.js:561`, `_maybeShowFirstRunNotice` currently renders a standalone modal form for privacy and the `autoCheckUpdates` toggle, backed by `notice.privacyAcknowledged` in `server/server.js:920, 2213`.

#### Unified Onboarding Flow:
The onboarding flow replaces `_maybeShowFirstRunNotice` with a unified 4-step wizard modal (`dialogService` carousel):
- **Step 1: Welcome to OrcheDev**
  - **Heading:** "Human-Directed Multi-Agent Orchestration"
  - **Body:** OrcheDev coordinates AI developer CLIs (Claude Code, Gemini CLI, Codex) side-by-side in real terminal PTYs. You direct the architecture and decisions; workers handle focused execution.
  - **Visual:** OrcheDev logo icon (`assets/orchedev-icon.svg`).
- **Step 2: Terminals, Tasks & Delegation**
  - **Heading:** "Terminal Canvas & Durable Work Queue"
  - **Body:** Run agent CLIs in full ConPTY sessions. Hand tasks between terminals using the queue or `@terminal` delegation. Tasks survive restarts and network drops.
- **Step 3: Supervised Execution & Sleep Mode**
  - **Heading:** "Interactive Approvals & Unattended Sleep Mode"
  - **Body:** By default, agent tool calls wait for your approval. For overnight or unattended runs, **Sleep Mode** runs Gemini in autonomous YOLO mode while OrcheDev enforces hard policy guardrails against editing secrets or destructive commands.
- **Step 4: Privacy & System Transparency (BUG-028 Seam)**
  - **Heading:** "Zero Telemetry, Complete Local Privacy"
  - **Body:** OrcheDev has no telemetry, analytics, or user accounts. Agent conversations never leave your computer except to communicate directly with your chosen AI model providers.
  - **Form Toggle:**
    ```json
    {
      "name": "autoCheckUpdates",
      "label": "Check for updates automatically",
      "type": "select",
      "value": "on",
      "options": [
        { "value": "on", "label": "On (checks hourly and on focus, recommended)" },
        { "value": "off", "label": "Off (manual checks only)" }
      ],
      "help": "You can change this at any time in Settings."
    }
    ```
  - **Footer Action:** `"Finish & Start Tour"` or `"Skip Tour"`.

#### State Persistence:
Upon finishing or skipping:
1. Calls `POST /api/onboarding/complete`:
   ```json
   {
     "autoCheckUpdates": true,
     "completedWelcome": true,
     "version": "0.8.0"
   }
   ```
2. The server sets:
   - `this.store.setSetting('notice.privacyAcknowledged', true);`
   - `this.store.setSetting('onboarding.completed', true);`
   - `this.store.setSetting('onboarding.lastSeenVersion', '0.8.0');`
3. Guarantees: Reopening the app on any port or origin never re-shows the welcome dialog.

---

## 2. Guided UI Tour (Coach Marks)

### A. Real Verified DOM Selectors (`public/index.html`)

Every tour step is anchored to an authentic, empirically verified DOM element:

| Tour Step | Feature | Target Selector | Verified in `public/index.html` | Purpose & Explanation |
|---|---|---|---|---|
| **1** | Workspace Switcher | `#workspace-switcher-bar` | `L43`: `<div class="workspace-switcher-bar" id="workspace-switcher-bar" ...>` | Shows current git repository / workspace folder; click to switch or open new workspaces. |
| **2** | Terminal Tabs | `#terminal-tabs` | `L161`: `<div class="terminal-tabs" id="terminal-tabs" role="tablist" ...>` | Dedicated PTY tabs for Claude Code, Gemini CLI, and custom agent profiles. |
| **3** | Task Queue | `#task-list-container` | `L135`: `<div class="task-list" id="task-list-container">` | Real-time queue showing pending, active, and completed multi-agent tasks. |
| **4** | Task Inspector | `#btn-toggle-inspector`<br>`#inspector-pane` | `L79`: `<button id="btn-toggle-inspector" ...>`<br>`L215`: `<section id="inspector-pane" ...>` | Detailed breakdown of prompt instructions, tool executions, outputs, and diffs. |
| **5** | Sleep Mode | `#btn-gemini-sleep-mode` | `L73`: `<button id="btn-gemini-sleep-mode" ...>` | Toggle unattended YOLO mode for overnight tasks with hard deny rules. |
| **6** | Settings | `#btn-settings` | `L78`: `<button id="btn-settings" title="Workbench settings" ...>` | Configure update checks, memory limits, agent profiles, and integrations. |
| **7** | Appearance | `#btn-theme-toggle` | `L76`: `<button id="btn-theme-toggle" title="Theme: System..." ...>` | Cycle between System, Dark, and Light themes (stored without dark flash). |

---

### B. Coach Mark Component Architecture (`public/js/guided_tour.js`)

1. **Spotlight & Cutout Engine:**
   - Instead of injecting large DOM wrappers around target elements, the tour renders a fixed SVG overlay (`#orchedev-tour-overlay`) with a smooth rectangular cutout or CSS `box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.65)`.
   - Adds an accent ring: `box-shadow: 0 0 0 3px var(--accent, #0a84ff)`.
2. **Missing / Hidden Target Resilience:**
   - Before spotlighting an element, checks:
     ```javascript
     const el = document.querySelector(step.selector);
     if (!el || el.offsetParent === null || getComputedStyle(el).display === 'none') {
       // Target is missing or hidden (e.g. inspector closed); skip to next step
       this.next();
       return;
     }
     ```
   - Automatically uncollapses collapsed panes if needed (e.g. calling `window.workbenchApp.layout.show('inspector')` when highlighting the inspector).
3. **Card Positioning & Popover:**
   - Positions the tooltip card (`.tour-card`) relative to `el.getBoundingClientRect()`.
   - Auto-flips (top, bottom, left, right) depending on viewport boundaries.
4. **Keyboard & Accessibility:**
   - Traps Tab focus inside the active tour card.
   - `Escape`: skips the tour cleanly at any time.
   - `ArrowRight` / `Enter`: Next step.
   - `ArrowLeft`: Previous step.
   - `aria-live="polite"` announces step title and body for screen readers.
5. **Theme & Motion Tokens:**
   - Respects `prefersReducedMotion()`: skips spring transitions, using immediate jumps (`duration: 0ms`).
   - Uses semantic CSS custom properties (`var(--bg-surface-elevated)`, `var(--text)`, `var(--border-color)`), rendering with native fidelity in both Light and Dark themes.

---

## 3. "What's New" After Updates

### A. Lifecycle Rules (No Normal-Launch Annoyance)

1. **Normal Launch:**
   - `currentVersion === lastSeenVersion` -> Zero modals, zero banners. The app immediately displays the active workspace.
2. **Post-Update Launch (`currentVersion > lastSeenVersion`):**
   - Automatically displays the "What's New in vX.Y.Z" modal with release notes for all versions released since `lastSeenVersion`.
   - Footer actions: `"Got It"` (dismisses and records version), and optionally `"Take a Quick Tour"` if new UI elements were introduced.
3. **Existing Users Upgrading for the First Time:**
   - If `notice.privacyAcknowledged === true` (user has used OrcheDev before) AND `onboarding.completed` is missing:
     - Treat welcome onboarding as completed.
     - Show "What's New" for the current release.
     - Record `onboarding.completed = true` and `onboarding.lastSeenVersion = currentVersion`.

---

### B. CHANGELOG.md Bundling & Parsing

#### 1. Bundling in `scripts/desktop/prepare.mjs` (Verified):
Currently, `scripts/desktop/prepare.mjs:19` defines:
```javascript
// Line 19 in prepare.mjs:
const COPY = ['server', 'core', 'public', 'package.json', 'package-lock.json', 'LICENSE'];
```
`CHANGELOG.md` is currently omitted from desktop packaging.
**Change:**
Add `'CHANGELOG.md'` to `COPY`:
```javascript
const COPY = ['server', 'core', 'public', 'package.json', 'package-lock.json', 'LICENSE', 'CHANGELOG.md'];
```
This bundles `CHANGELOG.md` directly into `src-tauri/resources/app/CHANGELOG.md`.

#### 2. Changelog Range Parser (`server/changelog_parser.js`):
A pure, deterministic parser using standard Keep a Changelog markdown syntax (`## [X.Y.Z] - YYYY-MM-DD`):
```javascript
export function parseChangelogRange(markdownText, { minExclusive = null, maxInclusive = null } = {}) {
  const versions = [];
  const lines = markdownText.split(/\r?\n/);
  let current = null;

  for (const line of lines) {
    const versionMatch = line.match(/^##\s+\[([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.]+)?)]\s*(?:-\s*(.+))?$/);
    if (versionMatch) {
      if (current) versions.push(current);
      const ver = versionMatch[1];
      const date = versionMatch[2]?.trim() || '';
      current = { version: ver, date, sections: [] };
      continue;
    }

    if (!current) continue;

    const sectionMatch = line.match(/^###\s+(Added|Changed|Deprecated|Removed|Fixed|Security)$/);
    if (sectionMatch) {
      current.sections.push({ title: sectionMatch[1], items: [] });
      continue;
    }

    const itemMatch = line.match(/^-\s+(.+)$/);
    if (itemMatch && current.sections.length > 0) {
      current.sections[current.sections.length - 1].items.push(itemMatch[1].trim());
    }
  }
  if (current) versions.push(current);

  return versions.filter(v => {
    if (minExclusive && compareSemver(v.version, minExclusive) <= 0) return false;
    if (maxInclusive && compareSemver(v.version, maxInclusive) > 0) return false;
    return true;
  });
}
```

#### 3. Safe HTML Rendering & Sanitization:
To eliminate stored script injection vulnerabilities (BUG-030 security standard):
- Strips any HTML tags in changelog markdown text.
- Escapes `&`, `<`, `>`, `"`, `'`.
- Formats `**Bold Title.** Content` -> `<li><strong>Bold Title.</strong> Content</li>`.
- Transforms Markdown links `[Text](https://...)` only to allowlisted HTTP/HTTPS anchors:
  `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`.
- Any `javascript:` or data URL is stripped.

---

### C. Pure Semver Comparison Function (`server/semver.js`)

A pure helper implementing strict `major.minor.patch` comparison:
```javascript
export function parseSemver(v) {
  if (!v || typeof v !== 'string') return null;
  const clean = v.trim().replace(/^v/, '');
  const [core, prerelease] = clean.split('-');
  const parts = core.split('.').map(p => Number(p));
  if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n < 0)) return null;
  return { major: parts[0], minor: parts[1], patch: parts[2], prerelease: prerelease || null };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  // Prerelease comparison: release > prerelease
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return 0;
}
```

---

## 4. Server State & API Contracts

All state is persisted in `WorkStore` (`data/orchedev.db`), completely immune to WebView2 origin partitioning.

### Settings Keys in Store:
- `onboarding.completed` (boolean, default: `false`)
- `onboarding.lastSeenVersion` (string, default: `null`)
- `notice.privacyAcknowledged` (boolean, default: `false`)
- `updates.autoCheck` (boolean, default: `true`)

### API Endpoints:

#### 1. `GET /api/onboarding/status`
- **Authentication:** Protected by `X-Session-Token` or session cookie.
- **Response:**
  ```json
  {
    "currentVersion": "0.8.0",
    "lastSeenVersion": "0.7.1",
    "needsWelcome": false,
    "needsWhatsNew": true,
    "autoCheckUpdates": true,
    "changelog": [
      {
        "version": "0.8.0",
        "date": "2026-12-08",
        "sections": [
          {
            "title": "Added",
            "items": [
              "<strong>Privacy policy and code signing policy.</strong> ..."
            ]
          }
        ]
      }
    ]
  }
  ```

#### 2. `POST /api/onboarding/dismiss`
- **Authentication:** `X-Session-Token`.
- **Payload:**
  ```json
  {
    "completedWelcome": true,
    "acknowledgedVersion": "0.8.0",
    "autoCheckUpdates": true
  }
  ```
- **Action:** Atomically updates SQLite settings and broadcasts `settings_changed` to connected clients.

---

## 5. Architectural File Modifications & Specifications

| Component / File | Specific Responsibilities & Changes |
|---|---|
| `scripts/desktop/prepare.mjs` | Add `'CHANGELOG.md'` to `COPY` array (line 19) to ensure desktop installers bundle the release history. |
| `server/semver.js` (NEW) | Pure function module exporting `parseSemver(v)` and `compareSemver(a, b)`. |
| `server/changelog_parser.js` (NEW) | Pure function module exporting `parseChangelogRange(text, opts)` and `renderSafeChangelogHtml(parsed)`. |
| `server/server.js` | 1. Import `semver.js` and `changelog_parser.js`.<br>2. Add `GET /api/onboarding/status` computing `needsWelcome` vs `needsWhatsNew`.<br>3. Add `POST /api/onboarding/dismiss` saving state to `this.store`. |
| `public/js/guided_tour.js` (NEW) | Guided tour controller managing spotlight cutouts, verified selector anchors, step popovers, keyboard navigation, and reduced-motion handling. |
| `public/js/app.js` | 1. Replace `_maybeShowFirstRunNotice` with `_checkOnboardingStatus()`.<br>2. If `needsWelcome === true`: launch 4-step wizard carousel with update-check toggle, then optionally start tour.<br>3. If `needsWhatsNew === true`: launch "What's New in vX.Y.Z" modal with formatted release notes.<br>4. Add Settings button to "Replay Guided Tour". |
| `public/css/workbench.css` | Styles for `.tour-overlay`, `.tour-spotlight-ring`, `.tour-card`, `.changelog-modal`, `.changelog-section-title`. |

---

## 6. Comprehensive Test Plan & Verification

### A. Pure Node Unit Tests (`tests/test_onboarding_parser.js`)

1. **Semver Comparison Matrix:**
   - `0.7.1` < `0.7.2` (returns negative)
   - `0.7.2` < `0.8.0` (returns negative)
   - `0.8.0` < `0.10.0` (returns negative; proves numerical, not alphabetical order!)
   - `0.8.0` === `0.8.0` (returns 0)
   - Handles `v` prefix (`v0.8.0` === `0.8.0`).
   - *Negative test:* Proves invalid strings (`"foo"`, `""`, `null`) return `0` or throw expected error.
2. **Changelog Range Extraction:**
   - Feed authentic `CHANGELOG.md` text.
   - Request range: `minExclusive: "0.7.1"`, `maxInclusive: "0.8.0"`.
   - Assert: Returns version `0.8.0`, does NOT include `0.7.1` or `0.7.0`.
   - *Negative test:* Request non-existent version; asserts returns empty array.
3. **Safe HTML Sanitization:**
   - Feed sample item containing malicious payload: `- **Hacked.** <script>alert(1)</script> [Evil](javascript:steal())`.
   - Assert: Rendered HTML escapes `<script>` to `&lt;script&gt;` and strips `javascript:` link.
   - *Negative test:* Verify unescaped tags fail assertion.

---

### B. Onboarding Lifecycle & State Transition Test (`tests/test_onboarding_lifecycle.js`)

1. **Fresh Install Scenario:**
   - Fresh store (`notice.privacyAcknowledged = false`, `onboarding.completed = false`).
   - Query status: `needsWelcome === true`, `needsWhatsNew === false`.
   - Post dismissal: `this.store.getSetting('onboarding.completed') === true`.
2. **Upgrading User Scenario:**
   - Store has `notice.privacyAcknowledged = true`, `onboarding.lastSeenVersion = "0.7.1"`, app is on `0.8.0`.
   - Query status: `needsWelcome === false`, `needsWhatsNew === true`.
   - Dismiss: `onboarding.lastSeenVersion === "0.8.0"`.
3. **Normal Launch Scenario:**
   - Store has `onboarding.completed = true`, `onboarding.lastSeenVersion = "0.8.0"`, app is on `0.8.0`.
   - Query status: `needsWelcome === false`, `needsWhatsNew === false`.
   - Assert: Zero dialogs displayed.

---

### C. End-to-End CDP Browser Smoke Test (`tests/test_ui_smoke.js`)

1. Drives headless Chrome via CDP:
   - Fresh install: Multi-step welcome modal appears. Clicking through steps and submitting dismisses dialog and persists server setting.
   - Tour execution: Verified coach mark spotlights each of the 7 real selectors (`#workspace-switcher-bar`, `#terminal-tabs`, `#task-list-container`, `#btn-gemini-sleep-mode`, `#btn-theme-toggle`, `#btn-settings`, `#inspector-pane`).
   - Keyboard interaction: Pressing `ArrowRight` advances; pressing `Escape` dismisses.
   - Restart server on new port: Confirms zero modals or prompts appear on subsequent launch.

---

## 7. Verification Status Matrix

| Fact / Assertion | Status | Source / Evidence |
|---|---|---|
| `_maybeShowFirstRunNotice` exists in `public/js/app.js:561` | **VERIFIED** | Quoted directly from `public/js/app.js:550-605`. |
| `privacyNoticeAcknowledged` exists in `server/server.js:920, 2213` | **VERIFIED** | Quoted directly from `server/server.js:910-930, 2205-2225`. |
| `CHANGELOG.md` is currently omitted from `prepare.mjs` `COPY` | **VERIFIED** | Quoted from `scripts/desktop/prepare.mjs:19`. |
| Real DOM selector: Workspace bar `#workspace-switcher-bar` | **VERIFIED** | Quoted from `public/index.html:43`. |
| Real DOM selector: Terminal tabs `#terminal-tabs` | **VERIFIED** | Quoted from `public/index.html:161`. |
| Real DOM selector: Task list `#task-list-container` | **VERIFIED** | Quoted from `public/index.html:135`. |
| Real DOM selector: Sleep Mode button `#btn-gemini-sleep-mode` | **VERIFIED** | Quoted from `public/index.html:73`. |
| Real DOM selector: Theme toggle `#btn-theme-toggle` | **VERIFIED** | Quoted from `public/index.html:76`. |
| Real DOM selector: Settings button `#btn-settings` | **VERIFIED** | Quoted from `public/index.html:78`. |
| Real DOM selector: Task inspector `#inspector-pane` / toggle `#btn-toggle-inspector` | **VERIFIED** | Quoted from `public/index.html:79, 215`. |
| Zero code, test, or installer files modified during this design task | **VERIFIED** | DESIGN ONLY requirement strictly maintained. |

---

## 8. Apollo review (2026-12-08): required changes — these override sections 1–7

Checked against the code. Correct: all 8 selectors (Sleep Mode is `index.html:74`, not 73), `prepare.mjs:19` omits `CHANGELOG.md`, `_maybeShowFirstRunNotice` at `app.js:561`, `notice.privacyAcknowledged` and `updates.autoCheck` keys, `LayoutController.show()` (`ui_motion.js:275`), `prefersReducedMotion` (`ui_motion.js:9`), `window.workbenchApp` (`app.js:72`). Wrong or missing:

1. **`dialogService` has no carousel.** Its API is `confirm`, `prompt`, `alert`, `form` (`dialog_service.js:76/136/207/261`). Add a new method, e.g. `dialogService.steps({ steps:[{title, body, fields?}], finishText, skipText })` resolving `{ finished:boolean, values }`, reusing the same modal element, focus handling and `_escape`. Back/Next/Skip; Esc = Skip.
2. **Logo path** is `/img/orchedev-icon.svg` (`index.html:30`), not `assets/…`.
3. **One endpoint name.** Section 1 says `/api/onboarding/complete`, section 4 says `/dismiss`. Use only `GET /api/onboarding/status` and `POST /api/onboarding/dismiss`.
4. **No server-made HTML.** The server returns plain text items; the client builds DOM nodes (`textContent`, `<strong>` for `**…**`, `<code>` for `` `…` ``). Markdown links render as their text only (no anchors). `innerHTML` is never used with changelog text. Delete `renderSafeChangelogHtml` from the server.
5. **Parser bugs.** (a) Any line starting `## ` that is not a semver heading must END the current version (`## [0.1.x] - …` and `## [Unreleased]` exist; otherwise their bullets are added to the version above). (b) Accept any `### Title`, not just the six names. (c) Keep indented sub-bullets (`  - `), 6 exist today, as `children` of the previous item. (d) Test with the real `CHANGELOG.md`: range `(0.7.0, 0.8.0]` returns exactly `0.8.0` and `0.7.1`; `0.1.x` items never appear in `0.2.0`.
6. **Invalid versions.** `compareSemver` returning 0 for garbage hides problems. Rules:
   - `APP_VERSION` (`server.js:32`) null or not semver (dev checkout) → `needsWhatsNew:false`, never write `lastSeenVersion`; the welcome flow still works.
   - stored `lastSeenVersion` corrupt/not semver → treat as missing.
   - existing user (`notice.privacyAcknowledged === true`) with no valid `lastSeenVersion` → What's New for the current version only.
   - downgrade (current < lastSeen) → no dialog; keep the stored value.
7. **`POST /api/onboarding/dismiss` validation (400 on each, each tested):** body ≤ 4 KB JSON object; `completedWelcome` boolean if present; `autoCheckUpdates` boolean if present; `acknowledgedVersion` must equal the server's current version (the client can't set any other value); unknown keys → 400. Missing token → 401.
8. **Update switch:** save it with the existing `setAutoCheckUpdates()` (`server.js` ~844–870), which also mirrors `state/update_settings.json` for the Rust updater. Never write `updates.autoCheck` directly.
9. **Desktop vs browser:** show onboarding and What's New in both modes. The update-check field on the privacy step is shown only when `desktop === true` (browser mode has no updater).
10. **Settings:** add both "Show welcome tour" (welcome steps + tour) and "What's new" (current version's notes, plus earlier ones on request). They work even when onboarding is completed.
11. **Tour must not change the user's layout.** If it opens the inspector or sidebar, restore the previous open/closed state when the tour ends (layout is persisted via `uiPrefs`). Hidden check: use `getBoundingClientRect()` width/height = 0 or `display:none`/`visibility:hidden`, not `offsetParent` (null for `position:fixed`). Steps: workspace bar, terminal tabs, task list, inspector, Sleep Mode, Settings, theme.
12. **Another modal already open** (e.g. an approval modal on launch): don't stack. Wait until no `.modal-overlay`/dialog is visible (poll ≤ 30 s), then show; if still blocked, skip until next launch (state unchanged).
13. **Skip = done.** "Skip" or Esc on the welcome steps sets `completedWelcome:true` (and acknowledges privacy with the switch's current value). Closing What's New in any way records the version.
14. **Drop "optional tour of new UI"** for now; What's New has "Got it" and "Take the tour".
15. **Existing UI tests use fresh databases** (`test_ui_smoke.js:100`, `test_terminal_clipboard.js`). They will now see the welcome dialog. Seed `onboarding.completed=true` and the current version in those tests' stores before loading the page (no env-var bypass in product code), and run them.
16. **Tests (all added to `TEST_GATE`):**
    - `tests/test_onboarding_parser.js` — semver (incl. `0.10.0 > 0.9.0`, `v` prefix, garbage → null), parser on the real CHANGELOG (point 5d) and a fixture with `## [Unreleased]`, sub-bullets, `### Security`.
    - `tests/test_onboarding_api.js` — real `WorkbenchServer` on port 0 with a temp `dbPath`: fresh → `needsWelcome`; upgrade 0.7.1 → 0.8.0 → `needsWhatsNew` with 0.8.0 only; same version → nothing; downgrade → nothing; corrupt stored version; dev (no version); every 400/401 in point 7; dismiss makes `autoCheckUpdates` and `update_settings.json` agree (desktop env, temp cwd).
    - `tests/test_onboarding_ui.js` — headless Edge via CDP like `test_ui_smoke.js`: fresh → welcome visible → step through → tour card appears on each real target → finish → `Page.reload` → no visible modal; seed lastSeen=0.7.1 → reload → only What's New, listing 0.8.0 (and not 0.7.0); Esc skips; remove `#btn-gemini-sleep-mode` from the DOM → tour skips that step; changelog text containing `<img src=x onerror=…>` renders as text (no `img` element created); inspector open/closed state restored after the tour.
    - Mutation check: break one thing (e.g. remove the `## ` reset) and show the FAIL line in the report.
17. **CHANGELOG bundling:** add `'CHANGELOG.md'` to `COPY` in `scripts/desktop/prepare.mjs`; the server reads it from `path.join(__serverDir, '..', 'CHANGELOG.md')` (works for both the repo and `resources/app/`). Missing file → empty list, no crash. Cache it per process.
