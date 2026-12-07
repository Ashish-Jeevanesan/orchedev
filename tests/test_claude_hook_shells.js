// tests/test_claude_hook_shells.js
// BUG-022: OrcheDev's Claude hooks and status line must run whichever shell Claude Code uses.
// Claude Code 2.1.x on Windows runs hook commands in PowerShell when it does not use Git Bash,
// and PowerShell cannot parse `"C:/.../node.exe" "script"`. Hooks now use Claude's exec form
// (command + args, no shell); the status line (no exec form) starts with an unquoted node path.
// This suite runs the GENERATED commands the way Claude Code does: exec form for hooks, and the
// status line through real powershell.exe, Git Bash's bash.exe (if installed) and cmd.exe.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
function assert(condition, desc) {
  if (condition) { console.log(`  [PASS] ${desc}`); passed++; }
  else { console.error(`  [FAIL] ${desc}`); failed++; }
}

function run(file, args, stdinJson, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...opts });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => child.kill(), 20000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
    child.stdin.end(JSON.stringify(stdinJson || {}));
  });
}

// The shells Claude Code may use for a command string.
const shells = [];
if (process.platform === 'win32') {
  shells.push({ name: 'PowerShell', file: 'powershell.exe', args: (cmd) => ['-NoProfile', '-NonInteractive', '-Command', cmd] });
  // Git Bash next to git.exe on PATH (Git's cmd folder), or the usual install folders.
  const gitOnPath = (process.env.PATH || '').split(';').filter(Boolean)
    .map((d) => path.join(d, '..', 'bin', 'bash.exe'))
    .filter((p) => fs.existsSync(path.join(p, '..', '..', 'cmd', 'git.exe')));
  const bash = [process.env.CLAUDE_CODE_GIT_BASH_PATH, ...gitOnPath, 'C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')]
    .find((p) => p && fs.existsSync(p));
  if (bash) console.log(`  (Git Bash: ${bash.replace(os.homedir(), '~')})`);
  if (bash) shells.push({ name: 'Git Bash', file: bash, args: (cmd) => ['-c', cmd] });
  else console.log('  (Git Bash not found: bash checks skipped)');
  shells.push({ name: 'cmd', file: 'cmd.exe', args: (cmd) => ['/d', '/s', '/c', `"${cmd}"`], opts: { windowsVerbatimArguments: true } });
} else {
  shells.push({ name: 'sh', file: '/bin/sh', args: (cmd) => ['-c', cmd] });
}

