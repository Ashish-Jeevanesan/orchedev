// tests/helpers/stub_cli.mjs
// Lightweight full-screen terminal stub for test suites (BUG-034 / CLAUDE.md / Amendment A5).
// Emulates full-screen redraws, resize reporting, clear-screen sequences,
// real exit codes, and environment introspection without contacting external AI APIs.

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const isClaude = args.includes('--mcp-config') || !!process.env.CLAUDE_CONFIG_DIR;
const isGemini = args.includes('--allowed-mcp-server-names') || !!process.env.GEMINI_CLI_HOME;

const name = isClaude ? 'Claude Code Stub' : isGemini ? 'Gemini CLI Stub' : 'Terminal Stub';
const version = isClaude ? '1.0.0-stub' : isGemini ? '0.72.1-stub' : '1.0.0-stub';

// Initial banner
console.log(`${name} v${version} ready`);
console.log(`Size: ${process.stdout.columns || 80}x${process.stdout.rows || 24}`);

// Handle resize events (CLAUDE.md rule: full-screen redraw)
if (process.stdout.on) {
  process.stdout.on('resize', () => {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    process.stdout.write(`\x1b[2J\x1b[H[Resize] ${cols}x${rows}\n> `);
  });
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: true
});

rl.setPrompt('> ');
rl.prompt();

let exitingCode = null;

rl.on('line', (line) => {
  const trimmed = line.trim();

  // 1. Exit with optional code: "exit", "exit 0", "exit 3"
  const exitMatch = trimmed.match(/^(?:\/)?(?:exit|quit)(?:\s+(\d+))?$/i);
  if (exitMatch) {
    const code = exitMatch[1] ? parseInt(exitMatch[1], 10) : 0;
    exitingCode = code;
    rl.close();
    process.exit(code);
  }

  // 2. Clear screen: "clear" or "cls"
  if (trimmed === 'clear' || trimmed === 'cls') {
    process.stdout.write('\x1b[2J\x1b[H');
    rl.prompt();
    return;
  }

  // 3. Environment probe on demand
  if (trimmed === 'env' || trimmed === '/env') {
    const probe = {
      HOME: process.env.HOME || null,
      USERPROFILE: process.env.USERPROFILE || null,
      GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME || null,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || null,
      TEMP: process.env.TEMP || null,
      TMP: process.env.TMP || null,
      ORCHEDEV_INSTANCE_ID: process.env.ORCHEDEV_INSTANCE_ID || null
    };
    console.log(JSON.stringify(probe));
    rl.prompt();
    return;
  }

  // 4. Argv probe on demand
  if (trimmed === 'argv' || trimmed === '/argv') {
    console.log(JSON.stringify(process.argv));
    rl.prompt();
    return;
  }

  // 5. Title command: "title ready", "title working", "title action" (BUG-040)
  if (trimmed.startsWith('title ')) {
    const mode = trimmed.slice(6).trim();
    if (mode === 'ready') process.stdout.write('\x1b]0;◇ Ready\x07');
    else if (mode === 'working') process.stdout.write('\x1b]0;✦ Working\x07');
    else if (mode === 'action') process.stdout.write('\x1b]0;✋ Action\x07');
    rl.prompt();
    return;
  }

  // 6. API Error command: "apierror <text>" (BUG-040)
  if (trimmed.startsWith('apierror ')) {
    const msg = trimmed.slice(9).trim();
    console.log(`✕ [API Error: ${msg}]`);
    rl.prompt();
    return;
  }

  // 7. Resume command: "resume <file>" (BUG-037)
  if (trimmed.startsWith('resume ')) {
    const targetFile = trimmed.slice(7).trim();
    try {
      let targetSid = null;
      if (fs.existsSync(targetFile)) {
        const firstLine = fs.readFileSync(targetFile, 'utf8').split('\n')[0];
        try {
          targetSid = JSON.parse(firstLine).sessionId;
        } catch (e) {}
      }
      if (!targetSid) {
        targetSid = crypto.randomUUID();
      }
      const nowIso = new Date().toISOString();
      const markerTriple = [
        JSON.stringify({ $set: { sessionId: targetSid } }),
        JSON.stringify({ $patch: { updates: [{ id: 'context', content: [{ text: '<session_context>' }] }] } }),
        JSON.stringify({ $set: { lastUpdated: nowIso } })
      ].join('\n') + '\n';
      fs.appendFileSync(targetFile, markerTriple, 'utf8');

      const projDir = path.dirname(path.dirname(path.resolve(targetFile)));
      const logFile = path.join(projDir, 'logs.json');
      let logs = [];
      if (fs.existsSync(logFile)) {
        try { logs = JSON.parse(fs.readFileSync(logFile, 'utf8')); } catch (e) {}
      }
      const launchSidIdx = args.indexOf('--session-id');
      const resumeSidIdx = args.indexOf('--resume');
      const currentSid = resumeSidIdx !== -1 ? args[resumeSidIdx + 1] : launchSidIdx !== -1 ? args[launchSidIdx + 1] : 'stub-session';
      logs.push({
        sessionId: currentSid,
        messageId: logs.length,
        type: 'user',
        message: '/resume',
        timestamp: nowIso
      });
      fs.writeFileSync(logFile, JSON.stringify(logs, null, 2), 'utf8');
      console.log(`[Stub] Resumed into ${targetSid} in ${targetFile}`);
    } catch (e) {
      console.log(`[Stub] Resume error: ${e.message}`);
    }
    rl.prompt();
    return;
  }

  // 8. Echo input
  console.log(`[Echo] ${trimmed}`);
  rl.prompt();
});

rl.on('close', () => {
  process.exit(exitingCode !== null ? exitingCode : 0);
});
