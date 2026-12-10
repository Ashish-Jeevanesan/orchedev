# BUG-033 Design: Code Signing Attribution & Unsigned Release Disclosures (Revised)

## 1. Problem Summary & Motivation

On 2026-12-08, the SignPath Foundation declined OrcheDev's open-source code signing application due to insufficient external recognition (insufficient stars, forks, discussions, and public footprint at this early development stage). The codebase, Apache 2.0 licensing, and policy documents met all requirements.

**Project Decision (Ashish):**
Ship Windows releases as **unsigned** for the current development phase. Publicly launch and drive community adoption across developer channels (Claude AI community, LinkedIn, X, Reddit) after feature completeness and security hardening. Reapply to the SignPath Foundation program once qualifying recognition is established.

**Required Changes:**
Currently, `website/index.html`, `README.md`, `CODE_SIGNING_POLICY.md`, and `website/code-signing-policy.html` contain active assertions stating that OrcheDev is "applying" to the SignPath Foundation, that code signing is "in review", or include the formal attribution sentence ("Free code signing provided by SignPath.io, certificate by SignPath Foundation"). Because the application was declined, these statements are inaccurate and violate SignPath Foundation's terms (which permit attribution only for approved projects).

---

## 2. File-by-File Surgical Replacement Specification

Every line number and code snippet below is pasted directly from a grep executed in this task.

### 2.1 `website/index.html`

- **Location:** Line 352 (inside `<section id="download">`, `<p class="dl-note">`)
- **Verified Context (lines 350–353):**
  ```html
  350:           <a class="btn btn-primary" href="https://github.com/Ashish-Jeevanesan/orchedev/releases/latest" data-asset-link="windows">Download for Windows</a>
  351:           <p class="dl-note">If Windows SmartScreen appears on first launch, choose <strong>More info → Run anyway</strong>.</p>
  352:           <p class="dl-note">Windows code signing will be provided by the <a href="https://signpath.org" rel="noopener">SignPath Foundation</a> (application in review). See the <a href="/code-signing-policy.html">code signing policy</a>.</p>
  353:         </article>
  ```
- **Replacement Text for Line 352:**
  ```html
  <p class="dl-note">Windows installers aren't code-signed yet. Every release is built from this public repository by GitHub Actions, and updates are verified with OrcheDev's own signing key. See the <a href="/code-signing-policy.html">code signing policy</a>.</p>
  ```
- **Preserved Existing Line 351:**
  Line 351 (`<p class="dl-note">If Windows SmartScreen appears on first launch, choose <strong>More info → Run anyway</strong>.</p>`) remains untouched.

---

### 2.2 `README.md`

- **Location A (FAQ Section):** Line 297
- **Verified Current Line:**
  ```markdown
  The installers aren't code-signed yet. Windows code signing is being set up with the SignPath Foundation; see the [code signing policy](CODE_SIGNING_POLICY.md). On Windows choose **More info → Run anyway**. On macOS run `xattr -cr /Applications/OrcheDev.app` once. Updates are signed with OrcheDev's own key, and the app refuses any update that doesn't match.
  ```
- **Replacement Text for Line 297:**
  ```markdown
  The installers aren't code-signed yet; see the [code signing policy](CODE_SIGNING_POLICY.md). On Windows choose **More info → Run anyway**. On macOS run `xattr -cr /Applications/OrcheDev.app` once. Updates are signed with OrcheDev's own key, and the app refuses any update that doesn't match.
  ```

- **Location B (Privacy & Policy Links):** Line 305
- **Verified Current Line:**
  ```markdown
  - [Code signing policy](CODE_SIGNING_POLICY.md): how Windows releases are built and signed. OrcheDev is applying to the SignPath Foundation program (free code signing provided by SignPath.io, certificate by SignPath Foundation).
  ```
- **Replacement Text for Line 305:**
  ```markdown
  - [Code signing policy](CODE_SIGNING_POLICY.md): how Windows releases are built and signed. Windows installers are currently unsigned; updates are verified with OrcheDev's own minisign key.
  ```

