// server/stale_cleanup.js
// BUG-024: Eliminates stale files left behind across desktop application updates.
// Uses only node: built-ins (node:fs, node:path) so it can run before any external
// modules are loaded.

import fs from 'node:fs';
import path from 'node:path';

function removeLink(targetPath) {
  try {
    fs.unlinkSync(targetPath);
  } catch (err) {
    try {
      fs.rmdirSync(targetPath);
    } catch {
      throw err;
    }
  }
}

/**
 * Cleans files from appDir that are not present in the shipped manifest.
 *
 * @param {Object} options
 * @param {string} options.appDir - Directory where application code is installed
 * @param {string} [options.manifestPath] - Path to .manifest.json (defaults to <appDir>/.manifest.json)
 * @param {string} [options.stateFile] - Path to state file tracking last cleaned version
 * @param {Function} [options.log] - Logging function (format: (tag, message))
 * @returns {{ skipped: boolean, reason?: string, version?: string, removedFiles?: string[], prunedDirs?: string[] }}
 */
// A real staged app ships thousands of files; far fewer means the manifest is truncated or wrong.
export const MIN_MANIFEST_FILES = 50;
// Files every real manifest lists. If one is missing, the manifest is not trusted.
const REQUIRED_IN_MANIFEST = ['package.json', 'server/launcher.js', 'server/launcher_main.js', 'server/stale_cleanup.js'];

