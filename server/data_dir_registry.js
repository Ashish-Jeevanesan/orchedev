// server/data_dir_registry.js
// BUG-027: records the data folder in HKCU\Software\OrcheDev\DataDir so the NSIS
// uninstaller (src-tauri/installer/hooks.nsh) can find a custom ORCHEDEV_HOME.
// Only the installed Windows desktop app writes it: a dev checkout's WORKBENCH_CWD is the
// repo root, and an uninstall must never be pointed at a source tree.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function shouldRecordDataDir({
  appDir,
  isDesktop = process.env.ORCHEDEV_DESKTOP === '1',
  manifestExists = !!appDir && fs.existsSync(path.join(appDir, '.manifest.json')),
  platform = process.platform
} = {}) {
  return platform === 'win32' && isDesktop && manifestExists;
}

/** `reg add` arguments as an array: no shell, so quotes or spaces in the path can't break it. */
export function buildDataDirRegArgs(targetDir) {
  return ['add', 'HKCU\\Software\\OrcheDev', '/v', 'DataDir', '/t', 'REG_SZ', '/d', targetDir, '/f'];
}

/** Fire-and-forget; never blocks or fails start-up. Returns true when a write was started. */
export function recordDataDir({ appDir, dataDir, spawnFn = spawn, ...gate } = {}) {
  if (!dataDir || !shouldRecordDataDir({ appDir, ...gate })) return false;
  try {
    const child = spawnFn('reg', buildDataDirRegArgs(path.resolve(dataDir)), { windowsHide: true, stdio: 'ignore' });
    child.on?.('error', () => {}); // a missing reg.exe must not crash the server
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}
