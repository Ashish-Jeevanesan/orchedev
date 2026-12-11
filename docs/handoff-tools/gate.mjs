import fs from 'fs'; import path from 'path'; import { pathToFileURL } from 'url'; import { execSync } from 'child_process';
const repo = process.argv[2];
process.chdir(repo);
const { takeRealProfileSnapshot, diffRealProfileSnapshot } = await import(pathToFileURL(path.join(repo, 'scripts/lib/real_profile_snapshot.mjs')).href);
const src = fs.readFileSync('scripts/release.mjs', 'utf8');
const block = src.slice(src.indexOf('const TEST_GATE = ['), src.indexOf('];', src.indexOf('const TEST_GATE = [')));
const cmds = [...block.matchAll(/'(node tests\/[^']+)'/g)].map(m => m[1]).filter((c, i, a) => a.indexOf(c) === i);
const extra = process.argv.slice(3).map(f => 'node ' + f);
let bad = 0;
for (const cmd of [...cmds, ...extra]) {
  const before = takeRealProfileSnapshot();
  let out = '', ok = true;
  try { out = execSync(cmd, { encoding: 'utf8', stdio: 'pipe', timeout: 300000, env: { ...process.env, REQUIRE_BROWSER: '1' } }); }
  catch (e) { ok = false; out = (e.stdout || '') + (e.stderr || ''); }
  const d = diffRealProfileSnapshot(before, takeRealProfileSnapshot());
  const lines = out.trim().split(/\r?\n/).filter(l => /pass|fail|✓|ok/i.test(l));
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${cmd} | ${(lines[lines.length - 1] || '').trim().slice(0, 110)} | snapshot ${d.clean ? 'clean' : 'DIRTY ' + JSON.stringify(d)}`);
  if (!ok) { bad++; console.log(out.split(/\r?\n/).filter(l => /FAIL|Error/i.test(l)).slice(0, 8).join('\n')); }
  if (!d.clean) bad++;
}
console.log(`\n${cmds.length + extra.length} suites, ${bad} problem(s)`);
