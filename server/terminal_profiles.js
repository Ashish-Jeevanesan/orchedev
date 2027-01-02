// D:\Ashish_P\AI-Tools\custom-OCT\server\terminal_profiles.js
// Plug-and-play terminal profiles: built-in presets, persisted custom profiles,
// and executable resolution (PATH lookup + npm .cmd shim unwrapping on Windows).

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { logger } from './logger.js';

/**
 * How a terminal is wired into the workbench coordination layer.
 *  - claude : Claude Code style, gets a per-instance --mcp-config file
 *  - gemini : Gemini CLI style, gets a workspace .gemini/settings.json MCP entry
 *  - codex  : OpenAI Codex CLI style, gets MCP server via `-c mcp_servers.*` overrides
 *  - opencode : OpenCode V2 config with an OrcheDev-owned local MCP server
 *  - env    : generic tool, receives WORKBENCH_* environment variables to self-configure
 *  - none   : plain terminal (shells), no coordination access at all
 */
export const INTEGRATIONS = Object.freeze(['claude', 'gemini', 'codex', 'opencode', 'env', 'none']);
export const AGENT_INTEGRATIONS = Object.freeze(['claude', 'gemini', 'codex', 'opencode', 'env']);

/** Primary sessions that always exist (backward compatible IDs). */
export const PRIMARY_TERMINALS = Object.freeze({
  // Claude plans and delegates, and can also take tasks you assign it from the composer
  claude: { profileId: 'claude', label: 'Claude Code CLI', role: 'both' },
  gemini: { profileId: 'gemini', label: 'Gemini CLI', role: 'worker' }
});

export const BUILTIN_PROFILES = Object.freeze([
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    commandEnv: 'WORKBENCH_CLAUDE_BIN',
    args: [],
    integration: 'claude',
    icon: 'bot',
    description: 'Interactive Claude Code session with workbench MCP tools'
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    commandEnv: 'WORKBENCH_GEMINI_BIN',
    args: [],
    integration: 'gemini',
    icon: 'sparkles',
    description: 'Interactive Gemini CLI session with workbench MCP tools'
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    command: 'codex',
    commandEnv: 'WORKBENCH_CODEX_BIN',
    args: [],
    integration: 'codex',
    icon: 'code',
    description: 'Interactive Codex CLI session with workbench MCP tools'
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    command: 'opencode',
    commandEnv: 'WORKBENCH_OPENCODE_BIN',
    args: [],
    integration: 'opencode',
    icon: 'code',
    description: 'Interactive OpenCode CLI session with workbench MCP tools'
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity CLI',
    command: 'agy',
    commandEnv: 'WORKBENCH_ANTIGRAVITY_BIN',
    args: [],
    integration: 'env',
    icon: 'sparkles',
    description: 'Interactive Google Antigravity CLI session with generic workbench environment variables'
  },
  {
    id: 'powershell',
    name: 'PowerShell',
    command: process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
    args: ['-NoLogo'],
    integration: 'none',
    icon: 'terminal',
    description: 'Plain PowerShell shell (no workbench access)'
  },
  {
    id: 'cmd',
    name: 'Command Prompt',
    command: process.platform === 'win32' ? 'cmd.exe' : 'bash',
    args: [],
    integration: 'none',
    icon: 'terminal',
    description: 'Plain command shell (no workbench access)'
  }
]);

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MAX_CUSTOM_PROFILES = 32;
const MAX_ARGS = 32;
const MAX_ARG_LEN = 1024;
const RESOLVE_CACHE_TTL_MS = 30000;

export class ProfileValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProfileValidationError';
    this.code = 'ERR_INVALID_PROFILE';
  }
}

function hasControlChars(str) {
  return /[\u0000-\u001f\u007f]/.test(str);
}

export function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'terminal';
}

// ────────────────────────────────────────────────────────────────────────────
// Executable resolution
// ────────────────────────────────────────────────────────────────────────────

const resolveCache = new Map(); // command -> { at, result }

function lookupOnPath(command) {
  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(finder, [command], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const found = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (found.length) return found;
  } catch (e) {}
  return lookupInWellKnownDirs(command);
}

/**
 * Apps launched from Finder/Explorer often get a minimal PATH that misses the usual
 * global-npm and Homebrew bin folders. Probe those explicitly as a fallback.
 */
