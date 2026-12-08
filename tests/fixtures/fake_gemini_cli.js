// tests/fixtures/fake_gemini_cli.js
// Fake Gemini CLI fixture that simulates:
// 1. --resume <id>: searches <home>/.gemini/tmp/*/chats/ for a matching session file with user messages.
//    If found: prints "[Gemini CLI] Resumed session <id>" and stays running.
//    If not found: prints exact Gemini error text and exits with code 42.
// 2. --session-id <id> (fresh start): creates a session file in the local chats dir.
//    On exit: if the file has 0 user messages, deletes the file (as real Gemini CLI does).
// 3. Responds to SIGTERM, SIGINT, or 'exit' command on stdin.

import fs from 'fs';
import path from 'path';
import os from 'os';

const args = process.argv.slice(2);
const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
const cwd = process.cwd();

// Parse arguments
let resumeId = null;
let sessionId = null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--resume' && args[i + 1]) {
    resumeId = args[i + 1];
    i++;
  } else if (args[i] === '--session-id' && args[i + 1]) {
    sessionId = args[i + 1];
    i++;
  }
}

// BUG-019: record every launch's arguments (approval mode, policy, resume) for the tests.
if (process.env.FAKE_GEMINI_ARGS_LOG) {
  try {
    fs.appendFileSync(process.env.FAKE_GEMINI_ARGS_LOG, JSON.stringify({ pid: process.pid, args, noRelaunch: process.env.GEMINI_CLI_NO_RELAUNCH || null, execArgv: process.execArgv, at: Date.now() }) + '\n');
  } catch (e) {}
}

// BUG-026: check the --policy file like Gemini CLI 0.72.1 does (nested-quantifier heuristic,
// 2048-character limit) and print its real error block for each rejected pattern, with ANSI
// colours and a line break inside the heading the way the TUI wraps it, twice (Gemini loads
// policies twice). FAKE_GEMINI_EXTRA_PATTERN adds one pattern to the check, to force a rejection.
{
  const i = args.indexOf('--policy');
  const policyFile = i >= 0 ? args[i + 1] : null;
  if (policyFile && fs.existsSync(policyFile)) {
    // Gemini's heuristic, \([^)]*[*+?{][^\n\r U+2028 U+2029]*\)[*+?{]; the two line separators are added with fromCharCode.
    const NESTED_QUANTIFIER = new RegExp(String.raw`\([^)]*[*+?{][^\n\r` + String.fromCharCode(0x2028, 0x2029) + String.raw`]*\)[*+?{]`);
    const patterns = [...fs.readFileSync(policyFile, 'utf8').matchAll(/^(?:argsPattern|commandRegex) = '(.*)'$/gm)].map((m) => m[1]);
    if (process.env.FAKE_GEMINI_EXTRA_PATTERN) patterns.push(process.env.FAKE_GEMINI_EXTRA_PATTERN);
    const bad = patterns.filter((p) => p.length > 2048 || NESTED_QUANTIFIER.test(p));
    const name = path.basename(policyFile);
    for (let n = 0; n < 2; n++) {
      for (const p of bad) {
        process.stdout.write(`\x1b[31m✕\x1b[39m \x1b[1m[USER]\x1b[22m Policy file error in\r\n  ${name}:\r\n    Unsafe regex pattern (potential ReDoS)\r\n  Pattern: ${p}\r\n  Suggestion: Avoid nested quantifiers or extremely long patterns\r\n`);
      }
    }
  }
}

// Locate or create chats directory
function getChatsDir() {
  const geminiTmp = path.join(homeDir, '.gemini', 'tmp');
  fs.mkdirSync(geminiTmp, { recursive: true });
  // Find directory matching cwd
  const dirs = fs.readdirSync(geminiTmp);
  for (const d of dirs) {
    const full = path.join(geminiTmp, d);
    try {
      if (!fs.statSync(full).isDirectory()) continue;
      const rootFile = path.join(full, '.project_root');
      if (fs.existsSync(rootFile)) {
        const root = fs.readFileSync(rootFile, 'utf8').trim();
        if (path.resolve(root).toLowerCase() === path.resolve(cwd).toLowerCase()) {
          const chats = path.join(full, 'chats');
          fs.mkdirSync(chats, { recursive: true });
          return chats;
        }
      }
    } catch (e) {}
  }
  // Create slug dir
  const slug = path.basename(cwd).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const slugDir = path.join(geminiTmp, slug);
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, '.project_root'), cwd, 'utf8');
  const chats = path.join(slugDir, 'chats');
  fs.mkdirSync(chats, { recursive: true });
  return chats;
}