---

### 2.3 `CODE_SIGNING_POLICY.md`

- **Location A (Status blockquote):** Line 3
  - **Verified Current Line:**
    ```markdown
    > **Status:** OrcheDev is applying to the [SignPath Foundation](https://signpath.org) program for open-source projects. Until the application is approved, Windows releases are **not** code-signed. This policy describes how signed releases will be produced.
    ```
  - **Replacement Text for Line 3:**
    ```markdown
    > **Status:** Windows releases are **not code-signed yet**. OrcheDev plans to reapply to the [SignPath Foundation](https://signpath.org) program for open-source projects when it qualifies. This policy describes the current build and verification process and the planned signing workflow.
    ```

- **Location B (Attribution sentence):** Line 5
  - **Verified Current Line:**
    ```markdown
    Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).
    ```
  - **Replacement:**
    Remove visible paragraph from line 5. Wrap inside an HTML comment at the bottom under "Policy history" so it is completely absent from visible rendered Markdown while preserved for re-enablement upon approval.

- **Location C (MFA statement):** Line 15
  - **Verified Current Line:**
    ```markdown
    All team members use multi-factor authentication on GitHub and SignPath.
    ```
  - **Replacement Text for Line 15:**
    ```markdown
    All team members use multi-factor authentication on GitHub.
    ```

- **Location D (Release procedure):** Lines 28–34
  - **Verified Current Lines:**
    ```markdown
    28: ## How releases are built and signed
    29: 
    30: 1. A release is tagged on the `main` branch of <https://github.com/Ashish-Jeevanesan/orchedev> by an author (see [RELEASING.md](RELEASING.md)).
    31: 2. GitHub Actions builds the installers from that tagged commit only. No file is built or changed on a personal computer.
    32: 3. The unsigned Windows files are submitted to SignPath from the same workflow run.
    33: 4. An approver checks that the request matches the tagged release and approves it by hand. Nothing is signed without that approval.
    34: 5. SignPath signs the files, and the signed files are published on the [Releases page](https://github.com/Ashish-Jeevanesan/orchedev/releases).
    ```
  - **Replacement Text:**
    ```markdown
    ## How releases are built and verified

    1. A release is tagged on the `main` branch of <https://github.com/Ashish-Jeevanesan/orchedev> by an author (see [RELEASING.md](RELEASING.md)).
    2. GitHub Actions builds the installers from that tagged commit only. No file is built or changed on a personal computer.
    3. Windows installers are currently published unsigned on the [Releases page](https://github.com/Ashish-Jeevanesan/orchedev/releases).
    4. Auto-updater packages and their `.sig` signature files are signed with `TAURI_SIGNING_PRIVATE_KEY` (a minisign-format private key) stored in GitHub Actions secrets. Installed desktop apps verify every update against OrcheDev's bundled public key before installing.

    ### Planned signing process (SignPath Foundation)

    Once approved by the SignPath Foundation, the build workflow will integrate Authenticode signing:

    1. Unsigned Windows binaries will be submitted directly to SignPath from the GitHub Actions release workflow.
    2. A project approver will verify the build provenance against the release commit before approving signing.
    3. SignPath will sign the installer and binary, publishing Authenticode-signed artifacts to GitHub Releases.
    ```

- **Location E (Policy history section):** Append at the bottom of `CODE_SIGNING_POLICY.md`:
  ```markdown
  ## Policy history

  <!-- Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org). -->
  - **2026-12-08:** SignPath Foundation application declined due to early project visibility; releases remain unsigned for now. The attribution line is preserved in a comment above and will be restored upon approval.
  ```

---

### 2.4 `website/code-signing-policy.html`

Keep in exact lockstep with `CODE_SIGNING_POLICY.md`.

- **Location A (Meta description):** Line 8
  - **Verified Current Line:**
    ```html
    <meta name="description" content="How OrcheDev Windows releases are built and signed. Free code signing provided by SignPath.io, certificate by SignPath Foundation.">
    ```
  - **Replacement Text for Line 8:**
    ```html
    <meta name="description" content="How OrcheDev Windows releases are built and verified. Current releases are unsigned; updates are verified with OrcheDev's signing key.">
    ```

