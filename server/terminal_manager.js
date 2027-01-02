// D:\Ashish_P\AI-Tools\custom-OCT\server\terminal_manager.js
// ConPTY Interactive Terminal Manager with Persistent Listeners & Scrollback Replay
// Plug-and-play: any number of terminal instances spawned from built-in or custom profiles.

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import net from 'net';
import { execSync } from 'child_process';
import pty from '@homebridge/node-pty-prebuilt-multiarch';
import { ProcessManager } from '../core/process_manager.js';
import { logger } from './logger.js';
import { buildGeminiGuardPolicy, GEMINI_APPROVAL_MODES } from './gemini_guard_policy.js';
import { queryProcessTable, sumProcessTree } from './resource_guard.js';
import { PROMPT_GUARD } from './work_dispatcher.js';
import { TERMINAL_STATES } from './intercom_service.js';
import { findGeminiProjectDir } from './gemini_active_session.js';

// Gemini CLI's RELAUNCH_EXIT_CODE (bundle chunk, 0.72): "start me again" for its relaunch parent.
const GEMINI_RELAUNCH_EXIT_CODE = 199;
// BUG-021 / BUG-037: warn when resuming a Gemini chat file over 20 MB.
const GEMINI_LARGE_RESUME_BYTES = 20 * 1024 * 1024;
// BUG-026: how long, and how much, startup output is scanned for Gemini "Policy file error" lines.
const GEMINI_POLICY_SCAN_MS = 60 * 1000;
const GEMINI_POLICY_SCAN_BYTES = 256 * 1024;
const GEMINI_POLICY_SETTLE_MS = 1000;
const GEMINI_POLICY_FILE_NAME = 'orchedev_gemini_guard_policy.toml';
import {
  TerminalProfileStore,
  PRIMARY_TERMINALS,
  AGENT_INTEGRATIONS,
  resolveCommand,
  effectiveCommand,
  parseNpmCmdShim,
  slugify
} from './terminal_profiles.js';
import { fileURLToPath as __toPath } from 'url';
const __serverDir = path.dirname(__toPath(import.meta.url));

const MAX_SCROLLBACK_BYTES = 1024 * 1024; // 1 MB bounded scrollback replay buffer
const MCP_TOOL_TIMEOUT_MS = 15 * 60 * 1000; // long-running workbench tools (delegate with wait, ask_parent)

