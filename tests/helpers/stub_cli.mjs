// tests/helpers/stub_cli.mjs
// Lightweight full-screen terminal stub for test suites (BUG-034 / CLAUDE.md / Amendment A5).
// Emulates full-screen redraws, resize reporting, clear-screen sequences,
// real exit codes, and environment introspection without contacting external AI APIs.

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const isClaude = args.includes('--mcp-config') || !!process.env.CLAUDE_CONFIG_DIR;
const isGemini = args.includes('--allowed-mcp-server-names') || !!process.env.GEMINI_CLI_HOME;
const isOpenCode = !!process.env.OPENCODE_CONFIG;

// BUG-055: act like OpenCode's local MCP launcher: consume its generated config,
// resolve documented {env:...} substitutions, and initialize the configured bridge.
let openCodeBridge = null;
let openCodeTools = [];
let openCodeRequest = null;
if (isOpenCode) {
  try {
    const config = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8'));
    const server = Object.values(config?.mcp?.servers || {})[0];
    if (server?.type === 'local' && Array.isArray(server.command)) {
      const bridgeEnv = { ...process.env };
      for (const [key, value] of Object.entries(server.environment || {})) {
        const match = /^\{env:([A-Z0-9_]+)\}$/.exec(value);
        if (match) bridgeEnv[key] = process.env[match[1]] || '';
      }
      openCodeBridge = spawn(server.command[0], [...server.command.slice(1)], {
        cwd: server.cwd || process.cwd(), env: bridgeEnv, stdio: ['pipe', 'pipe', 'ignore']
      });
      let buffer = '';
      const pending = new Map();
      let requestId = 0;
      openCodeBridge.stdout.on('data', chunk => {
        buffer += chunk.toString();
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);
          try {
            const msg = JSON.parse(line);
            if (msg.id && pending.has(msg.id)) {
              const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
              msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
            }
          } catch {}
        }
      });
      const request = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++requestId; pending.set(id, { resolve, reject });
        openCodeBridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      openCodeRequest = request;
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'opencode-stub', version: '1' } });
      openCodeBridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const listed = await request('tools/list');
      openCodeTools = (listed?.tools || []).map(tool => tool.name);
    }
  } catch (error) {
    console.error(`[OpenCode stub] MCP startup failed: ${error.message}`);
  }
}

const name = isClaude ? 'Claude Code Stub' : isGemini ? 'Gemini CLI Stub' : isOpenCode ? 'OpenCode Stub' : 'Terminal Stub';
const version = isClaude ? '1.0.0-stub' : isGemini ? '0.72.1-stub' : '1.0.0-stub';

// Initial banner
console.log(`${name} v${version} ready`);
console.log(`Size: ${process.stdout.columns || 80}x${process.stdout.rows || 24}`);
if (isOpenCode) console.log(`OpenCode MCP tools: ${openCodeTools.join(',') || 'none'}`);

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
    if (openCodeBridge) openCodeBridge.kill();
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
      WORKBENCH_AGENT_ID: process.env.WORKBENCH_AGENT_ID || null,
      ORCHEDEV_INSTANCE_ID: process.env.ORCHEDEV_INSTANCE_ID || null
    };
    console.log(JSON.stringify(probe));
    rl.prompt();
    return;
  }

  // BUG-055: exercise the actual delegate_task tool loaded from OpenCode's MCP config.
  if (isOpenCode && trimmed.startsWith('delegate ')) {
    const toAgent = trimmed.slice(9).trim();
    openCodeRequest('tools/call', { name: 'delegate_task', arguments: { toAgent, instructions: 'Return the result: OpenCode MCP delegation succeeded', wait: false } })
      .then(result => console.log(`[OpenCode MCP delegate] ${JSON.stringify(result)}`))
      .catch(error => console.log(`[OpenCode MCP delegate error] ${error.message}`));
    return;
  }
  if (isOpenCode && trimmed.startsWith('status ')) {
    const correlationId = trimmed.slice(7).trim();
    openCodeRequest('tools/call', { name: 'get_delegation_status', arguments: { correlationId } })
      .then(result => console.log(`[OpenCode MCP status] ${JSON.stringify(result)}`))
      .catch(error => console.log(`[OpenCode MCP status error] ${error.message}`));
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
