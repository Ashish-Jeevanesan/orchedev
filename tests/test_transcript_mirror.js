// tests/test_transcript_mirror.js
// BUG-040: Shared-read, append-only transcript mirror that never locks the live chat file

import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { TranscriptMirror } from '../server/transcript_mirror.js';
import { resolveClaudeProjectDir } from '../server/cli_session_registry.js';
import { logger } from '../server/logger.js';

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

async function main() {
  console.log('=== test_transcript_mirror.js ===');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_mirror_test_'));
  const tmpHome = path.join(tmpBase, 'home');
  const tmpProj = path.join(tmpBase, 'project');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpProj, { recursive: true });

  const geminiTmp = path.join(tmpHome, '.gemini', 'tmp', 'test_proj');
  const geminiChats = path.join(geminiTmp, 'chats');
  fs.mkdirSync(geminiChats, { recursive: true });
  fs.writeFileSync(path.join(geminiTmp, '.project_root'), path.resolve(tmpProj), 'utf8');

  const mirror = new TranscriptMirror({ cwd: tmpProj, homeDir: tmpHome });

  try {
    // ── 1.1 Live concurrent writer vs mirror: 0 EBUSY and byte-equal destination ──
    console.log('\n--- 1.1 Concurrent append to Gemini chat ---');
    const geminiSessionId = '61542a00-437f-403e-a339-c6fd57d8a67f';
    const geminiChatFile = path.join(geminiChats, `session-2026-12-07T12-55-${geminiSessionId.slice(0, 8)}.jsonl`);

    // Write initial line
    fs.writeFileSync(
      geminiChatFile,
      JSON.stringify({ sessionId: geminiSessionId, startTime: new Date().toISOString() }) + '\n',
      'utf8'
    );

    // (Apollo) Grow it to 40 MB, like the real 43 MB chat, so a full copy takes long enough to collide
    {
      const fillLine = JSON.stringify({ type: 'gemini', content: 'y'.repeat(4000) }) + String.fromCharCode(10);
      const fillFd = fs.openSync(geminiChatFile, 'a');
      for (let w = 0; w < (40 * 1024 * 1024) / fillLine.length; w++) fs.writeSync(fillFd, fillLine);
      fs.closeSync(fillFd);
    }

    // Initial mirror sync
    assert(mirror.mirrorGemini(geminiSessionId) === true, '1.1 Initial mirrorGemini copy succeeds');
    const mirrorDir = mirror.getGeminiMirrorDir();
    const destFile = path.join(mirrorDir, path.basename(geminiChatFile));
    assert(fs.existsSync(destFile), '1.1 Destination file created in .workbench_cli_sessions/gemini');

    // Child script that appends lines for 5 seconds and counts EBUSY/EPERM
    const writerScript = `
      import fs from 'fs';
      const file = process.argv[1];
      let errors = 0;
      let appends = 0;
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        try {
          const line = JSON.stringify({ type: 'user', content: 'hello ' + appends, timestamp: new Date().toISOString() }) + '\\n';
          fs.appendFileSync(file, line, 'utf8');
          appends++;
        } catch (e) {
          if (e.code === 'EBUSY' || e.code === 'EPERM') errors++;
        }
      }
      process.stdout.write(JSON.stringify({ errors, appends }));
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', writerScript, geminiChatFile], {
      stdio: ['ignore', 'pipe', 'inherit']
    });

    let childOutput = '';
    child.stdout.on('data', (d) => { childOutput += d.toString(); });

    // While writer is running, mirror every 20ms. Count mirror errors instead of hiding them.
    let mirrorErrors = 0;
    const warnTags = [];
    const origWarn = logger.warn;
    logger.warn = (tag, ...r) => { warnTags.push(tag); return origWarn.call(logger, tag, ...r); };
    const mirrorInterval = setInterval(() => {
      try {
        mirror.mirrorGemini(geminiSessionId); // false can also mean "already up to date"
      } catch (e) {
        mirrorErrors++;
      }
    }, 20);
    // After 1 s, drop the mirror once: the next sync is a full 40 MB copy while the writer appends.
    let fullCopyForced = false;
    const dropTimer = setTimeout(() => { fs.rmSync(destFile, { force: true }); fullCopyForced = true; }, 1000);

    await new Promise((resolve) => child.on('close', resolve));
    clearInterval(mirrorInterval);
    clearTimeout(dropTimer);
    logger.warn = origWarn;
    const mirrorWarned = warnTags.filter((t) => t === 'MIRROR:GEMINI_ERROR').length;
    assert(fullCopyForced && mirrorErrors === 0 && mirrorWarned === 0, `1.1 Mirror never failed while the writer appended (thrown: ${mirrorErrors}, MIRROR:GEMINI_ERROR: ${mirrorWarned})`);

    let writerStats = { errors: -1, appends: 0 };
    try {
      writerStats = JSON.parse(childOutput);
    } catch (e) {}

    assert(writerStats.errors === 0, `1.1 Writer saw 0 EBUSY/EPERM errors during concurrent mirroring (errors: ${writerStats.errors}, appends: ${writerStats.appends})`);

    // Final mirror sync to catch the last appends
    mirror.mirrorGemini(geminiSessionId);
    const srcBuf = fs.readFileSync(geminiChatFile);
    const dstBuf = fs.readFileSync(destFile);
    assert(srcBuf.equals(dstBuf), `1.1 Mirrored file is byte-equal to source (${srcBuf.length} bytes)`);

    // ── 1.2 Truncated and rewritten source re-syncs ──
    console.log('\n--- 1.2 Source truncated and rewritten ---');
    const newContent = JSON.stringify({ sessionId: geminiSessionId, rewritten: true, t: Date.now() }) + '\n' +
      JSON.stringify({ type: 'user', content: 'fresh start after rewrite' }) + '\n';
    fs.writeFileSync(geminiChatFile, newContent, 'utf8');

    // Force mtime forward so mirror triggers
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(geminiChatFile, future, future);

    const resyncOk = mirror.mirrorGemini(geminiSessionId);
    assert(resyncOk === true, '1.2 mirrorGemini re-syncs when source is rewritten');
    const rewrittenDstBuf = fs.readFileSync(destFile);
    assert(fs.readFileSync(geminiChatFile).equals(rewrittenDstBuf), '1.2 Destination is byte-equal after rewrite');

    // ── 1.3 Second sync with nothing new reads nothing ──
    console.log('\n--- 1.3 Up-to-date check ---');
    const secondSync = mirror.mirrorGemini(geminiSessionId);
    assert(secondSync === false, '1.3 Second sync returns false when source is already up-to-date');

    // ── 1.4 Claude transcript mirroring via syncLiveFile ──
    console.log('\n--- 1.4 Claude transcript mirror sync ---');
    const claudeSessionId = 'claude-test-session-12345';
    const claudeProjDir = resolveClaudeProjectDir(tmpProj, path.join(tmpHome, '.claude', 'projects'));
    fs.mkdirSync(claudeProjDir, { recursive: true });
    const claudeSourceFile = path.join(claudeProjDir, `${claudeSessionId}.jsonl`);

    fs.writeFileSync(
      claudeSourceFile,
      JSON.stringify({ sessionId: claudeSessionId, type: 'init' }) + '\n',
      'utf8'
    );

    assert(mirror.mirrorClaude(claudeSessionId) === true, '1.4 Initial mirrorClaude succeeds');
    const claudeDestFile = path.join(mirror.getClaudeMirrorDir(), `${claudeSessionId}.jsonl`);
    assert(fs.existsSync(claudeDestFile), '1.4 Claude destination file created');

    // Append to Claude file
    fs.appendFileSync(
      claudeSourceFile,
      JSON.stringify({ type: 'user', content: 'claude turn 1' }) + '\n',
      'utf8'
    );
    const claudeFuture = new Date(Date.now() + 2000);
    fs.utimesSync(claudeSourceFile, claudeFuture, claudeFuture);

    assert(mirror.mirrorClaude(claudeSessionId) === true, '1.4 mirrorClaude appends new data');
    assert(
      fs.readFileSync(claudeSourceFile).equals(fs.readFileSync(claudeDestFile)),
      '1.4 Claude mirrored file is byte-equal to source'
    );

    // ── 1.5 (Apollo) A file under 4 KB that grows is appended, not re-copied ──
    console.log('--- 1.5 Small file append ---');
    const smallSrc = path.join(tmpBase, 'small.jsonl');
    const smallDst = path.join(tmpBase, 'small-mirror.jsonl');
    const NL = String.fromCharCode(10);
    fs.writeFileSync(smallSrc, '{"a":1}' + NL, 'utf8');
    mirror.syncLiveFile(smallSrc, smallDst, 'gemini');
    const tags = [];
    const origInfo = logger.info;
    logger.info = (tag, ...rest) => { tags.push(tag); return origInfo.call(logger, tag, ...rest); };
    try {
      fs.appendFileSync(smallSrc, '{"b":2}' + NL, 'utf8');
      mirror.syncLiveFile(smallSrc, smallDst, 'gemini');
    } finally {
      logger.info = origInfo;
    }
    assert(tags.includes('MIRROR:GEMINI_APPENDED') && !tags.includes('MIRROR:RESYNCED'), `1.5 Growing small file is appended, not resynced (logged: ${tags.join(', ')})`);
    assert(fs.readFileSync(smallSrc).equals(fs.readFileSync(smallDst)), '1.5 Small file mirror is byte-equal');
  } finally {
    // A writer child or our own handles may need a moment on Windows: retry, never swallow.
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
