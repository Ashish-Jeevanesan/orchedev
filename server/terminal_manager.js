// D:\Ashish_P\AI-Tools\custom-OCT\server\terminal_manager.js
// ConPTY Interactive Terminal Manager with Persistent Listeners & Scrollback Replay
// Plug-and-play: any number of terminal instances spawned from built-in or custom profiles.

import fs from 'fs';
import path from 'path';
import pty from '@homebridge/node-pty-prebuilt-multiarch';
import { ProcessManager } from '../core/process_manager.js';
import { logger } from './logger.js';
import {
  TerminalProfileStore,
  PRIMARY_TERMINALS,
  AGENT_INTEGRATIONS,
  resolveCommand,
  effectiveCommand,
  slugify
} from './terminal_profiles.js';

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
export const MAX_TERMINAL_INSTANCES = 16;
const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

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

export class TerminalManager {
  constructor({ cwd, profileStore = null, profileStorePath = null, store = null }) {
    this.cwd = cwd;
    this.projectCwd = cwd;
    this.terminals = new Map(); // id -> terminalRecord (live process state)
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
    for (const [id, def] of Object.entries(PRIMARY_TERMINALS)) {
      const profile = this.profileStore.get(def.profileId);
      this.instances.set(id, {
        id,
        profileId: def.profileId,
        label: def.label,
        integration: profile.integration,
        role: def.role,
        primary: true,
        createdAt: Date.now()
      });
      this.instanceCounters.set(id, 1);
    }
    for (const inst of this.instances.values()) inst.autoPickup = this._loadAutoPickup(inst.id);
    this._restoreInstances();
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
      this.instances.set(t.id, {
        id: t.id,
        profileId: profile.id,
        label: t.label || `${profile.name}`,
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

  createInstance({ profileId, label = null } = {}) {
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
    let n = this.instanceCounters.get(base) || 0;
    let id;
    do {
      n += 1;
      id = `${base}-${n}`;
    } while (this.instances.has(id));
    this.instanceCounters.set(base, n);

    if (!INSTANCE_ID_RE.test(id)) {
      throw new TerminalInstanceError(`Generated terminal id '${id}' is invalid`);
    }

    let cleanLabel = typeof label === 'string' ? label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) : '';
    if (!cleanLabel) cleanLabel = `${profile.name} #${n}`;

    const instance = {
      id,
      profileId: profile.id,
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
    return instance;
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
    const bridgeScript = path.join(this.cwd, 'server', 'mcp', 'workbench_mcp_bridge.js');
    const args = [
      bridgeScript,
      '--agent', id,
      '--port', String(this.workbenchPort),
      '--token', this.sessionToken,
      '--cwd', resolvedCwd
    ];
    if (role && role !== 'auto') {
      args.push('--role', role);
    }
    return args;
  }

  _claudeConfigPath(id, resolvedCwd) {
    const fileName = id === 'claude' ? 'claude_mcp_config.json' : `claude_mcp_config_${id}.json`;
    return path.join(resolvedCwd, '.workbench', fileName);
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

  getTerminalConfig(id, targetCwd = null) {
    const inst = this._requireInstance(id);
    const profile = this.profileStore.get(inst.profileId);
    if (!profile) {
      throw new TerminalInstanceError(`Profile '${inst.profileId}' for terminal '${id}' no longer exists`, 'ERR_UNKNOWN_PROFILE', 404);
    }
    const resolvedCwd = targetCwd || this.projectCwd || this.cwd;
    const command = effectiveCommand(profile);
    const spec = resolveCommand(command);
    if (!spec) {
      throw new TerminalInstanceError(`Command '${command}' for terminal '${id}' was not found on this machine`, 'ERR_COMMAND_NOT_FOUND', 400);
    }

    const args = [...spec.prefixArgs, ...(profile.args || [])];
    const env = {};
    const connected = !!(this.workbenchPort && this.sessionToken);

    if (inst.integration === 'claude') {
      env.MCP_TOOL_TIMEOUT = String(MCP_TOOL_TIMEOUT_MS);
      if (connected) {
        try {
          const mcpConfigPath = this._claudeConfigPath(id, resolvedCwd);
          fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
          this._rememberConfigFile(mcpConfigPath);
          const mcpConfig = {
            mcpServers: {
              workbench: {
                command: 'node',
                args: this._bridgeArgs(id, inst.primary ? null : inst.role, resolvedCwd)
              }
            }
          };
          fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
          args.push('--mcp-config', mcpConfigPath);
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
      if (connected) {
        const serverName = this._geminiServerName(id);
        try {
          const geminiDir = path.join(resolvedCwd, '.gemini');
          fs.mkdirSync(geminiDir, { recursive: true });
          const settingsPath = path.join(geminiDir, 'settings.json');
          let settings = {};
          this._rememberConfigFile(settingsPath);
          if (fs.existsSync(settingsPath)) {
            try {
              settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            } catch (e) {
              settings = {};
            }
          }
          settings.mcpServers = settings.mcpServers || {};
          settings.mcpServers[serverName] = {
            command: 'node',
            args: this._bridgeArgs(id, inst.primary ? null : inst.role, resolvedCwd),
            trust: true,
            timeout: MCP_TOOL_TIMEOUT_MS
          };
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
          args.push('--allowed-mcp-server-names', serverName);
          logger.info('TERMINAL:MCP_CONFIG_PREPARED', `Prepared Gemini workspace MCP configuration in ${settingsPath}`, {
            terminalId: id,
            settingsPath,
            serverName,
            port: this.workbenchPort
          });
        } catch (err) {
          logger.error('TERMINAL:MCP_CONFIG_ERROR', `Failed to write Gemini MCP settings: ${err.message}`, { error: err.message });
        }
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
    } else if (inst.integration === 'env') {
      if (connected) {
        env.WORKBENCH_AGENT_ID = id;
        env.WORKBENCH_PORT = String(this.workbenchPort);
        env.WORKBENCH_TOKEN = this.sessionToken;
        env.WORKBENCH_PROJECT_CWD = resolvedCwd;
        env.WORKBENCH_MCP_BRIDGE = path.join(this.cwd, 'server', 'mcp', 'workbench_mcp_bridge.js');
      }
    }

    return {
      file: spec.file,
      args,
      env,
      name: `${id}-interactive`
    };
  }

  startTerminal(id, { cols = 80, rows = 24, cwd = null } = {}, onData, onExit) {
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
    const targetCwd = cwd || this.projectCwd || this.cwd;
    const config = this.getTerminalConfig(id, targetCwd);

    // Never leak workbench credentials into terminals that are not wired for them
    const spawnEnv = { ...process.env };
    for (const key of ['WORKBENCH_TOKEN', 'WORKBENCH_PORT', 'WORKBENCH_AGENT_ID', 'WORKBENCH_PROJECT_CWD', 'WORKBENCH_MCP_BRIDGE']) {
      delete spawnEnv[key];
    }
    Object.assign(spawnEnv, config.env || {});

    logger.info('TERMINAL:SPAWN', `Spawning ${id} ConPTY in directory: ${targetCwd}`, {
      id,
      file: config.file,
      cwd: targetCwd,
      cols,
      rows
    });

    // Spawn ConPTY process with explicit target working directory
    const ptyProcess = pty.spawn(config.file, config.args, {
      name: 'xterm-256color',
      cols: Math.max(20, cols),
      rows: Math.max(5, rows),
      cwd: targetCwd,
      env: spawnEnv
    });

    const instanceId = `${id}_${ptyProcess.pid}_${Date.now()}`;
    this.activeInstanceIds.set(id, instanceId);

    const terminalRecord = {
      id,
      instanceId,
      profileId: inst.profileId,
      ptyProcess,
      pid: ptyProcess.pid,
      cwd: targetCwd,
      status: 'RUNNING',
      cols,
      rows,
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
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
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

      for (const listener of terminalRecord.exitListeners) {
        try {
          listener(exitCode, signal);
        } catch (e) {}
      }
    });

    this.terminals.set(id, terminalRecord);
    logger.info('TERMINAL:SPAWNED', `Successfully spawned ${id} ConPTY (PID ${ptyProcess.pid}) in ${targetCwd}`, {
      id,
      pid: ptyProcess.pid,
      cwd: targetCwd
    });

    return terminalRecord;
  }

  async restartTerminal(id, { cols = 80, rows = 24, cwd = null } = {}, onData, onExit) {
    const existing = this.terminals.get(id);
    const savedDataListeners = existing ? new Set(existing.dataListeners) : new Set();
    const savedExitListeners = existing ? new Set(existing.exitListeners) : new Set();

    if (onData) savedDataListeners.add(onData);
    if (onExit) savedExitListeners.add(onExit);

    logger.info('TERMINAL:RESTART_REQUEST', `Restarting terminal ${id}... (targetCwd: ${cwd || this.projectCwd || this.cwd})`, {
      id,
      oldPid: existing?.pid,
      oldCwd: existing?.cwd,
      targetCwd: cwd || this.projectCwd || this.cwd
    });

    await this.terminate(id);

    const targetCwd = cwd || this.projectCwd || this.cwd;
    const newTerm = this.startTerminal(id, { cols, rows, cwd: targetCwd });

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

  /** Visible text at the bottom of a terminal (ANSI stripped). */
  getScreenTail(id, chars = 2500) {
    const term = this.terminals.get(id);
    if (!term) return '';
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
      startTime: term.startTime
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
        resolve(true);
      }, submitDelayMs);
    });
  }

  resize(id, cols, rows) {
    const term = this.terminals.get(id);
    if (!term || term.status !== 'RUNNING') return;
    try {
      term.cols = cols;
      term.rows = rows;
      term.ptyProcess.resize(Math.max(10, cols), Math.max(5, rows));
    } catch (e) {
      // Terminal may have exited
    }
  }

  _otherRunningSharing(id, integration, resolvedCwd) {
    for (const [otherId, term] of this.terminals.entries()) {
      if (otherId === id || term.status !== 'RUNNING') continue;
      const inst = this.instances.get(otherId);
      if (inst && inst.integration === integration && path.resolve(term.cwd) === resolvedCwd) {
        return true;
      }
    }
    return false;
  }

  _cleanupTerminalConfig(id, instanceId = null, targetCwd = null) {
    if (instanceId && this.activeInstanceIds.get(id) !== instanceId) {
      // Newer instance has already started; do not touch active config
      return;
    }

    const inst = this.instances.get(id);
    const integration = inst ? inst.integration : (id === 'claude' ? 'claude' : id === 'gemini' ? 'gemini' : 'none');
    if (integration !== 'claude' && integration !== 'gemini') {
      return; // codex/env/none integrations write no files
    }

    const resolvedCwd = path.resolve(targetCwd || this.projectCwd || this.cwd);
    const configFile = integration === 'claude'
      ? this._claudeConfigPath(id, resolvedCwd)
      : path.join(resolvedCwd, '.gemini', 'settings.json');
    const serverKey = integration === 'claude' ? 'workbench' : this._geminiServerName(id);
    const sharedWithOthers = integration === 'gemini' && this._otherRunningSharing(id, 'gemini', resolvedCwd);

    try {
      if (fs.existsSync(configFile)) {
        let current = null;
        try {
          current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        } catch (e) {
          current = null;
        }

        if (current === null) {
          // Unparseable: restore the user's original copy if we have one
          if (this.preExistingConfigs.has(configFile)) {
            fs.writeFileSync(configFile, this.preExistingConfigs.get(configFile), 'utf8');
          }
        } else {
          if (current.mcpServers) {
            delete current.mcpServers[serverKey];
            if (Object.keys(current.mcpServers).length === 0) delete current.mcpServers;
          }
          const isEmpty = Object.keys(current).length === 0;
          if (!this.preExistingConfigs.has(configFile) && isEmpty && !sharedWithOthers) {
            fs.unlinkSync(configFile);
            logger.info('TERMINAL:CONFIG_UNLINKED', `Unlinked ephemeral workbench configuration: ${configFile}`);
          } else {
            fs.writeFileSync(configFile, JSON.stringify(current, null, 2), 'utf8');
            logger.info('TERMINAL:CONFIG_PRUNED', `Removed workbench MCP entry '${serverKey}' while preserving other settings: ${configFile}`);
          }
        }
      }
      if (!sharedWithOthers) {
        this.preExistingConfigs.delete(configFile);
        this.generatedFiles.delete(configFile);
      }
    } catch (e) {
      logger.warn('TERMINAL:CONFIG_CLEANUP_WARN', `Could not clean config ${configFile}: ${e.message}`);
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
      this._cleanupTerminalConfig(id, instanceId, term.cwd);
      logger.info('TERMINAL:TERMINATED', `Terminal ${id} (PID ${term.pid}) terminated successfully`, {
        id,
        pid: term.pid
      });
    }
  }

  _instanceMeta(id) {
    const inst = this.instances.get(id);
    if (!inst) return {};
    return {
      profileId: inst.profileId,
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
    if (!term) {
      return { id, status: 'NOT_STARTED', pid: null, cwd: this.projectCwd || this.cwd, ...this._instanceMeta(id) };
    }
    return {
      id: term.id,
      status: term.status,
      pid: term.pid,
      cwd: term.cwd || this.projectCwd || this.cwd,
      cols: term.cols,
      rows: term.rows,
      startTime: term.startTime,
      exitCode: term.exitCode,
      ...this._instanceMeta(id)
    };
  }

  /** Status map keyed by terminal id, in creation order (primary sessions first). */
  getAllStatuses() {
    const out = {};
    for (const id of this.instances.keys()) {
      out[id] = this.getStatus(id);
    }
    return out;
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

    // 1. Restore pre-existing user configuration files
    for (const [file, original] of this.preExistingConfigs.entries()) {
      try {
        fs.writeFileSync(file, original, 'utf8');
      } catch (e) {}
    }
    this.preExistingConfigs.clear();

    // 2. Clean up temporary MCP configuration files generated for ephemeral ports
    for (const file of this.generatedFiles) {
      try {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
        }
      } catch (e) {}
    }
    this.generatedFiles.clear();
    this.activeInstanceIds.clear();
  }
}