export function cleanStaleFiles({ appDir, manifestPath, stateFile, log = null,
  caseInsensitive = process.platform === 'win32' || process.platform === 'darwin' } = {}) {
  const logger = typeof log === 'function' ? log : (tag, msg) => console.log(`[${tag}] ${msg}`);

  // Safety rule 1: Refuse empty or non-string appDir
  if (!appDir || typeof appDir !== 'string' || !appDir.trim()) {
    throw new Error('Invalid appDir: directory path must be provided');
  }

  const resolvedAppDir = path.resolve(appDir);
  const parsed = path.parse(resolvedAppDir);

  // Safety rule 2: Refuse filesystem root (/ or C:\)
  if (resolvedAppDir === parsed.root) {
    throw new Error(`Refusing to clean root directory: ${resolvedAppDir}`);
  }

  // Staged install check first: a dev checkout has no manifest and must be left alone quietly
  // (the checks below would otherwise throw on every dev start, since the repo folder isn't "app").
  const resolvedManifestPath = manifestPath ? path.resolve(manifestPath) : path.join(resolvedAppDir, '.manifest.json');
  if (!fs.existsSync(resolvedManifestPath)) {
    return { skipped: true, reason: 'no_manifest' };
  }

  // Safety rule 3: the folder must be the installed app folder: named "app", with OrcheDev's entry files.
  if (path.basename(resolvedAppDir).toLowerCase() !== 'app') {
    throw new Error(`Refusing to clean ${resolvedAppDir}: the folder is not named "app"`);
  }
  for (const required of ['package.json', path.join('server', 'launcher.js')]) {
    if (!fs.existsSync(path.join(resolvedAppDir, required))) {
      throw new Error(`Invalid appDir: missing ${required} in ${resolvedAppDir}`);
    }
  }

  let manifest;
  try {
    const raw = fs.readFileSync(resolvedManifestPath, 'utf8');
    manifest = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to read manifest at ${resolvedManifestPath}: ${err.message}`);
  }

  if (!manifest || typeof manifest !== 'object' || !manifest.version || !Array.isArray(manifest.files)) {
    throw new Error(`Invalid manifest at ${resolvedManifestPath}: must include version string and files array`);
  }

  // Version check against stateFile: skip if this exact version was already cleaned
  let oldVersion = null;
  if (stateFile) {
    try {
      if (fs.existsSync(stateFile)) {
        const stateRaw = fs.readFileSync(stateFile, 'utf8');
        const state = JSON.parse(stateRaw);
        oldVersion = state.version || null;
        if (state.version === manifest.version) {
          return { skipped: true, reason: 'up_to_date', version: manifest.version };
        }
      }
    } catch {
      // If state file is corrupted or unreadable, proceed with cleanup
    }
  }

  // Safety rule 4: a manifest that is truncated, hand-edited or from somewhere else must never
  // drive deletes. Every entry is a plain relative path, and the list must be plausibly complete.
  if (manifest.files.length < MIN_MANIFEST_FILES) {
    throw new Error(`Manifest lists only ${manifest.files.length} files (< ${MIN_MANIFEST_FILES}); refusing to clean`);
  }
  for (const f of manifest.files) {
    if (typeof f !== 'string' || !f || path.isAbsolute(f) || /^[a-zA-Z]:/.test(f) || /^[\\/]/.test(f)
        || f.split(/[\\/]/).includes('..')) {
      throw new Error(`Manifest entry ${JSON.stringify(f)} is not a plain relative path; refusing to clean`);
    }
  }

  // Windows and macOS file systems are case-insensitive: a file renamed only by case between
  // versions keeps its old name on disk, and must not be deleted as "unlisted".
  const fold = caseInsensitive ? (p) => p.toLowerCase() : (p) => p;
  const key = (p) => fold(p.replace(/\\/g, '/'));
  const allowed = new Set(manifest.files.map(key));
  for (const required of REQUIRED_IN_MANIFEST) {
    if (!allowed.has(key(required))) {
      throw new Error(`Manifest does not list ${required}; refusing to clean`);
    }
  }
  // Ensure the manifest itself is never deleted
  allowed.add(key('.manifest.json'));

  const removedFiles = [];
  const prunedDirs = [];

  function walk(currentRel) {
    const fullPath = currentRel ? path.join(resolvedAppDir, currentRel) : resolvedAppDir;
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      return;
    }

    const relPosix = currentRel.replace(/\\/g, '/');

    // Symlinks and directory junctions (Node's lstat reports both as symbolic links):
    // NEVER recurse. Remove only the link itself, and only if it isn't listed.
    if (stat.isSymbolicLink()) {
      if (!allowed.has(key(relPosix))) {
        try {
          removeLink(fullPath);
          removedFiles.push(relPosix);
          logger('UPDATE:STALE_REMOVED', relPosix);
        } catch (err) {
          logger('UPDATE:STALE_REMOVE_FAILED', `${relPosix}: ${err.message}`);
        }
      }
      return;
    }

    if (stat.isDirectory()) {
      let entries = [];
      try {
        entries = fs.readdirSync(fullPath);
      } catch {
        return;
      }

      for (const entry of entries) {
        walk(currentRel ? path.join(currentRel, entry) : entry);
      }

      // Prune directory if now empty and not the root appDir
      if (currentRel !== '') {
        try {
          if (fs.readdirSync(fullPath).length === 0) {
            fs.rmdirSync(fullPath);
            prunedDirs.push(relPosix);
          }
        } catch {}
      }
      return;
    }

    // Regular file
    if (!allowed.has(key(relPosix))) {
      try {
        fs.unlinkSync(fullPath);
        removedFiles.push(relPosix);
        logger('UPDATE:STALE_REMOVED', relPosix);
      } catch (err) {
        logger('UPDATE:STALE_REMOVE_FAILED', `${relPosix}: ${err.message}`);
      }
    }
  }

  walk('');

  logger('UPDATE:INSTALLED', `${oldVersion || 'none'} -> ${manifest.version} (${removedFiles.length} stale file(s) removed)`);

  // Write stateFile
  if (stateFile) {
    try {
      const stateDir = path.dirname(stateFile);
      if (!fs.existsSync(stateDir)) {
        fs.mkdirSync(stateDir, { recursive: true });
      }
      fs.writeFileSync(stateFile, JSON.stringify({
        version: manifest.version,
        cleanedAt: new Date().toISOString(),
        staleCount: removedFiles.length
      }, null, 2), 'utf8');
    } catch (err) {
      logger('UPDATE:STATE_WRITE_FAILED', err.message);
    }
  }

  return {
    skipped: false,
    version: manifest.version,
    oldVersion,
    removedFiles,
    prunedDirs
  };
}