- **Location B (Status callout):** Line 30
  - **Verified Current Line:**
    ```html
    <p class="callout"><strong>Status:</strong> OrcheDev is applying to the <a href="https://signpath.org" rel="noopener">SignPath Foundation</a> program for open-source projects. Until the application is approved, Windows releases are <strong>not</strong> code-signed. This policy describes how signed releases will be produced.</p>
    ```
  - **Replacement Text for Line 30:**
    ```html
    <p class="callout"><strong>Status:</strong> Windows releases are <strong>not code-signed yet</strong>. OrcheDev plans to reapply to the <a href="https://signpath.org" rel="noopener">SignPath Foundation</a> program for open-source projects when it qualifies. This policy describes the current build and verification process and the planned signing workflow.</p>
    ```

- **Location C (Attribution sentence):** Line 31
  - **Verified Current Line:**
    ```html
    <p>Free code signing provided by <a href="https://about.signpath.io" rel="noopener">SignPath.io</a>, certificate by <a href="https://signpath.org" rel="noopener">SignPath Foundation</a>.</p>
    ```
  - **Replacement:**
    Wrap in an HTML comment immediately following the callout paragraph so it is hidden from rendered output but preserved:
    ```html
    <!-- Free code signing provided by <a href="https://about.signpath.io" rel="noopener">SignPath.io</a>, certificate by <a href="https://signpath.org" rel="noopener">SignPath Foundation</a>. -->
    ```

- **Location D (MFA statement):** Line 34
  - **Verified Current Line:**
    ```html
    <p>All team members use multi-factor authentication on GitHub and SignPath.</p>
    ```
  - **Replacement Text for Line 34:**
    ```html
    <p>All team members use multi-factor authentication on GitHub.</p>
    ```

- **Location E (Section header and steps):** Lines 43–44
  - **Verified Current Lines:**
    ```html
    43: <h2>How releases are built and signed</h2>
    44: <ol><li>A release is tagged on the <code>main</code> branch of <a href="https://github.com/Ashish-Jeevanesan/orchedev" rel="noopener">https://github.com/Ashish-Jeevanesan/orchedev</a> by an author (see <a href="https://github.com/Ashish-Jeevanesan/orchedev/blob/main/RELEASING.md" rel="noopener">RELEASING.md</a>).</li><li>GitHub Actions builds the installers from that tagged commit only. No file is built or changed on a personal computer.</li><li>The unsigned Windows files are submitted to SignPath from the same workflow run.</li><li>An approver checks that the request matches the tagged release and approves it by hand. Nothing is signed without that approval.</li><li>SignPath signs the files, and the signed files are published on the <a href="https://github.com/Ashish-Jeevanesan/orchedev/releases" rel="noopener">Releases page</a>.</li></ol>
    ```
  - **Replacement Text:**
    ```html
    <h2>How releases are built and verified</h2>
    <ol><li>A release is tagged on the <code>main</code> branch of <a href="https://github.com/Ashish-Jeevanesan/orchedev" rel="noopener">https://github.com/Ashish-Jeevanesan/orchedev</a> by an author (see <a href="https://github.com/Ashish-Jeevanesan/orchedev/blob/main/RELEASING.md" rel="noopener">RELEASING.md</a>).</li><li>GitHub Actions builds the installers from that tagged commit only. No file is built or changed on a personal computer.</li><li>Windows installers are currently published unsigned on the <a href="https://github.com/Ashish-Jeevanesan/orchedev/releases" rel="noopener">Releases page</a>.</li><li>Auto-updater packages and their <code>.sig</code> signature files are signed with <code>TAURI_SIGNING_PRIVATE_KEY</code> (a minisign-format private key) in GitHub Actions secrets, and installed desktop apps verify every update against OrcheDev's bundled public key.</li></ol>
    <h3>Planned signing process (SignPath Foundation)</h3>
    <p>Once approved by the SignPath Foundation, the build workflow will integrate Authenticode signing:</p>
    <ol><li>Unsigned Windows binaries will be submitted directly to SignPath from the GitHub Actions release workflow.</li><li>A project approver will verify the build provenance against the release commit before approving signing.</li><li>SignPath will sign the installer and binary, publishing Authenticode-signed artifacts to GitHub Releases.</li></ol>
    ```

