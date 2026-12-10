// tests/test_installer_assets.js
// The installer branding referenced in src-tauri/tauri.conf.json must exist and have the
// sizes and formats the bundlers expect; a missing or wrong file only shows up as a failed
// GitHub build (Windows: NSIS bitmaps; macOS: DMG background).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAURI = path.join(ROOT, 'src-tauri');
let passed = 0;
let failed = 0;
const assert = (c, d, x = '') => { if (c) { passed++; console.log(`  [PASS] ${d}`); } else { failed++; console.error(`  [FAIL] ${d}${x ? `\n         ${x}` : ''}`); } };

function bmpInfo(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 2) !== 'BM') return null;
  return { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)), bpp: b.readUInt16LE(28) };
}
function pngInfo(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const conf = JSON.parse(fs.readFileSync(path.join(TAURI, 'tauri.conf.json'), 'utf8'));
const nsis = conf.bundle?.windows?.nsis || {};
const dmg = conf.bundle?.macOS?.dmg || {};

console.log('\n[Installer branding] Windows (NSIS)');
for (const [key, w, h] of [['headerImage', 150, 57], ['uninstallerHeaderImage', 150, 57], ['sidebarImage', 164, 314]]) {
  const rel = nsis[key];
  assert(!!rel, `nsis.${key} is set`);
  if (!rel) continue;
  const file = path.join(TAURI, rel);
  assert(fs.existsSync(file), `${rel} exists`);
  if (!fs.existsSync(file)) continue;
  const info = bmpInfo(file);
  assert(!!info, `${rel} is a BMP file`);
  if (info) {
    assert(info.width === w && info.height === h, `${rel} is ${w}x${h}`, `got ${info.width}x${info.height}`);
    assert(info.bpp === 24, `${rel} is 24-bit (NSIS needs 24-bit BMPs)`, `got ${info.bpp}-bit`);
  }
}
for (const key of ['installerIcon', 'uninstallerIcon']) {
  const rel = nsis[key];
  assert(!!rel && fs.existsSync(path.join(TAURI, rel)) && rel.endsWith('.ico'), `nsis.${key} points at an existing .ico`, String(rel));
}

console.log('\n[Installer branding] License page');
const lic = conf.bundle?.licenseFile;
assert(!!lic && fs.existsSync(path.join(TAURI, lic)), 'bundle.licenseFile exists', String(lic));
if (lic && fs.existsSync(path.join(TAURI, lic))) {
  const text = fs.readFileSync(path.join(TAURI, lic), 'utf8');
  assert(/Apache License\s+Version 2\.0/.test(text), 'license page contains the Apache License 2.0 text');
  assert(/orchedev\.com\/privacy\.html/.test(text) && /update check/i.test(text), 'license page discloses the update check and links the privacy policy');
  assert(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text), 'license page is plain ASCII (renders the same in every NSIS language)');
}

console.log('\n[Installer branding] macOS (DMG)');
assert(!!dmg.background && fs.existsSync(path.join(TAURI, dmg.background)), 'dmg.background exists', String(dmg.background));
if (dmg.background && fs.existsSync(path.join(TAURI, dmg.background))) {
  const info = pngInfo(path.join(TAURI, dmg.background));
  const ws = dmg.windowSize || {};
  assert(!!info && info.width === ws.width && info.height === ws.height, 'DMG background matches dmg.windowSize', `${info?.width}x${info?.height} vs ${ws.width}x${ws.height}`);
}
for (const key of ['appPosition', 'applicationFolderPosition']) {
  const p = dmg[key];
  assert(!!p && p.x > 0 && p.y > 0 && p.x < (dmg.windowSize?.width || 0) && p.y < (dmg.windowSize?.height || 0), `dmg.${key} is inside the window`);
}

console.log('\n[Installer branding] macOS (Entitlements)');
const entitlements = conf.bundle?.macOS?.entitlements;
assert(!!entitlements && fs.existsSync(path.join(TAURI, entitlements)), 'bundle.macOS.entitlements points at an existing file', String(entitlements));
if (entitlements && fs.existsSync(path.join(TAURI, entitlements))) {
  const plistText = fs.readFileSync(path.join(TAURI, entitlements), 'utf8');
  assert(plistText.includes('com.apple.security.cs.allow-jit'), 'entitlements.plist includes allow-jit');
  assert(plistText.includes('com.apple.security.cs.allow-unsigned-executable-memory'), 'entitlements.plist includes allow-unsigned-executable-memory');
  assert(plistText.includes('com.apple.security.cs.disable-library-validation'), 'entitlements.plist includes disable-library-validation');
}

console.log('\n[Installer packaging] Runtime preparation');
const preparePath = path.join(ROOT, 'scripts', 'desktop', 'prepare.mjs');
assert(fs.existsSync(preparePath), 'prepare.mjs exists');
const prepareText = fs.readFileSync(preparePath, 'utf8');
// prepare.mjs runs npm ci at import, so check its wiring as text and the helper itself by running it
const npmAt = prepareText.indexOf("execSync('npm ci");
const markAt = prepareText.indexOf('markSpawnHelpersExecutable(STAGE)');
assert(/import \{ markSpawnHelpersExecutable \} from '\.\/spawn_helpers\.mjs'/.test(prepareText), 'prepare.mjs imports markSpawnHelpersExecutable');
assert(npmAt > -1 && markAt > npmAt, 'prepare.mjs marks spawn-helper files after npm ci has staged node_modules');

const { markSpawnHelpersExecutable } = await import('../scripts/desktop/spawn_helpers.mjs');
const os = await import('os');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_spawnhelper_'));
try {
  const mk = (rel, mode = 0o644) => { const f = path.join(tmp, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); fs.chmodSync(f, mode); return f; };
  const a = mk('node_modules/@homebridge/node-pty-prebuilt-multiarch/build/Release/spawn-helper');
  const b = mk('node_modules/@homebridge/node-pty-prebuilt-multiarch/prebuilds/darwin-arm64/spawn-helper');
  mk('node_modules/x/spawn-helper.txt');
  fs.mkdirSync(path.join(tmp, 'node_modules/y/spawn-helper'), { recursive: true });
  const marked = markSpawnHelpersExecutable(tmp).map((p) => path.resolve(p)).sort();
  assert(JSON.stringify(marked) === JSON.stringify([a, b].map((p) => path.resolve(p)).sort()), 'marks every nested spawn-helper file and nothing else', JSON.stringify(marked));
  if (process.platform !== 'win32') {
    assert((fs.statSync(a).mode & 0o111) === 0o111 && (fs.statSync(b).mode & 0o111) === 0o111, 'spawn-helper files are executable after marking');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n[Installer branding] Product metadata');
assert(conf.productName === 'OrcheDev', 'productName is OrcheDev');
assert(/Ashish Jeevanesan/.test(conf.bundle?.publisher || ''), 'publisher is set');
assert(/Copyright/.test(conf.bundle?.copyright || ''), 'copyright is set');

console.log('\n===============================================================');
console.log(`  INSTALLER ASSETS SUITE: ${passed} PASSED, ${failed} FAILED`);
console.log('===============================================================');
process.exit(failed > 0 ? 1 : 0);
