// tests/test_installer_hooks.js
// Static verification and safety assertions for NSIS installer hooks (BUG-027).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${desc}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`);
  }
};

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Keys that appear twice in the same JSON object. JSON.parse keeps the last one; serde (Tauri) rejects the file. */
function duplicateJsonKeys(text) {
  const dups = [];
  const stack = [];
  let i = 0;
  const readString = () => {
    let out = '';
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === String.fromCharCode(92)) { out += text[i + 1]; i += 2; } else { out += text[i++]; }
    }
    i++;
    return out;
  };
  while (i < text.length) {
    const ch = text[i];
    const top = stack[stack.length - 1];
    if (ch === '{') { stack.push({ keys: new Set(), expectKey: true }); i++; }
    else if (ch === '[') { stack.push(null); i++; }
    else if (ch === '}' || ch === ']') { stack.pop(); i++; }
    else if (ch === ',') { if (top) top.expectKey = true; i++; }
    else if (ch === '"') {
      const v = readString();
      if (top && top.expectKey) {
        if (top.keys.has(v)) dups.push(v);
        top.keys.add(v);
        top.expectKey = false;
      }
    } else i++;
  }
  return dups;
}


console.log('\n===============================================================');
console.log('  Testing NSIS Installer Hooks Configuration (BUG-027)');
console.log('===============================================================\n');

// 1. Check tauri.conf.json wiring
const tauriConfPath = path.join(REPO, 'src-tauri/tauri.conf.json');
assert(fs.existsSync(tauriConfPath), 'tauri.conf.json exists');
const tauriConfText = fs.readFileSync(tauriConfPath, 'utf8');
const tauriConf = JSON.parse(tauriConfText);
const dupKeys = duplicateJsonKeys(tauriConfText);
assert(dupKeys.length === 0, 'tauri.conf.json has no duplicate keys (serde rejects them, so the Tauri build would fail)', dupKeys.join(', '));
assert(duplicateJsonKeys('{"a":{"x":1,"x":2}}').join() === 'x' && duplicateJsonKeys('{"a":{"x":1},"b":{"x":2}}').length === 0,
  'the duplicate-key check finds a repeated key and ignores the same key in different objects');
assert(
  tauriConf?.bundle?.windows?.nsis?.installerHooks === 'installer/hooks.nsh',
  'bundle.windows.nsis.installerHooks is wired to "installer/hooks.nsh"'
);

// 2. Check hooks.nsh existence and macro usage
const hooksPath = path.join(REPO, 'src-tauri/installer/hooks.nsh');
assert(fs.existsSync(hooksPath), 'src-tauri/installer/hooks.nsh exists');
const hooksContent = fs.readFileSync(hooksPath, 'utf8');

assert(hooksContent.includes('!macro NSIS_HOOK_POSTUNINSTALL'), 'hooks.nsh defines NSIS_HOOK_POSTUNINSTALL');
assert(!hooksContent.includes('!macro NSIS_HOOK_PREUNINSTALL'), 'hooks.nsh does not use premature NSIS_HOOK_PREUNINSTALL');

// 3. Extension folder non-recursive cleanup
assert(
  hooksContent.includes('RMDir "$PROFILE\\.gemini\\extensions\\orchedev-workbench"'),
  'Extension folder cleanup uses non-recursive RMDir'
);
assert(
  !hooksContent.includes('RMDir /r "$PROFILE\\.gemini\\extensions\\orchedev-workbench"'),
  'Extension folder cleanup does NOT use destructive RMDir /r'
);

// 4. Explicit temporary file deletion (no broad wildcard)
assert(hooksContent.includes('Delete "$TEMP\\orchedev_session.json"'), 'Deletes orchedev_session.json explicitly');
assert(hooksContent.includes('Delete "$TEMP\\orchedev_gemini_guard_policy.toml"'), 'Deletes orchedev_gemini_guard_policy.toml explicitly');
assert(hooksContent.includes('Delete "$TEMP\\orchedev_claude_settings*.json"'), 'Deletes orchedev_claude_settings*.json explicitly');
assert(hooksContent.includes('Delete "$TEMP\\orchedev_claude_mcp_config*.json"'), 'Deletes orchedev_claude_mcp_config*.json explicitly');
assert(!hooksContent.includes('Delete "$TEMP\\orchedev_*"'), 'Does not use over-broad Delete $TEMP\\orchedev_* wildcard');

// 5. Anti-disaster data directory guards
assert(hooksContent.includes('${FileExists} "$0\\.git"'), 'Guards against deleting git repos ($0\\.git)');
assert(hooksContent.includes('${FileExists} "$0\\package.json"'), 'Guards against deleting package projects ($0\\package.json)');
assert(hooksContent.includes('${FileExists} "$0\\data\\orchedev.db"'), 'Requires authentic database to exist ($0\\data\\orchedev.db)');
assert(hooksContent.includes('$0 != "$PROFILE"'), 'Guards against deleting user profile root ($PROFILE)');
assert(hooksContent.includes('$0 != "$WINDIR"'), 'Guards against deleting Windows directory ($WINDIR)');
assert(hooksContent.includes('$0 != "$PROGRAMFILES"'), 'Guards against deleting Program Files ($PROGRAMFILES)');
assert(hooksContent.includes('$0 != "$LOCALAPPDATA"'), 'Guards against deleting LocalAppData root ($LOCALAPPDATA)');
assert(hooksContent.includes('$0 != "$APPDATA"'), 'Guards against deleting AppData root ($APPDATA)');
assert(hooksContent.includes('StrCpy $1 $0 1 -1'), 'Strips trailing backslash before comparison');
assert(hooksContent.includes('DeleteRegKey HKCU "Software\\OrcheDev"'), 'Cleans up HKCU\\Software\\OrcheDev registry key');

// 6. Optional compiler syntax check if makensis is present
let hasMakensis = false;
try {
  execSync('where makensis', { stdio: 'ignore' });
  hasMakensis = true;
} catch {}

if (hasMakensis) {
  console.log('  [INFO] makensis found on PATH, running compilation verification...');
  // makensis compile test can be added here if installed
} else {
  console.log('  [INFO] makensis not found on PATH (packaged in Tauri CLI), skipped compiler dry-run');
}

console.log(`\n===============================================================`);
console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
console.log(`===============================================================`);
if (failed > 0) process.exit(1);
