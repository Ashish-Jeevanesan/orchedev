// tests/test_mcp_bridge_orphan.js
// BUG-027: a bridge started from a leftover Gemini extension (nothing listening on its
// WORKBENCH_PORT) must stay connected but quiet: no tools, no heartbeat, nothing on stderr.
// A bridge whose coordinator is up, or fails for another reason, keeps today's behaviour.
// Drives the real bridge over MCP stdio.

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(REPO, 'server', 'mcp', 'workbench_mcp_bridge.js');

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { passed++; console.log(`  [PASS] ${desc}`); }
  else { failed++; console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function closedPort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function fakeCoordinator(handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const [status, payload] = handler(req.url, body);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port }));
  });
}

function startBridge(port) {
  const child = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, WORKBENCH_PORT: String(port), WORKBENCH_TOKEN: 'test-token', WORKBENCH_AGENT_ID: 'gemini' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const state = { stdout: '', stderr: '', exited: null, child };
  child.stdout.on('data', (d) => { state.stdout += d; });
  child.stderr.on('data', (d) => { state.stderr += d; });
  child.on('exit', (code) => { state.exited = code; });
  let nextId = 1;
  state.request = async (method, params = {}) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      for (const line of state.stdout.split('\n')) {
        if (!line.trim()) continue;
        try { const msg = JSON.parse(line); if (msg.id === id) return msg; } catch {}
      }
      if (state.exited !== null) return null;
      await sleep(50);
    }
    return null;
  };
  state.notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  state.init = async () => {
    const r = await state.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' }
    });
    state.notify('notifications/initialized');
    return r;
  };
  return state;
}

async function run() {
  console.log('\n=== BUG-027: MCP bridge with no OrcheDev behind it ===\n');

  // 1. Orphaned: nothing listens on the port.
  {
    const port = await closedPort();
    const b = startBridge(port);
    const init = await b.init();
    assert(init && init.result, 'orphaned bridge answers initialize', JSON.stringify(init));
    const list = await b.request('tools/list');
    assert(list && Array.isArray(list.result?.tools) && list.result.tools.length === 0,
      'orphaned bridge lists no tools', JSON.stringify(list));
    const call = await b.request('tools/call', { name: 'discover_peers', arguments: {} });
    assert(call && call.result?.isError === true && /OrcheDev is not running/.test(JSON.stringify(call.result)),
      'a tool call on an orphaned bridge returns "OrcheDev is not running"', JSON.stringify(call));
    await sleep(12000); // longer than one 10 s heartbeat
    assert(b.exited === null, 'orphaned bridge is still running after 12 s (Gemini sees no failed server)');
    assert(b.stderr.trim() === '', 'orphaned bridge printed nothing on stderr (no heartbeat, no warnings)', JSON.stringify(b.stderr));
    b.child.kill();
  }

  // 2. Coordinator up: tools are listed as before.
  {
    const hits = [];
    const { server, port } = await fakeCoordinator((url) => { hits.push(url); return [200, { ok: true }]; });
    const b = startBridge(port);
    await b.init();
    const list = await b.request('tools/list');
    const names = (list?.result?.tools || []).map((t) => t.name);
    assert(names.includes('discover_peers') && names.includes('claim_task'),
      `with OrcheDev running the bridge lists its tools (${names.length})`);
    assert(hits.includes('/api/intercom/register'), 'with OrcheDev running the bridge registers');
    b.child.kill();
    server.close();
  }

  // 3. Coordinator answers with an error (not ECONNREFUSED): not treated as orphaned.
  {
    const { server, port } = await fakeCoordinator(() => [500, { error: 'boom' }]);
    const b = startBridge(port);
    await b.init();
    const list = await b.request('tools/list');
    assert((list?.result?.tools || []).length > 0, 'a registration HTTP error keeps the tools (only a refused connection means orphaned)');
    assert(/Initial registration warning/.test(b.stderr), 'a registration HTTP error is still reported on stderr');
    b.child.kill();
    server.close();
  }

  console.log(`\n  Tests completed: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