/** Strip ANSI/VT control sequences so screen text can be inspected. */
export function stripAnsi(str) {
  return String(str || '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<=>!]*[ -\/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/**
 * BUG-026: find Gemini's "Policy file error in orchedev_gemini_guard_policy.toml" blocks in raw
 * terminal output. ANSI codes are stripped and whitespace collapsed first, because Gemini's
 * TUI re-wraps lines. Returns the rejected patterns once each, in the order they appear.
 */
export function scanGeminiPolicyOutput(raw) {
  const text = stripAnsi(raw);
  const rejected = text.replace(/\s+/g, ' ').includes(`Policy file error in ${GEMINI_POLICY_FILE_NAME}`);
  if (!rejected) return { rejected: false, patterns: [] };
  const patterns = [...text.matchAll(/Pattern:[ \t]*([^\r\n]+?)(?=[ \t]*(?:[\r\n]|Suggestion:|$))/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  return { rejected: true, patterns: [...new Set(patterns)] };
}

export const MAX_TERMINAL_INSTANCES = 16;
const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

// Names are how you and the agents address a terminal ("send the design to Orion").
// Each terminal keeps a fixed id internally (queue, database, sessions); the name can change.
export const NAME_POOL = Object.freeze([
  'Atlas', 'Orion', 'Vega', 'Lyra', 'Nova', 'Sirius', 'Altair', 'Rigel', 'Deneb', 'Polaris',
  'Castor', 'Pollux', 'Aquila', 'Draco', 'Cygnus', 'Hydra', 'Electra', 'Mira', 'Juno', 'Talos'
]);
const NAME_RE = /^[A-Za-z][A-Za-z0-9 _.-]{0,31}$/;
const PRIMARY_DEFAULT_NAMES = Object.freeze({ claude: 'Claude', gemini: 'Gemini' });

export function normalizeName(name) {
  return String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * BUG-038: Extract port and token from a Gemini extension entry args array.
 */
export function parseEntryPortAndToken(entry) {
  if (!entry || !Array.isArray(entry.args)) return null;
  const portIdx = entry.args.indexOf('--port');
  const tokenIdx = entry.args.indexOf('--token');
  if (portIdx === -1 || portIdx + 1 >= entry.args.length) return null;
  const port = parseInt(entry.args[portIdx + 1], 10);
  if (isNaN(port) || port <= 0 || port > 65535) return null;
  const token = tokenIdx !== -1 && tokenIdx + 1 < entry.args.length ? entry.args[tokenIdx + 1] : null;
  return { port, token };
}

/**
 * BUG-038 (Amendment B3): Probe whether an OrcheDev server is actively listening on loopback port.
 * Checks HTTP GET http://127.0.0.1:<port>/api/health within timeoutMs (default 1000ms).
 */
export async function probeServerLiveness(port, timeoutMs = 1000) {
  if (!port || typeof port !== 'number' || port <= 0 || port > 65535) return false;
  const start = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    const duration = Date.now() - start;
    if (!res.ok) {
      logger.info('TERMINAL:PROBE_PORT_DEAD', `Probe to port ${port} returned HTTP ${res.status} in ${duration}ms`, { port, status: res.status, duration });
      return false;
    }
    const body = await res.json();
    const isLive = body && body.status === 'ok';
    logger.info('TERMINAL:PROBE_RESULT', `Probe to port ${port} ${isLive ? 'succeeded (live OrcheDev)' : 'returned non-ok payload'} in ${duration}ms`, { port, isLive, duration });
    return isLive;
  } catch (err) {
    const duration = Date.now() - start;
    logger.info('TERMINAL:PROBE_PORT_DEAD', `Probe to port ${port} failed (${err.message}) in ${duration}ms`, { port, error: err.message, duration });
    return false;
  }
}

export class TerminalInstanceError extends Error {
  constructor(message, code = 'ERR_TERMINAL_INSTANCE', status = 400) {
    super(message);
    this.name = 'TerminalInstanceError';
    this.code = code;
    this.status = status;
  }
}

/** TOML string literal for codex `-c key=value` overrides. */
function tomlString(value) {
  const v = String(value);
  if (!v.includes("'") && !/[\r\n]/.test(v)) return `'${v}'`;
  return JSON.stringify(v);
}

/**
 * BUG-034 (Amendment A1): Pure environment builder for spawned terminal processes.
 * Ensures tests running with an isolated homeDir never inherit the host user's profile,
 * temp folders, or live Gemini/Claude extensions.
 */
export function buildSpawnEnv({
  baseEnv = process.env,
  configEnv = {},
  homeDir = null,
  realHome = os.homedir(),
  tempDir = null,
  instanceId = null
} = {}) {
  const spawnEnv = { ...baseEnv };

  // Never leak workbench credentials into terminals that are not wired for them.
  // Also strip any CLAUDE_CODE_* vars inherited from whatever launched this workbench
  // (e.g. `npm start` run inside a Claude Code session); otherwise a spawned Claude
  // terminal treats itself as a child of that outer session instead of starting its
  // own --session-id/--resume-able conversation.
  // ORCHEDEV_DESKTOP is set by the desktop shell for this server only; a server
  // started from inside a terminal (npm start, tests) must not think it is the desktop app
  // and print ORCHEDEV_NOTIFY lines or switch off browser notifications.
  for (const key of ['WORKBENCH_TOKEN', 'WORKBENCH_PORT', 'WORKBENCH_AGENT_ID', 'WORKBENCH_PROJECT_CWD', 'WORKBENCH_MCP_BRIDGE', 'ORCHEDEV_DESKTOP', 'GEMINI_CLI', 'GEMINI_CLI_IN_SHELL']) {
    delete spawnEnv[key];
  }
  for (const key of Object.keys(spawnEnv)) {
    if (key.startsWith('CLAUDE_CODE_')) delete spawnEnv[key];
  }

  // Apply profile/config specific environment variables
  Object.assign(spawnEnv, configEnv || {});

  // BUG-034: a server started inside an OrcheDev terminal (npm start, tests) inherits that
  // app's ORCHEDEV_INSTANCE_ID. Never pass it on: set our own, or drop it when we have none,
  // so a stray CLI can't register with the live app under the live app's ID.
  for (const k of Object.keys(spawnEnv)) {
    if (k.toUpperCase() === 'ORCHEDEV_INSTANCE_ID') delete spawnEnv[k];
  }
  if (instanceId) {
    spawnEnv.ORCHEDEV_INSTANCE_ID = instanceId;
  }

  // Isolate spawned agent environment when homeDir is not the host OS home
  const isIsolatedHome = homeDir && path.resolve(homeDir) !== path.resolve(realHome);
  if (isIsolatedHome) {
    // Case-insensitive deletion of existing host home and temp variables
    for (const k of Object.keys(spawnEnv)) {
      const upper = k.toUpperCase();
      if (upper === 'HOME' || upper === 'USERPROFILE' || upper === 'GEMINI_CLI_HOME' ||
          upper === 'CODEX_HOME' || upper === 'CLAUDE_CONFIG_DIR' || upper === 'TEMP' || upper === 'TMP') {
        delete spawnEnv[k];
      }
    }

    spawnEnv.HOME = homeDir;
    spawnEnv.USERPROFILE = homeDir;
    spawnEnv.GEMINI_CLI_HOME = homeDir;
    spawnEnv.CODEX_HOME = path.join(homeDir, '.codex');
    spawnEnv.CLAUDE_CONFIG_DIR = path.join(homeDir, '.claude');

    const isolatedTmp = tempDir || path.join(homeDir, 'tmp');
    try { fs.mkdirSync(isolatedTmp, { recursive: true }); } catch {}
    spawnEnv.TEMP = isolatedTmp;
    spawnEnv.TMP = isolatedTmp;

    if (process.platform === 'win32') {
      spawnEnv.APPDATA = path.join(homeDir, 'AppData', 'Roaming');
      spawnEnv.LOCALAPPDATA = path.join(homeDir, 'AppData', 'Local');
    }
  }

  return spawnEnv;
}

export class TerminalManager {
  constructor({ cwd, profileStore = null, profileStorePath = null, store = null, geminiSettingsPath = null, homeDir = null, tempDir = null, serverInstanceId = null, cliOverrides = null, nodeHeapMb = null, strictMcp = null, hibernateMinutes = null } = {}) {
    this.cwd = cwd;
    this.homeDir = homeDir || os.homedir();
    const isIsolated = path.resolve(this.homeDir) !== path.resolve(os.homedir());
    this.tempDir = tempDir || (isIsolated ? path.join(this.homeDir, 'tmp') : os.tmpdir());
    try { fs.mkdirSync(this.tempDir, { recursive: true }); } catch {}
    this.serverInstanceId = serverInstanceId || null;
    this._openCodeConfigOwner = serverInstanceId || crypto.randomUUID();
    this._openCodeConfigPaths = new Map();
    this._openCodeConfigContents = new Map();
    this.cliOverrides = cliOverrides || null;
    this.projectCwd = cwd;
    this.terminals = new Map(); // id -> terminalRecord (live process state)
    this._lastSize = new Map(); // id -> { cols: number, rows: number } (last known client size)
    this._nodeHeapMbOverride = nodeHeapMb;
    this._strictMcpOverride = strictMcp;
    this._hibernateMinutesOverride = hibernateMinutes;
    this._hibernating = new Map(); // BUG-021 Phase 3: id -> { hibernatedAt, cliSessionId, cwd, freedMb, name }
    this._idleSince = new Map(); // id -> timestamp when idle conditions first held
    this._hibernateListeners = new Set();
    this._wakeListeners = new Set();
    this._hibernateCheckTimer = null;
    this.intercom = null;
    this.activity = null;
    // Gemini's --approval-mode for every Gemini terminal started from now on (BUG-019):
    // 'yolo' while Sleep Mode is on, 'default' otherwise. Set by the server's Sleep Mode toggle.
    this.geminiApprovalMode = 'default';
    this.workbenchPort = null;
    this.sessionToken = null;
    this.generatedFiles = new Set();
    this.preExistingConfigs = new Map(); // filePath -> originalStringContent
    this.activeInstanceIds = new Map(); // id -> instanceId

    this.profileStore = profileStore || new TerminalProfileStore({
      storePath: profileStorePath || path.join(cwd, '.workbench_profiles.json')
    });

    // Terminal instance registry: id -> { id, profileId, label, integration, role, primary, createdAt }
    this.instances = new Map();
    this.instanceCounters = new Map(); // profile slug -> last used index (IDs are never reused)
    this.store = store; // WorkStore: persists extra terminals + auto-pickup preference
    this.geminiSettingsPath = geminiSettingsPath
      || process.env.WORKBENCH_GEMINI_SETTINGS_PATH
      || path.join(this.homeDir, '.gemini', 'settings.json');
    // Debounced "output has gone quiet" tracking per terminal id, independent of
    // terminalRecord so listeners survive a restartTerminal() recreating the record.
    this._outputWatch = new Map(); // id -> { buffer: '', timer: null, lastDataAt: 0 }
    this._quietListeners = new Map(); // id -> Set<(bufferSnapshot: string) => void>
    this._globalExitListeners = new Set();
    this._terminalStartedListeners = new Set();
    this._instanceCreatedListeners = new Set();
    this._anyOutputListeners = new Set();
    this._injectedListeners = new Set();
    this._resumeFailureListeners = new Set();
    this._policyRejectedListeners = new Set();
    this._cachedGeminiVersions = new Map();
    this._geminiServerNamesWritten = new Set();
    // BUG-020: entries of another OrcheDev server that this one overwrote in the shared Gemini
    // extension (serverName -> entry). Put back on cleanup instead of deleting the extension.
    this._displacedGeminiEntries = new Map();
    this._geminiRelaunchTimes = new Map(); // BUG-021: id -> recent exit-199 relaunch times
    this._terminalMemory = new Map(); // BUG-021: id -> { memoryMb, processCount, sampledAt }
    this._memoryThresholdState = new Map(); // BUG-021: id -> { crossed1Gb: boolean, crossed2Gb: boolean }
    this._onMemoryCrossingListeners = new Set();
    this._outOfMemoryTerminals = new Map(); // BUG-021: id -> { detectedAt, capMb }
    this._oomListeners = new Set();
    this._memorySamplerTimer = null;
    this.processLister = null;
    for (const [id, def] of Object.entries(PRIMARY_TERMINALS)) {
      const profile = this.profileStore.get(def.profileId);
      const name = this._storedPrimaryName(id) || PRIMARY_DEFAULT_NAMES[id] || def.label;
      this.instances.set(id, {
        id,
        profileId: def.profileId,
        name,
        label: name,
        integration: profile.integration,
        role: def.role,
        primary: true,
        createdAt: Date.now()
      });
      this.instanceCounters.set(id, 1);
    }
    for (const inst of this.instances.values()) inst.autoPickup = this._loadAutoPickup(inst.id);
    // Legacy workspaces can still reference these fixed IDs. Keep their definitions
    // separate from the live registry so an empty workspace has no routable agents.
    this.primaryInstances = new Map(this.instances);
    this._hasWarnedAllowedExtensions = false;
    this._restoreInstances();
    this.migrateLegacyGeminiSettings();
    this._cleanupStaleSystemDefaults();
  }

  _cleanupStaleSystemDefaults() {
    try {
      const legacyDefaultsDir = path.join(this.homeDir, 'OrcheDev', 'gemini');
      if (fs.existsSync(legacyDefaultsDir)) {
        fs.rmSync(legacyDefaultsDir, { recursive: true, force: true });
        const parentDir = path.join(this.homeDir, 'OrcheDev');
        try {
          if (fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
            fs.rmdirSync(parentDir);
          }
        } catch (e) {}
      }
    } catch (e) {}
  }

  /**
   * One-time startup migration: remove only mcpServers keys named 'workbench' or 'workbench-*'
   * that OrcheDev previously left in ~/.gemini/settings.json; preserve every other key and server.
   * If nothing to remove, leaves the file untouched (preserving mtime).
   */
  migrateLegacyGeminiSettings() {
    const settingsPath = this.geminiSettingsPath;
    if (!fs.existsSync(settingsPath)) return false;
    try {
      const raw = fs.readFileSync(settingsPath, 'utf8');
      let settings = null;
      try {
        settings = JSON.parse(raw);
      } catch (err) {
        logger.warn('TERMINAL:MIGRATION_PARSE_FAILED', `Could not parse Gemini settings JSON at ${settingsPath}; skipping migration`, { error: err.message });
        return false;
      }
      if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !settings.mcpServers || typeof settings.mcpServers !== 'object') {
        return false;
      }

      const keysToRemove = Object.keys(settings.mcpServers).filter(k => k === 'workbench' || k.startsWith('workbench-'));
      if (keysToRemove.length === 0) {
        return false; // nothing to remove, do not touch file (keep mtime)
      }

      for (const k of keysToRemove) {
        delete settings.mcpServers[k];
      }
      if (Object.keys(settings.mcpServers).length === 0) {
        delete settings.mcpServers;
      }

      const indentMatch = raw.match(/\n( +)"/);
      const indent = indentMatch ? indentMatch[1].length : 2;
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, indent) + (raw.endsWith('\n') ? '\n' : ''), 'utf8');
      logger.info('TERMINAL:GEMINI_MIGRATION_COMPLETED', `Migrated legacy Gemini settings: removed keys [${keysToRemove.join(', ')}] from ${settingsPath}`);
      return true;
    } catch (e) {
      logger.warn('TERMINAL:GEMINI_MIGRATION_FAILED', `Failed to migrate legacy Gemini settings at ${settingsPath}: ${e.message}`);
      return false;
    }
  }

  _storedPrimaryName(id) {
    if (!this.store) return null;
    try {
      const n = normalizeName(this.store.getSetting(`terminalName.${id}`, null));
      return NAME_RE.test(n) ? n : null;
    } catch (e) {
      return null;
    }
  }

  /** Lower-case key used for uniqueness and lookups. */
  _nameKey(name) {
    return normalizeName(name).replace(/^@/, '').toLowerCase();
  }

  /** Throws unless `name` is valid and not used by another terminal. Returns the cleaned name. */
  validateName(name, exceptId = null) {
    const clean = normalizeName(name).replace(/^@/, '');
    if (!NAME_RE.test(clean)) {
      throw new TerminalInstanceError('Names start with a letter and use up to 32 letters, digits, spaces, dots, dashes or underscores', 'ERR_INVALID_NAME', 400);
    }
    const key = clean.toLowerCase();
    for (const inst of this.instances.values()) {
      if (inst.id === exceptId) continue;
      if ((inst.name || inst.label || '').toLowerCase() === key || inst.id === key) {
        throw new TerminalInstanceError(`The name '${clean}' is already used by another terminal`, 'ERR_NAME_TAKEN', 409);
      }
    }
    return clean;
  }

  /** First unused name from the pool (or "<Profile> N" once the pool runs out). */
  suggestName(profileName = 'Agent') {
    const used = new Set([...this.instances.values()].map(i => (i.name || i.label || '').toLowerCase()));
    const free = NAME_POOL.find(n => !used.has(n.toLowerCase()));
    if (free) return free;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${String(profileName).replace(/[^A-Za-z0-9 _.-]/g, '').trim() || 'Agent'} ${i}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
    return `Agent ${Date.now() % 100000}`;
  }

  /**
   * Find a terminal from what a person or agent wrote: its name ("Orion", "@orion", any case)
   * or its id ("gemini-2"). Returns the instance or null.
   */
  resolveAgent(ref) {
    const key = this._nameKey(ref);
    if (!key) return null;
    if (this.instances.has(key)) return this.instances.get(key);
    for (const inst of this.instances.values()) {
      if ((inst.name || inst.label || '').toLowerCase() === key) return inst;
    }
    return null;
  }

  renameInstance(id, newName) {
    const inst = this._requireInstance(id);
    const name = this.validateName(newName, id);
    const previous = inst.name;
    inst.name = name;
    inst.label = name;
    if (this.store) {
      try {
        if (inst.primary) this.store.setSetting(`terminalName.${id}`, name);
        else this.store.saveTerminal({ id, profileId: inst.profileId, label: name, createdAt: inst.createdAt, autoPickup: inst.autoPickup !== false });
      } catch (e) {}
    }
    logger.info('TERMINAL:RENAMED', `Terminal '${id}' renamed from '${previous}' to '${name}'`, { id, previous, name });
    return inst;
  }

  _loadAutoPickup(id) {
    if (!this.store) return true;
    try {
      return this.store.getSetting(`autoPickup.${id}`, true) !== false;
    } catch (e) {
      return true;
    }
  }

  /** Bring back extra terminals (and therefore their queues) that were open before a restart. */
  _restoreInstances() {
    if (!this.store) return;
    let saved = [];
    try {
      saved = this.store.listTerminals();
    } catch (e) {
      return;
    }
    for (const t of saved) {
      if (this.instances.has(t.id)) continue;
      const profile = this.profileStore.get(t.profileId);
      if (!profile || !INSTANCE_ID_RE.test(t.id)) {
        logger.warn('TERMINAL:RESTORE_SKIPPED', `Could not restore terminal '${t.id}' (profile '${t.profileId}' missing)`);
        continue;
      }
      let name = normalizeName(t.label);
      try {
        name = this.validateName(name, t.id);
      } catch (e) {
        name = this.suggestName(profile.name); // older labels like "Claude Code #2" become a proper name
      }
      this.instances.set(t.id, {
        id: t.id,
        profileId: profile.id,
        name,
        label: name,
        integration: profile.integration,
        role: 'both',
        primary: false,
        createdAt: t.createdAt || Date.now(),
        autoPickup: this._loadAutoPickup(t.id),
        restored: true
      });
      const m = t.id.match(/^(.*)-(\d+)$/);
      if (m) {
        const base = m[1];
        this.instanceCounters.set(base, Math.max(this.instanceCounters.get(base) || 0, Number(m[2])));
      }
      logger.info('TERMINAL:INSTANCE_RESTORED', `Restored terminal '${t.id}' (${profile.name}) from the work store`);
    }
  }

  setAutoPickup(id, enabled) {
    const inst = this._requireInstance(id);
    inst.autoPickup = !!enabled;
    if (this.store) {
      try { this.store.setSetting(`autoPickup.${id}`, !!enabled); } catch (e) {}
    }
    return inst.autoPickup;
  }

  clearScrollback(id) {
    const term = this.terminals.get(id);
    if (term) {
      term.scrollbackBuffer = '';
    }
  }

  onGlobalExit(listener) {
    if (typeof listener === 'function') {
      this._globalExitListeners.add(listener);
    }
  }

  onTerminalStarted(listener) {
    if (typeof listener === 'function') {
      this._terminalStartedListeners.add(listener);
    }
  }

  // Register a listener fired with a bounded snapshot of recent raw PTY output once
  // that terminal's output has gone quiet for ~500ms. Used for things that need to
  // read a fully-drawn prompt/screen rather than a single arbitrary data chunk.
  onQuietOutput(id, listener) {
    if (!this._quietListeners.has(id)) this._quietListeners.set(id, new Set());
    this._quietListeners.get(id).add(listener);
  }

  resetOutputWatch(id) {
    const w = this._outputWatch.get(id);
    if (w) {
      if (w.timer) clearTimeout(w.timer);
      w.timer = null;
      w.buffer = '';
    }
  }

  onInstanceCreated(listener) {
    if (typeof listener === 'function') {
      this._instanceCreatedListeners.add(listener);
    }
  }

  _notifyInstanceCreated(instance) {
    for (const fn of this._instanceCreatedListeners) {
      try { fn(instance); } catch (e) {}
    }
  }

  onAnyOutput(listener) {
    if (typeof listener === 'function') {
      this._anyOutputListeners.add(listener);
    }
  }

  onInjected(listener) {
    if (typeof listener === 'function') {
      this._injectedListeners.add(listener);
    }
  }

  onResumeFailure(listener) {
    if (typeof listener === 'function') {
      this._resumeFailureListeners.add(listener);
    }
  }

  onPolicyRejected(listener) {
    if (typeof listener === 'function') {
      this._policyRejectedListeners.add(listener);
    }
  }

  resolveGeminiVersion(resolvedPath, command = 'gemini') {
    if (!resolvedPath) return 'unknown';
    if (this._cachedGeminiVersions.has(resolvedPath)) {
      return this._cachedGeminiVersions.get(resolvedPath);
    }
    let jsPath = resolvedPath;
    if (/\.(cmd|bat)$/i.test(resolvedPath)) {
      const parsed = parseNpmCmdShim(resolvedPath);
      if (parsed) jsPath = parsed;
    }
    // Walk up looking for package.json whose name is "@google/gemini-cli"
    let cur = path.dirname(jsPath);
    for (let i = 0; i < 5; i++) {
      const pkgPath = path.join(cur, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          if (pkg.name === '@google/gemini-cli' && pkg.version) {
            this._cachedGeminiVersions.set(resolvedPath, pkg.version);
            return pkg.version;
          }
        } catch {}
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    // Fallback: <dir of shim>/node_modules/@google/gemini-cli/package.json
    const fallbackPkg = path.join(path.dirname(resolvedPath), 'node_modules', '@google', 'gemini-cli', 'package.json');
    if (fs.existsSync(fallbackPkg)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(fallbackPkg, 'utf8'));
        if (pkg.version) {
          this._cachedGeminiVersions.set(resolvedPath, pkg.version);
          return pkg.version;
        }
      } catch {}
    }
    // No `gemini --version` fallback: a synchronous child process would stall the server at launch.
    this._cachedGeminiVersions.set(resolvedPath, 'unknown');
    return 'unknown';
  }

  // True if no PTY output has been received for this terminal in the last quietMs.
  // Used to avoid injecting synthetic input while the agent is mid-output.
  isIdle(id, quietMs = 500) {
    const w = this._outputWatch.get(id);
    if (!w || !w.lastDataAt) return true;
    return (Date.now() - w.lastDataAt) >= quietMs;
  }

  _feedOutputWatch(id, chunk) {
    for (const fn of this._anyOutputListeners) {
      try { fn(id, chunk); } catch (e) {}
    }

    const listeners = this._quietListeners.get(id);
    if (!this._outputWatch.has(id)) {
      this._outputWatch.set(id, { buffer: '', timer: null, lastDataAt: 0 });
    }
    const w = this._outputWatch.get(id);
    w.lastDataAt = Date.now();

    if (!listeners || listeners.size === 0) return; // nothing to assemble a buffer for

    w.buffer += chunk;
    // Big enough to hold a whole redrawn screen with its colour codes: a Gemini edit prompt
    // with a long diff puts its "Edit <file>" header well over 8 KB before the question (BUG-019).
    const MAX_WATCH_BYTES = 65536;
    if (w.buffer.length > MAX_WATCH_BYTES) {
      w.buffer = w.buffer.slice(-MAX_WATCH_BYTES);
    }

    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      const snapshot = w.buffer;
      for (const fn of listeners) {
        try { fn(snapshot); } catch (e) {}
      }
    }, 500);
  }

  setWorkbenchConnection({ port, sessionToken }) {
    this.workbenchPort = port;
    this.sessionToken = sessionToken;
  }

  setProjectCwd(newCwd) {
    const oldCwd = this.projectCwd;
    this.projectCwd = newCwd;
    logger.info('TERMINAL:CWD_UPDATE', `Terminal default CWD updated from ${oldCwd} to ${newCwd}`, {
      oldCwd,
      newCwd
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Instance registry
  // ──────────────────────────────────────────────────────────────────────────

  hasInstance(id) {
    return this.instances.has(id);
  }

  getInstance(id) {
    return this.instances.get(id) || null;
  }

  listInstances() {
    return [...this.instances.values()];
  }

  /** Instances that can take part in delegation (have a workbench MCP bridge). */
  listAgentInstances() {
    return this.listInstances().filter(i => AGENT_INTEGRATIONS.includes(i.integration));
  }

  createInstance({ id: requestedId = null, profileId, label = null, name = null } = {}) {
    const profile = this.profileStore.get(profileId);
    if (!profile) {
      throw new TerminalInstanceError(`Unknown terminal profile '${profileId}'`, 'ERR_UNKNOWN_PROFILE', 404);
    }
    if (this.instances.size >= MAX_TERMINAL_INSTANCES) {
      throw new TerminalInstanceError(`Terminal limit reached (${MAX_TERMINAL_INSTANCES}). Close a terminal first.`, 'ERR_TERMINAL_LIMIT', 409);
    }
    if (!resolveCommand(effectiveCommand(profile))) {
      throw new TerminalInstanceError(`Command '${effectiveCommand(profile)}' for profile '${profile.name}' was not found on this machine`, 'ERR_COMMAND_NOT_FOUND', 400);
    }

    const base = slugify(profile.id);
    let id = requestedId;
    if (id && !this.instances.has(id) && INSTANCE_ID_RE.test(id)) {
      const m = id.match(/^(.*)-(\d+)$/);
      if (m) {
        this.instanceCounters.set(m[1], Math.max(this.instanceCounters.get(m[1]) || 0, Number(m[2])));
      }
    } else {
      let n = this.instanceCounters.get(base) || 0;
      do {
        n += 1;
        id = `${base}-${n}`;
      } while (this.instances.has(id));
      this.instanceCounters.set(base, n);
    }

    if (!INSTANCE_ID_RE.test(id)) {
      throw new TerminalInstanceError(`Generated terminal id '${id}' is invalid`);
    }

    const requested = normalizeName(name || label || '');
    const cleanLabel = requested ? this.validateName(requested) : this.suggestName(profile.name);

    const instance = {
      id,
      profileId: profile.id,
      name: cleanLabel,
      label: cleanLabel,
      integration: profile.integration,
      role: 'both',
      primary: false,
      createdAt: Date.now(),
      autoPickup: true
    };
    this.instances.set(id, instance);
    if (this.store) {
      try { this.store.saveTerminal({ id, profileId: profile.id, label: cleanLabel, createdAt: instance.createdAt }); } catch (e) {}
    }
    logger.info('TERMINAL:INSTANCE_CREATED', `Terminal instance '${id}' created from profile '${profile.id}'`, {
      id,
      profileId: profile.id,
      integration: profile.integration
    });
    this._notifyInstanceCreated(instance);
    return instance;
  }

  syncWorkspacePrimaries(savedIds) {
    for (const [id, instance] of this.primaryInstances) {
      if (savedIds.has(id)) {
        this.instances.set(id, instance);
      } else {
        // The workspace switch has already terminated absent processes.
        this.instances.delete(id);
        this.terminals.delete(id);
        this._lastSize.delete(id);
        this.activeInstanceIds.delete(id);
      }
    }
  }

  async removeInstance(id) {
    const inst = this.instances.get(id);
    if (!inst) {
      throw new TerminalInstanceError(`Unknown terminal '${id}'`, 'ERR_UNKNOWN_TERMINAL', 404);
    }
    if (inst.primary) {
      throw new TerminalInstanceError(`Primary terminal '${id}' cannot be closed; use Terminate instead`, 'ERR_PRIMARY_TERMINAL', 400);
    }
    await this.terminate(id);
    this.terminals.delete(id);
    this._lastSize.delete(id);
    this.activeInstanceIds.delete(id);
    this.instances.delete(id);
    if (this.store) {
      try { this.store.deleteTerminal(id); } catch (e) {}
    }
    logger.info('TERMINAL:INSTANCE_REMOVED', `Terminal instance '${id}' closed and removed`, { id });
    return true;
  }

  _requireInstance(id) {
    const inst = this.instances.get(id);
    if (!inst) {
      throw new TerminalInstanceError(`Unknown terminal ID: ${id}`, 'ERR_UNKNOWN_TERMINAL', 404);
    }
    return inst;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Launch configuration
  // ──────────────────────────────────────────────────────────────────────────

  _bridgeArgs(id, role, resolvedCwd) {
    const bridgeScript = path.join(__serverDir, 'mcp', 'workbench_mcp_bridge.js');
    const args = [
      bridgeScript,
      '--agent', id,
      '--port', String(this.workbenchPort),
      '--token', this.sessionToken,
      '--cwd', resolvedCwd
    ];
    const inst = this.instances.get(id);
    if (inst && inst.name) args.push('--name', inst.name);
    if (role && role !== 'auto') {
      args.push('--role', role);
    }
    return args;
  }

  // Claude MCP configs live in the OS temp dir (never inside the project folder, which
  // may be synced between machines) -- one file per Claude terminal instance.
  // BUG-020: the name carries this server's port, so two OrcheDev servers (the desktop app
  // and a dev copy or a test run) never write, restore or delete each other's files.
  _claudeTempFile(prefix, id) {
    const port = this.workbenchPort || 'noport';
    const fileName = id === 'claude' ? `${prefix}_${port}.json` : `${prefix}_${id}_${port}.json`;
    return path.join(this.tempDir, fileName);
  }

  _claudeConfigPath(id) {
    return this._claudeTempFile('orchedev_claude_mcp_config', id);
  }

  _claudeSettingsPath(id) {
    return this._claudeTempFile('orchedev_claude_settings', id);
  }

  _openCodeConfigPath(id) {
    if (!this._openCodeConfigPaths.has(id)) {
      this._openCodeConfigPaths.set(id, path.join(this.tempDir,
        `orchedev_opencode_mcp_config_${id}_${this._openCodeConfigOwner}.json`));
    }
    return this._openCodeConfigPaths.get(id);
  }

  /** Arguments for the activity/usage relay script (agent_hook.mjs). */
  _hookArgs(id, extra) {
    const script = path.join(__serverDir, 'hooks', 'agent_hook.mjs');
    return [script, '--agent', id, '--port', String(this.workbenchPort), '--token', this.sessionToken, ...extra];
  }

  /**
   * BUG-022: a Claude hook in exec form (command + args). Claude Code starts node directly,
   * with no shell. The shell form broke because Claude Code runs hook commands in PowerShell
   * on Windows when it does not use Git Bash, and PowerShell cannot parse
   * `"C:/.../node.exe" "script"` (a quoted path followed by another string).
   */
  _hookHandler(id, extra) {
    return { type: 'command', command: process.execPath, args: this._hookArgs(id, extra), timeout: 5 };
  }

  /**
   * Node's path for a shell command line that Git Bash, PowerShell and cmd all parse the same
   * way: unquoted, forward slashes. A quoted first word is what PowerShell cannot run. A path
   * with spaces uses its 8.3 short name when Windows has one; otherwise null.
   */
  _shellSafeNodePath() {
    if (this._shellSafeNode !== undefined) return this._shellSafeNode;
    let p = process.execPath;
    if (/\s/.test(p) && process.platform === 'win32') {
      try {
        const out = execSync(`cmd /d /c for %I in ("${p}") do @echo %~sI`, { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
        if (out && !/\s/.test(out) && fs.existsSync(out)) p = out;
      } catch (e) {}
    }
    this._shellSafeNode = /\s/.test(p) ? null : p.replace(/\\/g, '/');
    return this._shellSafeNode;
  }

  /**
   * Command line for the statusLine relay. Claude Code has no exec form for the statusLine and
   * runs it in Git Bash or PowerShell, so the first word must not be a quoted path (BUG-022).
   */
  _statusLineCommand(id) {
    const q = (a) => (/^[\w./:=-]+$/.test(a) ? a : `"${String(a).replace(/\\/g, '/')}"`);
    const args = this._hookArgs(id, ['--statusline']).map(q).join(' ');
    const node = this._shellSafeNodePath();
    if (node) return `${node} ${args}`;
    logger.warn('TERMINAL:STATUSLINE_PATH_SPACES', `Node path has spaces and no short name; the Claude status line relay may not run in PowerShell: ${process.execPath}`);
    return `"${process.execPath.replace(/\\/g, '/')}" ${args}`;
  }

  /**
   * Extra Claude Code settings layered on top of the user's own (claude --settings):
   * hooks that report working / waiting / idle, and a statusLine relay that reports plan
   * usage and then shows the user's own status line unchanged.
   */
  _writeClaudeSettings(id) {
    const settingsPath = this._claudeSettingsPath(id);
    const hook = (event) => [{ hooks: [this._hookHandler(id, ['--event', event])] }];
    const toolHook = (event) => [{ matcher: '*', hooks: [this._hookHandler(id, ['--event', event])] }];
    const settings = {
      hooks: {
        SessionStart: hook('SessionStart'),
        UserPromptSubmit: hook('UserPromptSubmit'),
        PreToolUse: toolHook('PreToolUse'),
        PostToolUse: toolHook('PostToolUse'),
        Notification: hook('Notification'),
        Stop: hook('Stop')
      },
      statusLine: { type: 'command', command: this._statusLineCommand(id), padding: 0 }
    };
    this._rememberConfigFile(settingsPath);
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    this.generatedFiles.add(settingsPath);
    return settingsPath;
  }

  setGeminiApprovalMode(mode) {
    if (!GEMINI_APPROVAL_MODES.includes(mode)) throw new Error(`Unknown Gemini approval mode '${mode}'`);
    this.geminiApprovalMode = mode;
  }

  _geminiPolicyPath() {
    return path.join(this.tempDir, 'orchedev_gemini_guard_policy.toml');
  }

  /** Writes OrcheDev's deny-rule policy for Gemini (see gemini_guard_policy.js). Returns its path, or null. */
  _writeGeminiPolicy() {
    const policyPath = this._geminiPolicyPath();
    try {
      const policyContent = buildGeminiGuardPolicy({
        onInvalid: ({ name, error, pattern }) => {
          logger.error('TERMINAL:GEMINI_POLICY_INVALID', `Gemini guard rule '${name}' is invalid: ${error}`, {
            rule: name,
            error,
            pattern
          });
        }
      });
      fs.writeFileSync(policyPath, policyContent, 'utf8');
      this.generatedFiles.add(policyPath);
      return policyPath;
    } catch (err) {
      logger.error('TERMINAL:GEMINI_POLICY_ERROR', `Failed to write Gemini guard policy: ${err.message}`, { error: err.message });
      return null;
    }
  }

  _geminiServerName(id) {
    return id === 'gemini' ? 'workbench' : `workbench-${id}`;
  }

  _rememberConfigFile(filePath) {
    if (fs.existsSync(filePath)) {
      if (!this.preExistingConfigs.has(filePath) && !this.generatedFiles.has(filePath)) {
        this.preExistingConfigs.set(filePath, fs.readFileSync(filePath, 'utf8'));
      }
    } else {
      this.generatedFiles.add(filePath);
    }
  }

  getNodeHeapMb() {
    if (this._nodeHeapMbOverride !== null && this._nodeHeapMbOverride !== undefined) {
      const n = Number(this._nodeHeapMbOverride);
      return [0, 2048, 4096, 6144, 8192].includes(n) ? n : 4096;
    }
    const raw = this.store ? this.store.getSetting('resources.nodeHeapMb', 4096) : 4096;
    const n = Number(raw);
    return [0, 2048, 4096, 6144, 8192].includes(n) ? n : 4096;
  }

  setNodeHeapMb(mb) {
    const n = Math.round(Number(mb));
    if (![0, 2048, 4096, 6144, 8192].includes(n)) {
      throw new Error('nodeHeapMb must be 0, 2048, 4096, 6144, or 8192');
    }
    if (this.store) {
      this.store.setSetting('resources.nodeHeapMb', n);
    } else {
      this._nodeHeapMbOverride = n;
    }
    return n;
  }

  getStrictMcp() {
    if (this._strictMcpOverride !== null && this._strictMcpOverride !== undefined) {
      return !!this._strictMcpOverride;
    }
    return this.store ? this.store.getSetting('agents.strictMcp', false) === true : false;
  }

  setStrictMcp(val) {
    if (typeof val !== 'boolean') {
      throw new Error('strictMcp must be a boolean');
    }
    if (this.store) {
      this.store.setSetting('agents.strictMcp', val);
    } else {
      this._strictMcpOverride = val;
    }
    return val;
  }

  getHibernateMinutes() {
    if (this._hibernateMinutesOverride !== null && this._hibernateMinutesOverride !== undefined) {
      const n = Number(this._hibernateMinutesOverride);
      return [0, 15, 30, 60].includes(n) ? n : 0;
    }
    const raw = this.store ? this.store.getSetting('agents.hibernateMinutes', 0) : 0;
    const n = Number(raw);
    return [0, 15, 30, 60].includes(n) ? n : 0;
  }

  setHibernateMinutes(mins) {
    const n = Math.round(Number(mins));
    if (![0, 15, 30, 60].includes(n)) {
      throw new Error('hibernateMinutes must be 0, 15, 30, or 60');
    }
    if (this.store) {
      this.store.setSetting('agents.hibernateMinutes', n);
    } else {
      this._hibernateMinutesOverride = n;
    }
    return n;
  }

  isHibernating(id) {
    return this._hibernating.has(id);
  }

  /** Session IDs of hibernated terminals: waking resumes them, so their chat files must stay (BUG-041). */
  getHibernatedSessionIds() {
    return [...this._hibernating.values()].map((h) => h && h.cliSessionId).filter(Boolean);
  }

  onHibernate(listener) {
    if (typeof listener === 'function') this._hibernateListeners.add(listener);
  }

  onWake(listener) {
    if (typeof listener === 'function') this._wakeListeners.add(listener);
  }

  async checkHibernation({ now = Date.now() } = {}) {
    const mins = this.getHibernateMinutes();
    if (!mins || mins <= 0) {
      this._idleSince.clear();
      return [];
    }
    const timeoutMs = mins * 60 * 1000;
    const hibernated = [];

    for (const [id, inst] of this.instances.entries()) {
      if (!['claude', 'gemini', 'codex'].includes(inst.integration)) {
        this._idleSince.delete(id);
        continue;
      }

      const term = this.terminals.get(id);
      if (!term || term.status !== 'RUNNING') {
        this._idleSince.delete(id);
        continue;
      }

      // 1. Activity is idle
      let isIdle = true;
      if (this.activity) {
        try {
          const act = this.activity.compute(id);
          if (act && act.state !== 'idle') isIdle = false;
        } catch (_) {}
      }
      if (!isIdle) {
        this._idleSince.delete(id);
        continue;
      }

      // 2. Queue is empty
      if (this.intercom) {
        const inbox = this.intercom.getInbox(id);
        if (Array.isArray(inbox) && inbox.length > 0) {
          this._idleSince.delete(id);
          continue;
        }
      }

      // 3. No active task
      if (this.intercom && this.intercom.getActiveTask(id)) {
        this._idleSince.delete(id);
        continue;
      }

      // 4. No open sub-task it delegated
      let hasOpenSubtask = false;
      if (this.intercom && this.intercom.delegations) {
        for (const t of this.intercom.delegations.values()) {
          if (t.fromAgent === id && !TERMINAL_STATES.has(t.state)) {
            hasOpenSubtask = true;
            break;
          }
        }
      }
      if (hasOpenSubtask) {
        this._idleSince.delete(id);
        continue;
      }

      // 5. No pending delivery for it
      let hasPending = false;
      if (this.store && typeof this.store.pendingDeliveries === 'function') {
        const pending = this.store.pendingDeliveries();
        if (Array.isArray(pending) && pending.some((d) => d.terminalId === id)) hasPending = true;
      }
      if (hasPending) {
        this._idleSince.delete(id);
        continue;
      }

      // 6. No prompt guard match on screen
      const screenTail = this.getScreenTail(id, 1500);
      if (PROMPT_GUARD.test(screenTail)) {
        this._idleSince.delete(id);
        continue;
      }

      // 7. No user input recently (within the timeout)
      const lastUser = term.lastUserInputAt || term.startTime || 0;
      if (now - lastUser < timeoutMs) {
        this._idleSince.delete(id);
        continue;
      }

      // 8. Has a cliSessionId to resume
      if (!term.cliSessionId) {
        this._idleSince.delete(id);
        continue;
      }

      // All conditions held
      let since = this._idleSince.get(id);
      if (!since) {
        since = now;
        this._idleSince.set(id, since);
      }

      if (now - since >= timeoutMs) {
        const ok = await this.hibernateTerminal(id, { now });
        if (ok) hibernated.push(id);
      }
    }

    return hibernated;
  }

  async hibernateTerminal(id, { now = Date.now() } = {}) {
    const term = this.terminals.get(id);
    if (!term || term.status !== 'RUNNING') return false;

    const inst = this.instances.get(id);
    const meta = this._instanceMeta(id);
    const name = meta.name || meta.label || id;
    const mem = this._terminalMemory.get(id);
    const freedMb = mem ? mem.memoryMb : 0;
    const mins = this.getHibernateMinutes();

    logger.info('TERMINAL:HIBERNATE', `${name} hibernated after ${mins} min idle (freed ${freedMb} MB)`, {
      id,
      name,
      freedMb,
      idleMinutes: mins
    });

    const hibRecord = {
      hibernatedAt: now,
      cliSessionId: term.cliSessionId,
      cwd: term.cwd,
      freedMb,
      name,
      // Open tabs keep receiving output after a wake (as restart and the BUG-018 fallback do).
      dataListeners: new Set(term.dataListeners),
      exitListeners: new Set(term.exitListeners)
    };
    this._hibernating.set(id, hibRecord);
    this._idleSince.delete(id);
    this._terminalMemory.delete(id);
    this._memoryThresholdState.delete(id);

    term.status = 'STOPPED';
    term.isHibernating = true;
    term.dataListeners.clear();
    term.exitListeners.clear();

    if (term.pid) {
      try {
        await ProcessManager.terminateProcessTree(term.pid);
      } catch (e) {}
    }

    const serverKey = this._geminiServerName(id);
    const displaced = this._displacedGeminiEntries.get(serverKey);
    let isDisplacedLive = false;
    if (displaced) {
      const info = parseEntryPortAndToken(displaced);
      isDisplacedLive = info && info.port ? await probeServerLiveness(info.port, 1000) : false;
    }

    this._cleanupTerminalConfig(id, term.instanceId, term.cwd, isDisplacedLive);

    for (const fn of this._hibernateListeners) {
      try {
        fn({ id, name, freedMb, minutes: mins, hibRecord });
      } catch (e) {}
    }

    return true;
  }

  async wakeTerminal(id, reason = 'work queued / user clicked tab') {
    const hib = this._hibernating.get(id);
    if (!hib) {
      const term = this.terminals.get(id);
      if (!term || term.status !== 'RUNNING') {
        return this.startTerminal(id);
      }
      return term;
    }

    const meta = this._instanceMeta(id);
    const name = meta.name || meta.label || id;
    logger.info('TERMINAL:WAKE', `${name} waking up from hibernation (${reason})`, {
      id,
      name,
      reason
    });

    this._hibernating.delete(id);
    this._idleSince.delete(id);

    const term = this.startTerminal(id, {
      cwd: hib.cwd || this.projectCwd || this.cwd,
      resumeSessionId: hib.cliSessionId
    });
    this._reattachHibernatedListeners(hib, term);

    for (const fn of this._wakeListeners) {
      try {
        fn({ id, name, reason, term });
      } catch (e) {}
    }

    return term;
  }

  _reattachHibernatedListeners(hib, term) {
    if (!hib || !term) return;
    for (const l of hib.dataListeners || []) term.dataListeners.add(l);
    for (const l of hib.exitListeners || []) term.exitListeners.add(l);
  }

  startHibernateCheck(intervalMs = 30000) {
    this.stopHibernateCheck();
    this._hibernateCheckTimer = setInterval(async () => {
      try {
        await this.checkHibernation();
      } catch (err) {
        logger.warn('TERMINAL:HIBERNATE_CHECK_ERROR', `Failed hibernation check: ${err?.message || err}`);
      }
    }, intervalMs);
    this._hibernateCheckTimer.unref?.();
  }

  stopHibernateCheck() {
    if (this._hibernateCheckTimer) {
      clearInterval(this._hibernateCheckTimer);
      this._hibernateCheckTimer = null;
    }
  }

  onMemoryCrossing(listener) {
    if (typeof listener === 'function') this._onMemoryCrossingListeners.add(listener);
  }

  onOutOfMemory(listener) {
    if (typeof listener === 'function') this._oomListeners.add(listener);
  }

  async sampleMemory({ procTable = null, now = Date.now() } = {}) {
    const terminalPids = this.getActivePids();
    if (terminalPids.size === 0) {
      return {};
    }

    let table = procTable;
    if (!table) {
      if (typeof this.processLister === 'function') {
        table = await this.processLister();
      } else {
        table = await queryProcessTable();
      }
    }

    if (!Array.isArray(table) || table.length === 0) {
      return Object.fromEntries(this._terminalMemory);
    }

    for (const [id, pid] of terminalPids) {
      const { bytes, count } = sumProcessTree(new Set([pid]), table, { fallback: 0 });
      const memoryMb = Math.round(bytes / (1024 * 1024));
      const record = { memoryMb, processCount: count, sampledAt: now };
      this._terminalMemory.set(id, record);

      const state = this._memoryThresholdState.get(id) || { crossed1Gb: false, crossed2Gb: false };
      const meta = this._instanceMeta(id);
      const name = meta.name || meta.label || id;

      // 1 GB crossing (re-arms below 0.9 GB = 922 MB)
      if (!state.crossed1Gb && memoryMb >= 1024) {
        state.crossed1Gb = true;
        const gbStr = (memoryMb / 1024).toFixed(1);
        const summary = `${name} is using ${gbStr} GB of memory (${count} process${count === 1 ? '' : 'es'})`;
        for (const fn of this._onMemoryCrossingListeners) {
          try {
            fn({ id, name, memoryMb, processCount: count, thresholdGb: 1, summary });
          } catch (e) {}
        }
      } else if (state.crossed1Gb && memoryMb < 922) {
        state.crossed1Gb = false;
      }

      // 2 GB crossing (re-arms below 1.8 GB = 1843 MB)
      if (!state.crossed2Gb && memoryMb >= 2048) {
        state.crossed2Gb = true;
        const gbStr = (memoryMb / 1024).toFixed(1);
        const summary = `${name} is using ${gbStr} GB of memory (${count} process${count === 1 ? '' : 'es'})`;
        for (const fn of this._onMemoryCrossingListeners) {
          try {
            fn({ id, name, memoryMb, processCount: count, thresholdGb: 2, summary });
          } catch (e) {}
        }
      } else if (state.crossed2Gb && memoryMb < 1843) {
        state.crossed2Gb = false;
      }

      this._memoryThresholdState.set(id, state);
    }

    return Object.fromEntries(this._terminalMemory);
  }

  startMemorySampler(intervalMs = 30000) {
    this.stopMemorySampler();
    this._memorySamplerTimer = setInterval(async () => {
      try {
        await this.sampleMemory();
      } catch (err) {
        logger.warn('TERMINAL:MEMORY_SAMPLE_ERROR', `Failed to sample terminal memory: ${err?.message || err}`);
      }
    }, intervalMs);
    this._memorySamplerTimer.unref?.();
  }

  stopMemorySampler() {
    if (this._memorySamplerTimer) {
      clearInterval(this._memorySamplerTimer);
      this._memorySamplerTimer = null;
    }
  }

  // sessionOpts: { sessionId, resumeSessionId }. Both Claude Code and Gemini CLI accept
  // --session-id <uuid> to assign a known id to a brand-new conversation, and
  // --resume <id> to reopen a past one.
  getTerminalConfig(id, targetCwd = null, sessionOpts = {}) {
    const inst = this._requireInstance(id);
    const { sessionId = null, resumeSessionId = null } = sessionOpts || {};
    const profile = this.profileStore.get(inst.profileId);
    if (!profile) {
      throw new TerminalInstanceError(`Profile '${inst.profileId}' for terminal '${id}' no longer exists`, 'ERR_UNKNOWN_PROFILE', 404);
    }
    const resolvedCwd = targetCwd || this.projectCwd || this.cwd;
    const command = effectiveCommand(profile);
    let spec = resolveCommand(command);
    if (!spec) {
      throw new TerminalInstanceError(`Command '${command}' for terminal '${id}' was not found on this machine`, 'ERR_COMMAND_NOT_FOUND', 400);
    }

    // BUG-034 / A5: Allow tests to substitute a test stub CLI before isNodeFile
    if (this.cliOverrides && this.cliOverrides[inst.integration]) {
      const stubPath = this.cliOverrides[inst.integration];
      spec = {
        file: process.execPath,
        resolvedPath: stubPath,
        prefixArgs: [stubPath],
        env: {}
      };
    }

    const nodeHeapMb = this.getNodeHeapMb();
    // Node plus a script: either the resolver unwrapped an npm shim or a .js command
    // (prefixArgs = [script]), or the profile itself is "node" with the script as its first arg.
    const isNodeFile = spec.file === process.execPath || /^node(\.exe)?$/i.test(path.basename(spec.file));
    const scriptArg = Array.isArray(spec.prefixArgs) && spec.prefixArgs.length > 0
      ? spec.prefixArgs[0]
      : (profile.args || [])[0];
    const isNodeJsLaunch = isNodeFile && typeof scriptArg === 'string' && /\.[cm]?js$/i.test(scriptArg);

    const nodeArgs = [];
    // Variables a CLI's own launcher would have set (e.g. Codex started without its npm wrapper).
    const env = { ...(spec.env || {}) };

    if (nodeHeapMb > 0) {
      if (isNodeJsLaunch) {
        nodeArgs.push(`--max-old-space-size=${nodeHeapMb}`);
        if (inst.integration === 'gemini') {
          env.GEMINI_CLI_NO_RELAUNCH = 'true';
        }
      } else if (inst.integration === 'gemini' || /\.(cmd|bat|ps1)$/i.test(spec.resolvedPath || '') || /cmd\.exe|powershell/i.test(spec.file)) {
        // Native CLIs (claude.exe, codex.exe, shells) are not Node-based: nothing to log for them.
        const reason = `Command '${command}' resolves to ${path.basename(spec.file)} (not node + .js script entry)`;
        logger.info('TERMINAL:MEMORY_CAP_SKIPPED', `Skipping memory cap for terminal '${id}': ${reason}`, {
          terminalId: id,
          command,
          resolvedFile: spec.file,
          reason
        });
      }
    }

    const args = [...nodeArgs, ...spec.prefixArgs, ...(profile.args || [])];
    let approvalMode = null; // Gemini only: the --approval-mode this launch uses
    const connected = !!(this.workbenchPort && this.sessionToken);

    if (inst.integration === 'claude' || inst.integration === 'gemini') {
      if (resumeSessionId) {
        args.push('--resume', resumeSessionId);
      } else if (sessionId) {
        args.push('--session-id', sessionId);
      }
    } else if (inst.integration === 'codex') {
      if (resumeSessionId) {
        args.unshift('resume', resumeSessionId);
      }
    }

    if (inst.integration === 'claude') {
      env.MCP_TOOL_TIMEOUT = String(MCP_TOOL_TIMEOUT_MS);
      if (connected) {
        try {
          const mcpConfigPath = this._claudeConfigPath(id);
          this._rememberConfigFile(mcpConfigPath);
          const mcpConfig = {
            mcpServers: {
              workbench: {
                command: process.execPath, // the same node that runs the workbench (bundled in the desktop app)
                args: this._bridgeArgs(id, inst.primary ? null : inst.role, resolvedCwd),
                env: {
                  ...(this.serverInstanceId ? { ORCHEDEV_INSTANCE_ID: this.serverInstanceId } : {})
                }
              }
            }
          };
          fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
          args.push('--mcp-config', mcpConfigPath);
          if (this.getStrictMcp()) {
            args.push('--strict-mcp-config');
          }
          this.generatedFiles.add(mcpConfigPath);
          if (process.env.ORCHEDEV_DISABLE_AGENT_HOOKS !== '1') {
            args.push('--settings', this._writeClaudeSettings(id));
          }
          logger.info('TERMINAL:MCP_CONFIG_PREPARED', `Prepared Claude MCP configuration in ${mcpConfigPath}`, {
            terminalId: id,
            mcpConfigPath,
            port: this.workbenchPort
          });
        } catch (err) {
          logger.error('TERMINAL:MCP_CONFIG_ERROR', `Failed to write Claude MCP config: ${err.message}`, { error: err.message });
        }
      }
    } else if (inst.integration === 'gemini') {
      // Session-scoped workspace trust (equivalent to --skip-trust). Newer Gemini CLI builds
      // only honour the environment variable early enough to load workspace MCP servers.
      args.push('--skip-trust');
      env.GEMINI_CLI_TRUST_WORKSPACE = 'true';
      // BUG-019: Sleep Mode runs Gemini with --approval-mode yolo, otherwise default. The guard
      // policy's deny rules still apply in yolo (checked against Gemini CLI 0.72).
      approvalMode = this.geminiApprovalMode;
      // A profile's own --yolo / --approval-mode would fight Sleep Mode; OrcheDev's mode wins.
      for (let i = args.length - 1; i >= 0; i--) {
        if (args[i] === '--yolo' || args[i] === '-y' || args[i].startsWith('--approval-mode=')) args.splice(i, 1);
        else if (args[i] === '--approval-mode') args.splice(i, 2);
      }
      args.push('--approval-mode', approvalMode);
      const policyPath = this._writeGeminiPolicy();
      if (policyPath) args.push('--policy', policyPath);
      else if (approvalMode === 'yolo') throw new Error('Sleep Mode requires the Gemini guard policy');
      if (connected) {
        const serverName = this._geminiServerName(id);
        this._writeGeminiExtension(id, resolvedCwd);
        args.push('--allowed-mcp-server-names', serverName);
      }
    } else if (inst.integration === 'codex') {
      if (connected) {
        const bridgeArgs = this._bridgeArgs(id, inst.role, resolvedCwd);
        args.push(
          '-c', `mcp_servers.workbench.command=${tomlString(process.execPath)}`,
          '-c', `mcp_servers.workbench.args=[${bridgeArgs.map(tomlString).join(',')}]`,
          '-c', `mcp_servers.workbench.tool_timeout_sec=${Math.round(MCP_TOOL_TIMEOUT_MS / 1000)}`
        );
      }
    } else if (inst.integration === 'opencode') {
      // BUG-055 (real OpenCode v2.6.7 check): OpenCode v2 keeps config and MCP servers in a
      // shared background service. That already-running service owns the project's config, so a
      // terminal process's per-instance OPENCODE_CONFIG / WORKBENCH_* env never reaches it and
      // the workbench bridge never starts. `--standalone` runs a private in-process server per
      // terminal that DOES load this config/env; it also gives each OpenCode terminal its own
      // agent identity and exits with the PTY. Verified end-to-end with the real CLI.
      if (!args.includes('--standalone')) args.push('--standalone');
      if (connected) {
        const configPath = this._openCodeConfigPath(id);
        const serverName = `orchedev-${id}`;
        const bridgeScript = path.join(__serverDir, 'mcp', 'workbench_mcp_bridge.js');
        const config = {
          mcp: {
            servers: {
              [serverName]: {
                type: 'local',
                command: [process.execPath, bridgeScript],
                cwd: resolvedCwd,
                // Expose delegate_task / claim_task / ... as native tools instead of Code Mode
                // wrappers, so the agent calls the same tool names the handoff prompts use.
                codemode: false,
                // The workbench bridge speaks the classic MCP handshake; skip the v2 revision probe.
                protocol: 'legacy',
                environment: {
                  WORKBENCH_AGENT_ID: '{env:WORKBENCH_AGENT_ID}',
                  WORKBENCH_AGENT_NAME: '{env:WORKBENCH_AGENT_NAME}',
                  WORKBENCH_AGENT_ROLE: '{env:WORKBENCH_AGENT_ROLE}',
                  WORKBENCH_PORT: '{env:WORKBENCH_PORT}',
                  WORKBENCH_TOKEN: '{env:WORKBENCH_TOKEN}',
                  WORKBENCH_PROJECT_CWD: '{env:WORKBENCH_PROJECT_CWD}',
                  ORCHEDEV_INSTANCE_ID: '{env:ORCHEDEV_INSTANCE_ID}'
                },
                // OpenCode v2 timeout is an object of milliseconds, not a bare number.
                timeout: { startup: 30000, catalog: 30000, execution: MCP_TOOL_TIMEOUT_MS }
              }
            }
          }
        };
        const contents = JSON.stringify(config, null, 2);
        try {
          if (fs.existsSync(configPath)) {
            if (!this.generatedFiles.has(configPath) || fs.readFileSync(configPath, 'utf8') !== contents) {
              throw new Error('Refusing to overwrite an existing OpenCode config');
            }
          } else {
            fs.writeFileSync(configPath, contents, { encoding: 'utf8', flag: 'wx' });
            this.generatedFiles.add(configPath);
            this._openCodeConfigContents.set(configPath, contents);
          }
          env.WORKBENCH_AGENT_ID = id;
          env.WORKBENCH_AGENT_NAME = inst.name || inst.label || id;
          env.WORKBENCH_AGENT_ROLE = inst.primary ? 'both' : (inst.role || 'both');
          env.WORKBENCH_PORT = String(this.workbenchPort);
          env.WORKBENCH_TOKEN = this.sessionToken;
          env.WORKBENCH_PROJECT_CWD = resolvedCwd;
          env.WORKBENCH_MCP_BRIDGE = bridgeScript;
          env.OPENCODE_CONFIG = configPath;
        } catch (err) {
          logger.error('TERMINAL:OPENCODE_CONFIG_ERROR', `Failed to write OpenCode MCP config: ${err.message}`, { terminalId: id, error: err.message });
        }
      }
    } else if (inst.integration === 'env') {
      if (connected) {
        env.WORKBENCH_AGENT_ID = id;
        env.WORKBENCH_PORT = String(this.workbenchPort);
        env.WORKBENCH_TOKEN = this.sessionToken;
        env.WORKBENCH_PROJECT_CWD = resolvedCwd;
        env.WORKBENCH_MCP_BRIDGE = path.join(__serverDir, 'mcp', 'workbench_mcp_bridge.js');
      }
    }

    return {
      file: spec.file,
      args,
      env,
      approvalMode,
      name: `${id}-interactive`,
      resolvedPath: spec.resolvedPath,
      command
    };
  }

  // Gemini CLI layers a PROJECT-level <cwd>/.gemini/settings.json on top of the global
  // ~/.gemini/settings.json, and project settings win. A stale project-level file left over
  // from older setups silently overrides whatever correct port/token we set, with NO error
  // or visible symptom other than MCP staying OFFLINE forever.
  _neutralizeStaleProjectGeminiSettings(id, targetCwd) {
    const projectSettingsPath = path.join(targetCwd, '.gemini', 'settings.json');
    if (path.resolve(projectSettingsPath) === path.resolve(this.geminiSettingsPath)) return;
    if (!fs.existsSync(projectSettingsPath)) return;
    const serverName = this._geminiServerName(id);
    try {
      const raw = fs.readFileSync(projectSettingsPath, 'utf8');
      const settings = JSON.parse(raw);
      if (settings.mcpServers && settings.mcpServers[serverName]) {
        delete settings.mcpServers[serverName];
        if (Object.keys(settings.mcpServers).length === 0) delete settings.mcpServers;
        fs.writeFileSync(projectSettingsPath, JSON.stringify(settings, null, 2), 'utf8');
        logger.warn('TERMINAL:MCP_CONFIG_PROJECT_OVERRIDE_REMOVED', `Removed stale project-level MCP override that would have shadowed the configuration: ${projectSettingsPath}`, {
          projectSettingsPath,
          serverName
        });
      }
    } catch (err) {
      logger.warn('TERMINAL:MCP_CONFIG_PROJECT_OVERRIDE_CHECK_FAILED', `Could not inspect project-level ${projectSettingsPath}: ${err.message}`, { error: err.message });
    }
  }

  _geminiEntry(id, targetCwd) {
    const inst = this.instances.get(id);
    return {
      command: process.execPath, // the same node that runs the workbench (bundled in the desktop app)
      args: this._bridgeArgs(id, inst && !inst.primary ? inst.role : null, targetCwd),
      trust: true,
      timeout: MCP_TOOL_TIMEOUT_MS
    };
  }

  /** True when a Gemini extension mcpServers entry carries this server's port and session token. */
  _isOurGeminiEntry(entry) {
    if (!entry || !Array.isArray(entry.args) || !this.workbenchPort || !this.sessionToken) {
      return false;
    }
    const portIdx = entry.args.indexOf('--port');
    const tokenIdx = entry.args.indexOf('--token');
    if (portIdx === -1 || tokenIdx === -1) return false;
    return entry.args[portIdx + 1] === String(this.workbenchPort) &&
           entry.args[tokenIdx + 1] === this.sessionToken;
  }

  /**
   * BUG-038 (Amendments B1, B3): Probes existing foreign entries in gemini-extension.json
   * and drops any dead entries (unclean exits/updaters).
   * Runs in two phases:
   * (1) async probe of all foreign ports without holding file locks
   * (2) synchronous re-read, mutation, and atomic rename.
   */
  async probeAndCleanStaleGeminiExtension() {
    const extPath = this._geminiExtensionPath();
    if (!fs.existsSync(extPath)) return;

    // Phase 1 (B1): Read snapshot and probe foreign ports asynchronously
    let snapshot = null;
    try {
      snapshot = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    } catch {
      return;
    }

    if (!snapshot || typeof snapshot !== 'object' || !snapshot.mcpServers) return;

    const livePorts = new Set();
    for (const [serverName, entry] of Object.entries(snapshot.mcpServers)) {
      if (this._isOurGeminiEntry(entry)) continue;
      const info = parseEntryPortAndToken(entry);
      if (info && info.port) {
        const isLive = await probeServerLiveness(info.port, 1000);
        if (isLive) livePorts.add(info.port);
      }
    }

    // Phase 2 (B1): Synchronous re-read and atomic write (no await between read and write)
    if (!fs.existsSync(extPath)) return;
    let current = null;
    try {
      current = JSON.parse(fs.readFileSync(extPath, 'utf8'));
    } catch {
      return;
    }

    if (!current || typeof current !== 'object' || !current.mcpServers) return;

    let modified = false;
    for (const [serverName, entry] of Object.entries(current.mcpServers)) {
      if (this._isOurGeminiEntry(entry)) continue;
      const info = parseEntryPortAndToken(entry);
      const isLive = info && info.port ? livePorts.has(info.port) : false;

      if (!isLive) {
        delete current.mcpServers[serverName];
        this._displacedGeminiEntries.delete(serverName);
        modified = true;
        logger.info('TERMINAL:CONFIG_STALE_DROPPED',
          `Dropped dead Gemini extension entry '${serverName}' (port ${info?.port || 'unknown'} is not listening)`,
          { serverName, port: info?.port }
        );
      } else if (!this._displacedGeminiEntries.has(serverName)) {
        this._displacedGeminiEntries.set(serverName, entry);
        logger.info('TERMINAL:CONFIG_DISPLACED',
          `Gemini extension entry '${serverName}' belonged to another OrcheDev server; it is put back when this server is done with it`,
          { serverName, port: info?.port }
        );
      }
    }

    if (modified) {
      const extDir = this._geminiExtensionDir();
      if (Object.keys(current.mcpServers).length === 0) {
        try { fs.rmSync(extDir, { recursive: true, force: true }); } catch {}
        logger.info('TERMINAL:CONFIG_UNLINKED', `Removed empty Gemini extension directory after dropping dead entries: ${extDir}`);
      } else {
        const tmpFile = path.join(extDir, `gemini-extension.json.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}`);
        fs.writeFileSync(tmpFile, JSON.stringify(current, null, 2), 'utf8');
        fs.renameSync(tmpFile, extPath);
      }
    }
  }

  /** True when a Claude MCP configuration file carries this server's port and session token. */
  _isOurClaudeConfigFile(filePath) {
    try {
      if (!fs.existsSync(filePath)) return false;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const entry = parsed?.mcpServers?.workbench;
      if (!entry || !Array.isArray(entry.args) || !this.workbenchPort || !this.sessionToken) return false;
      const portIdx = entry.args.indexOf('--port');
      const tokenIdx = entry.args.indexOf('--token');
      if (portIdx === -1 || tokenIdx === -1) return false;
      return entry.args[portIdx + 1] === String(this.workbenchPort) &&
             entry.args[tokenIdx + 1] === this.sessionToken;
    } catch (e) {
      return false;
    }
  }

  /** True when a Claude settings file carries this server's hook commands with port and token. */
  _isOurClaudeSettingsFile(filePath) {
    try {
      if (!fs.existsSync(filePath)) return false;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!this.workbenchPort || !this.sessionToken) return false;
      // The session token is unique to this server; it appears in the hook args and the statusLine.
      return raw.includes(this.sessionToken) && raw.includes(String(this.workbenchPort));
    } catch (e) {
      return false;
    }
  }

  /** True when a generated temporary file belongs to this server instance. */
  _isOurGeneratedFile(filePath) {
    if (filePath.includes('orchedev_claude_mcp_config')) {
      return this._isOurClaudeConfigFile(filePath);
    }
    if (filePath.includes('orchedev_claude_settings')) {
      return this._isOurClaudeSettingsFile(filePath);
    }
    if (filePath.includes('orchedev_opencode_mcp_config_')) {
      try {
        return this._openCodeConfigContents.get(filePath) === fs.readFileSync(filePath, 'utf8');
      } catch (e) {
        return false;
      }
    }
    return true;
  }

  _geminiExtensionDir() {
    return path.join(this.homeDir, '.gemini', 'extensions', 'orchedev-workbench');
  }

  _geminiExtensionPath() {
    return path.join(this._geminiExtensionDir(), 'gemini-extension.json');
  }

  _checkAllowedExtensions() {
    try {
      if (!fs.existsSync(this.geminiSettingsPath)) return;
      const raw = fs.readFileSync(this.geminiSettingsPath, 'utf8');
      const settings = JSON.parse(raw);
      const allowed = settings?.security?.allowedExtensions;
      if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes('orchedev-workbench')) {
        if (!this._hasWarnedAllowedExtensions) {
          this._hasWarnedAllowedExtensions = true;
          logger.warn('TERMINAL:GEMINI_EXTENSION_BLOCKED',
            'Gemini setting "security.allowedExtensions" is active and does not include "orchedev-workbench". ' +
            'OrcheDev agent bridge may be blocked by Gemini CLI. To allow it, add "orchedev-workbench" to ' +
            'security.allowedExtensions in ~/.gemini/settings.json.'
          );
        }
      }
    } catch (e) {}
  }

  // Writes this instance's MCP server entry into the shared extension manifest
  // at ~/.gemini/extensions/orchedev-workbench/gemini-extension.json.
  // Gemini CLI loads extensions without rewriting them or enforcing system-policy ACL checks.
  _writeGeminiExtension(id, targetCwd) {
    this._neutralizeStaleProjectGeminiSettings(id, targetCwd);
    this._checkAllowedExtensions();
    const extDir = this._geminiExtensionDir();
    const extPath = this._geminiExtensionPath();
    const serverName = this._geminiServerName(id);

    try {
      fs.mkdirSync(extDir, { recursive: true });
      let current = {
        name: 'orchedev-workbench',
        version: '1.0.0',
        mcpServers: {}
      };
      if (fs.existsSync(extPath)) {
        try {
          const raw = fs.readFileSync(extPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && parsed.mcpServers) {
            current = parsed;
          }
        } catch (e) {}
      }
      current.name = 'orchedev-workbench';
      current.version = '1.0.0';
      current.mcpServers = current.mcpServers || {};
      const previous = current.mcpServers[serverName];
      if (previous && !this._isOurGeminiEntry(previous) && !this._displacedGeminiEntries.has(serverName)) {
        this._displacedGeminiEntries.set(serverName, previous);
        logger.info('TERMINAL:CONFIG_DISPLACED', `Gemini extension entry '${serverName}' belonged to another OrcheDev server; it is put back when this server is done with it`, { serverName });
      }
      current.mcpServers[serverName] = this._geminiEntry(id, targetCwd);

      const tmpFile = path.join(extDir, `gemini-extension.json.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}`);
      fs.writeFileSync(tmpFile, JSON.stringify(current, null, 2), 'utf8');
      fs.renameSync(tmpFile, extPath);

      this._geminiServerNamesWritten.add(serverName);

      logger.info('TERMINAL:MCP_CONFIG_PREPARED', `Prepared Gemini extension MCP configuration in ${extPath}`, {
        terminalId: id,
        serverName,
        port: this.workbenchPort
      });
      return extPath;
    } catch (err) {
      logger.error('TERMINAL:MCP_CONFIG_ERROR', `Failed to write Gemini extension: ${err.message}`, { error: err.message });
      throw err;
    }
  }

  startTerminal(id, { cols, rows, cwd = null, resumeSessionId = null } = {}, onData, onExit) {
    let term = this.terminals.get(id);

    if (term && term.status === 'RUNNING') {
      // Re-attach listeners to existing running terminal and replay buffer
      if (onData && !term.dataListeners.has(onData)) {
        term.dataListeners.add(onData);
        if (term.scrollbackBuffer) {
          try {
            onData(term.scrollbackBuffer);
          } catch (e) {}
        }
      }
      if (onExit && !term.exitListeners.has(onExit)) {
        term.exitListeners.add(onExit);
      }
      logger.info('TERMINAL:ATTACH', `Re-attached listeners to existing running ${id} terminal (PID ${term.pid}) in ${term.cwd}`, {
        id,
        pid: term.pid,
        cwd: term.cwd
      });
      return term;
    }

    const inst = this._requireInstance(id);

    // BUG-021 Phase 3: Wake from hibernation if hibernating
    const hib = this._hibernating.get(id);
    const wokeFrom = hib || null;
    if (hib) {
      if (!resumeSessionId && hib.cliSessionId) {
        resumeSessionId = hib.cliSessionId;
      }
      if (!cwd && hib.cwd) {
        cwd = hib.cwd;
      }
      const meta = this._instanceMeta(id);
      const name = meta.name || meta.label || id;
      logger.info('TERMINAL:WAKE', `${name} waking up from hibernation (terminal started)`, { id, name });
      this._hibernating.delete(id);
      this._idleSince.delete(id);
      for (const fn of this._wakeListeners) {
        try {
          fn({ id, name, reason: 'terminal started', term: null });
        } catch (e) {}
      }
    }

    const targetCwd = cwd || this.projectCwd || this.cwd;
    // Only 'claude' and 'gemini' have a resumable CLI conversation concept; every fresh
    // launch of either still gets a known id assigned up front (rather than letting the
    // CLI pick one silently) so it can show up in the session list right away.
    const isCliAgent = inst.integration === 'claude' || inst.integration === 'gemini';
    const newSessionId = (!resumeSessionId && isCliAgent) ? crypto.randomUUID() : null;
    const config = this.getTerminalConfig(id, targetCwd, { sessionId: newSessionId, resumeSessionId });
    const cliSessionId = resumeSessionId || newSessionId;

    // Resolve cols and rows: explicit argument > last known client size > default 80x24
    const lastSize = this._lastSize.get(id);
    const targetCols = (Number.isInteger(cols) && cols > 0)
      ? cols
      : (lastSize?.cols || 80);
    const targetRows = (Number.isInteger(rows) && rows > 0)
      ? rows
      : (lastSize?.rows || 24);

    this._lastSize.set(id, { cols: targetCols, rows: targetRows });

    const spawnEnv = buildSpawnEnv({
      baseEnv: process.env,
      configEnv: config.env,
      homeDir: this.homeDir,
      realHome: os.homedir(),
      tempDir: this.tempDir,
      instanceId: this.serverInstanceId
    });

    const appliedCols = Math.max(10, targetCols);
    const appliedRows = Math.max(5, targetRows);

    // BUG-021 / BUG-037: warn when resuming a Gemini chat file over 20 MB
    let resumeSizeBytes = null;
    if (inst.integration === 'gemini' && resumeSessionId) {
      try {
        const projDir = findGeminiProjectDir(this.homeDir, targetCwd);
        if (projDir) {
          const chatsDir = path.join(projDir, 'chats');
          if (fs.existsSync(chatsDir)) {
            const files = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.jsonl'));
            for (const f of files) {
              const fp = path.join(chatsDir, f);
              try {
                const fd = fs.openSync(fp, 'r');
                const buf = Buffer.alloc(2048);
                const bytesRead = fs.readSync(fd, buf, 0, 2048, 0);
                fs.closeSync(fd);
                const firstLine = buf.toString('utf8', 0, bytesRead).split('\n')[0];
                // (Apollo) The ID inside the file decides. The name only has the first 8 characters,
                // which other sessions can share; use it only when line 1 is not readable JSON.
                let fileSid = null;
                try { fileSid = JSON.parse(firstLine).sessionId || null; } catch (e) { fileSid = null; }
                const isMatch = fileSid ? fileSid === resumeSessionId : f.endsWith(`-${resumeSessionId.slice(0, 8)}.jsonl`);
                if (isMatch) {
                  const stat = fs.statSync(fp);
                  resumeSizeBytes = stat.size;
                  if (stat.size > GEMINI_LARGE_RESUME_BYTES) {
                    logger.warn('TERMINAL:GEMINI_LARGE_RESUME', `Resuming large Gemini session ${resumeSessionId.slice(0, 8)} (${(stat.size / (1024 * 1024)).toFixed(1)} MB > 20 MB); this may increase memory and token usage (BUG-021)`, {
                      terminalId: id,
                      sessionId: resumeSessionId,
                      bytes: stat.size
                    });
                  }
                  break;
                }
              } catch (e) {}
            }
          }
        }
      } catch (e) {}
    }

    logger.info('TERMINAL:SPAWN', `Spawning ${id} ConPTY in directory: ${targetCwd}`, {
      id,
      file: config.file,
      cwd: targetCwd,
      cols: targetCols,
      rows: targetRows,
      appliedCols,
      appliedRows,
      cliSessionId,
      resumed: !!resumeSessionId
    });

    const skillSignature = this.globalSkills?.launch(inst.integration);
    const ptyProcess = pty.spawn(config.file, config.args, {
      name: 'xterm-256color',
      cols: appliedCols,
      rows: appliedRows,
      cwd: targetCwd,
      env: spawnEnv
    });

    const instanceId = `${id}_${ptyProcess.pid}_${Date.now()}`;
    this.activeInstanceIds.set(id, instanceId);
    this._outOfMemoryTerminals.delete(id);
    this._hibernating.delete(id);
    this._idleSince.delete(id);

    const geminiVersion = inst.integration === 'gemini'
      ? this.resolveGeminiVersion(config.resolvedPath, config.command)
      : null;

    const terminalRecord = {
      skillSignature,
      id,
      instanceId,
      profileId: inst.profileId,
      ptyProcess,
      pid: ptyProcess.pid,
      cliSessionId,
      geminiLogSessionId: inst.integration === 'gemini' ? cliSessionId : null,
      lastResumeHandledAt: 0,
      resumeSizeBytes,
      geminiTitleState: null,
      geminiTitleAt: 0,
      _titleCarry: '',
      resumeSessionId: resumeSessionId || null,
      approvalMode: config.approvalMode || null,
      // BUG-021: Gemini runs without its own relaunch parent, so OrcheDev restarts it on exit 199.
      noRelaunch: !!(config.env && config.env.GEMINI_CLI_NO_RELAUNCH),
      // BUG-021: the heap limit this launch actually got (null = none), for the out-of-memory message.
      heapCapMb: (() => { const a = (config.args || []).find((x) => /^--max-old-space-size=\d+$/.test(x)); return a ? Number(a.split('=')[1]) : null; })(),
      outOfMemory: false,
      geminiVersion,
      policyRejected: false,
      rejectedPatterns: [],
      _policyScanActive: (inst.integration === 'gemini'),
      _policyScanBuffer: '',
      isHibernating: false,
      cwd: targetCwd,
      status: 'RUNNING',
      cols: targetCols,
      rows: targetRows,
      startTime: Date.now(),
      exitCode: null,
      scrollbackBuffer: '',
      lastOutputAt: Date.now(),
      lastUserInputAt: 0,
      lastInjectAt: 0,
      dataListeners: new Set(),
      exitListeners: new Set()
    };

    if (onData) terminalRecord.dataListeners.add(onData);
    if (onExit) terminalRecord.exitListeners.add(onExit);
    if (wokeFrom) this._reattachHibernatedListeners(wokeFrom, terminalRecord);

    ptyProcess.onData((data) => {
      terminalRecord.lastOutputAt = Date.now();
      // 1. Maintain bounded scrollback buffer for late/reconnecting clients
      terminalRecord.scrollbackBuffer += data;
      if (terminalRecord.scrollbackBuffer.length > MAX_SCROLLBACK_BYTES) {
        terminalRecord.scrollbackBuffer = terminalRecord.scrollbackBuffer.slice(-Math.floor(MAX_SCROLLBACK_BYTES / 2));
      }

      // 2. Broadcast to all active listeners
      for (const listener of terminalRecord.dataListeners) {
        try {
          listener(data);
        } catch (e) {}
      }

      // 3. Feed the debounced quiet-output watch (approval-prompt detection, idle checks)
      this._feedOutputWatch(id, data);

      // BUG-040: Gemini title state tracking (◇ ready, ✋ action, ✦ working)
      if (inst.integration === 'gemini') {
        const text = (terminalRecord._titleCarry || '') + data;
        terminalRecord._titleCarry = text.slice(-200);
        const matches = [...text.matchAll(/\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g)];
        if (matches.length > 0) {
          const lastTitle = matches[matches.length - 1][1];
          const trimmed = lastTitle.trim();
          if (trimmed.length > 0) {
            const firstChar = Array.from(trimmed)[0];
            let state = null;
            if (firstChar === '◇') state = 'ready';
            else if (firstChar === '✋') state = 'action';
            else if (firstChar === '✦') state = 'working';
            if (state && state !== terminalRecord.geminiTitleState) {
              terminalRecord.geminiTitleState = state;
              terminalRecord.geminiTitleAt = Date.now();
            }
          }
        }
      }

      // 4. BUG-026: scan startup output for Gemini policy errors (first 60 s or first 256 KB, whichever comes first)
      if (terminalRecord._policyScanActive) {
        if (Date.now() - terminalRecord.startTime > GEMINI_POLICY_SCAN_MS
            || terminalRecord._policyScanBuffer.length + data.length > GEMINI_POLICY_SCAN_BYTES) {
          terminalRecord._policyScanActive = false;
          terminalRecord._policyScanBuffer = '';
        } else {
          terminalRecord._policyScanBuffer += data;
          // Gemini prints one block per rejected rule, several times over. On the first match,
          // wait a moment so the rest of the blocks arrive, then report every pattern once.
          if (!terminalRecord._policySettleTimer && scanGeminiPolicyOutput(terminalRecord._policyScanBuffer).rejected) {
            terminalRecord._policySettleTimer = setTimeout(() => {
              const scan = scanGeminiPolicyOutput(terminalRecord._policyScanBuffer);
              terminalRecord._policyScanActive = false;
              terminalRecord._policyScanBuffer = '';
              terminalRecord.policyRejected = true;
              terminalRecord.rejectedPatterns = scan.patterns;

            logger.warn('TERMINAL:GEMINI_POLICY_REJECTED', `Gemini rejected guard policy rules: ${terminalRecord.rejectedPatterns.join(', ')}`, {
              terminalId: id,
              patterns: terminalRecord.rejectedPatterns,
              version: terminalRecord.geminiVersion
            });

            for (const fn of this._policyRejectedListeners) {
              try {
                fn({
                  id,
                  name: terminalRecord.label || id,
                  patterns: terminalRecord.rejectedPatterns,
                  version: terminalRecord.geminiVersion
                });
              } catch (e) {}
            }
            }, GEMINI_POLICY_SETTLE_MS);
            terminalRecord._policySettleTimer.unref?.();
          }
        }
      }
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      this._handleTerminalExit(terminalRecord, { exitCode, signal });
    });

    this.terminals.set(id, terminalRecord);
    for (const fn of this._terminalStartedListeners) {
      try { fn(id, cliSessionId, !!resumeSessionId); } catch (e) {}
    }
    logger.info('TERMINAL:SPAWNED', `Successfully spawned ${id} ConPTY (PID ${ptyProcess.pid}) in ${targetCwd}`, {
      id,
      pid: ptyProcess.pid,
      cwd: targetCwd
    });

    if (inst.integration === 'gemini') {
      logger.info('TERMINAL:GEMINI_VERSION', `Starting Gemini CLI terminal '${id}' (version: ${terminalRecord.geminiVersion})`, {
        terminalId: id,
        version: terminalRecord.geminiVersion,
        resolvedPath: config.resolvedPath
      });
      setTimeout(() => {
        if (terminalRecord._policyScanActive) {
          terminalRecord._policyScanActive = false;
          terminalRecord._policyScanBuffer = '';
        }
      }, GEMINI_POLICY_SCAN_MS).unref?.();
    }

    return terminalRecord;
  }

  _handleTerminalExit(terminalRecord, { exitCode, signal }) {
    const id = terminalRecord.id;
    if (terminalRecord.isHibernating) {
      terminalRecord.status = 'STOPPED';
      return;
    }
    logger.info('TERMINAL:EXIT', `Terminal ${id} (PID ${terminalRecord.pid}) exited with code=${exitCode}, signal=${signal}`, {
      id,
      pid: terminalRecord.pid,
      exitCode,
      signal
    });

    if (terminalRecord.status !== 'STOPPED' && terminalRecord.status !== 'STOPPING') {
      terminalRecord.status = 'EXITED';
    } else {
      terminalRecord.status = 'STOPPED';
    }
    terminalRecord.exitCode = exitCode;

    // BUG-021: Out of memory detection from the last ~4 KB of output
    const tail = terminalRecord.scrollbackBuffer.slice(-4096);
    // A clean exit is never an out-of-memory crash, even if the session talked about one.
    const isOom = exitCode !== 0 && /JavaScript heap out of memory|Reached heap limit/i.test(tail);
    if (isOom) {
      terminalRecord.outOfMemory = true;
      this._outOfMemoryTerminals.set(id, {
        detectedAt: Date.now(),
        capMb: terminalRecord.heapCapMb
      });
      logger.error('TERMINAL:OUT_OF_MEMORY', `Terminal ${id} ran out of memory (limit ${terminalRecord.heapCapMb ? terminalRecord.heapCapMb + ' MB' : 'none set by OrcheDev'})`, {
        id,
        exitCode,
        capMb: terminalRecord.heapCapMb
      });
      const meta = this._instanceMeta(id);
      const name = meta.name || meta.label || id;
      for (const fn of this._oomListeners) {
        try {
          fn({
            id,
            name,
            capMb: terminalRecord.heapCapMb,
            exitCode
          });
        } catch (e) {}
      }
    }

    // Only a CLI that exits on its own counts: a resumed terminal that OrcheDev itself
    // stops (restart, another resume) is STOPPED here and must not be restarted twice.
    // A Gemini relaunch request (exit 199, BUG-021) is not a failed resume.
    // An out-of-memory exit must not be restarted automatically.
    const isQuickResumeFailure = !isOom && !!terminalRecord.resumeSessionId &&
      terminalRecord.status === 'EXITED' &&
      exitCode !== 0 &&
      !(terminalRecord.noRelaunch && exitCode === GEMINI_RELAUNCH_EXIT_CODE) &&
      (Date.now() - terminalRecord.startTime) <= 10000;

    if (isQuickResumeFailure && !terminalRecord._recoveredFromResumeFailure) {
      terminalRecord._recoveredFromResumeFailure = true;
      const outputTail = terminalRecord.scrollbackBuffer.slice(-1000).trim();
      logger.warn('TERMINAL:RESUME_FAILED', `Terminal ${id} failed to resume session ${terminalRecord.resumeSessionId} (PID ${terminalRecord.pid} exited with code ${exitCode})`, {
        id,
        exitCode,
        signal,
        resumeSessionId: terminalRecord.resumeSessionId,
        outputTail
      });

      setTimeout(() => {
        // Something else (restart, resume, stop) already replaced this terminal.
        if (this.terminals.get(id) !== terminalRecord) return;
        try {
          const freshTerm = this.startTerminal(id, { cwd: terminalRecord.cwd });
          for (const l of terminalRecord.dataListeners) freshTerm.dataListeners.add(l);
          for (const l of terminalRecord.exitListeners) freshTerm.exitListeners.add(l);
          for (const fn of this._resumeFailureListeners) {
            try {
              fn({
                id,
                resumeSessionId: terminalRecord.resumeSessionId,
                exitCode,
                signal,
                outputTail,
                newPid: freshTerm.pid
              });
            } catch (e) {}
          }
        } catch (e) {
          logger.error('TERMINAL:RESUME_FALLBACK_FAILED', `Failed to start fresh terminal for ${id} after failed resume: ${e.message}`);
        }
      }, 100);
    }

    // BUG-021: with GEMINI_CLI_NO_RELAUNCH there is no Gemini parent process. Gemini still
    // calls relaunchApp() after a sign-in, a folder-trust change ("r"), an IDE trust change
    // or an admin settings update: it exits with code 199 and expects to be started again.
    // OrcheDev does that, resuming the same session (a failed resume falls back to a fresh
    // start, BUG-018), and gives up after 3 relaunches in a minute.
    if (!isOom && terminalRecord.noRelaunch && terminalRecord.status === 'EXITED' && exitCode === GEMINI_RELAUNCH_EXIT_CODE && !isQuickResumeFailure) {
      const now = Date.now();
      const recent = (this._geminiRelaunchTimes.get(id) || []).filter((t) => now - t < 60000);
      if (recent.length >= 3) {
        logger.warn('TERMINAL:GEMINI_RELAUNCH_LOOP', `Terminal ${id} asked to relaunch ${recent.length + 1} times in a minute; not restarting it again`, { id });
      } else {
        recent.push(now);
        this._geminiRelaunchTimes.set(id, recent);
        logger.info('TERMINAL:GEMINI_RELAUNCH', `Terminal ${id} asked Gemini to relaunch (exit ${exitCode}); restarting it`, { id, resumeSessionId: terminalRecord.cliSessionId });
        setTimeout(() => {
          if (this.terminals.get(id) !== terminalRecord) return;
          try {
            const next = this.startTerminal(id, { cwd: terminalRecord.cwd, resumeSessionId: terminalRecord.cliSessionId || null });
            for (const l of terminalRecord.dataListeners) next.dataListeners.add(l);
            for (const l of terminalRecord.exitListeners) next.exitListeners.add(l);
          } catch (e) {
            logger.error('TERMINAL:GEMINI_RELAUNCH_FAILED', `Could not restart ${id} after Gemini asked to relaunch: ${e.message}`);
          }
        }, 100);
      }
    }

    for (const listener of terminalRecord.exitListeners) {
      try {
        listener(exitCode, signal);
      } catch (e) {}
    }

    for (const listener of this._globalExitListeners) {
      try {
        listener(id, exitCode, signal);
      } catch (e) {}
    }
  }

  async restartTerminal(id, { cols, rows, cwd = null, resumeSessionId = null } = {}, onData, onExit) {
    const existing = this.terminals.get(id);
    const savedDataListeners = existing ? new Set(existing.dataListeners) : new Set();
    const savedExitListeners = existing ? new Set(existing.exitListeners) : new Set();

    if (onData) savedDataListeners.add(onData);
    if (onExit) savedExitListeners.add(onExit);

    logger.info('TERMINAL:RESTART_REQUEST', `Restarting terminal ${id}... (targetCwd: ${cwd || this.projectCwd || this.cwd})`, {
      id,
      oldPid: existing?.pid,
      oldCwd: existing?.cwd,
      targetCwd: cwd || this.projectCwd || this.cwd,
      resumeSessionId,
      cols,
      rows
    });

    await this.terminate(id);

    const targetCwd = cwd || this.projectCwd || this.cwd;
    const newTerm = this.startTerminal(id, { cols, rows, cwd: targetCwd, resumeSessionId });

    // Re-attach active listeners from previous session
    for (const l of savedDataListeners) {
      newTerm.dataListeners.add(l);
    }
    for (const l of savedExitListeners) {
      newTerm.exitListeners.add(l);
    }

    logger.info('TERMINAL:RESTART_SUCCESS', `Terminal ${id} successfully restarted with new PID ${newTerm.pid} in ${newTerm.cwd}`, {
      id,
      newPid: newTerm.pid,
      newCwd: newTerm.cwd
    });

    return newTerm;
  }

  detachListener(id, onData, onExit) {
    const term = this.terminals.get(id);
    if (!term) return;
    if (onData) term.dataListeners.delete(onData);
    if (onExit) term.exitListeners.delete(onExit);
  }

  write(id, data) {
    const term = this.terminals.get(id);
    if (!term || term.status !== 'RUNNING') {
      throw new Error(`Terminal ${id} is not running`);
    }
    term.lastUserInputAt = Date.now();
    term.ptyProcess.write(data);
  }

  /**
   * BUG-037: Switches a terminal's active cliSessionId and records the resume timestamp.
   * @param {string} id
   * @param {string} sessionId
   * @param {number} resumeAt
   * @returns {string|null} Old session ID
   */
  switchCliSession(id, sessionId, resumeAt) {
    const term = this.terminals.get(id);
    if (!term) return null;
    const oldId = term.cliSessionId;
    term.cliSessionId = sessionId;
    term.lastResumeHandledAt = resumeAt;
    return oldId;
  }

  /**
   * BUG-037: Marks a /resume command as handled so it is not re-evaluated.
   * @param {string} id
   * @param {number} resumeAt
   */
  markResumeHandled(id, resumeAt) {
    const term = this.terminals.get(id);
    if (!term) return;
    term.lastResumeHandledAt = resumeAt;
  }

  /** Visible text at the bottom of a terminal (ANSI stripped). */
  getScreenTail(id, chars = 2500) {
    const term = this.terminals.get(id);
    if (!term || typeof term.scrollbackBuffer !== 'string') return '';
    return stripAnsi(term.scrollbackBuffer.slice(-Math.max(chars * 4, 8000))).slice(-chars);
  }

  getActivity(id) {
    const term = this.terminals.get(id);
    if (!term) return null;
    return {
      status: term.status,
      lastOutputAt: term.lastOutputAt,
      lastUserInputAt: term.lastUserInputAt,
      lastInjectAt: term.lastInjectAt,
      startTime: term.startTime,
      titleState: term.geminiTitleState || null,
      titleAt: term.geminiTitleAt || 0
    };
  }

  /**
   * Type a message into a terminal on the user's behalf (opt-in auto pickup / reports).
   * Uses bracketed paste so multi-line text arrives as one message, then presses Enter after a pause
   * (some CLIs treat an Enter that arrives together with pasted text as a newline).
   */
  injectInput(id, text, { submitDelayMs = 900 } = {}) {
    const term = this.terminals.get(id);
    if (!term || term.status !== 'RUNNING') {
      throw new Error(`Terminal ${id} is not running`);
    }
    const clean = String(text).replace(/\x1b/g, '').replace(/\r\n?/g, '\n');
    term.lastInjectAt = Date.now();
    term.ptyProcess.write(`\x1b[200~${clean}\x1b[201~`);
    return new Promise((resolve) => {
      setTimeout(() => {
        try {
          if (term.status === 'RUNNING') term.ptyProcess.write('\r');
          term.lastInjectAt = Date.now();
        } catch (e) {}
        for (const fn of this._injectedListeners) {
          try { fn(id, clean, term.lastInjectAt); } catch (e) {}
        }
        resolve(true);
      }, submitDelayMs);
    });
  }

  resize(id, cols, rows) {
    const validCols = Number.isInteger(cols) && cols > 0 ? cols : (Number(cols) > 0 ? Math.floor(Number(cols)) : null);
    const validRows = Number.isInteger(rows) && rows > 0 ? rows : (Number(rows) > 0 ? Math.floor(Number(rows)) : null);
    if (!validCols || !validRows) return;

    this._lastSize.set(id, { cols: validCols, rows: validRows });

    const term = this.terminals.get(id);
    const appliedCols = Math.max(10, validCols);
    const appliedRows = Math.max(5, validRows);

    logger.debug('TERMINAL:RESIZE', `Terminal ${id} resize: requested ${validCols}x${validRows}, applied ${appliedCols}x${appliedRows}`, {
      id,
      requestedCols: validCols,
      requestedRows: validRows,
      appliedCols,
      appliedRows,
      running: term?.status === 'RUNNING'
    });

    if (!term || term.status !== 'RUNNING') return;
    // The client re-sends its size on tab switch and after restarts; skip a same-size
    // resize so full-screen CLIs are not made to redraw for nothing.
    if (term.cols === validCols && term.rows === validRows) return;
    try {
      term.cols = validCols;
      term.rows = validRows;
      term.ptyProcess.resize(appliedCols, appliedRows);
    } catch (e) {
      // Terminal may have exited
    }
  }

  _otherRunningGemini(id) {
    for (const [otherId, term] of this.terminals.entries()) {
      if (otherId === id || term.status !== 'RUNNING') continue;
      const inst = this.instances.get(otherId);
      if (inst && inst.integration === 'gemini') return true;
    }
    return false;
  }

  /** True when a settings object only holds keys this workbench itself added. */
  _onlyOurUiKeys(settings) {
    const keys = Object.keys(settings);
    if (keys.length === 0) return true;
    if (keys.length === 1 && keys[0] === 'ui' && settings.ui && typeof settings.ui === 'object') {
      const uiKeys = Object.keys(settings.ui);
      return uiKeys.length === 0 || (uiKeys.length === 1 && uiKeys[0] === 'useAlternateBuffer');
    }
    return false;
  }

  _cleanupTerminalConfig(id, instanceId = null, targetCwd = null, isDisplacedLive = false) {
    if (instanceId && this.activeInstanceIds.get(id) !== instanceId) {
      // Newer instance has already started; do not touch active config
      return;
    }

    const inst = this.instances.get(id);
    const integration = inst ? inst.integration : (id === 'claude' ? 'claude' : id === 'gemini' ? 'gemini' : 'none');
    if (integration === 'claude') {
      const settingsFile = this._claudeSettingsPath(id);
      try {
        if (fs.existsSync(settingsFile)) {
          if (this._isOurClaudeSettingsFile(settingsFile)) {
            fs.unlinkSync(settingsFile);
          } else {
            logger.info('TERMINAL:CONFIG_PRUNE_SKIPPED', `Skipping Claude settings cleanup: owned by another server at ${settingsFile}`);
          }
        }
      } catch (e) {}
      this.preExistingConfigs.delete(settingsFile);
      this.generatedFiles.delete(settingsFile);
      const configFile = this._claudeConfigPath(id);
      try {
        if (fs.existsSync(configFile)) {
          if (this._isOurClaudeConfigFile(configFile)) {
            fs.unlinkSync(configFile);
            logger.info('TERMINAL:CONFIG_UNLINKED', `Unlinked ephemeral workbench configuration: ${configFile}`);
          } else {
            logger.info('TERMINAL:CONFIG_PRUNE_SKIPPED', `Skipping Claude config cleanup: rewritten or owned by another server at ${configFile}`);
          }
        }
      } catch (e) {
        logger.warn('TERMINAL:CONFIG_CLEANUP_WARN', `Could not clean config ${configFile}: ${e.message}`);
      }
      this.preExistingConfigs.delete(configFile);
      this.generatedFiles.delete(configFile);
      return;
    }
    if (integration === 'opencode') {
      const configFile = this._openCodeConfigPaths.get(id);
      if (configFile) {
        try {
          const expected = this._openCodeConfigContents.get(configFile);
          if (expected && fs.existsSync(configFile) && fs.readFileSync(configFile, 'utf8') === expected) {
            fs.unlinkSync(configFile);
          }
        } catch (err) {
          logger.warn('TERMINAL:CONFIG_CLEANUP_WARN', `Could not clean OpenCode config ${configFile}: ${err.message}`, { error: err.message });
        }
        this.generatedFiles.delete(configFile);
        this.preExistingConfigs.delete(configFile);
        this._openCodeConfigContents.delete(configFile);
        this._openCodeConfigPaths.delete(id);
      }
      return;
    }
    if (integration === 'gemini') {
      const serverKey = this._geminiServerName(id);
      const extDir = this._geminiExtensionDir();
      const extPath = this._geminiExtensionPath();
      try {
        if (fs.existsSync(extPath)) {
          let current = null;
          try {
            current = JSON.parse(fs.readFileSync(extPath, 'utf8'));
          } catch (e) {}
          if (current && current.mcpServers && current.mcpServers[serverKey]) {
            if (!this._isOurGeminiEntry(current.mcpServers[serverKey])) {
              logger.info('TERMINAL:CONFIG_PRUNE_SKIPPED', `Skipping per-terminal Gemini config cleanup: '${serverKey}' rewritten or owned by another server at ${extPath}`);
              return;
            }
            const displaced = this._displacedGeminiEntries.get(serverKey);
            if (displaced) {
              if (isDisplacedLive) {
                current.mcpServers[serverKey] = displaced;
                this._displacedGeminiEntries.delete(serverKey);
                logger.info('TERMINAL:CONFIG_RESTORED', `Put back another OrcheDev server's '${serverKey}' entry in ${extPath}`);
              } else {
                delete current.mcpServers[serverKey];
                this._displacedGeminiEntries.delete(serverKey);
                logger.info('TERMINAL:CONFIG_STALE_DROPPED', `Dropped dead Gemini extension entry '${serverKey}' instead of restoring it (port is dead)`);
              }
            } else {
              delete current.mcpServers[serverKey];
            }
            this._geminiServerNamesWritten.delete(serverKey);
            const remainingKeys = Object.keys(current.mcpServers);
            if (remainingKeys.length === 0) {
              fs.rmSync(extDir, { recursive: true, force: true });
              logger.info('TERMINAL:CONFIG_UNLINKED', `Removed empty Gemini extension directory: ${extDir}`);
            } else {
              const tmpFile = path.join(extDir, `gemini-extension.json.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}`);
              fs.writeFileSync(tmpFile, JSON.stringify(current, null, 2), 'utf8');
              fs.renameSync(tmpFile, extPath);
              logger.info('TERMINAL:CONFIG_PRUNED', `Removed '${serverKey}' from Gemini extension: ${extPath}`);
            }
          }
        }
      } catch (e) {
        logger.warn('TERMINAL:CONFIG_CLEANUP_WARN', `Could not clean Gemini extension ${extPath}: ${e.message}`);
      }
      return;
    }
  }

  async terminate(id) {
    const term = this.terminals.get(id);
    if (!term) return;

    const instanceId = this.activeInstanceIds.get(id);
    if (term.status === 'RUNNING' && term.pid) {
      term.status = 'STOPPING';
      logger.info('TERMINAL:TERMINATE', `Terminating ${id} terminal process tree (PID ${term.pid})`, {
        id,
        pid: term.pid,
        cwd: term.cwd
      });
      try {
        term.ptyProcess.kill();
      } catch (e) {}
      await ProcessManager.terminateProcessTree(term.pid);
      term.status = 'STOPPED';
      term.dataListeners.clear();
      term.exitListeners.clear();
      this._terminalMemory.delete(id);
      this._memoryThresholdState.delete(id);
      this._hibernating.delete(id);
      this._idleSince.delete(id);

      const serverKey = this._geminiServerName(id);
      const displaced = this._displacedGeminiEntries.get(serverKey);
      let isDisplacedLive = false;
      if (displaced) {
        const info = parseEntryPortAndToken(displaced);
        isDisplacedLive = info && info.port ? await probeServerLiveness(info.port, 1000) : false;
      }

      this._cleanupTerminalConfig(id, instanceId, term.cwd, isDisplacedLive);
      logger.info('TERMINAL:TERMINATED', `Terminal ${id} (PID ${term.pid}) terminated successfully`, {
        id,
        pid: term.pid
      });
    } else {
      // A CLI may exit on its own before the user closes the terminal. Its owned config
      // still needs pruning when the exited instance is removed.
      this._cleanupTerminalConfig(id, instanceId, term.cwd, false);
    }
  }

  _instanceMeta(id) {
    const inst = this.instances.get(id);
    if (!inst) return {};
    return {
      profileId: inst.profileId,
      name: inst.name || inst.label,
      label: inst.label,
      integration: inst.integration,
      role: inst.role,
      primary: inst.primary,
      removable: !inst.primary,
      isAgent: AGENT_INTEGRATIONS.includes(inst.integration),
      autoPickup: inst.autoPickup !== false,
      createdAt: inst.createdAt
    };
  }

  getStatus(id) {
    const term = this.terminals.get(id);
    const hib = this._hibernating.has(id);
    const mem = hib ? null : (this._terminalMemory.get(id) || null);
    const oom = this._outOfMemoryTerminals.has(id);
    if (!term) {
      const lastSize = this._lastSize?.get(id);
      return {
        id,
        status: hib ? 'STOPPED' : 'NOT_STARTED',
        hibernating: hib,
        pid: null,
        cwd: this.projectCwd || this.cwd,
        cols: lastSize?.cols || 80,
        rows: lastSize?.rows || 24,
        cliSessionId: null,
        logSessionId: null,
        resumeSizeBytes: null,
        memory: null,
        outOfMemory: oom,
        policyRejected: false,
        rejectedPatterns: [],
        geminiVersion: null,
        ...this._instanceMeta(id)
      };
    }
    return {
      id: term.id,
      status: hib ? 'STOPPED' : term.status,
      hibernating: hib || !!term.isHibernating,
      pid: hib ? null : term.pid,
      cwd: term.cwd || this.projectCwd || this.cwd,
      cols: term.cols,
      rows: term.rows,
      startTime: term.startTime,
      exitCode: term.exitCode,
      cliSessionId: term.cliSessionId || null,
      logSessionId: term.geminiLogSessionId || null,
      resumeSizeBytes: term.resumeSizeBytes || null,
      approvalMode: term.approvalMode || null,
      memory: hib ? null : mem,
      outOfMemory: oom || !!term.outOfMemory,
      policyRejected: !!term.policyRejected,
      rejectedPatterns: term.rejectedPatterns || [],
      geminiVersion: term.geminiVersion || null,
      ...this._instanceMeta(id)
    };
  }

  /** Map of terminal id -> root process PID for all currently running terminals. */
  getActivePids() {
    const pids = new Map();
    for (const [id, term] of this.terminals.entries()) {
      if (term.status === 'RUNNING' && typeof term.pid === 'number') {
        pids.set(id, term.pid);
      }
    }
    return pids;
  }

  /** Status map keyed by terminal id, in creation order (primary sessions first). */
  getAllStatuses() {
    const out = {};
    for (const id of this.instances.keys()) {
      out[id] = this.getStatus(id);
    }
    return out;
  }

  /** Port a Gemini extension entry points at, or null. */
  _geminiEntryPort(entry) {
    const args = Array.isArray(entry?.args) ? entry.args : [];
    const i = args.indexOf('--port');
    const port = i === -1 ? NaN : Number(args[i + 1]);
    return Number.isInteger(port) && port > 0 ? port : null;
  }

  /** True when something still listens on 127.0.0.1:port (the other OrcheDev server is running). */
  _isPortListening(port, timeoutMs = 500) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = (ok) => { socket.destroy(); resolve(ok); };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });
  }

  /** Displaced entries whose server is still running: these are put back on shutdown. */
  async _liveDisplacedGeminiEntries() {
    const live = new Map();
    for (const [key, entry] of this._displacedGeminiEntries) {
      const info = parseEntryPortAndToken(entry);
      if (info && info.port && await probeServerLiveness(info.port, 1000)) {
        live.set(key, entry);
      } else {
        logger.info('TERMINAL:CONFIG_STALE_DROPPED',
          `Dropping dead Gemini extension entry '${key}' on shutdown instead of restoring it (port ${info?.port || 'unknown'} is not listening)`,
          { serverKey: key, port: info?.port }
        );
      }
    }
    return live;
  }

  _pruneGeminiSettingsOnShutdown(restore = new Map()) {
    const extDir = this._geminiExtensionDir();
    const extPath = this._geminiExtensionPath();
    try {
      if (!fs.existsSync(extPath)) {
        if (fs.existsSync(extDir) && this._geminiServerNamesWritten.size > 0) {
          try {
            if (fs.readdirSync(extDir).length === 0) {
              fs.rmdirSync(extDir);
            }
          } catch (e) {}
        }
        this._geminiServerNamesWritten.clear();
        return;
      }

      let current = null;
      try {
        current = JSON.parse(fs.readFileSync(extPath, 'utf8'));
      } catch (e) {}

      if (!current || typeof current !== 'object' || !current.mcpServers) {
        this._geminiServerNamesWritten.clear();
        return;
      }

      const ourKeys = [];
      for (const [key, entry] of Object.entries(current.mcpServers)) {
        if (this._isOurGeminiEntry(entry)) {
          ourKeys.push(key);
        }
      }

      if (ourKeys.length === 0) {
        if (this._geminiServerNamesWritten.size > 0 || fs.existsSync(extDir)) {
          logger.info('TERMINAL:CONFIG_PRUNE_SKIPPED', `Skipping Gemini extension prune: no entries owned by this server in ${extPath}`);
        }
        this._geminiServerNamesWritten.clear();
        return;
      }

      const restored = [];
      for (const key of ourKeys) {
        if (restore.has(key)) {
          current.mcpServers[key] = restore.get(key);
          restored.push(key);
        } else {
          delete current.mcpServers[key];
        }
      }
      if (restored.length) {
        logger.info('TERMINAL:CONFIG_RESTORED', `Put back another running OrcheDev server's entries (${restored.join(', ')}) in ${extPath}`);
      }

      const remainingKeys = Object.keys(current.mcpServers);
      if (remainingKeys.length === 0) {
        fs.rmSync(extDir, { recursive: true, force: true });
        logger.info('TERMINAL:CONFIG_PRUNED', `Removed Gemini extension directory on shutdown: ${extDir}`);
      } else {
        const tmpFile = path.join(extDir, `gemini-extension.json.tmp_${Date.now()}_${Math.random().toString(36).slice(2)}`);
        fs.writeFileSync(tmpFile, JSON.stringify(current, null, 2), 'utf8');
        fs.renameSync(tmpFile, extPath);
        logger.info('TERMINAL:CONFIG_PRUNED', `Pruned this server's entries (${ourKeys.join(', ')}) from Gemini extension: ${extPath}`);
      }
    } catch (e) {
      logger.warn('TERMINAL:CONFIG_CLEANUP_WARN', `Could not remove Gemini extension directory on shutdown: ${e.message}`);
    }
    this._geminiServerNamesWritten.clear();
    this._displacedGeminiEntries.clear();
  }

  async shutdownAll() {
    logger.info('TERMINAL:SHUTDOWN_ALL', 'Terminating all active terminal processes...');
    const promises = [];
    for (const [id, term] of this.terminals.entries()) {
      if (term.status === 'RUNNING' && term.pid) {
        promises.push(ProcessManager.terminateProcessTree(term.pid));
      }
    }
    await Promise.all(promises);
    this.terminals.clear();
    this.stopMemorySampler();
    this.stopHibernateCheck();
    this._terminalMemory.clear();
    this._memoryThresholdState.clear();
    this._outOfMemoryTerminals.clear();
    this._hibernating.clear();
    this._idleSince.clear();

    // 0. Remove the OrcheDev-owned Gemini extension (~/.gemini/extensions/orchedev-workbench)
    //    so plain Gemini runs outside OrcheDev do not try to reach a stopped workbench.
    //    ~/.gemini/settings.json is never written here (BUG-013).
    //    BUG-020: if this server overwrote a running server's entry, that entry is put back.
    let restoreEntries = new Map();
    try { restoreEntries = await this._liveDisplacedGeminiEntries(); } catch (e) {}
    this._pruneGeminiSettingsOnShutdown(restoreEntries);

    // 1. Restore pre-existing user configuration files
    for (const [file, original] of this.preExistingConfigs.entries()) {
      try {
        if (this._isOurGeneratedFile(file)) {
          fs.writeFileSync(file, original, 'utf8');
        }
      } catch (e) {}
    }
    this.preExistingConfigs.clear();

    // 2. Clean up temporary MCP configuration files generated for ephemeral ports
    for (const file of this.generatedFiles) {
      try {
        if (fs.existsSync(file)) {
          if (this._isOurGeneratedFile(file)) {
            fs.unlinkSync(file);
          } else {
            logger.info('TERMINAL:CONFIG_PRUNE_SKIPPED', `Skipping unlinking generated file owned by another server: ${file}`);
          }
        }
      } catch (e) {}
    }
    this.generatedFiles.clear();
    this.activeInstanceIds.clear();
  }
}