function lookupInWellKnownDirs(command) {
  const home = os.homedir();
  const dirs = process.platform === 'win32'
    ? [
        path.join(process.env.APPDATA || '', 'npm'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', command),
        path.join(home, '.local', 'bin')
      ]
    : ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin'), path.join(home, '.local', 'bin')];
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1'] : [''];
  const out = [];
  for (const d of dirs) {
    if (!d || !path.isAbsolute(d)) continue;
    for (const ext of exts) {
      const candidate = path.join(d, command + ext);
      try {
        if (fs.statSync(candidate).isFile()) out.push(candidate);
      } catch (e) {}
    }
  }
  return out;
}

/**
 * npm generates `<bin>.cmd` shims such as:
 *   "%_prog%"  "%dp0%\node_modules\@google\gemini-cli\bundle\gemini.js" %*
 * Spawning the JS entry with node directly avoids cmd.exe argument re-parsing.
 */
export function parseNpmCmdShim(shimPath) {
  try {
    const content = fs.readFileSync(shimPath, 'utf8');
    const match = content.match(/"%(?:~)?dp0%\\?([^"]+\.(?:js|mjs|cjs))"/i);
    if (!match) return null;
    const target = path.join(path.dirname(shimPath), match[1]);
    return fs.existsSync(target) ? target : null;
  } catch (e) {
    return null;
  }
}

/**
 * For npm packages that wrap a native vendor binary (such as @openai/codex wrapping codex.exe),
 * resolve the native binary directly to avoid keeping a Node wrapper process alive (BUG-021 Phase 2).
 */
export function resolveNativeVendorBinary(jsEntry) {
  if (!jsEntry || typeof jsEntry !== 'string') return null;
  const isCodex = /[@/\\]openai[/\\]codex|codex\.js$/i.test(jsEntry);
  if (isCodex) {
    const packageRoot = path.resolve(path.dirname(jsEntry), '..');
    const isWin = process.platform === 'win32';
    const exeName = isWin ? 'codex.exe' : 'codex';
    const triple = process.arch === 'x64'
      ? (isWin ? 'x86_64-pc-windows-msvc' : process.platform === 'darwin' ? 'x86_64-apple-darwin' : 'x86_64-unknown-linux-musl')
      : (isWin ? 'aarch64-pc-windows-msvc' : process.platform === 'darwin' ? 'aarch64-apple-darwin' : 'aarch64-unknown-linux-musl');
    const platformPkg = isWin
      ? (process.arch === 'x64' ? 'codex-win32-x64' : 'codex-win32-arm64')
      : (process.platform === 'darwin'
        ? (process.arch === 'x64' ? 'codex-darwin-x64' : 'codex-darwin-arm64')
        : (process.arch === 'x64' ? 'codex-linux-x64' : 'codex-linux-arm64'));

    const candidates = [
      path.join(packageRoot, 'node_modules', '@openai', platformPkg, 'vendor', triple, 'bin', exeName),
      path.join(packageRoot, 'vendor', triple, 'bin', exeName),
      path.join(packageRoot, '..', platformPkg, 'vendor', triple, 'bin', exeName)
    ];

    // Only plain npm installs: the launcher detects pnpm / bun / vite-plus from the install
    // layout and sets a different CODEX_MANAGED_BY_* variable; for those keep the launcher.
    const nodeModulesDir = path.resolve(packageRoot, '..', '..');
    if (path.basename(nodeModulesDir) !== 'node_modules' || fs.existsSync(path.join(nodeModulesDir, '.modules.yaml'))) {
      return null;
    }
    let realRoot = packageRoot;
    try { realRoot = fs.realpathSync(packageRoot); } catch (_) {}
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          // The same variables Codex's own launcher (bin/codex.js) sets for the binary.
          return { bin: path.normalize(c), env: { CODEX_MANAGED_PACKAGE_ROOT: realRoot, CODEX_MANAGED_BY_NPM: '1' } };
        }
      } catch (_) {}
    }
  }
  return null;
}