async function main() {
  console.log('===============================================================');
  console.log('  BUG-022: Claude hook and status line commands in every shell');
  console.log('===============================================================');
  const { homeDir, cleanup } = makeTempHome('hook_shells_');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchedev_hookshell_'));
  const server = new WorkbenchServer({
    cwd: PROJECT_ROOT, port: 0, homeDir, usageScan: false,
    dbPath: path.join(tmp, 'q.db'), profileStorePath: path.join(tmp, 'p.json'), dispatch: { tickMs: 60000 }
  });
  const { port, sessionToken } = await server.start();
  const H = { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken };
  const api = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch (e) {}
    return { status: r.status, data };
  };
  const tm = server.terminalManager;

  try {
    // ── Part 1: the generated settings file ──
    console.log('\n[Part 1] Generated Claude settings');
    const cfg = tm.getTerminalConfig('claude', tmp);
    const settings = JSON.parse(fs.readFileSync(cfg.args[cfg.args.indexOf('--settings') + 1], 'utf8'));
    const handlers = Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks));
    assert(handlers.length === 6, 'Six hook handlers registered');
    assert(handlers.every((h) => h.command === process.execPath && Array.isArray(h.args)), 'Every hook uses exec form: command is node itself, arguments in args (no shell)');
    assert(handlers.every((h) => h.args[0].endsWith('agent_hook.mjs') && h.args.includes('--token') && h.args.includes(String(port))), 'Hook args carry the relay script, this server\'s port and token');
    const sl = settings.statusLine.command;
    assert(!sl.startsWith('"') && sl.includes('--statusline') && sl.includes('agent_hook.mjs'), 'Status line command does not start with a quoted path');
    assert(!/\\/.test(sl), 'Status line command uses forward slashes only (Git Bash eats backslashes)');

    // A running terminal to receive the events (a plain node script; its id gets the hooks)
    const agent = path.join(tmp, 'agent.js');
    fs.writeFileSync(agent, "process.stdout.write('READY\\n'); setInterval(() => {}, 1000);\n");
    await api('POST', '/api/terminal-profiles', { name: 'Hook Agent', command: process.execPath, args: [agent], integration: 'env' });
    const t = (await api('POST', '/api/terminals', { profileId: 'hook-agent', label: 'Hooky' })).data;
    tm.startTerminal(t.id, { cwd: tmp }, () => {});
    const act = async () => (await api('GET', '/api/activity')).data[t.id];
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await act())?.state !== 'idle') await new Promise((r) => setTimeout(r, 200));

    // ── Part 2: hooks, run the way Claude Code runs exec form ──
    console.log('\n[Part 2] Hooks in exec form reach the server');
    const pre = tm._hookHandler(t.id, ['--event', 'PreToolUse']);
    let r = await run(pre.command, pre.args, { hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    let s = await act();
    assert(r.code === 0 && s.state === 'working' && s.source === 'hook', 'PreToolUse hook (exec form) -> working');
    const stop = tm._hookHandler(t.id, ['--event', 'Stop']);
    r = await run(stop.command, stop.args, { hook_event_name: 'Stop' });
    s = await act();
    assert(r.code === 0 && s.state === 'idle', 'Stop hook (exec form) -> idle');

    // ── Part 3: the status line command in every shell ──
    console.log('\n[Part 3] Status line command in real shells');
    const slCmd = tm._statusLineCommand(t.id);
    let pct = 10;
    for (const sh of shells) {
      pct += 7;
      r = await run(sh.file, sh.args(slCmd), { context_window: { used_percentage: pct } }, sh.opts || {});
      const u = (await api('GET', '/api/usage')).data;
      assert(r.code === 0 && u.context[t.id]?.pct === pct, `${sh.name}: status line relay runs and reports usage (${pct}%)${r.code !== 0 ? ` [exit ${r.code}: ${r.err.trim().split('\n')[0]}]` : ''}`);
    }

    // The old form fails in PowerShell: proves Part 3 would catch BUG-022 coming back.
    if (process.platform === 'win32') {
      const old = `"${process.execPath.replace(/\\/g, '/')}" "${path.join(PROJECT_ROOT, 'server', 'hooks', 'agent_hook.mjs').replace(/\\/g, '/')}" --agent ${t.id} --port ${port} --token ${sessionToken} --statusline`;
      r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', old], {});
      assert(r.code !== 0 && /Unexpected token|UnexpectedToken/i.test(r.err), 'Control: the old quoted form fails in PowerShell ("Unexpected token")');
    }

    // ── Part 4: node under a path with spaces ──
    if (process.platform === 'win32') {
      console.log('\n[Part 4] Node path with spaces');
      const spaced = path.join(tmp, 'App Folder');
      fs.mkdirSync(spaced);
      const spacedNode = path.join(spaced, 'node.exe');
      let linked = false;
      try { fs.linkSync(process.execPath, spacedNode); linked = true; } catch (e) {
        try { fs.copyFileSync(process.execPath, spacedNode); linked = true; } catch (e2) {}
      }
      if (!linked) {
        console.log('  (could not place node under a spaced path: skipped)');
      } else {
        const realExec = process.execPath;
        try {
          process.execPath = spacedNode;
          tm._shellSafeNode = undefined;
          const safe = tm._shellSafeNodePath();
          const cmd = tm._statusLineCommand(t.id);
          if (safe) {
            assert(!/\s/.test(safe) && !cmd.startsWith('"'), `Spaced node path uses its 8.3 short name (${path.basename(path.dirname(safe))}/...)`);
            r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { context_window: { used_percentage: 77 } });
            assert(r.code === 0 && (await api('GET', '/api/usage')).data.context[t.id]?.pct === 77, 'PowerShell runs the status line through the short path');
          } else {
            assert(cmd.startsWith('"'), 'No 8.3 name on this volume: falls back to the quoted form (logged TERMINAL:STATUSLINE_PATH_SPACES)');
          }
          const h = tm._hookHandler(t.id, ['--event', 'PreToolUse']);
          r = await run(h.command, h.args, { hook_event_name: 'PreToolUse', tool_name: 'Read' });
          assert(r.code === 0 && (await act()).state === 'working', 'Hooks (exec form) work with a spaced node path');
        } finally {
          process.execPath = realExec;
          tm._shellSafeNode = undefined;
        }
      }
    }
  } catch (err) {
    console.error('Test error:', err);
    failed++;
  } finally {
    await server.shutdown();
    cleanup();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n===============================================================');
  console.log(`  RESULTS: ${passed} passed, ${failed} failed`);
  console.log('===============================================================');
  process.exit(failed > 0 ? 1 : 0);
}

main();
