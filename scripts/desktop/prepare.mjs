#!/usr/bin/env node
// Stages everything the desktop app bundles next to the Rust shell:
//   src-tauri/resources/app/        server, core, public + production node_modules
//   src-tauri/binaries/node-<triple> the Node.js runtime used as the sidecar
// Run on the machine (or CI runner) that builds the installer: node-pty's native
// module and the Node binary must match the target platform.
//
//   node scripts/desktop/prepare.mjs [--target <rust-target-triple>]

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { markSpawnHelpersExecutable } from './spawn_helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TAURI = path.join(ROOT, 'src-tauri');
const STAGE = path.join(TAURI, 'resources', 'app');
const BIN_DIR = path.join(TAURI, 'binaries');
const COPY = ['server', 'core', 'public', 'package.json', 'package-lock.json', 'LICENSE', 'CHANGELOG.md'];

const HOST_TRIPLES = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu'
};

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}

const hostTriple = HOST_TRIPLES[`${process.platform}-${process.arch}`];
const target = arg('--target') || hostTriple;
if (!hostTriple) throw new Error(`Unsupported build host ${process.platform}-${process.arch}`);
if (target !== hostTriple) {
  throw new Error(`Cross-building is not supported: host is ${hostTriple}, target is ${target}. Build on a ${target} machine or runner.`);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  throw new Error(`Node ${process.versions.node} is too old: the app needs >= 22.5 (node:sqlite)`);
}

console.log(`[prepare] target ${target}, node ${process.version}`);

// 1. App sources
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
for (const item of COPY) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, path.join(STAGE, item), { recursive: true });
}

// 2. Production dependencies, built for this platform
execSync('npm ci --omit=dev --no-audit --no-fund', { cwd: STAGE, stdio: 'inherit' });
fs.rmSync(path.join(STAGE, 'package-lock.json'), { force: true });

// 2b. Shipped file manifest (BUG-024: stale file cleanup on updates)
const manifestFiles = [];
const collectFiles = (rel) => {
  const full = path.join(STAGE, rel);
  const st = fs.lstatSync(full);
  if (st.isDirectory()) {
    for (const c of fs.readdirSync(full)) {
      collectFiles(path.join(rel, c));
    }
  } else {
    manifestFiles.push(rel.replace(/\\/g, '/'));
  }
};
for (const item of fs.readdirSync(STAGE)) {
  collectFiles(item);
}
manifestFiles.push('.manifest.json');
const manifest = {
  version: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
  generatedAt: new Date().toISOString(),
  files: manifestFiles.sort()
};
fs.writeFileSync(path.join(STAGE, '.manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
console.log(`[prepare] generated .manifest.json with ${manifestFiles.length} files`);

// 2c. node-pty's macOS spawn-helper must be executable (BUG-039)
const spawnHelpers = markSpawnHelpersExecutable(STAGE);
console.log(`[prepare] marked ${spawnHelpers.length} spawn-helper file(s) executable`);
if (process.platform === 'darwin' && spawnHelpers.length === 0) {
  console.warn('::warning::no node-pty spawn-helper found; macOS terminals will not start');
}

// 3. Node runtime sidecar (Tauri expects binaries/node-<triple>[.exe])
fs.mkdirSync(BIN_DIR, { recursive: true });
for (const f of fs.readdirSync(BIN_DIR)) {
  if (f.startsWith('node-')) fs.rmSync(path.join(BIN_DIR, f));
}
const ext = process.platform === 'win32' ? '.exe' : '';
const nodeDest = path.join(BIN_DIR, `node-${target}${ext}`);
fs.copyFileSync(process.execPath, nodeDest);
if (ext === '') fs.chmodSync(nodeDest, 0o755);

const sizeMb = (dir) => {
  let total = 0;
  const walk = (p) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) for (const c of fs.readdirSync(p)) walk(path.join(p, c));
    else total += st.size;
  };
  walk(dir);
  return (total / 1048576).toFixed(1);
};
console.log(`[prepare] staged app: ${sizeMb(STAGE)} MB, node sidecar: ${(fs.statSync(nodeDest).size / 1048576).toFixed(1)} MB`);