function toLaunchSpec(candidate) {
  const ext = path.extname(candidate).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const native = resolveNativeVendorBinary(candidate);
    if (native) {
      return { file: native.bin, prefixArgs: [], resolvedPath: native.bin, env: native.env };
    }
    // Script entry points (e.g. GEMINI_BUNDLE_PATH) always run under this node binary
    return { file: process.execPath, prefixArgs: [candidate], resolvedPath: candidate };
  }
  if (process.platform !== 'win32') {
    return { file: candidate, prefixArgs: [], resolvedPath: candidate };
  }
  if (ext === '.exe' || ext === '.com') {
    return { file: candidate, prefixArgs: [], resolvedPath: candidate };
  }
  if (ext === '.cmd' || ext === '.bat') {
    const jsEntry = parseNpmCmdShim(candidate);
    if (jsEntry) {
      const native = resolveNativeVendorBinary(jsEntry);
      if (native) {
        return { file: native.bin, prefixArgs: [], resolvedPath: native.bin, env: native.env };
      }
      return { file: process.execPath, prefixArgs: [jsEntry], resolvedPath: jsEntry };
    }
    return { file: 'cmd.exe', prefixArgs: ['/d', '/c', candidate], resolvedPath: candidate };
  }
  if (ext === '.ps1') {
    return {
      file: 'powershell.exe',
      prefixArgs: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', candidate],
      resolvedPath: candidate
    };
  }
  return null;
}

/**
 * Resolve a command name or path to a spawnable { file, prefixArgs, resolvedPath }.
 * Returns null when the command cannot be found.
 */
export function resolveCommand(command, { useCache = true } = {}) {
  if (!command || typeof command !== 'string') return null;
  const key = command.trim();
  const now = Date.now();

  if (useCache && resolveCache.has(key)) {
    const cached = resolveCache.get(key);
    if (now - cached.at < RESOLVE_CACHE_TTL_MS) return cached.result;
  }

  let result = null;
  const looksLikePath = path.isAbsolute(key) || key.includes('/') || key.includes('\\');

  if (looksLikePath) {
    const abs = path.resolve(key);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      result = toLaunchSpec(abs) || { file: abs, prefixArgs: [], resolvedPath: abs };
    }
  } else {
    const candidates = lookupOnPath(key);
    // Prefer native executables, then npm shims, then scripts
    const order = ['.exe', '.com', '.cmd', '.bat', '.ps1', ''];
    candidates.sort((a, b) => {
      const ia = order.indexOf(path.extname(a).toLowerCase());
      const ib = order.indexOf(path.extname(b).toLowerCase());
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    for (const c of candidates) {
      const spec = toLaunchSpec(c);
      if (spec) {
        result = spec;
        break;
      }
    }
  }

  resolveCache.set(key, { at: now, result });
  return result;
}

export function clearResolveCache() {
  resolveCache.clear();
}

// ────────────────────────────────────────────────────────────────────────────
// Profile store
// ────────────────────────────────────────────────────────────────────────────

export function validateProfileInput(input, existingIds = new Set()) {
  if (!input || typeof input !== 'object') {
    throw new ProfileValidationError('Profile payload must be an object');
  }

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 40 || hasControlChars(name)) {
    throw new ProfileValidationError('Profile name is required (1-40 printable characters)');
  }

  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (!command || command.length > 512 || hasControlChars(command)) {
    throw new ProfileValidationError('Command is required (max 512 printable characters)');
  }

  let args = input.args ?? [];
  if (typeof args === 'string') {
    args = splitArgs(args);
  }
  if (!Array.isArray(args) || args.length > MAX_ARGS) {
    throw new ProfileValidationError(`Arguments must be an array of at most ${MAX_ARGS} strings`);
  }
  for (const a of args) {
    if (typeof a !== 'string' || a.length > MAX_ARG_LEN || hasControlChars(a)) {
      throw new ProfileValidationError('Each argument must be a printable string (max 1024 characters)');
    }
  }

  const integration = input.integration || 'none';
  if (!INTEGRATIONS.includes(integration)) {
    throw new ProfileValidationError(`Integration must be one of: ${INTEGRATIONS.join(', ')}`);
  }

  let id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().toLowerCase() : slugify(name);
  if (!PROFILE_ID_RE.test(id)) {
    throw new ProfileValidationError('Profile id must be lowercase letters, digits or dashes (max 24)');
  }
  if (existingIds.has(id)) {
    if (input.id) {
      throw new ProfileValidationError(`A profile with id '${id}' already exists`);
    }
    // Auto-generated id collision: suffix with a counter
    let n = 2;
    while (existingIds.has(`${id}-${n}`)) n++;
    id = `${id}-${n}`;
  }

  return {
    id,
    name,
    command,
    args,
    integration,
    icon: integration === 'none' ? 'terminal' : 'bot',
    description: typeof input.description === 'string' ? input.description.trim().slice(0, 120) : '',
    custom: true,
    createdAt: Date.now()
  };
}

