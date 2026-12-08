// server/launcher.js
// Main Application Entry Point
// BUG-024: Runs pre-flight stale file cleanup BEFORE loading any other ESM modules,
// preventing outdated node_modules or server scripts from executing.
// BUG-027: Records the data directory in the Windows registry for the uninstaller
// (installed desktop app only; see data_dir_registry.js).
// Keep this file free of exports and conditions: it must always start the app.

import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { cleanStaleFiles } from './stale_cleanup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDir = path.resolve(__dirname, '..');

// Data directory resolution: matches src-tauri data_dir() and server.rs WORKBENCH_CWD
const dataDir = process.env.WORKBENCH_CWD
  || process.env.ORCHEDEV_HOME
  || path.join(os.homedir(), 'OrcheDev');

const stateFile = path.join(dataDir, 'state', 'install_cleanup.json');

try {
  cleanStaleFiles({
    appDir,
    stateFile,
    log: (tag, msg) => console.log(`[${tag}] ${msg}`)
  });
} catch (err) {
  console.error('[UPDATE:CLEANUP_ERROR]', err.message);
}

// Loaded after the cleanup, like everything else but stale_cleanup.js.
try {
  const { recordDataDir } = await import('./data_dir_registry.js');
  recordDataDir({ appDir, dataDir });
} catch (err) {
  console.error('[INSTALL:DATADIR_RECORD_ERROR]', err.message);
}

await import('./launcher_main.js');
