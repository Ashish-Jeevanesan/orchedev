// scripts/cleanup-test-leftovers.mjs
// Provenance-based cleanup of orphaned test leftovers in ~/.gemini/tmp, ~/.gemini/history, and %TEMP% (BUG-034 / A4, A7, R13).
// Default: dry-run mode (scans and reports). Pass --yes to perform deletion.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs() {
  const args = process.argv.slice(2);
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
  };

  return {
    yes: args.includes('--yes'),
    homeDir: getOpt('--home') || os.homedir(),
    tempDir: getOpt('--temp') || os.tmpdir()
  };
}

function normalizeForComparison(p) {
  try {
    const native = fs.realpathSync.native(p);
    return path.resolve(native).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
}

function isInsideTempDir(targetPath, tempDir) {
  const normTarget = normalizeForComparison(targetPath);
  const normTemp1 = normalizeForComparison(tempDir);
  const normTemp2 = path.resolve(tempDir).toLowerCase();

  const prefix1 = normTemp1.endsWith(path.sep) ? normTemp1 : normTemp1 + path.sep;
  const prefix2 = normTemp2.endsWith(path.sep) ? normTemp2 : normTemp2 + path.sep;

  const targetWithSep = normTarget.endsWith(path.sep) ? normTarget : normTarget + path.sep;

  return targetWithSep.startsWith(prefix1) || targetWithSep.startsWith(prefix2);
}

async function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(250);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => {
      resolve(false);
    });
    socket.connect(port, '127.0.0.1');
  });
}

export async function scanLeftovers({ homeDir = os.homedir(), tempDir = os.tmpdir() } = {}) {
  const candidates = [];

  const checkGeminiFolder = (subDirName) => {
    const parentDir = path.join(homeDir, '.gemini', subDirName);
    if (!fs.existsSync(parentDir)) return;

    const entries = fs.readdirSync(parentDir);
    for (const entry of entries) {
      const fullPath = path.join(parentDir, entry);
      let stat;
      try { stat = fs.statSync(fullPath); } catch { continue; }
      if (!stat.isDirectory()) continue;

      const projectRootFile = path.join(fullPath, '.project_root');
      if (fs.existsSync(projectRootFile)) {
        try {
          const recordedRoot = fs.readFileSync(projectRootFile, 'utf8').trim();
          if (recordedRoot && isInsideTempDir(recordedRoot, tempDir) && !fs.existsSync(recordedRoot)) {
            candidates.push({
              type: `~/.gemini/${subDirName}`,
              path: fullPath,
              reason: `recorded .project_root (${recordedRoot}) was inside temp and no longer exists`
            });
          }
        } catch {}
      }
    }
  };

  checkGeminiFolder('tmp');
  checkGeminiFolder('history');

  // Check %TEMP% for orphaned OrcheDev Claude MCP configs
  if (fs.existsSync(tempDir)) {
    const tempEntries = fs.readdirSync(tempDir);
    for (const file of tempEntries) {
      const m = file.match(/^orchedev_claude_(?:mcp_config|settings)_(?:[a-z0-9-]+_)?(\d+|noport)\.json$/);
      if (m) {
        const fullPath = path.join(tempDir, file);
        const portStr = m[1];
        if (portStr === 'noport') {
          candidates.push({
            type: 'temp_claude_config',
            path: fullPath,
            reason: 'unbound port config'
          });
        } else {
          const port = parseInt(portStr, 10);
          const live = await isPortOpen(port);
          if (!live) {
            candidates.push({
              type: 'temp_claude_config',
              path: fullPath,
              reason: `dead port ${port} is not listening`
            });
          }
        }
      }
    }
  }

  return candidates;
}

export async function runCleanup({ homeDir = os.homedir(), tempDir = os.tmpdir(), yes = false } = {}) {
  const candidates = await scanLeftovers({ homeDir, tempDir });

  console.log(`\nFound ${candidates.length} candidate(s) for cleanup:`);
  for (const c of candidates) {
    console.log(` - [${c.type}] ${c.path} (${c.reason})`);
  }

  if (!yes) {
    console.log('\nDRY-RUN: No files were deleted. Pass --yes to delete.');
    return { deleted: 0, candidates };
  }

  let deleted = 0;
  for (const c of candidates) {
    // Safety check against destructive paths
    if (c.path === homeDir || c.path === tempDir || c.path === ROOT) continue;
    if (fs.existsSync(path.join(c.path, '.git')) || fs.existsSync(path.join(c.path, 'package.json'))) continue;

    try {
      fs.rmSync(c.path, { recursive: true, force: true });
      deleted++;
    } catch (err) {
      console.error(`Failed to delete ${c.path}:`, err.message);
    }
  }

  console.log(`\nDeleted ${deleted} item(s).`);
  return { deleted, candidates };
}

// Run CLI if invoked directly
const isDirectRun = process.argv[1] && (
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) ||
  process.argv[1].endsWith('cleanup-test-leftovers.mjs')
);

if (isDirectRun) {
  const opts = parseArgs();
  runCleanup(opts).catch(err => {
    console.error('Cleanup error:', err);
    process.exit(1);
  });
}
