#!/usr/bin/env node
// server/hooks/agent_hook.mjs
// Tiny relay that agent CLIs run on their own events, so OrcheDev knows what each
// terminal is doing (and, for Claude Code, its plan usage).
//
//   node agent_hook.mjs --agent <id> --port <port> --token <token> --event <HookEvent>
//   node agent_hook.mjs --agent <id> --port <port> --token <token> --statusline
//
// The CLI pipes its JSON payload to stdin. This script must never slow the agent down
// or change its behaviour: it posts to OrcheDev with a short timeout, prints nothing for
// hooks, and always exits 0. In --statusline mode it forwards the payload, then runs the
// user's own statusLine command (if any) so their status line looks exactly the same.

import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { spawn } from 'child_process';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i > -1 ? args[i + 1] : null;
};
const AGENT = arg('--agent');
const PORT = Number(arg('--port'));
const TOKEN = arg('--token');
const EVENT = arg('--event');
const STATUSLINE = args.includes('--statusline');
const POST_TIMEOUT_MS = 1500;

function readStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    let data = '';
    const done = () => resolve(data);
    const t = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => { clearTimeout(t); done(); });
    process.stdin.on('error', () => { clearTimeout(t); done(); });
  });
}

function post(body) {
  return new Promise((resolve) => {
    if (!AGENT || !PORT || !TOKEN) return resolve();
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: '/api/agent-events',
      method: 'POST',
      timeout: POST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'X-Session-Token': TOKEN
      }
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve);
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end(payload);
  });
}

function parse(json) {
  try { return JSON.parse(json); } catch (e) { return {}; }
}

/** Last assistant text in a Claude transcript (JSONL), read from the end of the file. */
function lastAssistantText(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
    const size = fs.statSync(transcriptPath).size;
    const len = Math.min(size, 256 * 1024);
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      const rec = parse(line);
      const msg = rec.message || rec;
      if (rec.type !== 'assistant' && msg.role !== 'assistant') continue;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const text = content.filter(c => c && c.type === 'text').map(c => c.text).join('\n').trim();
      if (text) return text;
    }
  } catch (e) {}
  return '';
}

/** The user's own statusLine command from ~/.claude/settings.json, if they have one. */
function userStatusLineCommand() {
  try {
    const file = path.join(os.homedir(), '.claude', 'settings.json');
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cmd = s && s.statusLine && s.statusLine.type === 'command' ? s.statusLine.command : null;
    if (!cmd || /agent_hook\.mjs/.test(cmd)) return null;
    return cmd;
  } catch (e) {
    return null;
  }
}

function runUserStatusLine(cmd, input) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(cmd, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const t = setTimeout(() => { try { child.kill(); } catch (e) {} resolve(out); }, 4000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => { clearTimeout(t); resolve(out); });
    child.on('error', () => { clearTimeout(t); resolve(out); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function main() {
  const raw = await readStdin();
  const input = parse(raw);

  if (STATUSLINE) {
    const userCmd = userStatusLineCommand();
    const [, own] = await Promise.all([
      post({
        agentId: AGENT,
        event: 'StatusLine',
        rateLimits: input.rate_limits || null,
        contextWindow: input.context_window || null,
        cost: input.cost || null,
        model: input.model && (input.model.display_name || input.model.id) || null
      }),
      userCmd ? runUserStatusLine(userCmd, raw) : Promise.resolve('')
    ]);
    if (own) process.stdout.write(own);
    return;
  }

  const body = {
    agentId: AGENT,
    event: EVENT || input.hook_event_name || '',
    message: typeof input.message === 'string' ? input.message.slice(0, 300) : '',
    notificationType: input.notification_type || input.type || ''
  };
  if (body.event === 'UserPromptSubmit') {
    if (typeof input.prompt === 'string') {
      body.prompt = input.prompt.slice(0, 16384);
      body.promptTruncated = input.prompt.length > 16384;
    }
  }
  if (body.event === 'Stop') {
    const text = typeof input.last_assistant_message === 'string'
      ? input.last_assistant_message
      : lastAssistantText(input.transcript_path);
    body.endsWithQuestion = /\?\s*[)"'`*_]*\s*$/.test(text.trim());
  }
  await post(body);
}

main().catch(() => {}).finally(() => process.exit(0));