---

## 3. Test Plan for `tests/test_website_policy_links.js`

### 3.1 Migration of Existing Checks (Old Check → New Check)

| Existing Check in `test_website_policy_links.js` | Status | Replacement / New Check |
|---|---|---|
| Part 1: `assert(downloadSection.includes('SignPath Foundation'))` | **REMOVED** | Replaced with: `assert(downloadSection.includes("Windows installers aren't code-signed yet"))` and `assert(downloadSection.includes('Run anyway'))` |
| `checkNoPrematureSignedClaim` regex stripping old note: `stripped = sectionHtml.replace(/Windows code signing will be provided.../g, '')` | **REMOVED STRIP** | Function kept, strip removed. Regex checks entire `#download` section. The function and its two fixture negative tests remain. |
| Part 2: `assert(cspHtml.includes(exactPhrase))` | **INVERTED** | Strip HTML comments (`<!--[\s\S]*?-->`). Assert visible content does **not** include `exactPhrase` on **both** `website/code-signing-policy.html` and `CODE_SIGNING_POLICY.md`. |
| Part 4: `assert(readme.includes('SignPath Foundation'))` | **REMOVED** | Replaced with: `assert(readme.includes('[code signing policy](CODE_SIGNING_POLICY.md)'))` and `assert(!readme.includes('is applying to the SignPath Foundation'))`. |

### 3.2 Full Assertions Specification

1. **Download Section (`#download` in `website/index.html`):**
   - `assert(downloadSection.includes('href="/code-signing-policy.html"'))`
   - `assert(downloadSection.includes('href="/privacy.html"'))`
   - `assert(downloadSection.includes("Windows installers aren't code-signed yet"))`
   - `assert(downloadSection.includes("Run anyway"))` (R6a)
2. **False Claims Prohibition Across All Docs (`index.html`, `code-signing-policy.html`, `README.md`, `CODE_SIGNING_POLICY.md`):**
   - For every doc:
     - `assert(!doc.includes('application in review'))`
     - `assert(!doc.includes('is applying to'))`
     - `assert(!doc.includes('applying to the SignPath'))`
3. **Status Check on Both Policy Files (R6b):**
   - `assert(policyMd.includes('Windows releases are **not code-signed yet**'))`
   - `assert(cspHtml.includes('Windows releases are <strong>not code-signed yet</strong>'))`
4. **Attribution Sentence Absence (R3):**
   - Strip comments: `const stripComments = s => s.replace(/<!--[\s\S]*?-->/g, '');`
   - `assert(!stripComments(cspHtml).includes('Free code signing provided by SignPath.io'))`
   - `assert(!stripComments(policyMd).includes('Free code signing provided by [SignPath.io]'))`
5. **False Signing Claims Outside Planned Section (R6c):**
   - Allow-list updater sentence: `const allowListed = text.replace(/Updates are signed with OrcheDev's own (?:signing )?key/gi, '');`
   - Run `checkNoPrematureSignedClaim(allowListed)` on:
     - `#download` section
     - `README.md` FAQ section
     - `CODE_SIGNING_POLICY.md` text preceding `### Planned signing process`
     - `website/code-signing-policy.html` text preceding `<h3>Planned signing process`
6. **Sitemap & Footer Links (Preserved):**
   - Sitemap lists `/privacy.html` and `/code-signing-policy.html`.
   - Footer links `/privacy.html` and `/code-signing-policy.html`.

### 3.3 Mutation Tests (Proving Assertions Fail on Bad Fixtures/Code)

No assertion compares constants against constants. All tests load real file contents or bad test fixtures.