/** Minimal shell-like splitting: whitespace separated, double/single quotes group. */
export function splitArgs(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str))) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

export class TerminalProfileStore {
  constructor({ storePath }) {
    this.storePath = storePath;
    this.customProfiles = new Map();
    this._load();
  }

  _load() {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      const list = Array.isArray(raw?.profiles) ? raw.profiles : [];
      const builtinIds = new Set(BUILTIN_PROFILES.map(p => p.id));
      for (const p of list) {
        try {
          const ids = new Set([...builtinIds, ...this.customProfiles.keys()]);
          const valid = validateProfileInput({ ...p }, ids);
          valid.createdAt = p.createdAt || valid.createdAt;
          this.customProfiles.set(valid.id, valid);
        } catch (e) {
          logger.warn('PROFILES:INVALID_ENTRY_SKIPPED', `Skipped invalid stored terminal profile: ${e.message}`);
        }
      }
    } catch (e) {
      logger.error('PROFILES:LOAD_ERROR', `Failed to load terminal profiles from ${this.storePath}: ${e.message}`);
      try {
        fs.copyFileSync(this.storePath, `${this.storePath}.corrupt_${Date.now()}`);
      } catch (copyErr) {}
    }
  }

  _save() {
    if (!this.storePath) return;
    const payload = JSON.stringify({ version: 1, profiles: [...this.customProfiles.values()] }, null, 2);
    const tmp = `${this.storePath}.tmp_${process.pid}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.storePath);
  }

  getBuiltin(id) {
    return BUILTIN_PROFILES.find(p => p.id === id) || null;
  }

  get(id) {
    return this.getBuiltin(id) || this.customProfiles.get(id) || null;
  }

  list({ withAvailability = true } = {}) {
    const all = [
      ...BUILTIN_PROFILES.map(p => ({ ...p, builtin: true, custom: false })),
      ...[...this.customProfiles.values()].map(p => ({ ...p, builtin: false, custom: true }))
    ];
    if (!withAvailability) return all;
    return all.map(p => {
      const spec = resolveCommand(effectiveCommand(p));
      return { ...p, available: !!spec, resolvedPath: spec ? spec.resolvedPath : null };
    });
  }

  add(input) {
    if (this.customProfiles.size >= MAX_CUSTOM_PROFILES) {
      throw new ProfileValidationError(`At most ${MAX_CUSTOM_PROFILES} custom profiles are supported`);
    }
    const ids = new Set([...BUILTIN_PROFILES.map(p => p.id), ...this.customProfiles.keys()]);
    const profile = validateProfileInput(input, ids);
    this.customProfiles.set(profile.id, profile);
    this._save();
    logger.info('PROFILES:ADDED', `Custom terminal profile '${profile.id}' saved (${profile.command})`, {
      id: profile.id,
      integration: profile.integration
    });
    return profile;
  }

  remove(id) {
    if (this.getBuiltin(id)) {
      throw new ProfileValidationError('Built-in profiles cannot be removed');
    }
    if (!this.customProfiles.has(id)) return false;
    this.customProfiles.delete(id);
    this._save();
    logger.info('PROFILES:REMOVED', `Custom terminal profile '${id}' removed`, { id });
    return true;
  }
}

const LEGACY_COMMAND_ENV = {
  WORKBENCH_CLAUDE_BIN: 'CLAUDE_BIN',
  WORKBENCH_GEMINI_BIN: 'GEMINI_BUNDLE_PATH'
};

export function effectiveCommand(profile) {
  if (profile.commandEnv && process.env[profile.commandEnv]) {
    return process.env[profile.commandEnv];
  }
  // Legacy override variables still honoured for the built-in agent CLIs
  const legacy = LEGACY_COMMAND_ENV[profile.commandEnv];
  if (legacy && process.env[legacy]) {
    return process.env[legacy];
  }
  return profile.command;
}
