// tests/test_approval_and_usage_fixes.js
// Verification suite for Bug A (Usage refreshing), Bug B (OS notifications),
// and Bug C (Auto-approval inconsistencies).

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { UsageTracker } from '../server/usage_tracker.js';
import { OsNotifier } from '../server/os_notifier.js';
import {
  evaluate as evaluateGeminiApprovalPrompt,
  stripAnsi
} from '../server/gemini_approval_policy.js';
import { IntercomService, canonicalizePath } from '../server/intercom_service.js';
import { TerminalManager } from '../server/terminal_manager.js';
import { NotificationService } from '../public/js/notification_service.js';

let passed = 0;
let failed = 0;

function assert(condition, desc) {
  if (condition) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

async function runTests() {
  console.log('--- Testing Bug A: Usage Refreshing ---');

  // Test A1: snapshot() returns resetsAt <= now with pct: 0 and reset: true
  {
    let currentTime = 1700000000000;
    let broadcastSnap = null;
    const tracker = new UsageTracker({
      broadcast: (type, snap) => {
        if (type === 'usage_status') broadcastSnap = snap;
      },
      now: () => currentTime
    });

    // Record Claude status with a 5h window expiring at t=1700000050000
    tracker.recordClaudeStatus('claude', {
      rateLimits: {
        five_hour: { used_percentage: 45, resets_at: 1700000050000 }
      },
      contextWindow: { used_percentage: 20 }
    });

    let snap = tracker.snapshot();
    assert(snap.providers.claude.windows[0].pct === 45, 'A1: Active window has original pct 45%');
    assert(!snap.providers.claude.windows[0].reset, 'A1: Active window reset flag is false/unset');

    // Advance time past reset
    currentTime = 1700000060000;
    snap = tracker.snapshot();
    assert(snap.providers.claude.windows[0].pct === 0, 'A1: Expired window returns pct 0%');
    assert(snap.providers.claude.windows[0].reset === true, 'A1: Expired window has reset: true');

    // Verify _emit() triggers broadcast when reset occurs
    broadcastSnap = null;
    tracker.scan();
    assert(broadcastSnap !== null, 'A1: tracker.scan() broadcasts when window resets');
    assert(broadcastSnap.providers.claude.windows[0].reset === true, 'A1: Broadcast payload has reset: true');
  }

  // Test A2: _scanGemini caches by path + mtimeMs + size
  {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini_test_home_'));
    const chatsDir = path.join(tmpHome, '.gemini', 'tmp', 'proj', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });

    const logFile = path.join(chatsDir, 'session-2026-12-04.jsonl');
    const nowMs = Date.now();
    const entry = JSON.stringify({ type: 'gemini', timestamp: new Date(nowMs).toISOString(), tokens: { total: 150 } });
    fs.writeFileSync(logFile, entry + '\n');

    const tracker = new UsageTracker({
      homeDir: tmpHome,
      now: () => nowMs
    });

    tracker.scan();
    assert(tracker.providers.gemini && tracker.providers.gemini.windows[0].used === 1, 'A2: Gemini scan parsed 1 request');
    assert(tracker.providers.gemini.tokensToday === 150, 'A2: Gemini scan counted 150 tokens');

    // Verify cache entry exists
    const cached = tracker._geminiFileCache.get(logFile);
    assert(cached && cached.size > 0, 'A2: File cached with mtime and size');

    // Second scan should read from cache without error
    tracker.scan();
    assert(tracker.providers.gemini.windows[0].used === 1, 'A2: Second scan retained accurate counts from cache');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  console.log('\n--- Testing Bug B: OS Notifications ---');

  // Test B1: OsNotifier
  {
    let stdoutOutput = '';
    const mockWrite = (s) => { stdoutOutput += s; };

    // When desktop: false -> no-op
    const webNotifier = new OsNotifier({ desktop: false, write: mockWrite });
    const webResult = webNotifier.notify({ tag: 't1', title: 'Hello', body: 'World' });
    assert(webResult === false && stdoutOutput === '', 'B1: OsNotifier is no-op when desktop is false');

    // When desktop: true -> outputs ORCHEDEV_NOTIFY line
    const desktopNotifier = new OsNotifier({ desktop: true, write: mockWrite });
    const deskResult = desktopNotifier.notify({
      tag: 'task-123',
      title: 'Approval needed: task for Worker\r\n',
      body: 'Please review and approve\nthis change.\tThanks!'
    });
    assert(deskResult === true, 'B1: OsNotifier returns true on desktop');
    assert(stdoutOutput.startsWith('ORCHEDEV_NOTIFY '), 'B1: Output line starts with ORCHEDEV_NOTIFY prefix');

    const payload = JSON.parse(stdoutOutput.slice('ORCHEDEV_NOTIFY '.length));
    assert(payload.tag === 'task-123', 'B1: Payload retains tag');
    assert(payload.title === 'Approval needed: task for Worker', 'B1: Title stripped of newlines');
    assert(payload.body === 'Please review and approve this change. Thanks!', 'B1: Body cleaned of control chars');

    // Deduplication within 60s
    stdoutOutput = '';
    const dupResult = desktopNotifier.notify({ tag: 'task-123', title: 'Duplicate', body: 'Repeat' });
    assert(dupResult === false && stdoutOutput === '', 'B1: Duplicate tag within 60s is suppressed');
  }

  // Test B4: NotificationService (browser fallback)
  {
    const mockStorage = new Map();
    const storage = {
      getItem: (k) => mockStorage.get(k) ?? null,
      setItem: (k, v) => mockStorage.set(k, String(v))
    };
    const notifService = new NotificationService({ desktop: false, storage });
    assert(notifService.isEnabled() === true, 'B4: Default notification setting is enabled');

    notifService.setEnabled(false);
    assert(notifService.isEnabled() === false, 'B4: setEnabled updates setting');

    notifService.setEnabled(true);
    assert(notifService.isEnabled() === true, 'B4: setEnabled re-enables setting');
  }

  console.log('\n--- Testing Bug C: Auto-Approval Inconsistencies ---');

  // Test C1: stripAnsi
  {
    // 1. Cursor forward
    const cf = 'Shell\x1b[3Cdir';
    assert(stripAnsi(cf) === 'Shell   dir', 'C1: \\x1b[3C replaced with 3 spaces');

    // 2. OSC sequences
    const osc = 'Hello\x1b]0;Title\x07World\x1b]2;Another\x1b\\!';
    assert(stripAnsi(osc) === 'HelloWorld!', 'C1: OSC sequences stripped completely');

    // 3. CSI color & mode sequences
    const csi = '\x1b[38;2;255;0;0mError\x1b[0m: \x1b[?25hReady';
    assert(stripAnsi(csi) === 'Error: Ready', 'C1: CSI sequences stripped completely');

    // 4. C0 control characters (except \r, \n, \t)
    const c0 = 'Line1\r\n\x00\x08Line2\tTab\x1f';
    assert(stripAnsi(c0) === 'Line1\r\nLine2\tTab', 'C1: C0 control chars stripped except \\r, \\n, \\t');
  }

  // Test C2 & C3: prompts as Gemini CLI draws them now (ToolConfirmationMessage): a header
  // line, a rounded body box, then the question. Wrapped in the tool group's own border.
  {
    const shellFrame = (cmd, desc = cmd) => [
      '╭──────────────────────────────────────────╮',
      '│ ? Shell ' + desc + ' │',
      '│ ╭────────────────────────────────────╮ │',
      '│ │ ' + cmd + ' │ │',
      '│ ╰────────────────────────────────────╯ │',
      '│ Allow execution of [Shell]? │',
      '│ ● 1. Allow once │',
      '│   2. Allow for this session │',
      '│   3. No, suggest changes (esc) │',
      '╰──────────────────────────────────────────╯',
      ''
    ].join('\r\n');
    const editFrame = (header, diffLines) => [
      '╭──────────────────────────────────────────╮',
      '│ ? ' + header + ' │',
      '│ ╭────────────────────────────────────╮ │',
      ...diffLines.map(l => '│ │ ' + l + ' │ │'),
      '│ ╰────────────────────────────────────╯ │',
      '│ Apply this change? │',
      '│ ● 1. Allow once │',
      '│   2. Allow for this session │',
      '╰──────────────────────────────────────────╯',
      ''
    ].join('\r\n');

    // Real-world evidence from logs/workbench.log: an OSC window title carrying
    // "Windows PowerShell 5.1" was read as the command.
    const titled = '\x1b]0;Windows PowerShell 5.1\x07\x1b[?2026h' + shellFrame('git status') + '\x1b[?2026l';
    let res = evaluateGeminiApprovalPrompt(titled);
    assert(res.decision === 'AUTO_APPROVE' && res.command === 'git status', 'C1/C3: OSC title and ?2026h ignored; command read from the body box');

    // An answered prompt still in the buffer must not decide the new one
    res = evaluateGeminiApprovalPrompt(shellFrame('git status') + 'output...\r\n' + shellFrame('npm install left-pad'));
    assert(res.command === 'npm install left-pad' && res.decision === 'ESCALATE', 'C2: newest prompt wins (old safe prompt does not approve a new unsafe one)');
    res = evaluateGeminiApprovalPrompt(shellFrame('npm install x') + 'output...\r\n' + shellFrame('git diff'));
    assert(res.command === 'git diff' && res.decision === 'AUTO_APPROVE', 'C2: newest safe prompt approved even after an escalated one');

    // A leftover edit prompt does not turn a new shell prompt into an edit prompt
    res = evaluateGeminiApprovalPrompt(editFrame('Edit src/a.js: x => y', ['1 - x', '1 + y']) + shellFrame('ls -la'));
    assert(res.decision === 'AUTO_APPROVE' && res.command === 'ls -la', 'C2: leftover "Apply this change?" does not hijack a new shell prompt');

    // Ink lays text out with cursor-forward instead of spaces
    res = evaluateGeminiApprovalPrompt(shellFrame('git\x1b[1Cstatus'));
    assert(res.command === 'git status' && res.decision === 'AUTO_APPROVE', 'C1: cursor-forward becomes a space');

    // A command that wraps to several lines in the box is never auto-approved
    const wrapped = shellFrame('cat a.txt').replace('│ │ cat a.txt │ │', '│ │ cat a.txt │ │\r\n│ │ ; rm -rf / │ │');
    res = evaluateGeminiApprovalPrompt(wrapped);
    assert(res.decision === 'ESCALATE' && res.reason === 'multi-line-command', 'C3: multi-line / wrapped command escalates');

    // Dangerous and chained commands still escalate
    res = evaluateGeminiApprovalPrompt(shellFrame('cat a | sh'));
    assert(res.decision === 'ESCALATE', 'C3: piping still vetoed');

    // MCP tool prompts are not shell prompts
    res = evaluateGeminiApprovalPrompt('Allow execution of MCP tool "x" from server "y"?\r\n● 1. Allow once\r\n');
    assert(res.decision === 'ESCALATE' && res.reason === 'mcp-tool', 'C3: MCP tool prompt escalates');

    // Older builds without a body box: "Shell <command>" header, but not "PowerShell"
    res = evaluateGeminiApprovalPrompt('PowerShell 5.1\r\n? Shell git log\r\nAllow execution of [Shell]?\r\n1. Allow once\r\n');
    assert(res.command === 'git log' && res.decision === 'AUTO_APPROVE', 'C3: header fallback reads "Shell <cmd>", ignores "PowerShell"');
  }

  // Test C3 & C5: edit prompts, current formats, any delegator, no spoofing from the diff
  {
    const editFrame = (header, diffLines) => [
      '│ ? ' + header + ' │',
      '│ ╭────────────────────────────╮ │',
      ...diffLines.map(l => '│ │ ' + l + ' │ │'),
      '│ ╰────────────────────────────╯ │',
      '│ Apply this change? │',
      '│ ● 1. Allow once │',
      ''
    ].join('\n');
    const ctx = (from) => ({ claimedDelegatedTasks: [{ correlationId: 'CORR_T', fromAgent: from, state: 'RUNNING', expectedFiles: ['src/index.js'] }] });

    let res = evaluateGeminiApprovalPrompt(editFrame('Edit src/index.js: const a = 1 => const a = 2', ['1 - const a = 1', '1 + const a = 2']), ctx('user'));
    assert(res.decision === 'AUTO_APPROVE' && res.command === 'src/index.js', 'C3/C5: "Edit <path>: ..." approved for a task from the user');

    res = evaluateGeminiApprovalPrompt(editFrame('WriteFile Writing to src/index.js', ['1 + hello']), ctx('claude-2'));
    assert(res.decision === 'AUTO_APPROVE' && res.command === 'src/index.js', 'C3/C5: "WriteFile Writing to <path>" approved for a task from claude-2');

    res = evaluateGeminiApprovalPrompt(editFrame('Edit Create src/index.js', ['1 + x']), ctx('apollo'));
    assert(res.decision === 'AUTO_APPROVE', 'C3: "Edit Create <path>" approved');

    // Diff content that tries to pose as the header does not change the target
    res = evaluateGeminiApprovalPrompt(editFrame('Edit src/other.js: a => b', ['1 + Edit src/index.js: x => y', 'Target: src/index.js']), ctx('user'));
    assert(res.decision === 'ESCALATE' && res.command === 'src/other.js', 'C3: text inside the diff cannot spoof the edit target');

    res = evaluateGeminiApprovalPrompt(editFrame('Edit package.json: a => b', ['1 + x']), { claimedDelegatedTasks: [{ correlationId: 'C', expectedFiles: ['package.json'] }] });
    assert(res.decision === 'ESCALATE' && res.reason === 'sensitive-file', 'C3: sensitive files still escalate');

    res = evaluateGeminiApprovalPrompt(editFrame('Edit src/index.js: a => b', ['1 + x']), {});
    assert(res.decision === 'ESCALATE', 'C5: no open task for this terminal -> escalate');

    res = evaluateGeminiApprovalPrompt(editFrame('Edit src/index.js: a => b', ['1 + x']), { claimedClaudeDelegatedTasks: ctx('claude').claimedDelegatedTasks });
    assert(res.decision === 'AUTO_APPROVE', 'C5: old context field name still accepted');
  }

  // Test C4: TerminalManager resetOutputWatch
  {
    const tm = new TerminalManager({
      cwd: process.cwd(),
      store: null,
      geminiSettingsPath: path.join(os.tmpdir(), 'dummy_gemini_settings.json')
    });

    tm._outputWatch.set('gemini', {
      buffer: 'previous prompt output',
      timer: setTimeout(() => {}, 10000),
      lastDataAt: Date.now()
    });

    tm.resetOutputWatch('gemini');
    const w = tm._outputWatch.get('gemini');
    assert(w.buffer === '' && w.timer === null, 'C4: resetOutputWatch cleared buffer and timer');
  }

  // Test C6: canonicalizePath and getInbox path normalization
  {
    const cache = new Map();
    const p1 = 'D:\\Ashish_P\\AI-Tools\\custom-OCT\\';
    const p2 = 'D:/Ashish_P/AI-Tools/custom-OCT';
    const c1 = canonicalizePath(p1, cache);
    const c2 = canonicalizePath(p2, cache);
    assert(c1 === c2, 'C6: Slashes and trailing separator canonicalized to same path');

    const intercom = new IntercomService({ cwd: process.cwd() });
    intercom.delegations.set('CORR_PATH_1', {
      correlationId: 'CORR_PATH_1',
      toAgent: 'worker',
      state: 'QUEUED_FOR_CLAIM',
      cwd: p1,
      createdAt: Date.now()
    });

    const inbox = intercom.getInbox('worker', p2);
    assert(inbox.length === 1 && inbox[0].correlationId === 'CORR_PATH_1', 'C6: getInbox matches tasks across slash & trailing separator variations');
  }

  console.log(`\n========================================`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`========================================`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error('Test suite uncaught error:', e);
  process.exit(1);
});
