// tests/helpers/temp_home.js
import fs from 'fs';
import path from 'path';
import os from 'os';

/**
 * Creates an isolated temporary home directory structure with AppData/Local and AppData/Roaming.
 * Ensures tests running WorkbenchServer or TerminalManager never touch or prune the user's real ~/.gemini or ~/.claude.
 */
export function makeTempHome(prefix = 'test_home_') {
  const homeDir = path.join(os.tmpdir(), `${prefix}${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(path.join(homeDir, 'AppData', 'Local'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'AppData', 'Roaming'), { recursive: true });
  return {
    homeDir,
    cleanup() {
      try {
        fs.rmSync(homeDir, { recursive: true, force: true });
      } catch (e) {}
    }
  };
}
