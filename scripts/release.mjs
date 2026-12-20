#!/usr/bin/env node
// Cut a release: check, bump the version everywhere, commit, tag and push.
// GitHub Actions (.github/workflows/release.yml) then builds the Windows and macOS
// installers and publishes the GitHub release; installed apps offer the update.
// Agents: follow RELEASING.md, which explains how to write the notes first.
//
//   npm run release -- --dry-run            preview: next version, commits, notes, checks
//   npm run release -- patch                (or: minor | major | x.y.z)
//   npm run release -- patch --no-push      commit + tag only
//   npm run release -- patch --skip-tests   skip the offline test gate
//
// Release notes come from CHANGELOG.md. Write them under "## [Unreleased]" (or
// "## [x.y.z] - Unreleased"); the script renames and dates that section.

import fs from 'fs';
import { execSync } from 'child_process';
import { takeRealProfileSnapshot, diffRealProfileSnapshot } from './lib/real_profile_snapshot.mjs';

const REPO = 'Ashish-Jeevanesan/orchedev';
const sh = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const noPush = args.includes('--no-push');
const skipTests = args.includes('--skip-tests');
const spec = args.find(a => !a.startsWith('--')) || (dryRun ? 'patch' : null);
const problems = [];

if (!spec) {
  console.error('Usage: npm run release -- <patch | minor | major | x.y.z> [--dry-run] [--no-push] [--skip-tests]');
  process.exit(1);
}

// Offline suites only: the live-model suites need signed-in CLIs and API projects.
const LAST_VERIFIED_GEMINI_VERSION = '0.73.0';
const TEST_GATE = [
  // BUG-023: a syntax error in any browser module leaves the UI stuck on "Loading workspace…"
  'node tests/test_frontend_syntax.js',
  'node tests/test_ui_smoke.js',
  'node --test tests/test_global_skills_backend.js',
  'node tests/test_global_skills_ui.js',
  'node tests/test_installer_assets.js',
  'node tests/test_duration_format.js',
  'node tests/test_plug_and_play_terminals.js',
  'node tests/test_work_queue.js',
  'node tests/test_activity_usage.js',
  'node tests/test_named_agents.js',
  'node --test utils/date-utils.test.js',
  'node tests/test_shared_home_cleanup.js',
  'node tests/test_claude_hook_shells.js',
  'node tests/test_hibernate.js',
  'node tests/test_terminal_memory.js',
  'node tests/test_gemini_policy_load.js',
  'node tests/test_terminal_clipboard.js',
  'node tests/test_stale_cleanup.js',
  'node tests/test_installer_hooks.js',
  'node tests/test_integrations_cleanup.js',
  'node tests/test_mcp_bridge_orphan.js',
  'node tests/test_update_settings.js',
  'node tests/test_ui_prefs.js',
  'node tests/test_website_policy_links.js',
  'node tests/test_onboarding_parser.js',
  'node tests/test_onboarding_api.js',
  'node tests/test_onboarding_ui.js',
  'node tests/test_cli_env_isolation.js',
  'node tests/test_timeout_notify.js',
  'node tests/test_transcript_mirror.js',
  'node tests/test_gemini_session_switch.js',
  'node tests/test_gemini_turn_stall.js',
  'node tests/test_worker_reconnect.js',
  'node tests/test_worker_sessions.js',
  'node tests/test_direct_prompts.js',
  'node tests/test_task_targets.js',
  ...(fs.existsSync('tests/test_workspaces.js') ? ['node tests/test_workspaces.js'] : []),
];

// ── version ──────────────────────────────────────────────────────────────────
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const [ma, mi, pa] = pkg.version.split('.').map(Number);
const version = spec === 'patch' ? `${ma}.${mi}.${pa + 1}`
  : spec === 'minor' ? `${ma}.${mi + 1}.0`
  : spec === 'major' ? `${ma + 1}.0.0`
  : spec.replace(/^v/, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`Not a valid version: ${spec}`);
  process.exit(1);
}

// ── git state ────────────────────────────────────────────────────────────────
if (sh('git rev-parse --abbrev-ref HEAD') !== 'main') problems.push('Releases are cut from main. Switch to main first.');
const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).replace(/\s+$/, '');
if (dirty) problems.push('The working tree has uncommitted changes. Commit them (or stash) first:\n' + dirty.split('\n').map(l => '    ' + l).join('\n'));
if (sh(`git tag --list v${version}`)) problems.push(`Tag v${version} already exists.`);

let lastTag = '';
try { lastTag = sh('git describe --tags --abbrev=0 --match "v*"'); } catch { /* first release */ }
const range = lastTag ? `${lastTag}..HEAD` : 'HEAD';
const commits = sh(`git log ${range} --no-merges --pretty=format:%s`).split('\n').filter(Boolean)
  .filter(s => !/^release: v/.test(s));

// ── release notes ────────────────────────────────────────────────────────────
const changelog = fs.readFileSync('CHANGELOG.md', 'utf8');
const headingRe = new RegExp(`^## \\[(?:Unreleased|${version.replace(/\./g, '\\.')})\\](?: - Unreleased)?[^\\n]*$`, 'mi');
const heading = changelog.match(headingRe)?.[0];
const notes = (() => {
  if (!heading) return '';
  const start = changelog.indexOf(heading) + heading.length;
  const next = changelog.indexOf('\n## [', start);
  return changelog.slice(start, next === -1 ? undefined : next).trim();
})();
if (!heading || !notes) {
  problems.push(`CHANGELOG.md has no notes for this release. Add a "## [Unreleased]" section at the top
    (### Added / ### Changed / ### Fixed, written for users) summarising the commits below.`);
}