| Assertion | Mutation | Expected Test Outcome |
|---|---|---|
| `#download` contains "Run anyway" (R6a) | Delete line 351 from `website/index.html` | `[FAIL] #download still contains "Run anyway"` |
| `#download` states installers aren't code-signed | Replace line 352 with `<p>Signed</p>` | `[FAIL] #download states Windows installers aren't code-signed yet` |
| Prohibit "application in review" | Add "application in review" into `README.md` | `[FAIL] no doc claims "application in review"` |
| Prohibit "is applying" | Add "is applying to the SignPath Foundation" into `website/index.html` | `[FAIL] no doc claims "is applying"` |
| Policy Status says "not code-signed yet" (R6b) | Revert line 3 of `CODE_SIGNING_POLICY.md` to old text | `[FAIL] CODE_SIGNING_POLICY.md states "not code-signed yet" in Status` |
| Attribution sentence absent in rendered text (R3) | Uncomment attribution in `website/code-signing-policy.html` | `[FAIL] visible code-signing-policy.html does not contain SignPath attribution` |
| Attribution sentence absent in rendered Markdown (R3) | Move attribution out of comment in `CODE_SIGNING_POLICY.md` | `[FAIL] visible CODE_SIGNING_POLICY.md does not contain SignPath attribution` |
| Installer signing check outside Planned (R6c) | Add "Windows installers are signed by SignPath" to `README.md` FAQ | `[FAIL] checkNoPrematureSignedClaim detects premature signing claim` |

---

## 4. `CHANGELOG.md` Entry Specification

Under `## [Unreleased]`, add the following entry to the `### Changed` section:

```markdown
- **Code signing policy reflects current unsigned status.** Windows releases are documented as unsigned after the initial SignPath Foundation application was declined due to early project visibility. OrcheDev plans to reapply once qualifying community adoption is established. Auto-updates continue to be verified via OrcheDev's cryptographic signing key.
```

---

## 5. Review Items Addressed (R1–R7)

- **R1:** Corrected line numbers to match grepped lines: `CODE_SIGNING_POLICY.md` MFA line 15; `website/code-signing-policy.html` meta line 8, callout line 30, attribution line 31, MFA line 34, steps lines 43–44.
- **R2:** Quoted exact line 351 of `website/index.html`: `<p class="dl-note">If Windows SmartScreen appears on first launch, choose <strong>More info → Run anyway</strong>.</p>`.
- **R3:** Enclosed the attribution sentence in an HTML comment (`<!-- ... -->`) in both `CODE_SIGNING_POLICY.md` and `website/code-signing-policy.html`. Added test checks verifying absence from comment-stripped text in both files.
- **R4:** Corrected Windows updater artifact description from `.tar.gz.sig` to "updater packages and their `.sig` signature files" signed with `TAURI_SIGNING_PRIVATE_KEY` (minisign key).
- **R5:** Provided explicit old check → new check mapping table for all existing tests in `tests/test_website_policy_links.js`.
- **R6:** Added assertions for (a) `#download` contains "Run anyway", (b) both policy files state "not code-signed yet" in Status, and (c) allow-listed updater sentence before running `checkNoPrematureSignedClaim` outside "Planned".
- **R7:** Updated CHANGELOG entry to state the application was declined and that OrcheDev plans to reapply later.

---

## 6. Requirement Traceability Matrix

| BUG-033 Requirement / Step | Addressed in Section |
|---|---|
| Step 1: `website/index.html` download card update | Section 2.1 |
| Step 2: `README.md` FAQ and privacy section updates | Section 2.2 |
| Step 3: `CODE_SIGNING_POLICY.md` & `website/code-signing-policy.html` updates | Sections 2.3 & 2.4 |
| Step 3: Attribution sentence preserved in comment/history | Sections 2.3 (B & E) and 2.4 (C) |
| Step 3: Planned signing process isolated | Sections 2.3 (D) and 2.4 (E) |
| Step 4: `tests/test_website_policy_links.js` update & mutations | Section 3 |
| Step 5: `CHANGELOG.md` entry under `[Unreleased]` | Section 4 |
