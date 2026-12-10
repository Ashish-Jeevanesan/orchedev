# BUG-039 design: the macOS app starts (JIT entitlements), and a failed start always explains itself

Author: Apollo, 2026-12-09. The root cause was confirmed by Ashish on the reporting Mac: re-signing without the hardened runtime made it start. Apollo can't run macOS here, so the macOS parts are checked by CI and then on the Mac (section 6).

## 1. Code today (grep lines)
```
src-tauri/tauri.conf.json:65:      "signingIdentity": "-",                 ad-hoc, hardened runtime (Tauri 2 default), NO entitlements
src-tauri/src/server.rs:19:const READY_TIMEOUT: Duration = Duration::from_secs(45);
src-tauri/src/server.rs:100:fn login_shell_path() -> Option<String> {       `.output()` with no time limit
src-tauri/src/server.rs:125:fn open_log_state(data: &Path) -> LogState {
src-tauri/src/server.rs:210:    let log = Arc::new(Mutex::new(open_log_state(&data)));   AFTER cmd.spawn(), so nothing is logged before it
src-tauri/src/server.rs:247:        .recv_timeout(READY_TIMEOUT)               waits 45 s even if the server died at once
src-tauri/src/server.rs:307:fn pipe_to_log<R: Read + Send + 'static>(src: R, log: Arc<Mutex<LogState>>, prefix: &'static str) {
src-tauri/src/server.rs:432:#[cfg(test)]                                    an existing unit-test module
scripts/desktop/prepare.mjs:95:if (ext === '') fs.chmodSync(nodeDest, 0o755);   spawn-helper is never made executable
.github/workflows/release.yml:115:        uses: tauri-apps/tauri-action@v0       builds AND uploads in one step
.github/workflows/release.yml:127:  publish:                                     needs: build, so a failed build job blocks publishing
```
`open_log_state` creates `desktop.log` (`create(true)`). But with the spawn failing to produce output, nothing is written, and the dialog points at a file the user doesn't find.

