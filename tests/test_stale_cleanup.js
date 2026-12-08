// tests/test_stale_cleanup.js
// BUG-024: after an update, files the new version no longer ships are removed from the
// install's app\ folder (server/stale_cleanup.js, run first by server/launcher.js).
// Every case runs the real cleanStaleFiles() against a temp fixture laid out like a staged app.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanStaleFiles, MIN_MANIFEST_FILES } from '../server/stale_cleanup.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
const assert = (cond, desc) => {
  if (cond) { passed++; console.log(`  [PASS] ${desc}`); } else { failed++; console.error(`  [FAIL] ${desc}`); }
};
const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'test_stale_cleanup_'));
let n = 0;

/** A staged-app fixture: <base>/app with the entry files, `extra` filler files and a manifest. */
function makeApp({ name = 'app', version = '0.7.2', filler = 60, manifestExtra = [], manifestDrop = [] } = {}) {
  const base = path.join(sandbox, `case${++n}`);
  const appDir = path.join(base, name);
  const listed = ['package.json', 'server/launcher.js', 'server/launcher_main.js', 'server/stale_cleanup.js', 'server/server.js', 'public/index.html'];
  for (let i = 0; i < filler; i++) listed.push(`node_modules/pkg${i % 6}/lib/file${i}.js`);
  for (const rel of listed) {
    fs.mkdirSync(path.dirname(path.join(appDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(appDir, rel), `// ${rel}`);
  }
  const files = listed.filter((f) => !manifestDrop.includes(f)).concat(manifestExtra, ['.manifest.json']).sort();
  fs.writeFileSync(path.join(appDir, '.manifest.json'), JSON.stringify({ version, files }));
  return { base, appDir, listed, stateFile: path.join(base, 'data', 'state', 'install_cleanup.json') };
}
const put = (appDir, rel, text = 'x') => {
  fs.mkdirSync(path.dirname(path.join(appDir, rel)), { recursive: true });
  fs.writeFileSync(path.join(appDir, rel), text);
};
const has = (appDir, rel) => fs.existsSync(path.join(appDir, rel));
const quiet = { log: () => {} };

console.log('===============================================================');
console.log('  BUG-024: stale file cleanup');
console.log('===============================================================\n');

try {
  // (a) stale files and a stale package are removed, listed files kept, empty dirs pruned
  console.log('--- (a) remove unlisted files, keep listed ones ---');
  {
    const { appDir, listed, stateFile } = makeApp();
    put(appDir, 'server/zz_stale_probe.js');
    put(appDir, 'public/old.png');
    put(appDir, 'node_modules/dropped-dep/index.js');
    put(appDir, 'node_modules/dropped-dep/lib/deep/x.js');
    const logs = [];
    const r = cleanStaleFiles({ appDir, stateFile, log: (t, m) => logs.push(`${t} ${m}`) });
    assert(r.skipped === false && r.removedFiles.length === 4, `4 stale files removed (got ${r.removedFiles?.length})`);
    assert(!has(appDir, 'server/zz_stale_probe.js') && !has(appDir, 'public/old.png'), 'stale server and public files are gone');
    assert(!has(appDir, 'node_modules/dropped-dep'), 'the dropped dependency folder is pruned, nested folders included');
    assert(listed.every((f) => has(appDir, f)) && has(appDir, '.manifest.json'), `all ${listed.length} listed files and the manifest are kept`);
    assert(logs.filter((l) => l.startsWith('UPDATE:STALE_REMOVED ')).length === 4, 'one UPDATE:STALE_REMOVED line per removed file');
    assert(logs.some((l) => /^UPDATE:INSTALLED none -> 0\.7\.2 \(4 stale/.test(l)), 'UPDATE:INSTALLED <old> -> <new> with the count');
    assert(JSON.parse(fs.readFileSync(stateFile, 'utf8')).version === '0.7.2', 'state file records the cleaned version');
  }

  // (b) a junction inside app pointing outside: the link goes, the outside files stay
  console.log('\n--- (b) links are never followed ---');
  {
    const { base, appDir, stateFile } = makeApp();
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'USER DATA');
    fs.symlinkSync(outside, path.join(appDir, 'server', 'link_out'), 'junction');
    const r = cleanStaleFiles({ appDir, stateFile, ...quiet });
    assert(!fs.existsSync(path.join(appDir, 'server', 'link_out')), 'the unlisted junction itself is removed');
    assert(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8') === 'USER DATA', 'the folder it pointed to is untouched');
    assert(r.removedFiles.length === 1, 'nothing behind the junction was counted or removed');
  }

  // (c) no manifest: a dev checkout is left alone, quietly
  console.log('\n--- (c) no manifest ---');
  {
    const { appDir, stateFile } = makeApp();
    fs.unlinkSync(path.join(appDir, '.manifest.json'));
    put(appDir, 'server/zz_stale_probe.js');
    const r = cleanStaleFiles({ appDir, stateFile, ...quiet });
    assert(r.skipped && r.reason === 'no_manifest' && has(appDir, 'server/zz_stale_probe.js'), 'skipped, nothing touched');
    // The real repo: launcher.js runs this on every dev start, and the repo folder isn't "app".
    assert(cleanStaleFiles({ appDir: REPO, ...quiet }).reason === 'no_manifest', 'the repo checkout itself is skipped without an error');
  }

  // (d) an untrustworthy manifest never drives deletes
  console.log('\n--- (d) bad manifests ---');
  {
    const cases = [
      ['too few files', { filler: 10 }, /only \d+ files/],
      ['a "../" entry', { manifestExtra: ['../outside.txt'] }, /not a plain relative path/],
      ['a drive path', { manifestExtra: ['C:/Windows/x.dll'] }, /not a plain relative path/],
      ['an absolute path', { manifestExtra: ['/etc/passwd'] }, /not a plain relative path/],
      ['missing server/launcher.js', { manifestDrop: ['server/launcher.js'] }, /does not list server\/launcher\.js/]
    ];
    for (const [label, opts, re] of cases) {
      const { appDir, stateFile } = makeApp(opts);
      put(appDir, 'server/zz_stale_probe.js');
      const err = throws(() => cleanStaleFiles({ appDir, stateFile, ...quiet }));
      assert(re.test(err || '') && has(appDir, 'server/zz_stale_probe.js'), `${label}: refused (${err}), nothing deleted`);
    }
    assert(MIN_MANIFEST_FILES >= 50, `minimum manifest size is ${MIN_MANIFEST_FILES}`);
  }

  // (e) the folder must be OrcheDev's app folder
  console.log('\n--- (e) wrong folder ---');
  {
    const notApp = makeApp({ name: 'resources' });
    put(notApp.appDir, 'zz.js');
    let err = throws(() => cleanStaleFiles({ appDir: notApp.appDir, ...quiet }));
    assert(/not named "app"/.test(err || '') && has(notApp.appDir, 'zz.js'), `a folder not named "app" is refused (${err})`);
    const noLauncher = makeApp();
    fs.unlinkSync(path.join(noLauncher.appDir, 'server', 'launcher.js'));
    err = throws(() => cleanStaleFiles({ appDir: noLauncher.appDir, ...quiet }));
    assert(/missing server[\\/]launcher\.js/.test(err || ''), `an app folder without server/launcher.js is refused (${err})`);
    assert(/must be provided/.test(throws(() => cleanStaleFiles({ appDir: '', ...quiet })) || ''), 'an empty path is refused');
    assert(/root/.test(throws(() => cleanStaleFiles({ appDir: path.parse(sandbox).root, ...quiet })) || ''), 'a filesystem root is refused');
  }

  // (f) same version as last time: no walk at all
  console.log('\n--- (f) runs once per version ---');
  {
    const { appDir, stateFile } = makeApp();
    cleanStaleFiles({ appDir, stateFile, ...quiet });
    put(appDir, 'server/zz_after.js');
    const r = cleanStaleFiles({ appDir, stateFile, ...quiet });
    assert(r.skipped && r.reason === 'up_to_date' && has(appDir, 'server/zz_after.js'), 'second start with the same version walks nothing');
    // A new version cleans again.
    const m = JSON.parse(fs.readFileSync(path.join(appDir, '.manifest.json'), 'utf8'));
    fs.writeFileSync(path.join(appDir, '.manifest.json'), JSON.stringify({ ...m, version: '0.7.3' }));
    const r2 = cleanStaleFiles({ appDir, stateFile, ...quiet });
    assert(!r2.skipped && r2.oldVersion === '0.7.2' && !has(appDir, 'server/zz_after.js'), 'the next version cleans again (0.7.2 -> 0.7.3)');
  }

  // (g) a file that can't be deleted is logged; the rest are still removed
  console.log('\n--- (g) undeletable file ---');
  {
    const { appDir, stateFile } = makeApp();
    put(appDir, 'server/locked.js');
    put(appDir, 'server/zz_other.js');
    const logs = [];
    let r;
    if (process.platform === 'win32') {
      // Deny "delete" on the file for Everyone (Node deletes read-only files, so chmod isn't enough).
      const locked = path.join(appDir, 'server', 'locked.js');
      spawnSync('icacls', [locked, '/deny', '*S-1-1-0:(D)'], { stdio: 'ignore' });
      try {
        r = cleanStaleFiles({ appDir, stateFile, log: (t, m) => logs.push(`${t} ${m}`) });
      } finally {
        spawnSync('icacls', [locked, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' });
      }
    } else {
      fs.chmodSync(path.join(appDir, 'server'), 0o555); // no deletes in this folder
      r = cleanStaleFiles({ appDir, stateFile, log: (t, m) => logs.push(`${t} ${m}`) });
      fs.chmodSync(path.join(appDir, 'server'), 0o755);
    }
    assert(logs.some((l) => l.startsWith('UPDATE:STALE_REMOVE_FAILED') && l.includes('locked.js')), 'the failure is logged');
    if (process.platform === 'win32') assert(!has(appDir, 'server/zz_other.js'), 'the other stale file is still removed');
    assert(r && r.skipped === false, 'cleanup finishes instead of throwing');
  }

  // (h) case-insensitive file systems: a file renamed only by case is not deleted
  console.log('\n--- (h) case-only renames ---');
  {
    const { appDir, stateFile } = makeApp();
    // The new manifest says server/Server.js; on disk the old name server/server.js stays.
    const m = JSON.parse(fs.readFileSync(path.join(appDir, '.manifest.json'), 'utf8'));
    m.files = m.files.map((f) => (f === 'server/server.js' ? 'server/Server.js' : f));
    fs.writeFileSync(path.join(appDir, '.manifest.json'), JSON.stringify(m));
    cleanStaleFiles({ appDir, stateFile, caseInsensitive: true, ...quiet });
    assert(has(appDir, 'server/server.js'), 'with case-insensitive matching the module is kept');
    const def = process.platform === 'win32' || process.platform === 'darwin';
    assert(def, `case-insensitive matching is the default on ${process.platform}`);
  }

  // The launcher runs the cleanup first and never fails to start because of it.
  console.log('\n--- launcher ---');
  {
    const src = fs.readFileSync(path.join(REPO, 'server', 'launcher.js'), 'utf8');
    const staticImports = [...src.matchAll(/^import .* from '([^']+)';/gm)].map((x) => x[1]);
    assert(staticImports.every((s) => s.startsWith('node:') || s === './stale_cleanup.js'),
      `launcher.js statically imports only node: built-ins and stale_cleanup.js (${staticImports.join(', ')})`);
    // Run the real launcher in a fake staged app with a bad manifest: it must log and carry on to launcher_main.
    const { appDir } = makeApp({ filler: 3 });
    fs.copyFileSync(path.join(REPO, 'server', 'launcher.js'), path.join(appDir, 'server', 'launcher.js'));
    fs.copyFileSync(path.join(REPO, 'server', 'stale_cleanup.js'), path.join(appDir, 'server', 'stale_cleanup.js'));
    fs.writeFileSync(path.join(appDir, 'server', 'launcher_main.js'), "console.log('MAIN_REACHED');\n");
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const out = spawnSync(process.execPath, [path.join(appDir, 'server', 'launcher.js')], {
      encoding: 'utf8', env: { ...process.env, WORKBENCH_CWD: path.join(appDir, '..', 'data') }, timeout: 20000
    });
    const all = `${out.stdout}${out.stderr}`;
    assert(/UPDATE:CLEANUP_ERROR/.test(all) && /MAIN_REACHED/.test(all) && out.status === 0,
      'a cleanup error is logged and the app still starts');
  }
} catch (err) {
  console.error('Fatal test error:', err);
  failed++;
} finally {
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch (e) {}
}

console.log('\n===============================================================');
console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
console.log('===============================================================');
process.exit(failed > 0 ? 1 : 0);
