// server/integrations_cleanup.js
// BUG-027: removes what OrcheDev leaves outside its data folder: the Gemini extension
// (~/.gemini/extensions/orchedev-workbench) and its temp files. Used by
// POST /api/integrations/remove (Settings -> "Remove OrcheDev integrations", mainly for macOS,
// where there is no uninstaller). The Windows uninstaller does the same in
// src-tauri/installer/hooks.nsh.
//
// Never removes a file a running OrcheDev server still uses: temp files carry the server's
// port (BUG-020), and a file whose port still accepts connections is skipped.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const EXTENSION_NAME = 'orchedev-workbench';

function isRootPath(p) {
  const resolved = path.resolve(p);
  return resolved === path.parse(resolved).root;
}

/** Resolves true when something accepts a TCP connection on 127.0.0.1:port. */
export function isPortLive(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * OrcheDev temp file kinds, matched exactly (no broad orchedev_* glob). `port` returns the
 * owning server's port when the name or content carries one.
 */
const TEMP_KINDS = [
  { re: /^orchedev_claude_mcp_config_(?:[a-z0-9-]+_)?(\d+|noport)\.json$/ },
  { re: /^orchedev_claude_settings_(?:[a-z0-9-]+_)?(\d+|noport)\.json$/ },
  { re: /^orchedev_gemini_guard_policy\.toml$/, shared: true },
  { re: /^orchedev_session\.json$/, portFromContent: true }
];

function ownerPort(dir, name, kind, match) {
  if (kind.portFromContent) {
    try { return Number(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).port) || null; } catch { return null; }
  }
  const p = match[1];
  return p && /^\d+$/.test(p) ? Number(p) : null;
}

/**
 * @param {object} o
 * @param {string} [o.homeDir]  user home (the extension lives under it)
 * @param {string} [o.tempDir]  OS temp folder
 * @param {number[]} [o.ownPorts] ports of the calling server: its files are always kept
 * @param {boolean} [o.keepShared] keep files every server shares (the Gemini policy) -- set
 *   while any Gemini terminal of this server runs
 * @param {(port:number)=>Promise<boolean>} [o.portLive] probe for other live servers
 * @returns {Promise<{ok:true, removed:string[], kept:string[]}>}
 */
export async function removeIntegrations({
  homeDir = os.homedir(),
  tempDir = os.tmpdir(),
  ownPorts = [],
  keepShared = false,
  portLive = isPortLive
} = {}) {
  for (const [label, dir] of [['homeDir', homeDir], ['tempDir', tempDir]]) {
    if (!dir || typeof dir !== 'string' || !dir.trim()) throw new Error(`Invalid ${label}: directory path must be provided`);
    if (isRootPath(dir)) throw new Error(`Refusing to operate on root directory: ${dir}`);
  }

  const removed = [];
  const kept = [];
  const unlink = (p) => { try { fs.unlinkSync(p); removed.push(p); } catch {} };

  // 1. Gemini extension: our manifest and its .tmp_ leftovers, then the folder only if empty.
  const extDir = path.join(homeDir, '.gemini', 'extensions', EXTENSION_NAME);
  if (fs.existsSync(extDir)) {
    for (const entry of fs.readdirSync(extDir)) {
      if (entry === 'gemini-extension.json' || entry.startsWith('gemini-extension.json.tmp_')) {
        unlink(path.join(extDir, entry));
      }
    }
    try { fs.rmdirSync(extDir); removed.push(extDir); } catch {} // non-recursive: fails if not empty
  }

  // 2. Temp files, by exact pattern, skipping any a live server still owns.
  let names = [];
  try { names = fs.readdirSync(tempDir); } catch {}
  const own = new Set(ownPorts.filter(Boolean).map(Number));
  for (const name of names) {
    for (const kind of TEMP_KINDS) {
      const m = name.match(kind.re);
      if (!m) continue;
      const full = path.join(tempDir, name);
      if (kind.shared) {
        if (keepShared) kept.push(full); else unlink(full);
        break;
      }
      const port = ownerPort(tempDir, name, kind, m);
      if (port && (own.has(port) || await portLive(port))) kept.push(full);
      else unlink(full);
      break;
    }
  }

  return { ok: true, removed, kept };
}
