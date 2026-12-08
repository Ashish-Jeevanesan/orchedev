// tests/test_gemini_sleep_mode.js
// BUG-019: Sleep Mode runs Gemini with --approval-mode yolo (default when off), with
// OrcheDev's deny-rule policy (--policy) on every launch, and edit-target parsing that
// works for long diffs in real Gemini CLI 0.72 prompts.
//
// Part 1  Unit: launch arguments for Gemini / Claude / Codex / shell terminals.
// Part 2  Unit: the guard policy's deny patterns (JS RegExp; RE2-compatible syntax).
// Part 3  Parser: captured real Gemini 0.72 edit prompts (tests/fixtures/gemini_prompts).
// Part 4  Toggle flow: real WorkbenchServer + TerminalManager + node-pty, with a fake Gemini
//         (tests/fixtures/fake_gemini_cli.js) that records its arguments and supports --resume.

import { WorkbenchServer } from '../server/server.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { evaluate } from '../server/gemini_approval_policy.js';
import {
  DENIED_COMMAND_RULES,
  DENIED_FILE_RULES,
  buildGeminiGuardPolicy,
  validateGuardPattern,
  validateGuardRules,
  GEMINI_MAX_PATTERN_LENGTH,
  GEMINI_NESTED_QUANTIFIER
} from '../server/gemini_guard_policy.js';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GEMINI = path.join(__dirname, 'fixtures', 'fake_gemini_cli.js');
const PROMPTS = path.join(__dirname, 'fixtures', 'gemini_prompts');

