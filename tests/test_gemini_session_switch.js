// tests/test_gemini_session_switch.js
// BUG-037: Follow a Gemini terminal into the session it actually writes

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { logger } from '../server/logger.js';
import {
  findGeminiProjectDir,
  readGeminiLogs,
  findResumeMarkers,
  chatHasUserText,
  resolveGeminiSwitch
} from '../server/gemini_active_session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUB_CLI = path.join(__dirname, 'helpers', 'stub_cli.mjs');

let passed = 0;
let failed = 0;

function assert(cond, desc) {
  if (cond) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (e) {}
    await delay(step);
  }
  return false;
}

async function main() {
  console.log('=== test_gemini_session_switch.js ===');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_switch_test_'));
  const tmpHome = path.join(tmpBase, 'home');
  const tmpProj = path.join(tmpBase, 'project');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpProj, { recursive: true });

  const geminiTmp = path.join(tmpHome, '.gemini', 'tmp', 'test_proj');
  const geminiChats = path.join(geminiTmp, 'chats');
  fs.mkdirSync(geminiChats, { recursive: true });
  fs.writeFileSync(path.join(geminiTmp, '.project_root'), path.resolve(tmpProj), 'utf8');

  try {
    // ── Part 1: Unit, resolveGeminiSwitch ──
    console.log('\n--- Part 1: Unit resolveGeminiSwitch ---');

    const termA = {
      id: 'gemini',
      logSessionId: 'session-launch-aaaa-1111',
      currentSessionId: 'session-launch-aaaa-1111',
      startTime: 1000000,
      lastResumeHandledAt: 0
    };

    // 1.1 No /resume in logs.json
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 0, type: 'user', message: 'hello', timestamp: new Date(1005000).toISOString() }
      ]),
      'utf8'
    );
    let res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: 1010000 });
    assert(res.action === 'none', '1.1 No /resume in logs.json returns action: none');

    // 1.2 /resume plus marker in older file, with marker placed BEFORE 2 MB of later records
    const olderSid = 'session-older-bbbb-2222';
    const olderFile = path.join(geminiChats, `session-2026-12-07T12-00-${olderSid.slice(0, 8)}.jsonl`);
    const markerTime = 1006000;

    // Build older file: line 1 init, marker triple, then 2 MB of filler lines
    let olderContent = JSON.stringify({ sessionId: olderSid, startTime: new Date(900000).toISOString() }) + '\n' +
      JSON.stringify({ $set: { sessionId: olderSid } }) + '\n' +
      JSON.stringify({ $patch: { updates: [{ id: 'ctx', content: [{ text: '<session_context>' }] }] } }) + '\n' +
      JSON.stringify({ $set: { lastUpdated: new Date(markerTime).toISOString() } }) + '\n';

    // 2 MB of later data
    const fillerChunk = JSON.stringify({ type: 'gemini', content: 'x'.repeat(1000), timestamp: new Date(markerTime + 1000).toISOString() }) + '\n';
    const repeatCount = Math.ceil((2 * 1024 * 1024) / fillerChunk.length);
    olderContent += fillerChunk.repeat(repeatCount);
    fs.writeFileSync(olderFile, olderContent, 'utf8');

    // Update logs.json with /resume at markerTime - 500ms
    const resumeTime = markerTime - 500;
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(resumeTime).toISOString() }
      ]),
      'utf8'
    );

    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: markerTime + 2000 });
    assert(res.action === 'switch' && res.sessionId === olderSid, `1.2 /resume with marker before 2 MB data returns switch to ${olderSid}`);

    // 1.3 /resume then cancelled picker (no marker in any file)
    fs.unlinkSync(olderFile);
    // (Apollo) Picker possibly still open (no later message, < 10 min): not handled yet
    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: markerTime + 2000 });
    assert(res.action === 'none' && res.pending === true && res.resumeAt === undefined, '1.6 /resume with no marker yet and no later message stays pending (not marked handled)');
    // ...and once the user picks, the next check switches (the 1.3 path must not have swallowed it)
    fs.writeFileSync(olderFile, olderContent, 'utf8');
    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: markerTime + 30000 });
    assert(res.action === 'switch' && res.sessionId === olderSid, '1.6 A pick made after an earlier check still switches');
    fs.unlinkSync(olderFile);
    // Settled: a later message exists (picker closed) -> none + resumeAt (mark handled)
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(resumeTime).toISOString() },
        { sessionId: termA.logSessionId, messageId: 1, type: 'user', message: 'next', timestamp: new Date(markerTime + 5000).toISOString() }
      ]),
      'utf8'
    );
    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: markerTime + 6000 });
    assert(res.action === 'none' && res.resumeAt === resumeTime, '1.3 /resume with no candidate after a later message returns action: none and resumeAt');
    // Settled by age: no later message but over 10 minutes
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(resumeTime).toISOString() }
      ]),
      'utf8'
    );
    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: resumeTime + 11 * 60 * 1000 });
    assert(res.action === 'none' && res.resumeAt === resumeTime, '1.3 /resume with no candidate after 10 minutes returns action: none and resumeAt');

    // 1.4 Marker is older than /resume (stale marker from earlier resume)
    const staleMarkerTime = resumeTime - 10000;
    fs.writeFileSync(
      olderFile,
      JSON.stringify({ sessionId: olderSid }) + '\n' +
      JSON.stringify({ $set: { sessionId: olderSid } }) + '\n' +
      JSON.stringify({ $set: { lastUpdated: new Date(staleMarkerTime).toISOString() } }) + '\n',
      'utf8'
    );
    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: markerTime + 2000 });
    assert(res.action === 'none', '1.4 Stale marker older than /resume is not a candidate');

    // 1.5 /resume from before terminal startTime is ignored
    const oldResumeTime = termA.startTime - 5000;
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(oldResumeTime).toISOString() }
      ]),
      'utf8'
    );
    res = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, now: termA.startTime + 2000 });
    assert(res.action === 'none', '1.5 /resume from before terminal startTime is ignored');

    // ── Part 2: Two terminals in one folder ──
    console.log('\n--- Part 2: Two terminals in one folder ---');
    const termB = {
      id: 'workbench-gemini-2',
      logSessionId: 'session-launch-bbbb-3333',
      currentSessionId: 'session-launch-bbbb-3333',
      startTime: 1000000,
      lastResumeHandledAt: 0
    };

    // 2.1 A resumes into X, B has no /resume
    const sessionX = 'session-target-xxxx-4444';
    const fileX = path.join(geminiChats, `session-2026-12-07T12-00-${sessionX.slice(0, 8)}.jsonl`);
    const t21 = 1100000;

    fs.writeFileSync(
      fileX,
      JSON.stringify({ sessionId: sessionX }) + '\n' +
      JSON.stringify({ $set: { sessionId: sessionX } }) + '\n' +
      JSON.stringify({ $set: { lastUpdated: new Date(t21 + 500).toISOString() } }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 1, type: 'user', message: '/resume', timestamp: new Date(t21).toISOString() }
      ]),
      'utf8'
    );

    const res21A = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, others: [termB], now: t21 + 2000 });
    const res21B = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termB, others: [termA], now: t21 + 2000 });
    assert(res21A.action === 'switch' && res21A.sessionId === sessionX, '2.1 Terminal A switches to session X');
    assert(res21B.action === 'none', '2.1 Terminal B stays on its own session (none)');

    // 2.2 A and B both type /resume within the same minute, X updated, and only A's next message is in X
    const t22 = 1200000;
    const msgA = 'task from claude for agent A';
    fs.writeFileSync(
      fileX,
      JSON.stringify({ sessionId: sessionX }) + '\n' +
      JSON.stringify({ $set: { sessionId: sessionX } }) + '\n' +
      JSON.stringify({ $set: { lastUpdated: new Date(t22 + 500).toISOString() } }) + '\n' +
      JSON.stringify({ type: 'user', content: msgA, timestamp: new Date(t22 + 2000).toISOString() }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 2, type: 'user', message: '/resume', timestamp: new Date(t22).toISOString() },
        { sessionId: termB.logSessionId, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(t22 + 100).toISOString() },
        { sessionId: termA.logSessionId, messageId: 3, type: 'user', message: msgA, timestamp: new Date(t22 + 1000).toISOString() }
      ]),
      'utf8'
    );

    const res22A = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, others: [termB], now: t22 + 5000 });
    const res22B = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termB, others: [termA], now: t22 + 5000 });
    assert(res22A.action === 'switch' && res22A.sessionId === sessionX, '2.2 Disambiguated via next message: A switches to X');
    assert(res22B.action === 'ambiguous' || res22B.action === 'none', '2.2 Terminal B does NOT get X (ambiguous or none)');

    // 2.3 Same without next message -> both ambiguous
    fs.writeFileSync(
      fileX,
      JSON.stringify({ sessionId: sessionX }) + '\n' +
      JSON.stringify({ $set: { sessionId: sessionX } }) + '\n' +
      JSON.stringify({ $set: { lastUpdated: new Date(t22 + 500).toISOString() } }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 4, type: 'user', message: '/resume', timestamp: new Date(t22).toISOString() },
        { sessionId: termB.logSessionId, messageId: 1, type: 'user', message: '/resume', timestamp: new Date(t22 + 100).toISOString() }
      ]),
      'utf8'
    );

    const res23A = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, others: [termB], now: t22 + 5000 });
    const res23B = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termB, others: [termA], now: t22 + 5000 });
    assert(res23A.action === 'ambiguous', '2.3 Without message text, A gets ambiguous');
    assert(res23B.action === 'ambiguous', '2.3 Without message text, B gets ambiguous');

    // 2.4 A resumes into B's current session -> refused
    const t24 = 1300000;
    const fileB = path.join(geminiChats, `session-2026-12-07T12-00-${termB.currentSessionId.slice(0, 8)}.jsonl`);
    fs.writeFileSync(
      fileB,
      JSON.stringify({ sessionId: termB.currentSessionId }) + '\n' +
      JSON.stringify({ $set: { sessionId: termB.currentSessionId } }) + '\n' +
      JSON.stringify({ $set: { lastUpdated: new Date(t24 + 500).toISOString() } }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(geminiTmp, 'logs.json'),
      JSON.stringify([
        { sessionId: termA.logSessionId, messageId: 5, type: 'user', message: '/resume', timestamp: new Date(t24).toISOString() }
      ]),
      'utf8'
    );

    const res24A = resolveGeminiSwitch({ projectDir: geminiTmp, terminal: termA, others: [termB], now: t24 + 2000 });
    assert(res24A.action === 'refused' && res24A.otherId === 'workbench-gemini-2', '2.4 Resuming B current session is refused');

    // Clean up chats used in unit tests
    try { fs.unlinkSync(fileX); } catch (e) {}
    try { fs.unlinkSync(fileB); } catch (e) {}

    // ── Part 3: Server integration with stub CLI ──
    console.log('\n--- Part 3: Server Integration ---');
    const srvHome = path.join(tmpBase, 'srv_home');
    const srvProj = path.join(tmpBase, 'srv_proj');
    fs.mkdirSync(srvHome, { recursive: true });
    fs.mkdirSync(srvProj, { recursive: true });

    const srvGeminiTmp = path.join(srvHome, '.gemini', 'tmp', 'srv_proj');
    const srvChats = path.join(srvGeminiTmp, 'chats');
    fs.mkdirSync(srvChats, { recursive: true });
    fs.writeFileSync(path.join(srvGeminiTmp, '.project_root'), path.resolve(srvProj), 'utf8');

    const server = new WorkbenchServer({
      cwd: srvProj,
      homeDir: srvHome,
      port: 0,
      cliOverrides: { gemini: STUB_CLI }
    });

    await server.start();

    try {
      const term = server.terminalManager.startTerminal('gemini', { cwd: srvProj });
      assert(term.status === 'RUNNING', '3.1 Gemini terminal started with stub CLI');

      const initialStatus = server.terminalManager.getStatus('gemini');
      const launchSid = initialStatus.cliSessionId;
      assert(!!launchSid, `3.1 Terminal has initial launch session ID: ${launchSid.slice(0, 8)}`);

      // Create target older session file with at least 1 user message (so it is resumable)
      const targetSid = 'session-target-3333-cccc';
      const targetFile = path.join(srvChats, `session-2026-12-07T12-00-${targetSid.slice(0, 8)}.jsonl`);
      const switchTime = Date.now();

      fs.writeFileSync(
        targetFile,
        JSON.stringify({ sessionId: targetSid, startTime: new Date(switchTime - 100000).toISOString() }) + '\n' +
        JSON.stringify({ type: 'user', content: 'pre-existing turn' }) + '\n' +
        JSON.stringify({ $set: { sessionId: targetSid } }) + '\n' +
        JSON.stringify({ $patch: { updates: [{ id: 'ctx', content: [{ text: '<session_context>' }] }] } }) + '\n' +
        JSON.stringify({ $set: { lastUpdated: new Date(switchTime).toISOString() } }) + '\n',
        'utf8'
      );

      // Write /resume in logs.json
      fs.writeFileSync(
        path.join(srvGeminiTmp, 'logs.json'),
        JSON.stringify([
          { sessionId: launchSid, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(switchTime).toISOString() }
        ]),
        'utf8'
      );

      // (Apollo) capture log tags for the switch and large-resume checks
      const logTags = [];
      const origLogInfo = logger.info, origLogWarn = logger.warn;
      logger.info = (tag, ...r) => { logTags.push(tag); return origLogInfo.call(logger, tag, ...r); };
      logger.warn = (tag, ...r) => { logTags.push(tag); return origLogWarn.call(logger, tag, ...r); };

      // Call _mirrorTerminal
      server._mirrorTerminal('gemini');
      assert(logTags.includes('MIRROR:GEMINI_SESSION_SWITCHED'), '3.2 MIRROR:GEMINI_SESSION_SWITCHED is logged');

      const updatedStatus = server.terminalManager.getStatus('gemini');
      assert(updatedStatus.cliSessionId === targetSid, `3.2 Status cliSessionId updated to targetSid ${targetSid.slice(0, 8)}`);

      const mirroredFile = path.join(server.transcriptMirror.getGeminiMirrorDir(), path.basename(targetFile));
      assert(fs.existsSync(mirroredFile), '3.2 Switched session file mirrored to .workbench_cli_sessions/gemini');

      // (Apollo) A second /resume that NO mirror tick has seen: the approval switch itself must
      // refresh first (design 2.3), or it would resume the first target.
      const target2Sid = 'session-target2-4444-ffff';
      const target2File = path.join(srvChats, `session-2026-12-06T10-00-${target2Sid.slice(0, 8)}.jsonl`);
      await new Promise((r) => setTimeout(r, 400));
      const switch2Time = Date.now() - 300; // after the first /resume, before now
      assert(switch2Time > switchTime, '3.3 setup: second /resume is after the first');
      fs.writeFileSync(target2File, [
        JSON.stringify({ sessionId: target2Sid, startTime: new Date(switch2Time - 200000).toISOString() }),
        JSON.stringify({ type: 'user', content: 'older turn' }),
        JSON.stringify({ $set: { sessionId: target2Sid } }),
        JSON.stringify({ $patch: { updates: [{ id: 'ctx', content: [{ text: '<session_context>' }] }] } }),
        JSON.stringify({ $set: { lastUpdated: new Date(switch2Time + 100).toISOString() } }),
        ''
      ].join(String.fromCharCode(10)), 'utf8');
      fs.writeFileSync(path.join(srvGeminiTmp, 'logs.json'), JSON.stringify([
        { sessionId: launchSid, messageId: 0, type: 'user', message: '/resume', timestamp: new Date(switchTime).toISOString() },
        { sessionId: launchSid, messageId: 1, type: 'user', message: '/resume', timestamp: new Date(switch2Time).toISOString() }
      ]), 'utf8');

      // Now switch approval mode to yolo
      await server._switchGeminiApprovalMode('gemini', 'yolo', 'test switch');
      const modeStatus = server.terminalManager.getStatus('gemini');
      assert(modeStatus.cliSessionId === target2Sid, `3.3 Approval mode switch refreshed first and resumed the newest target ${target2Sid.slice(0, 8)}`);
      assert(modeStatus.approvalMode === 'yolo', '3.3 Approval mode is yolo');

      // ── Part 4: Exit 199 relaunch preserves targetSid ──
      console.log('\n--- Part 4: Exit 199 relaunch ---');
      // Simulate exit 199
      const activeTerm = server.terminalManager.terminals.get('gemini');
      let relaunchedTerm = null;
      server.terminalManager.onInstanceCreated((inst) => {
        if (inst.id === 'gemini') relaunchedTerm = inst;
      });

      // Write 'exit 199' to stub process
      server.terminalManager.write('gemini', 'exit 199\r\n');
      const relaunchOk = await waitFor(() => {
        const st = server.terminalManager.getStatus('gemini');
        return st && st.status === 'RUNNING' && st.cliSessionId === target2Sid;
      }, 8000);
      assert(relaunchOk, '4.1 Exit 199 relaunch restarted gemini with the switched session ID');

      // ── Part 5: Large resume warning (> 20 MB) ──
      console.log('\n--- Part 5: Large resume warning ---');
      await server.terminalManager.terminate('gemini');

      // Create a 21 MB chat file
      const largeSid = 'session-large-21mb-dddd';
      const largeFile = path.join(srvChats, `session-2026-12-07T12-00-${largeSid.slice(0, 8)}.jsonl`);
      const largeFd = fs.openSync(largeFile, 'w');
      fs.writeSync(largeFd, JSON.stringify({ sessionId: largeSid, startTime: new Date().toISOString() }) + '\n' +
        JSON.stringify({ type: 'user', content: 'large session turn' }) + '\n');
      const padBuf = Buffer.alloc(1024 * 1024, 'a');
      for (let i = 0; i < 21; i++) {
        fs.writeSync(largeFd, padBuf);
      }
      fs.closeSync(largeFd);

      const largeStart = server.terminalManager.startTerminal('gemini', { cwd: srvProj, resumeSessionId: largeSid });
      assert(largeStart && largeStart.status === 'RUNNING' && largeStart.cliSessionId === largeSid, '5.1 Terminal starts successfully with large 21 MB resume');
      const largeStatus = server.terminalManager.getStatus('gemini');
      assert(largeStatus.resumeSizeBytes >= 21 * 1024 * 1024, `5.1 Status reports resumeSizeBytes: ${largeStatus.resumeSizeBytes}`);
      assert(logTags.filter((t) => t === 'TERMINAL:GEMINI_LARGE_RESUME').length === 1, '5.1 TERMINAL:GEMINI_LARGE_RESUME warning logged for 21 MB');

      // Now test a 19 MB file: resumeSizeBytes is tracked but no warning threshold exceeded
      await server.terminalManager.terminate('gemini');
      const smallSid = 'session-small-19mb-eeee';
      const smallFile = path.join(srvChats, `session-2026-12-07T12-00-${smallSid.slice(0, 8)}.jsonl`);
      const smallFd = fs.openSync(smallFile, 'w');
      fs.writeSync(smallFd, JSON.stringify({ sessionId: smallSid, startTime: new Date().toISOString() }) + '\n' +
        JSON.stringify({ type: 'user', content: 'small session turn' }) + '\n');
      for (let i = 0; i < 19; i++) {
        fs.writeSync(smallFd, padBuf);
      }
      fs.closeSync(smallFd);

      const smallStart = server.terminalManager.startTerminal('gemini', { cwd: srvProj, resumeSessionId: smallSid });
      assert(smallStart.status === 'RUNNING', '5.2 Terminal starts with 19 MB resume without blocking');
      assert(logTags.filter((t) => t === 'TERMINAL:GEMINI_LARGE_RESUME').length === 1, '5.2 No large-resume warning for 19 MB');
      logger.info = origLogInfo; logger.warn = origLogWarn;
      // node-pty: killing a ConPTY before its output worker has started hangs process.exit on
      // Windows. Let the stub print its prompt first.
      await waitFor(() => (server.terminalManager.getScreenTail('gemini', 500) || '').includes('>'), 8000);
    } finally {
      await server.shutdown();
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
