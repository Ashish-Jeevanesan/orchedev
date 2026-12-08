// tests/test_gemini_policy_load.js
// BUG-026: Verification that OrcheDev's generated Gemini guard policy loads cleanly
// into the real Gemini CLI without any ReDoS/nested-quantifier or syntax rejections.
//
// 1. Checks if real Gemini CLI is installed; skips gracefully if missing.
// 2. Writes OrcheDev's generated guard policy to a temp file and runs:
//      gemini --policy <tmpfile> --list-extensions
//    with isolated GEMINI_CLI_HOME, HOME, USERPROFILE, and GEMINI_API_KEY="dummy-key".
//    Asserts 0 "Policy file error" in stdout + stderr.
// 3. Writes a known-bad policy (with nested quantifiers) and verifies "Policy file error" DOES appear.
// 4. Unit test: startup-output detector fed ANSI-wrapped and line-wrapped sample output.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildGeminiGuardPolicy } from '../server/gemini_guard_policy.js';
import { scanGeminiPolicyOutput } from '../server/terminal_manager.js';

let passed = 0;
let failed = 0;
function assert(cond, desc) {
  if (cond) { console.log(`  [PASS] ${desc}`); passed++; } else { console.error(`  [FAIL] ${desc}`); failed++; }
}

console.log('===============================================================');
console.log('  BUG-026: Gemini Real-CLI Policy Loading Test Suite');
console.log('===============================================================\n');

// ── Check if Gemini CLI is available ─────────────────────────────────────────
let geminiAvailable = false;
try {
  const check = spawnSync('cmd.exe', ['/c', 'gemini', '--version'], {
    encoding: 'utf8',
    timeout: 30000 // a cold Gemini start can take several seconds; a timeout here would silently skip the test
  });
  const version = String(check.stdout || '').trim();
  if (/\d+\.\d+\.\d+/.test(version)) {
    geminiAvailable = true;
    console.log(`[INFO] Found Gemini CLI version ${version}\n`);
  }
} catch (e) {
  // Not found or failed
}

if (!geminiAvailable) {
  console.log('[SKIP] Gemini CLI is not installed on this machine. Skipping real-CLI policy tests.');
  process.exit(0);
}

// ── Part 1: Generated OrcheDev policy loads into real Gemini with 0 errors ────
console.log('--- Part 1: Real Gemini CLI loads OrcheDev guard policy ---');
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-policy-test-'));
  const policyPath = path.join(tmpDir, 'orchedev_gemini_guard_policy.toml');
  const policyContent = buildGeminiGuardPolicy();
  fs.writeFileSync(policyPath, policyContent, 'utf8');

  let combined = '';
  let exitCode = 0;
  try {
    const res = spawnSync('cmd.exe', ['/c', 'gemini', '--policy', policyPath, '--list-extensions'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        GEMINI_CLI_HOME: tmpDir,
        GEMINI_API_KEY: 'test-api-key',
        GEMINI_CLI_NO_RELAUNCH: '1'
      },
      timeout: 15000
    });
    exitCode = res.status;
    combined = (res.stdout || '') + '\n' + (res.stderr || '');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  assert(exitCode === 0, `1.1 Gemini CLI exited with code 0 (got ${exitCode})`);
  assert(!combined.includes('Policy file error'), '1.2 No "Policy file error" in output');
  assert(!combined.includes('Unsafe regex pattern'), '1.3 No "Unsafe regex pattern" in output');
  assert(!combined.includes('ReDoS'), '1.4 No ReDoS warnings in output');
}

// ── Part 2: Known-bad policy produces "Policy file error" ────────────────────
console.log('\n--- Part 2: Real Gemini CLI rejects known-bad nested quantifier policy ---');
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-policy-bad-'));
  const policyPath = path.join(tmpDir, 'orchedev_gemini_guard_policy.toml');
  // Write a policy containing the old BUG-026 nested quantifier pattern
  const badPolicy = [
    '[[rule]]',
    'toolName = ["write_file", "replace"]',
    'argsPattern = \'"file_path":"([^"]*[\\\\/])?\\.env[^"\\\\/]*"\'',
    'decision = "deny"',
    'priority = 900',
    'denyMessage = "Blocked"',
    ''
  ].join('\n');
  fs.writeFileSync(policyPath, badPolicy, 'utf8');

  let combined = '';
  try {
    const res = spawnSync('cmd.exe', ['/c', 'gemini', '--policy', policyPath, '--list-extensions'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        GEMINI_CLI_HOME: tmpDir,
        GEMINI_API_KEY: 'test-api-key',
        GEMINI_CLI_NO_RELAUNCH: '1'
      },
      timeout: 15000
    });
    combined = (res.stdout || '') + '\n' + (res.stderr || '');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  assert(combined.includes('Policy file error'), '2.1 Known-bad policy produces "Policy file error"');
  assert(combined.includes('Unsafe regex pattern (potential ReDoS)'), '2.2 Known-bad policy produces ReDoS warning');
}

// ── Part 3: Startup output detector unit test (ANSI + line-wrapped) ──────────
console.log('\n--- Part 3: Startup output scanner unit test ---');
{
  // Realistic simulated output from Gemini CLI containing ANSI colors, cursor codes, and re-wrapped lines
  const simulatedAnsiOutput = [
    '\u001b[?25l\u001b[2J\u001b[m\u001b[H\u001b[31m✕\u001b[39m \u001b[1m[USER]\u001b[22m Policy file error in',
    '  orchedev_gemini_guard_policy.toml:',
    '    Unsafe regex pattern (potential ReDoS)',
    '  Pattern: "file_path":"([^"]*[\\/])?\\.env[^"\\/]*"',
    '    Suggestion: Avoid nested quantifiers or extremely long patterns',
    '',
    '\u001b[31m✕\u001b[39m \u001b[1m[USER]\u001b[22m Policy file error in',
    '  orchedev_gemini_guard_policy.toml:',
    '    Unsafe regex pattern (potential ReDoS)',
    '  Pattern: \\x00"command":"(?:.*\\bdel\\s+/[sS]\\b)',
    '    Suggestion: Avoid nested quantifiers or extremely long patterns'
  ].join('\r\n');

  // The same function TerminalManager runs on Gemini's PTY output (see test_gemini_sleep_mode.js 4.11 for the real PTY path).
  const scan = scanGeminiPolicyOutput(simulatedAnsiOutput);
  assert(scan.rejected, '3.1 Detector matches "Policy file error in orchedev_gemini_guard_policy.toml" across ANSI and line breaks');
  assert(scan.patterns.length === 2, `3.2 Correctly extracted 2 unique rejected patterns (got ${scan.patterns.length})`);
  assert(scan.patterns[0] === String.raw`"file_path":"([^"]*[\/])?\.env[^"\/]*"`, '3.3 Extracted file pattern');
  assert(scan.patterns[1] === String.raw`\x00"command":"(?:.*\bdel\s+/[sS]\b)`, '3.4 Extracted command pattern');

  // Clean output does not trigger detector
  const cleanSimulated = ['\x1b[32m✔\x1b[39m Gemini CLI ready.', 'Welcome to Gemini CLI v0.72.1'].join('\n');
  assert(!scanGeminiPolicyOutput(cleanSimulated).rejected, '3.5 Clean output does not trigger detector');
  // An error about some other policy file is not ours
  assert(!scanGeminiPolicyOutput(['Policy file error in my_rules.toml:', 'Pattern: x'].join('\n')).rejected, '3.6 Errors in other policy files are ignored');
}

console.log(`\n===============================================================`);
console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
console.log(`===============================================================`);
if (failed > 0) process.exit(1);