const chatsDir = getChatsDir();
let currentSessionFile = null;
let hasUserMessages = false;

if (resumeId) {
  // Search for session file matching resumeId in chatsDir
  let foundFile = null;
  if (fs.existsSync(chatsDir)) {
    const files = fs.readdirSync(chatsDir).filter(f => f.endsWith('.jsonl'));
    for (const f of files) {
      const full = path.join(chatsDir, f);
      try {
        const content = fs.readFileSync(full, 'utf8');
        const lines = content.split('\n').filter(Boolean);
        if (lines.length > 0) {
          const first = JSON.parse(lines[0]);
          if (first.sessionId === resumeId || f.includes(resumeId.slice(0, 8))) {
            const hasUser = lines.some(l => {
              try {
                const o = JSON.parse(l);
                return o.type === 'user' && !String(o.content?.[0]?.text || '').startsWith('<session_context>');
              } catch (e) { return false; }
            });
            if (hasUser) {
              foundFile = full;
              break;
            }
          }
        }
      } catch (e) {}
    }
  }

  if (!foundFile) {
    // Exact Gemini error format:
    process.stderr.write(`Error resuming session: Invalid session identifier "${resumeId}". Searched for sessions in ${chatsDir}.\r\n`);
    process.exit(42);
  }

  currentSessionFile = foundFile;
  hasUserMessages = true;
  process.stdout.write(`\r\n[Gemini CLI] Resumed session ${resumeId}\r\n> `);
} else {
  // Fresh start
  const id = sessionId || 'fresh-' + Date.now();
  currentSessionFile = path.join(chatsDir, `session-${new Date().toISOString().replace(/[:.]/g, '-')}-${id.slice(0, 8)}.jsonl`);
  // Like real Gemini CLI (0.72): a header line, then its own "type":"user" <session_context>
  // message, written before anyone types.
  const initialContent = JSON.stringify({ sessionId: id, cwd, createdAt: new Date().toISOString() }) + '\n' +
    JSON.stringify({ type: 'user', content: [{ text: '<session_context>\nThis is the Gemini CLI.\n</session_context>' }], timestamp: new Date().toISOString() }) + '\n';
  fs.writeFileSync(currentSessionFile, initialContent, 'utf8');
  process.stdout.write(`\r\n[Gemini CLI] Started session ${id}\r\n> `);
}

// Keep process alive
const keepAlive = setInterval(() => {}, 1000);

// Read stdin
if (process.stdin.isTTY) {
  try { process.stdin.setRawMode(true); } catch (e) {}
}
process.stdin.resume();

process.stdin.on('data', (d) => {
  const s = d.toString();
  if (s.includes('relaunch')) {
    // Like Gemini's relaunchApp(): exit 199 = "start me again" for the relaunch parent (BUG-021).
    hasUserMessages = true;
    cleanupAndExit(199);
  } else if (s.includes('\u0003') || s.includes('exit')) {
    cleanupAndExit(0);
  } else if (s.trim().length > 0 && !hasUserMessages) {
    hasUserMessages = true;
    if (currentSessionFile) {
      try {
        fs.appendFileSync(currentSessionFile, JSON.stringify({
          type: 'user',
          content: [{ text: s.trim() }],
          timestamp: new Date().toISOString()
        }) + '\n');
      } catch (e) {}
    }
  }
});

function cleanupAndExit(code) {
  clearInterval(keepAlive);
  if (!hasUserMessages && currentSessionFile && fs.existsSync(currentSessionFile)) {
    try {
      fs.unlinkSync(currentSessionFile);
    } catch (e) {}
  }
  process.exit(code);
}

process.on('SIGTERM', () => cleanupAndExit(0));
process.on('SIGINT', () => cleanupAndExit(0));
process.on('exit', (code) => {
  if (!hasUserMessages && currentSessionFile && fs.existsSync(currentSessionFile)) {
    try {
      fs.unlinkSync(currentSessionFile);
    } catch (e) {}
  }
});
