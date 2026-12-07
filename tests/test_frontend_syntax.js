// tests/test_frontend_syntax.js
// BUG-023 guard: a syntax error or a broken import in ANY browser module stops the whole
// UI from loading (0.7.0 shipped stuck on "Loading workspace…" because of a duplicate
// `const` in public/js/terminal_view.js). Server-side suites never load these files, so
// this checks every module directly:
//   1. every public/js file parses as an ES module (node --check, module mode);
//   2. every relative import in public/js points at a file that exists and exports the
//      names imported from it;
//   3. every server/ and scripts/ file parses.
// No browser needed; runs in well under a second per file.

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { passed++; console.log(`  [PASS] ${desc}`); }
  else { failed++; console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`); }
};

function walk(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, exts));
    else if (exts.some(x => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

function checkSyntax(file, asModule) {
  const args = asModule ? ['--input-type=module', '--check'] : ['--check', file];
  const r = spawnSync(process.execPath, args, {
    input: asModule ? fs.readFileSync(file) : undefined,
    encoding: 'utf8'
  });
  if (r.status === 0) return null;
  const msg = (r.stderr || '').split(/\r?\n/).filter(Boolean);
  const where = msg.find(l => /^\[stdin\]:\d+|:\d+$/.test(l)) || '';
  const err = msg.find(l => /Error:/.test(l)) || msg[msg.length - 1] || 'unknown error';
  return `${where.replace('[stdin]', path.relative(ROOT, file))} ${err}`.trim();
}

const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');

// 1. Browser modules
console.log('\n[Part 1] Every public/js module parses');
const browserFiles = walk(path.join(ROOT, 'public', 'js'), ['.js', '.mjs']);
assert(browserFiles.length > 0, `found ${browserFiles.length} browser modules`);
for (const f of browserFiles) {
  const err = checkSyntax(f, true);
  assert(!err, `${rel(f)} parses as an ES module`, err || '');
}

// 2. Imports resolve and imported names exist
console.log('\n[Part 2] Browser imports resolve to real files and exports');
const exportCache = new Map();
function exportsOf(file) {
  if (exportCache.has(file)) return exportCache.get(file);
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const n = part.trim().split(/\s+as\s+/).pop().trim();
      if (n) names.add(n);
    }
  }
  if (/export\s+default\b/.test(src)) names.add('default');
  const reexportAll = /export\s*\*\s*from/.test(src);
  const res = { names, reexportAll };
  exportCache.set(file, res);
  return res;
}
for (const f of browserFiles) {
  const src = fs.readFileSync(f, 'utf8');
  const importRe = /import\s+([\s\S]*?)\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const m of src.matchAll(importRe)) {
    const clause = m[1];
    const target = path.resolve(path.dirname(f), m[2]);
    const exists = fs.existsSync(target);
    assert(exists, `${rel(f)} imports ${m[2]} (file exists)`);
    if (!exists) continue;
    const { names, reexportAll } = exportsOf(target);
    if (reexportAll) continue;
    const wanted = [];
    const braces = clause.match(/\{([^}]*)\}/);
    if (braces) for (const part of braces[1].split(',')) { const n = part.trim().split(/\s+as\s+/)[0].trim(); if (n) wanted.push(n); }
    const def = clause.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+\w+/, '').replace(/,/g, '').trim();
    if (def) wanted.push('default');
    const missing = wanted.filter(n => !names.has(n));
    assert(missing.length === 0, `${rel(f)} → ${m[2]} exports ${wanted.join(', ') || '(side effects)'}`,
      missing.length ? `missing export(s): ${missing.join(', ')}` : '');
  }
}

// 3. Server and scripts
console.log('\n[Part 3] Every server/ and scripts/ file parses');
const nodeFiles = [...walk(path.join(ROOT, 'server'), ['.js', '.mjs']), ...walk(path.join(ROOT, 'scripts'), ['.js', '.mjs'])];
for (const f of nodeFiles) {
  const err = checkSyntax(f, false);
  assert(!err, `${rel(f)} parses`, err || '');
}

// 4. Self-test: the checker really catches the BUG-023 pattern
console.log('\n[Part 4] The checker catches a duplicate declaration (BUG-023 pattern)');
const tmp = path.join(fs.mkdtempSync(path.join((await import('os')).tmpdir(), 'syntax_')), 'dup.js');
fs.writeFileSync(tmp, 'export function f(x) {\n  const sess = x;\n  const sess = x;\n  return sess;\n}\n');
assert(!!checkSyntax(tmp, true), 'a file declaring `const sess` twice is rejected');
fs.rmSync(path.dirname(tmp), { recursive: true, force: true });

console.log('\n===============================================================');
console.log(`  FRONT-END SYNTAX SUITE: ${passed} PASSED, ${failed} FAILED`);
console.log('===============================================================');
process.exit(failed > 0 ? 1 : 0);