## 2. Build (macOS)
- **NEW** `src-tauri/entitlements.plist`, a plist dict with `com.apple.security.cs.allow-jit`, `com.apple.security.cs.allow-unsigned-executable-memory` and `com.apple.security.cs.disable-library-validation`, each `<true/>`.
- `tauri.conf.json` → `bundle.macOS.entitlements: "entitlements.plist"`. Keep `signingIdentity: "-"` and the hardened runtime: notarization needs it later.
- Tauri's bundler signs the binaries in `Contents/MacOS` (the `node` sidecar is one) with the configured entitlements. **The CI check below proves it.** If the check shows the sidecar without the entitlement, switch the macOS job to: build without upload (`npx tauri build`), re-sign `Contents/MacOS/node` and then the app with `codesign --force --options runtime --entitlements src-tauri/entitlements.plist --sign -`, rebuild the `.dmg` and updater archive from the re-signed app, and upload with `gh release upload`. Use this fallback only if the check fails.
- `prepare.mjs`: after staging, walk `STAGE` and `chmod 0o755` every file named `spawn-helper` (node-pty's macOS helper). Log the count. `tests/test_installer_assets.js` gets a check that `prepare.mjs` contains this step. Plain text, but it keeps the step from being dropped.

## 3. CI guard (release.yml, macOS only, after tauri-action)
**NEW** step "Check the macOS app starts" (`if: matrix.platform == 'macos-latest'`, bash):
1. `APP=$(ls -d src-tauri/target/${{ matrix.target }}/release/bundle/macos/*.app)`.
2. `codesign -d --entitlements - "$APP/Contents/MacOS/node" | grep -q allow-jit`, or fail with "node sidecar has no JIT entitlement".
3. `"$APP/Contents/MacOS/node" -e "const p=require('$APP/Contents/Resources/app/node_modules/@homebridge/node-pty-prebuilt-multiarch'); const t=p.spawn('/bin/echo',['pty-ok']); t.onData(d=>{if(d.includes('pty-ok')){console.log('ok');process.exit(0)}}); setTimeout(()=>process.exit(2),10000)"` must print `ok`. This proves JIT, the native module and `spawn-helper`.
4. Start the server headless (`HEADLESS=1 ORCHEDEV_DESKTOP=1 WORKBENCH_CWD=$(mktemp -d)`, the launcher from `Contents/Resources/app/server/launcher.js`), and wait up to 60 s for a line starting with `ORCHEDEV_READY `. Then close stdin, which shuts the server down. Otherwise fail.

The release stays a draft until `publish`, which needs this job. So a broken macOS build is never published.

## 4. Start-up diagnostics (server.rs)
1. **Log first:** move `open_log_state(&data)` before `cmd.spawn()`. Write a header with **NEW** `write_start_header(&log, …)`:
   `=== OrcheDev <version> starting: os=<os> arch=<arch> node=<path> app=<app_dir> data=<data> ===`.
   Also log `login_shell_path` with its duration and whether it timed out.
2. **Early exit:** **NEW** `wait_ready_or_exit(rx, &child, timeout) -> Result<Ready, StartError>`. It loops `rx.recv_timeout(250 ms)`, and between waits calls `child.try_wait()`:
   - on exit → `StartError::Exited { code, signal }`. On Unix the signal comes from `ExitStatusExt::signal()`, for example 5 = SIGTRAP;
   - on timeout → `StartError::Timeout`.

   **NEW** stderr tail: `pipe_to_log` also pushes each line into an `Arc<Mutex<VecDeque<String>>>` holding the last 20 lines.

   Messages:
   - Exited: "The workbench server stopped while starting (exit code X / signal Y).\n\nLast output:\n<tail>". On macOS with signal 5, add "This usually means macOS blocked the bundled Node. See the README's Mac section."
   - Timeout: today's text.

   Both are also written to the log.
3. **Login-shell time limit:** **NEW** `run_with_timeout(cmd, Duration) -> Option<Output>`. It spawns with piped stdout, polls `try_wait` every 50 ms, and on timeout calls `kill()` and returns `None`. `login_shell_path` uses 5 s. On a timeout or empty result, fall back to `$PATH` plus `:/opt/homebrew/bin:/usr/local/bin`.
4. **First launch:** **NEW** marker `data/.started_ok`, written after a successful ready. Without it, on macOS, the timeout is 120 s, not 45 s, and the splash shows "The first start can take a minute on macOS." (`splash/`: a `first-run` class set by the Rust side through `eval` on the splash window, or simply always show the note on macOS until ready).
5. Windows and Linux behaviour is unchanged, apart from 1–3, which are cross-platform improvements.

## 5. Docs
README and website Mac card: "If macOS says OrcheDev can't be opened, run `xattr -cr /Applications/OrcheDev.app` once. *Open Anyway* alone may not cover the bundled Node." `tests/test_website_policy_links.js`-style text checks: add one assertion each that the `xattr -cr` line is present.

## 6. Tests and live check
- **Rust unit tests** in `server.rs` `mod tests`. They run on Windows too, with `cargo test --manifest-path src-tauri/Cargo.toml`:
  - T1 `wait_ready_or_exit` with a child that exits at once with code 3: `node -e "process.exit(3)"` (node from PATH); `Exited { code: Some(3) }` within 2 s;
  - T2 a child that sleeps (`node -e "setTimeout(()=>{},60000)"`) with a 1 s timeout → `Timeout`, then kill the child;
  - T3 a child that prints `ORCHEDEV_READY {"port":1,"token":"t"}` → Ready (send through the same channel code);
  - T4 `run_with_timeout` with the sleeping child at 500 ms → `None` and the child is killed (`try_wait` is `Some` afterwards);
  - T5 stderr tail keeps the last 20 of 30 lines.
- **Mutations:**
  - (a) `wait_ready_or_exit` without `try_wait` → T1 FAIL (timeout instead of exit);
  - (b) `run_with_timeout` without `kill` → T4 FAIL.
- `node tests/test_installer_assets.js` (`spawn-helper` step) and the website/README checks.
- **Live check on Windows (now):** a dev build of the desktop app with `ORCHEDEV_NODE` pointing at a `.cmd` that exits 3. The dialog says "stopped while starting (exit code 3)" within about 2 s, and `desktop.log` has the header and the tail.
- **Live check on the Mac (after release):**
  - the CI step passes;
  - on the reporting Mac, without the manual re-sign, OrcheDev starts;
  - `codesign -d --entitlements - …/MacOS/node` shows `allow-jit`.

## 7. Requirement table
| BUGS.md item | Section |
|---|---|
| Fix the build first (entitlements; sidecar covered; keep the hardened runtime) | 2, 3 (step 2) |
| CI guard: node + node-pty + server ready | 3 |
| Always write a log, with a header | 4.1 |
| Detect early exit within about 2 s, with exit code/signal and stderr | 4.2, T1, T5 |
| Login-shell time limit with fallback | 4.3, T4 |
| `spawn-helper` executable plus a check | 2, 3 (step 3), the installer_assets check |
| First-launch tolerance (120 s plus a note) | 4.4 |
| Docs: `xattr -cr` | 5 |