// ── is auto-update live? (installed apps only update when latest.json exists) ──
async function updaterStatus() {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`,
      { headers: { 'User-Agent': 'orchedev-release' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return `could not check (GitHub answered ${res.status})`;
    const rel = await res.json();
    const names = (rel.assets || []).map(a => a.name);
    return names.includes('latest.json')
      ? `live (${rel.tag_name} has latest.json)`
      : `NOT live: ${rel.tag_name} has no latest.json. Add the TAURI_SIGNING_PRIVATE_KEY secret (see RELEASING.md) or installed apps will not be offered this release.`;
  } catch (e) { return `could not check (${e.message})`; }
}

// ── report ───────────────────────────────────────────────────────────────────
console.log(`\nOrcheDev ${pkg.version} → ${version}   (changes since ${lastTag || 'the first commit'})\n`);
console.log('Commits:');
console.log(commits.length ? commits.map(c => '  • ' + c).join('\n') : '  (none)');
console.log('\nRelease notes (CHANGELOG.md):');
console.log(notes ? notes.split('\n').map(l => '  ' + l).join('\n') : '  (missing)');
console.log(`\nAuto-update: ${await updaterStatus()}`);

// Gemini guard verification drift check (BUG-026)
let installedGeminiVersion = null;
try {
  const vOut = execSync('gemini --version', { encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] }).trim();
  const m = vOut.match(/\d+\.\d+\.\d+/);
  if (m) installedGeminiVersion = m[0];
} catch {}
if (installedGeminiVersion && installedGeminiVersion !== LAST_VERIFIED_GEMINI_VERSION) {
  console.log(`\n⚠ WARNING: Gemini CLI version drift! Installed: ${installedGeminiVersion}, guards last verified on: ${LAST_VERIFIED_GEMINI_VERSION}.`);
  console.log(`  Verify guards against ${installedGeminiVersion} before releasing (node tests/test_gemini_policy_load.js).`);
}

if (!commits.length) problems.push(`No commits since ${lastTag}; nothing to release.`);

if (problems.length) {
  console.log('\nBlocked:\n' + problems.map(p => '  ✗ ' + p).join('\n'));
  process.exit(dryRun ? 0 : 1);
}
if (dryRun) {
  console.log(`\nReady. Run: npm run release -- ${spec}`);
  process.exit(0);
}

// ── test gate ────────────────────────────────────────────────────────────────
if (!skipTests) {
  console.log('\nRunning offline tests…');
  const beforeSnapshot = takeRealProfileSnapshot();
  for (const cmd of TEST_GATE) {
    try { execSync(cmd, { stdio: 'pipe', timeout: 300000, env: { ...process.env, REQUIRE_BROWSER: '1', REQUIRE_SKILLS_BACKEND: '1' } }); console.log('  ✓ ' + cmd); }
    catch (e) {
      console.error('  ✗ ' + cmd + '\n' + String(e.stdout || '').slice(-2000) + String(e.stderr || '').slice(-2000));
      console.error('Tests failed; nothing was changed. Fix them, or rerun with --skip-tests if the failure is environmental.');
      process.exit(1);
    }
  }
  const afterSnapshot = takeRealProfileSnapshot();
  const diff = diffRealProfileSnapshot(beforeSnapshot, afterSnapshot);
  if (!diff.clean) {
    console.error('  ✗ Real profile leak detected in test gate:', diff);
    process.exit(1);
  }
  console.log('  ✓ Real profile isolation verified (zero files leaked into host profile)');
}

// ── bump ─────────────────────────────────────────────────────────────────────
pkg.version = version;
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
if (fs.existsSync('package-lock.json')) {
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  lock.version = version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = version;
  fs.writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n');
}
const cargo = 'src-tauri/Cargo.toml';
fs.writeFileSync(cargo, fs.readFileSync(cargo, 'utf8').replace(/^version = "[^"]+"/m, `version = "${version}"`));
const cargoLock = 'src-tauri/Cargo.lock';
if (fs.existsSync(cargoLock)) {
  fs.writeFileSync(cargoLock, fs.readFileSync(cargoLock, 'utf8')
    .replace(/(name = "orchedev"\r?\nversion = ")[^"]+"/, `$1${version}"`));
}
const today = new Date().toISOString().slice(0, 10);
fs.writeFileSync('CHANGELOG.md', changelog.replace(heading, `## [${version}] - ${today}`));

sh('git add package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock CHANGELOG.md');
sh(`git commit -m "release: v${version}"`);
sh(`git tag -a v${version} -m "OrcheDev v${version}"`);
console.log(`\nTagged v${version}.`);

if (noPush) {
  console.log(`Not pushed. When ready: git push origin main v${version}`);
} else {
  execSync(`git push origin main v${version}`, { stdio: 'inherit' });
  console.log(`Pushed. GitHub Actions is building the installers: https://github.com/${REPO}/actions`);
  console.log(`Release page (when the build finishes): https://github.com/${REPO}/releases/tag/v${version}`);
}
