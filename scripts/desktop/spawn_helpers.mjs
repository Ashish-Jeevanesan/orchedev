// scripts/desktop/spawn_helpers.mjs
// node-pty starts every macOS terminal through its `spawn-helper` binary. If npm drops
// the executable bit, every terminal fails to start (BUG-039), so prepare.mjs marks
// each one executable after staging.

import fs from 'fs';
import path from 'path';

/** chmod 0o755 every regular file named `spawn-helper` under `dir` (symlinks are not
 *  followed). Returns the paths it marked. A failed chmod throws: the build must stop. */
export function markSpawnHelpersExecutable(dir) {
  const marked = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === 'spawn-helper') {
        fs.chmodSync(full, 0o755);
        marked.push(full);
      }
    }
  };
  walk(dir);
  return marked;
}
