// D:\Ashish_P\AI-Tools\custom-OCT\server\launcher.js
// Main Application Launcher: Starts Workbench Server and opens native App Window

import { WorkbenchServer } from './server.js';
import { spawn, execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CWD = process.env.WORKBENCH_CWD || path.resolve(__dirname, '..');
const SESSION_FILE = path.join(os.tmpdir(), 'orchedev_session.json');
const USER_DATA_DIR = path.join(os.tmpdir(), 'workbench_edge_profile');

function findBrowserBinary() {
  if (process.platform === 'darwin') {
    const macPaths = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ];
    for (const p of macPaths) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe')
  ];

  for (const p of edgePaths) {
    if (fs.existsSync(p)) return p;
  }

  const chromePaths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
  ];

  for (const p of chromePaths) {
    if (fs.existsSync(p)) return p;
  }

  return null;
}

const DB_PATH = process.env.WORKBENCH_DB_PATH || path.join(CWD, 'data', 'orchedev.db');
// Set by the desktop shell (src-tauri): it owns the window and reads the ready line from stdout.
const DESKTOP = process.env.ORCHEDEV_DESKTOP === '1';

async function main() {
  console.log('===============================================================');
  console.log('  Starting Claude + Gemini Agent Workbench (Desktop App Mode)');
  console.log('===============================================================\n');

  const server = new WorkbenchServer({
    cwd: CWD,
    port: process.env.PORT ? Number(process.env.PORT) : 0,
    // Durable local work queue: created on first start, resumed on later starts
    dbPath: DB_PATH,
    blankStart: true
  });

  const { port, sessionToken } = await server.start();

  if (DESKTOP) {
    await runDesktopMode(server, port, sessionToken);
    return;
  }

  // Save session details securely
  const sessionInfo = {
    port,
    sessionToken,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    persistence: 'SESSION_ONLY'
  };

  fs.writeFileSync(SESSION_FILE, JSON.stringify(sessionInfo, null, 2), {
    encoding: 'utf-8',
    mode: 0o600
  });

  console.log(`[Launcher] Workbench running on loopback: http://127.0.0.1:${port}`);
  console.log(`[Launcher] Authentication: Per-launch session token generated`);
  console.log(`[Launcher] Work queue (durable): ${DB_PATH}`);

  // Target URL passes token in hash fragment (never transmitted in HTTP headers or access logs)
  const appUrl = `http://127.0.0.1:${port}/#token=${sessionToken}`;

  const browserBin = findBrowserBinary();

  if (browserBin && !process.env.HEADLESS) {
    console.log(`[Launcher] Opening standalone window via: ${browserBin}`);
    const appWindow = spawn(browserBin, [
      `--app=${appUrl}`,
      `--user-data-dir=${USER_DATA_DIR}`,
      '--no-first-run',
      '--no-default-browser-check'
    ], {
      detached: true,
      stdio: 'ignore'
    });
    appWindow.unref();
  } else if (!process.env.HEADLESS) {
    console.log('[Launcher] Opening in default browser...');
    if (process.platform === 'darwin') {
      execSync(`open "${appUrl}"`, { stdio: 'ignore' });
    } else {
      execSync(`start ${appUrl}`, { stdio: 'ignore' });
    }
  } else {
    console.log('[Launcher] Running in HEADLESS mode (window spawn skipped)');
  }

  let cleaningUp = false;
  async function cleanup() {
    if (cleaningUp) return;
    cleaningUp = true;
    console.log('\n[Launcher] Shutting down...');
    if (fs.existsSync(SESSION_FILE)) {
      try { fs.unlinkSync(SESSION_FILE); } catch (e) {}
    }
    await server.shutdown();
    process.exit(0);
  }

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('exit', () => {
    if (fs.existsSync(SESSION_FILE)) {
      try { fs.unlinkSync(SESSION_FILE); } catch (e) {}
    }
  });
}

/**
 * Desktop app mode: hand the port and token to the shell over stdout, exit once the
 * server has shut down (Shutdown button or the shell's /api/shutdown), and shut down
 * by ourselves if the shell goes away (its end of our stdin closes).
 */
async function runDesktopMode(server, port, sessionToken) {
  console.log(`[Launcher] Desktop mode. Workbench on 127.0.0.1:${port}, work queue: ${DB_PATH}`);

  let exiting = false;
  const originalShutdown = server.shutdown.bind(server);
  server.shutdown = async (...args) => {
    if (exiting) return;
    exiting = true;
    try {
      await originalShutdown(...args);
    } catch (err) {
      console.error('[Launcher] Shutdown error:', err.message);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => server.shutdown());
  process.on('SIGTERM', () => server.shutdown());
  process.stdin.on('end', () => server.shutdown());
  process.stdin.on('error', () => server.shutdown());
  // The shell also sends us lines (the web UI has no Tauri IPC, so this is how desktop
  // events reach it): ORCHEDEV_UPDATE_AVAILABLE {"version",...}
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      if (line.startsWith('ORCHEDEV_UPDATE_AVAILABLE ')) {
        try { server.setAvailableUpdate(JSON.parse(line.slice('ORCHEDEV_UPDATE_AVAILABLE '.length))); } catch (e) {}
      }
    }
    if (pending.length > 65536) pending = ''; // never buffer without bound
  });
  process.stdin.resume();

  // Must stay the last line written before the shell navigates; it is not logged by the shell.
  process.stdout.write(`ORCHEDEV_READY ${JSON.stringify({ port, token: sessionToken })}\n`);
}

main().catch((err) => {
  console.error('[Launcher FATAL]', err);
  process.exit(1);
});
