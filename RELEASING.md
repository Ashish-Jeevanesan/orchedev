# Releasing OrcheDev

This is the playbook an agent follows when asked to **"add a release"**, "ship an update" or "push a release". One command does the mechanics; the agent's job is the notes.

## What an agent does

1. **Get to a clean `main`.**
   - `git status`. If there are uncommitted changes that belong in the release, run the tests (step 3) first, then commit them with a clear message.
   - Ask before committing anything you did not write, and never commit `.workbench/`, `data/`, `.gemini/`, session files, tokens or `*.key` files.
   - Commits use the repo's own git identity (`git config user.email` in this repo). Do not change it.
2. **Preview.** Run `npm run release -- --dry-run`. It prints the next version, every commit since the last tag, the current notes, and whether auto-update is live.
3. **Check it works.**
   - The release command runs the offline test suites itself, including:
     - `test_frontend_syntax.js`, which checks that every file parses and every import resolves;
     - `test_ui_smoke.js`, which loads the real UI in headless Chrome or Edge and fails on any page error.
   - The release fails if no browser is found. Set `CHROME_PATH` if yours isn't in the usual place.
   - **Required, every release:** run `npm start`, open the app, and confirm:
     - it gets past "Loading workspace…" to the start screen;
     - a workspace opens and its terminals come online;
     - the browser console (F12) shows no red errors.

     Say in your report that you did this. 0.7.0 shipped with a page that never loaded (BUG-023).
3b. **Update the docs and website** for anything users will notice:
   - `README.md`: the features list and any screenshots of changed screens.
   - `website/index.html`: the feature sections. Download links and the version number are fetched live from GitHub, so leave those alone.
   - Commit these changes. Netlify redeploys orchedev.com from `main` when the release pushes.
4. **Write the notes.** Add this section at the top of `CHANGELOG.md`, directly under the intro paragraph:

   ```markdown
   ## [Unreleased]

   ### Added
   - …

   ### Changed
   - …

   ### Fixed
   - …
   ```

   - Summarise the commits from the dry run **for users, not developers**: what they can now do, what behaves differently, what broke and is now fixed. Leave out internal refactors, test-only changes and website-only changes.
   - Bold the name of each headline feature. Drop any heading that has no items.
   - These notes become the GitHub release text **and** the text in the app's "Update available" dialog, so keep them short and plain.
   - Commit: `git commit -am "docs: release notes"`.
5. **Pick the version.**
   - `patch` (0.3.1 → 0.3.2): fixes only.
   - `minor` (0.3.1 → 0.4.0): any new feature.
   - `major`: breaking changes to saved data or the agent tools.
6. **Release.** Run `npm run release -- <patch|minor|major>`. It:
   - checks the tree is clean, on `main`, and the tag is free;
   - runs the offline tests;
   - renames `## [Unreleased]` to `## [x.y.z] - <today>`;
   - bumps `package.json`, `package-lock.json`, `src-tauri/Cargo.toml` and `Cargo.lock`;
   - commits `release: vx.y.z`, tags `vx.y.z`, and pushes `main` and the tag.
7. **Report back** with the version, the notes, and these links:
   - Build: https://github.com/Ashish-Jeevanesan/orchedev/actions
   - Release: https://github.com/Ashish-Jeevanesan/orchedev/releases

   The build takes about 15 minutes.

Never force-push, never move or delete an existing tag, and never edit a published release's assets. If something is wrong, ship the next patch.

**Options:**

- `--no-push`: commit and tag locally only.
- `--skip-tests`: skip the test gate. Use it only when a failure is environmental (for example, a CLI isn't signed in), and say so in your report.

## How installed apps get the update

- The desktop app checks `releases/latest/download/latest.json`:
  - 20 seconds after it starts,
  - every hour, and when the window regains focus more than an hour after the last check,
  - whenever the user picks **Check for updates** in Settings, or **Check for Updates…** from the tray or menu-bar icon.
- When a newer version is listed, the header shows **Update available** and the app shows the notes and asks the user (once per version for automatic checks; asking again if agents are mid-task). It then downloads the installer, verifies its signature against the public key built into the app, installs it and restarts. Settings, workspaces and tasks in `~/OrcheDev` are kept.
- `latest.json` and the `.sig` files are only produced when the repository has the signing secret. One-time setup in GitHub → Settings → Secrets and variables → Actions:
  - `TAURI_SIGNING_PRIVATE_KEY`: the full contents of the private updater key file. That file stays on the maintainer's machine and is never committed.
  - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the key's password. Leave it empty if the key has none.
- The dry run reports "Auto-update: NOT live" while the latest release has no `latest.json`. In that case, users have to download the new installer from the Releases page or orchedev.com.

## If a build fails

- The release stays a draft, so users are not offered anything.
- Fix the cause on `main` and release the next patch.
- Delete the leftover draft on the Releases page (drafts only, never published releases).
