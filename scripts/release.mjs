#!/usr/bin/env node
// Cut a release: bump the version everywhere, commit, tag and push.
// GitHub Actions (.github/workflows/release.yml) then builds the Windows and macOS
// installers, publishes the GitHub release, and installed apps offer the update.
//
//   npm run release -- 0.3.0          (or: patch | minor | major)
//   npm run release -- 0.3.0 --no-push   (commit + tag only)

import fs from 'fs';
import { execSync } from 'child_process';

const sh = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const noPush = args.includes('--no-push');
const spec = args.find(a => !a.startsWith('--'));
if (!spec) {
  console.error('Usage: npm run release -- <x.y.z | patch | minor | major> [--no-push]');
  process.exit(1);
}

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

if (sh('git rev-parse --abbrev-ref HEAD') !== 'main') {
  console.error('Releases are cut from main. Switch to main first.');
  process.exit(1);
}
if (sh('git status --porcelain')) {
  console.error('Commit or stash your changes first; the working tree must be clean.');
  process.exit(1);
}
if (sh(`git tag --list v${version}`)) {
  console.error(`Tag v${version} already exists.`);
  process.exit(1);
}
if (!fs.readFileSync('CHANGELOG.md', 'utf8').includes(`## [${version}]`)) {
  console.error(`CHANGELOG.md has no "## [${version}]" section. Add the release notes first (they become the update notes).`);
  process.exit(1);
}

// package.json (tauri.conf.json reads its version from here) + lockfile
pkg.version = version;
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
if (fs.existsSync('package-lock.json')) {
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  lock.version = version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = version;
  fs.writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n');
}
// Cargo manifest + lockfile entry for the shell crate
const cargo = 'src-tauri/Cargo.toml';
fs.writeFileSync(cargo, fs.readFileSync(cargo, 'utf8').replace(/^version = "[^"]+"/m, `version = "${version}"`));
const cargoLock = 'src-tauri/Cargo.lock';
if (fs.existsSync(cargoLock)) {
  fs.writeFileSync(cargoLock, fs.readFileSync(cargoLock, 'utf8')
    .replace(/(name = "orchedev"\r?\nversion = ")[^"]+"/, `$1${version}"`));
}

// Date the changelog entry if it is still marked Unreleased
const today = new Date().toISOString().slice(0, 10);
const changelog = fs.readFileSync('CHANGELOG.md', 'utf8');
fs.writeFileSync('CHANGELOG.md', changelog.replace(`## [${version}] - Unreleased`, `## [${version}] - ${today}`));

sh('git add package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock CHANGELOG.md');
sh(`git commit -m "release: v${version}"`);
sh(`git tag -a v${version} -m "OrcheDev v${version}"`);
console.log(`Tagged v${version}.`);

if (noPush) {
  console.log(`Not pushed. When ready: git push origin main v${version}`);
} else {
  execSync(`git push origin main v${version}`, { stdio: 'inherit' });
  console.log(`Pushed. GitHub Actions is building the installers: https://github.com/Ashish-Jeevanesan/orchedev/actions`);
}