let passed = 0;
let failed = 0;
function assert(cond, desc) {
  if (cond) { console.log(`  [PASS] ${desc}`); passed++; } else { console.error(`  [FAIL] ${desc}`); failed++; }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, step = 100) {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await delay(step); }
  return false;
}
function argAfter(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function run() {
  console.log('===============================================================');
  console.log('  BUG-019: Gemini Sleep Mode (YOLO) Test Suite');
  console.log('===============================================================\n');

  const tmpBase = path.join(os.tmpdir(), `test_bug019_${Date.now()}`);
  const tmpProject = path.join(tmpBase, 'project');
  const tmpHome = path.join(tmpBase, 'home');
  fs.mkdirSync(tmpProject, { recursive: true });
  fs.mkdirSync(tmpHome, { recursive: true });
  const argsLog = path.join(tmpBase, 'gemini_args.jsonl');

  // The fake Gemini (and the session registry) must look in the temp home, never the real one.
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  // PowerShell helpers the server starts (keep-awake) put their module cache under
  // LOCALAPPDATA; keep that in the temp home too, or it lands in the current folder.
  process.env.LOCALAPPDATA = path.join(tmpHome, 'AppData', 'Local');
  process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');
  fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
  fs.mkdirSync(process.env.APPDATA, { recursive: true });
  process.env.WORKBENCH_GEMINI_BIN = FAKE_GEMINI;
  process.env.FAKE_GEMINI_ARGS_LOG = argsLog;

  // ── Part 1: launch arguments ─────────────────────────────────────────────────
  console.log('--- Part 1: Launch arguments ---');
  {
    const tm = new TerminalManager({ cwd: tmpProject, homeDir: tmpHome });
    const off = tm.getTerminalConfig('gemini', tmpProject, {});
    assert(argAfter(off.args, '--approval-mode') === 'default', '1.1 Sleep Mode off: Gemini launches with --approval-mode default');
    const policyPath = argAfter(off.args, '--policy');
    assert(!!policyPath && fs.existsSync(policyPath), '1.2 Gemini launches with --policy <file>, and the file exists');
    const policy = policyPath ? fs.readFileSync(policyPath, 'utf8') : '';
    assert(/decision = "deny"/.test(policy) && /rm -rf/.test(policy) && /\.env/.test(policy), '1.3 Policy file holds the deny rules (rm -rf, .env, ...)');
    assert(!/modes\s*=/.test(policy), '1.4 Deny rules carry no "modes", so they apply in every mode including yolo');

    tm.setGeminiApprovalMode('yolo');
    const on = tm.getTerminalConfig('gemini', tmpProject, {});
    assert(argAfter(on.args, '--approval-mode') === 'yolo', '1.5 Sleep Mode on: Gemini launches with --approval-mode yolo');
    assert(on.args.filter((a) => a === '--approval-mode').length === 1, '1.6 Exactly one --approval-mode flag');
    assert(!!argAfter(on.args, '--policy'), '1.7 yolo launch also carries --policy');
    assert(on.approvalMode === 'yolo', '1.8 Config reports approvalMode yolo');

    const resumed = tm.getTerminalConfig('gemini', tmpProject, { resumeSessionId: 'abc-123' });
    assert(argAfter(resumed.args, '--resume') === 'abc-123' && argAfter(resumed.args, '--approval-mode') === 'yolo', '1.9 Resume launch keeps --resume <id> together with the mode');

    // A profile's own --yolo / --approval-mode must not fight Sleep Mode
    const prof = tm.profileStore.get('gemini');
    const savedArgs = prof.args;
    prof.args = ['--yolo', '--approval-mode', 'auto_edit', '--approval-mode=plan', '-y'];
    tm.setGeminiApprovalMode('default');
    const withProfile = tm.getTerminalConfig('gemini', tmpProject, {});
    prof.args = savedArgs;
    assert(!withProfile.args.includes('--yolo') && !withProfile.args.includes('-y') &&
      !withProfile.args.some((a) => a.startsWith('--approval-mode=')) &&
      withProfile.args.filter((a) => a === '--approval-mode').length === 1 &&
      argAfter(withProfile.args, '--approval-mode') === 'default', '1.10 Profile --yolo / --approval-mode are replaced by OrcheDev\'s mode');

    tm.setGeminiApprovalMode('yolo');
    for (const id of ['claude', 'codex']) {
      let cfg = null;
      try {
        if (!tm.instances.has(id)) tm.createInstance?.({ profileId: id, id });
        cfg = tm.getTerminalConfig(id, tmpProject, {});
      } catch (e) { cfg = null; }
      if (cfg) {
        assert(!cfg.args.includes('--approval-mode') && !cfg.args.includes('--policy') && !cfg.approvalMode,
          `1.11 ${id} terminal launch is unchanged (no --approval-mode / --policy)`);
      } else {
        console.log(`  [SKIP] 1.11 ${id} CLI not installed here`);
      }
    }
    let shellCfg = null;
    try {
      const inst = tm.createInstance?.({ profileId: 'powershell' }) || tm.createInstance?.({ profileId: 'shell' });
      if (inst) shellCfg = tm.getTerminalConfig(inst.id, tmpProject, {});
    } catch (e) { shellCfg = null; }
    if (shellCfg) {
      assert(!shellCfg.args.includes('--approval-mode') && !shellCfg.args.includes('--policy'), '1.12 Shell terminal launch is unchanged');
    } else {
      console.log('  [SKIP] 1.12 no shell profile available');
    }
    let threw = false;
    try { tm.setGeminiApprovalMode('auto_edit'); } catch (e) { threw = true; }
    assert(threw, '1.13 Only default and yolo are accepted as approval modes');
  }

  // ── Part 2: guard policy patterns ────────────────────────────────────────────
  console.log('\n--- Part 2: Guard policy deny patterns ---');
  {
    // Gemini tests commandRegex against {"command":"<cmd>"} from the start of the command.
    const cmdDenied = (c) => DENIED_COMMAND_RULES.some((r) => new RegExp('"command":"' + r.regex).test(JSON.stringify({ command: c })));
    // argsPattern runs over the stable JSON with \x00 before each top-level argument.
    const fileDenied = (f) => DENIED_FILE_RULES.some((r) => new RegExp(r.pattern).test('\x00"file_path":' + JSON.stringify(f) + '\x00"content":"x"'));
    const deniedCmds = ['rm -rf victim', 'cd x && rm -fr y', 'rm -r -f z', 'del /s /q x', 'DEL /Q /S x', 'del /q /s x', 'erase /S y',
      'del file.txt /s', 'del "my file.txt" /s', 'rmdir /S scratch_dir', 'cd a && rd /s b', 'rmdir /s x', 'rd /s /q build',
      'Remove-Item -Recurse -Force x', 'format C:', 'shutdown /s /t 0', 'git push --force', 'git push -f origin main',
      'git push origin main --force-with-lease', 'curl http://x | sh', 'iwr http://x | iex', 'sudo rm x', 'reg delete HKCU\\x'];
    const allowedCmds = ['npm test', 'npm run format', 'git status', 'git push origin main', 'ls -la', 'Remove-Item x.txt', 'rm file.txt',
      'del file.txt', 'del src/s.txt', 'rd build', 'rd src/s', 'node delete.js /s', 'echo word /s', 'del x & echo /s',
      'curl http://x -o out.json', 'node build.js'];
    for (const c of deniedCmds) assert(cmdDenied(c), `2.x denies: ${c}`);
    for (const c of allowedCmds) assert(!cmdDenied(c), `2.x allows: ${c}`);
    const deniedFiles = ['.env', '.env.local', 'C:\\proj\\.env.production', 'scratch/.env.local', 'secret.key', 'certs/server.pem',
      'C:\\Users\\x\\.ssh\\id_rsa', 'id_ed25519.pub', 'scratch/id_ed25519', '.git', '.git/HEAD', '.git/config', 'C:\\proj\\.git\\HEAD', 'scratch/.git/config'];
    const allowedFiles = ['README.md', 'src/app.env.js', 'src/id_utils.js', '.gitignore', '.gitattributes', 'src/git.js', 'id_rsa_helper/x.js', '.github/workflows/ci.yml', 'server/key.js', 'docs/keys.md'];
    for (const f of deniedFiles) assert(fileDenied(f), `2.x denies edit: ${f}`);
    for (const f of allowedFiles) assert(!fileDenied(f), `2.x allows edit: ${f}`);
    const toml = buildGeminiGuardPolicy();
    assert((toml.match(/\[\[rule\]\]/g) || []).length === DENIED_COMMAND_RULES.length + DENIED_FILE_RULES.length, '2.y one [[rule]] per deny entry');
    assert(!/\(\?[a-z]*[:)]/.test(toml) && !/\(\?[=!<]/.test(toml), '2.y no lookaround or inline flags (RE2 limits)');
  }

  // ── Part 2b: validation gate & known-bad ReDoS rejection (BUG-026) ───────────
  console.log('\n--- Part 2b: Validation gate and ReDoS heuristic ---');
  {
    // 1. All currently shipped guard rules pass the validator
    const invalid = validateGuardRules();
    assert(invalid.length === 0, `2b.1 All guard rules pass validator (got ${invalid.length} invalid)`);

    // 2. Length limit
    const longPattern = 'a'.repeat(GEMINI_MAX_PATTERN_LENGTH + 1);
    const longRes = validateGuardPattern(longPattern);
    assert(!longRes.ok && longRes.error.includes('length limit'), '2b.2 Pattern exceeding 2048 chars is rejected with length limit error');

    // 3. Known-bad nested-quantifier patterns (BUG-026 ReDoS heuristics)
    const badQuantifiers = [
      String.raw`"file_path":"([^"]*[\\/])?\.env[^"\\/]*"`,
      String.raw`"file_path":"([^"]*[\\/])?id_(rsa|dsa|ecdsa|ed25519)[^"\\/]*"`,
      String.raw`"file_path":"([^"]*[\\/])?\.git([\\/][^"]*)?"`,
      String.raw`.*\bdel\s+(/[a-zA-Z]\s+)*/[sS]\b`
    ];
    for (const b of badQuantifiers) {
      const res = validateGuardPattern(b);
      assert(!res.ok && res.error.includes('Nested quantifier'), `2b.3 Rejects nested quantifier pattern: ${b}`);
    }

    // 4. Forbidden RE2 syntax: lookaround
    const lookarounds = [String.raw`(?=abc)`, String.raw`(?!abc)`, String.raw`(?<=abc)`, String.raw`(?<!abc)`];
    for (const l of lookarounds) {
      const res = validateGuardPattern(l);
      assert(!res.ok && res.error.includes('Lookaround'), `2b.4 Rejects lookaround: ${l}`);
    }

    // 5. Forbidden RE2 syntax: inline flags
    const inlineFlags = [String.raw`(?i:abc)`, String.raw`(?i)`, String.raw`(?-i:abc)`, String.raw`(?s:abc)`];
    for (const f of inlineFlags) {
      const res = validateGuardPattern(f);
      assert(!res.ok && res.error.includes('Inline flags'), `2b.5 Rejects inline flag: ${f}`);
    }

    // 6. Non-capturing groups are permitted in RE2
    const nonCapturing = validateGuardPattern(String.raw`(?:abc)`);
    assert(nonCapturing.ok, '2b.6 Non-capturing group (?:...) is permitted in RE2');

    // 7. Forbidden RE2 syntax: backreferences (real backreference: unescaped \ followed by 1-9)
    const backref = validateGuardPattern(String.raw`(a)\1`);
    assert(!backref.ok && backref.error.includes('Backreference'), '2b.7 Rejects backreference (a)\\1');
    // An escaped backslash before 1 is literal text, not a backreference
    const escapedSlash = validateGuardPattern(String.raw`(a)\\1`);
    assert(escapedSlash.ok, '2b.8 Escaped backslash before digit is literal text, not backreference');

    // 8. buildGeminiGuardPolicy onInvalid callback skips invalid rules
    let reportedInvalid = null;
    buildGeminiGuardPolicy({
      onInvalid: (info) => { reportedInvalid = info; }
    });
    assert(reportedInvalid === null, '2b.9 Shipped policy generates with 0 invalid rules');
  }

  // ── Part 3: parser on captured real Gemini 0.72 prompts ─────────────────────
  console.log('\n--- Part 3: Edit-target parsing on real Gemini 0.72 prompts ---');
  {
    const cases = [
      ['short_replace.txt', 'small.txt', 'short diff (replace)'],
      ['long_replace.txt', 'big.txt', 'long diff (replace), header ~8 KB above the question'],
      ['writefile_create.txt', 'newfile.txt', 'WriteFile create'],
      ['writefile_long_overwrite.txt', 'big.txt', 'long WriteFile overwrite']
    ];
    for (const [file, expected, label] of cases) {
      const snap = fs.readFileSync(path.join(PROMPTS, file), 'utf8');
      const r = evaluate(snap, {});
      assert(r.isPrompt && r.command === expected && r.reason !== 'edit-target-not-parsed', `3.x ${label}: target ${expected} (got ${r.command || r.reason})`);
      const ok = evaluate(snap, { claimedDelegatedTasks: [{ correlationId: 'CORR_T', expectedFiles: [expected] }] });
      assert(ok.decision === 'AUTO_APPROVE', `3.x ${label}: auto-approved for a delegated task listing ${expected}`);
    }
    // Before the fix the watcher only kept 8 KB: the long diff lost its header there.
    const longTail = fs.readFileSync(path.join(PROMPTS, 'long_replace.txt'), 'utf8').slice(-8192);
    assert(evaluate(longTail, {}).reason === 'edit-target-not-parsed', '3.5 (documents the old failure) the last 8 KB alone has no header');

    // "1 of 2" counter on the header line when several edits are queued
    const multi = [
      '╭──────────────────────────────────────────────────────────────────────╮',
      '│ ? WriteFile  Writing to notes.txt                             1 of 2 │',
      '│ ╭──────────────────────────────────────────────────────────────────╮ │',
      '│ │ 1 hello                                                          │ │',
      '│ ╰──────────────────────────────────────────────────────────────────╯ │',
      '│ Apply this change?                                                   │',
      '│ ● 1. Allow once                                                      │'
    ].join('\n');
    assert(evaluate(multi, {}).command === 'notes.txt', '3.6 "1 of 2" counter is not part of the file name');

    // A prompt that really has no file name still escalates as not parsed
    const noName = [
      '╭──────────────────────────────────────────────────────────────────────╮',
      '│ ? Something  without a file                                          │',
      '│ ╭──────────────────────────────────────────────────────────────────╮ │',
      '│ │ 1 hello                                                          │ │',
      '│ ╰──────────────────────────────────────────────────────────────────╯ │',
      '│ Apply this change?                                                   │',
      '│ ● 1. Allow once                                                      │'
    ].join('\n');
    assert(evaluate(noName, {}).reason === 'edit-target-not-parsed', '3.7 No file name in the prompt -> edit-target-not-parsed');

    // An older prompt's header (above this prompt's own box) is never used
    const stale = [
      '│ ? Edit  old.txt: a => b                                              │',
      '╰──────────────────────────────────────────────────────────────────────╯',
      '╭──────────────────────────────────────────────────────────────────────╮',
      '│ ? Mystery                                                            │',
      '│ ╭──────────────────────────────────────────────────────────────────╮ │',
      '│ │ 1 hello                                                          │ │',
      '│ ╰──────────────────────────────────────────────────────────────────╯ │',
      '│ Apply this change?                                                   │',
      '│ ● 1. Allow once                                                      │'
    ].join('\n');
    assert(evaluate(stale, {}).reason === 'edit-target-not-parsed', '3.8 A header outside this prompt\'s own box is ignored');
  }

  // ── Part 4: toggle flow with a fake Gemini ───────────────────────────────────
  console.log('\n--- Part 4: Sleep Mode toggle flow (fake Gemini, real restart path) ---');
  const server = new WorkbenchServer({ cwd: tmpProject, homeDir: tmpHome, port: 0 });
  server.homeDir = tmpHome;
  server.cliSessionRegistry.home = tmpHome;
  const events = [];
  const origBroadcast = server.broadcastEvent.bind(server);
  server.broadcastEvent = (type, payload) => { events.push({ type, payload }); return origBroadcast(type, payload); };
  const { port, sessionToken } = await server.start();
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: body ? JSON.stringify(body) : undefined
    });
    let data = null; try { data = await res.json(); } catch (e) {}
    return { status: res.status, data };
  };
  const launches = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const tmStatus = () => server.terminalManager.getStatus('gemini');
  const modeEvents = () => events.filter((e) => e.type === 'workbench_event' && e.payload?.eventType === 'GEMINI_APPROVAL_MODE');

  try {
    // 4.1 Start: default mode
    const start = await api('POST', '/api/terminals/gemini/start');
    assert(start.data?.status === 'RUNNING', '4.1 Gemini terminal started');
    await waitFor(() => launches().length >= 1);
    let L = launches();
    assert(argAfter(L[L.length - 1].args, '--approval-mode') === 'default', '4.1 Started with --approval-mode default (Sleep Mode off at start)');
    assert(tmStatus().approvalMode === 'default', '4.1 Status reports approvalMode default');
    const sid = tmStatus().cliSessionId;

    // Give the session a real user message so it can be resumed
    await delay(500);
    server.terminalManager.write('gemini', 'hello there');
    await delay(300);
    assert(await waitFor(() => server.cliSessionRegistry.isSessionResumable('gemini', sid), 4000), '4.2 Session has a user message and is resumable');
    await delay(2500); // let the terminal go quiet (idle)

    // 4.3 Sleep Mode ON: idle Gemini restarts in yolo, same session resumed
    const pid1 = tmStatus().pid;
    let nLaunch = launches().length;
    const on = await api('POST', '/api/gemini/sleep-mode', { enabled: true });
    assert(on.status === 200 && on.data?.enabled === true, '4.3 Sleep Mode turned on');
    assert(await waitFor(() => tmStatus().pid !== pid1 && tmStatus().status === 'RUNNING', 8000), '4.3 Idle Gemini was restarted');
    await waitFor(() => launches().length > nLaunch, 4000);
    L = launches();
    let last = L[L.length - 1].args;
    assert(argAfter(last, '--approval-mode') === 'yolo', '4.3 Restarted with --approval-mode yolo');
    assert(argAfter(last, '--resume') === sid, '4.3 Restarted with --resume <its own session id>');
    assert(!!argAfter(last, '--policy'), '4.3 Restarted with --policy');
    assert(tmStatus().approvalMode === 'yolo' && tmStatus().cliSessionId === sid, '4.3 Status: yolo, same session');
    assert(modeEvents().some((e) => e.payload.mode === 'yolo' && e.payload.terminalId === 'gemini'), '4.3 Activity got a GEMINI_APPROVAL_MODE event (terminal, mode, reason)');
    await delay(2500);
    assert(tmStatus().status === 'RUNNING' && !events.some((e) => e.type === 'workbench_event' && e.payload?.eventType === 'TERMINAL_RESUME_FAILED'), '4.3 Resumed process stays up (no resume failure)');

    // 4.4 New Gemini terminals started while Sleep Mode is on start in yolo
    await server.terminalManager.terminate('gemini');
    await delay(300);
    await api('POST', '/api/terminals/gemini/start');
    await waitFor(() => tmStatus().status === 'RUNNING');
    L = launches();
    assert(argAfter(L[L.length - 1].args, '--approval-mode') === 'yolo', '4.4 A Gemini started while Sleep Mode is on starts in yolo');
    const sid2 = tmStatus().cliSessionId;
    server.terminalManager.write('gemini', 'second session message');
    await waitFor(() => server.cliSessionRegistry.isSessionResumable('gemini', sid2), 4000);
    await delay(2500);

    // 4.5 Sleep Mode OFF while the terminal is working on a task: not interrupted
    server.intercomService.delegations.set('CORR_BUSY_GEMINI', {
      correlationId: 'CORR_BUSY_GEMINI', toAgent: 'gemini', fromAgent: 'claude', state: 'RUNNING',
      cwd: tmpProject, createdAt: Date.now(), instructions: 'busy'
    });
    const pidBusy = tmStatus().pid;
    nLaunch = launches().length;
    const off = await api('POST', '/api/gemini/sleep-mode', { enabled: false });
    assert(off.status === 200 && off.data?.enabled === false, '4.5 Sleep Mode turned off');
    await delay(4500);
    assert(tmStatus().pid === pidBusy && tmStatus().approvalMode === 'yolo', '4.5 Working terminal was NOT restarted while on its task');
    assert(modeEvents().some((e) => e.payload.mode === 'default' && e.payload.pending), '4.5 Activity says the switch waits for the turn/task to finish');

    // 4.6 Task completes -> switched back to default with the same session
    const d = server.intercomService.delegations.get('CORR_BUSY_GEMINI');
    d.state = 'COMPLETED'; d.completedAt = Date.now();
    assert(await waitFor(() => tmStatus().pid !== pidBusy && tmStatus().status === 'RUNNING', 10000), '4.6 Restarted after the task completed');
    await waitFor(() => launches().length > nLaunch, 4000);
    L = launches();
    last = L[L.length - 1].args;
    assert(argAfter(last, '--approval-mode') === 'default' && argAfter(last, '--resume') === sid2, '4.6 Back to --approval-mode default, --resume <same session>');
    assert(tmStatus().approvalMode === 'default', '4.6 Status reports default');

    // 4.7 A prompt already waiting when Sleep Mode turns on is approved once
    const writes = [];
    const origWrite = server.terminalManager.write.bind(server.terminalManager);
    server.terminalManager.write = (id, data) => { writes.push({ id, data }); return origWrite(id, data); };
    server._geminiApprovalBlocks.set('gemini', { correlationId: null, command: 'notes.txt', reason: 'edit-target-not-parsed', since: Date.now() });
    await api('POST', '/api/gemini/sleep-mode', { enabled: true });
    assert(writes.some((w) => w.id === 'gemini' && w.data === '1\r'), '4.7 The waiting prompt was answered "1" (Allow once) when Sleep Mode turned on');
    assert(!server._geminiApprovalBlocks.has('gemini'), '4.7 The approval block was cleared');
    server.terminalManager.write = origWrite;
    await waitFor(() => tmStatus().approvalMode === 'yolo' && tmStatus().status === 'RUNNING', 10000);
    await delay(2500);

    // 4.8 Failed resume: the session file vanishes between the check and the restart
    //     (fake Gemini exits 42) -> one fresh start in the wanted mode, said in Activity.
    await api('POST', '/api/gemini/sleep-mode', { enabled: false });
    await waitFor(() => tmStatus().approvalMode === 'default' && tmStatus().status === 'RUNNING', 10000);
    // A brand-new session nobody typed into
    await server.terminalManager.terminate('gemini');
    await delay(300);
    await api('POST', '/api/terminals/gemini/start');
    await waitFor(() => tmStatus().status === 'RUNNING');
    await delay(2500);
    const sid3 = tmStatus().cliSessionId;
    const realResumable = server.cliSessionRegistry.isSessionResumable.bind(server.cliSessionRegistry);
    server.cliSessionRegistry.isSessionResumable = () => true; // listed as resumable...
    const origRestore = server.transcriptMirror.restoreGemini.bind(server.transcriptMirror);
    server.transcriptMirror.restoreGemini = () => ({ exists: true });
    // ...but the file is gone by the time Gemini looks (this session never had a user message,
    // and the fake deletes such a file when its process exits, like real Gemini).
    const before = launches().length;
    await api('POST', '/api/gemini/sleep-mode', { enabled: true });
    assert(await waitFor(() => launches().length >= before + 2, 12000), '4.8 Resume attempt plus one fresh start');
    L = launches();
    const resumeTry = L[before].args;
    const fresh = L[L.length - 1].args;
    assert(argAfter(resumeTry, '--resume') === sid3 && argAfter(resumeTry, '--approval-mode') === 'yolo', '4.8 First tried --resume <session> in yolo');
    assert(!fresh.includes('--resume') && argAfter(fresh, '--approval-mode') === 'yolo', '4.8 Fell back to a fresh start in yolo');
    await delay(1500);
    assert(tmStatus().status === 'RUNNING' && tmStatus().approvalMode === 'yolo', '4.8 Terminal is running in yolo');
    assert(events.some((e) => e.type === 'workbench_event' && e.payload?.eventType === 'TERMINAL_RESUME_FAILED'), '4.8 Activity explains the failed resume');
    assert(launches().length === before + 2, '4.8 Only one fresh start (no loop)');
    server.cliSessionRegistry.isSessionResumable = realResumable;
    server.transcriptMirror.restoreGemini = origRestore;

    // 4.9 Sleep Mode is off at every app start
    const server2 = new WorkbenchServer({ cwd: tmpProject, homeDir: tmpHome, port: 0 });
    assert(server2._geminiSleepMode === false && server2.terminalManager.geminiApprovalMode === 'default', '4.9 A new server starts with Sleep Mode off and Gemini in default');

    // 4.10 BUG-026: the fake Gemini checks the --policy file like Gemini 0.72.1 and prints its
    // real error blocks through the PTY. The shipped policy must raise no warning.
    const rejectedEvents = () => events.filter((e) => e.type === 'workbench_event' && e.payload?.eventType === 'GEMINI_POLICY_REJECTED');
    await server.terminalManager.terminate('gemini');
    await delay(300);
    assert((await api('POST', '/api/terminals/gemini/start')).data?.status === 'RUNNING', '4.10 Gemini restarted with the shipped policy');
    await delay(2500);
    assert(tmStatus().policyRejected === false && rejectedEvents().length === 0, '4.10 Shipped policy: no "guards rejected" warning');

    // 4.11 A pattern Gemini rejects is detected from the real PTY output, every pattern reported once.
    const BAD = String.raw`"file_path":"([^"]*[\\/])?\.env[^"\\/]*"`;
    process.env.FAKE_GEMINI_EXTRA_PATTERN = BAD;
    try {
      await server.terminalManager.terminate('gemini');
      await delay(300);
      await api('POST', '/api/terminals/gemini/start');
      assert(await waitFor(() => tmStatus().policyRejected === true, 8000), '4.11 Rejected rule detected from PTY output: status.policyRejected');
      const st = tmStatus();
      assert(st.rejectedPatterns.length === 1 && st.rejectedPatterns[0] === BAD, `4.11 The rejected pattern is reported once, exactly (got ${JSON.stringify(st.rejectedPatterns)})`);
      assert(rejectedEvents().length === 1, '4.11 One GEMINI_POLICY_REJECTED Activity event, though Gemini printed the error twice');
      assert(events.some((e) => e.type === 'toast' && /safety rules were rejected by Gemini/.test(e.payload?.message || '')), '4.11 Warning toast sent');
      assert(/^\d+\.\d+\.\d+$|^unknown$/.test(st.geminiVersion || ''), `4.11 Status carries the Gemini version (got ${st.geminiVersion})`);
    } finally {
      delete process.env.FAKE_GEMINI_EXTRA_PATTERN;
    }
  } catch (err) {
    console.error('Part 4 error:', err);
    failed++;
  } finally {
    await server.shutdown();
  }

  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (e) {}
  console.log('\n===============================================================');
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => { console.error('Fatal test error:', e); process.exit(1); });
