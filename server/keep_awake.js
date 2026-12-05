// server/keep_awake.js
// Prevents idle system sleep while agent terminals are actively working or have queued work.
// Uses an isolated OS helper child process that monitors the parent Node server PID,
// ensuring crash-safety and clean teardown across Windows, macOS, and Linux.

import child_process from 'child_process';
import { logger as defaultLogger } from './logger.js';
import { ProcessManager } from '../core/process_manager.js';
import { DelegationState } from './intercom_service.js';

export class KeepAwake {
  constructor({
    platform = process.platform,
    spawn = child_process.spawn,
    pid = process.pid,
    logger = defaultLogger,
    killProcessTree = null
  } = {}) {
    this.platform = platform;
    this.spawn = spawn;
    this.pid = pid;
    this.logger = logger;
    this.killProcessTree = killProcessTree || ProcessManager.terminateProcessTree;
    this._helper = null;
    this._reason = null;
    this._lastErrorAt = 0;
  }

  get isHeld() {
    return Boolean(this._helper && !this._helper.killed);
  }

  get reason() {
    return this._reason;
  }

  acquire(reason = 'Agents working') {
    if (this.isHeld) {
      this._reason = reason;
      return true;
    }

    const now = Date.now();
    if (now - this._lastErrorAt < 60000) {
      return false; // Throttle retries on persistent helper spawn failures
    }

    let child = null;
    try {
      if (this.platform === 'win32') {
        const script = `$code = '[DllImport("kernel32.dll", SetLastError=true)] public static extern uint SetThreadExecutionState(uint esFlags);'; $t = Add-Type -MemberDefinition $code -Name Win32 -Namespace Kernel -PassThru; $null = $t::SetThreadExecutionState(0x80000001); Wait-Process -Id ${this.pid} -ErrorAction SilentlyContinue`;
        child = this.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
          windowsHide: true,
          stdio: 'ignore',
          detached: false
        });
      } else if (this.platform === 'darwin') {
        child = this.spawn('caffeinate', ['-i', '-w', String(this.pid)], {
          stdio: 'ignore',
          detached: false
        });
      } else if (this.platform === 'linux') {
        child = this.spawn('systemd-inhibit', [
          '--what=idle',
          '--who=OrcheDev',
          `--why=${reason || 'Agents working'}`,
          '--mode=block',
          'tail', `--pid=${this.pid}`, '-f', '/dev/null'
        ], {
          stdio: 'ignore',
          detached: false
        });
      } else {
        this.logger.warn('POWER:KEEP_AWAKE_UNSUPPORTED', `Sleep prevention helper is not supported on platform '${this.platform}'`);
        return false;
      }
    } catch (err) {
      this._lastErrorAt = now;
      this.logger.warn('POWER:KEEP_AWAKE_SPAWN_FAILED', `Failed to spawn sleep-prevention helper: ${err.message}`, { error: err.message });
      return false;
    }

    if (!child) return false;

    child.on('error', (err) => {
      this._lastErrorAt = Date.now();
      this.logger.warn('POWER:KEEP_AWAKE_ERROR', `Sleep-prevention helper error: ${err.message}`, { error: err.message });
      this._helper = null;
      this._reason = null;
    });

    child.on('exit', (code, signal) => {
      if (this._helper === child) {
        // Not released by us: the helper died on its own (blocked by policy, killed, broken
        // shell). Throttle like a spawn failure so frequent evaluations don't respawn it
        // over and over.
        this._lastErrorAt = Date.now();
        this.logger.warn('POWER:KEEP_AWAKE_HELPER_EXITED', `Sleep-prevention helper exited unexpectedly (code: ${code}, signal: ${signal}); retrying in 60 s`);
        this._helper = null;
        this._reason = null;
      }
    });

    this._helper = child;
    this._reason = reason;
    this.logger.info('POWER:KEEP_AWAKE_ACQUIRED', `Sleep-prevention active: ${reason}`, {
      pid: child.pid,
      serverPid: this.pid,
      platform: this.platform,
      reason
    });
    return true;
  }

  release() {
    if (!this.isHeld) return false;
    const helper = this._helper;
    const prevReason = this._reason;
    this._helper = null;
    this._reason = null;

    try {
      if (this.platform === 'win32' && this.killProcessTree && helper.pid) {
        this.killProcessTree(helper.pid).catch(() => {});
      } else {
        helper.kill('SIGTERM');
      }
    } catch (err) {
      this.logger.warn('POWER:KEEP_AWAKE_RELEASE_ERROR', `Error releasing sleep-prevention helper: ${err.message}`);
    }

    this.logger.info('POWER:KEEP_AWAKE_RELEASED', `Sleep-prevention released (was: ${prevReason})`);
    return true;
  }

  dispose() {
    this.release();
  }
}

export class KeepAwakeService {
  constructor({
    keepAwake = null,
    store = null,
    intercom = null,
    terminalManager = null,
    activity = null,
    broadcast = null,
    intervalMs = 15000,
    hysteresisMs = 60000,
    now = () => Date.now(),
    platform = process.platform,
    spawn = null,
    pid = process.pid,
    logger: log = defaultLogger
  } = {}) {
    this.keepAwake = keepAwake || new KeepAwake({
      platform,
      spawn: spawn || child_process.spawn,
      pid,
      logger: log
    });
    this.store = store;
    this.intercom = intercom;
    this.terminalManager = terminalManager;
    this.activity = activity;
    this.broadcast = broadcast;
    this.intervalMs = intervalMs;
    this.hysteresisMs = hysteresisMs;
    this.now = now;
    this.logger = log;

    this._timer = null;
    this._unwantedSince = null;
    this._lastBroadcastKey = null;

    this._onTransition = () => this.evaluate();
    this._onActivityChange = () => this.evaluate();
  }

  isEnabled() {
    return this.store ? (this.store.getSetting('power.keepAwake', true) !== false) : true;
  }

  setEnabled(val) {
    if (this.store) {
      this.store.setSetting('power.keepAwake', !!val);
    }
    this.evaluate();
  }

  start() {
    if (this.intercom?.events?.on) {
      this.intercom.events.on('task:transition', this._onTransition);
    }
    if (typeof this.activity?.onActivityChange === 'function') {
      this.activity.onActivityChange(this._onActivityChange);
    }
    this._timer = setInterval(() => this.evaluate(), this.intervalMs);
    this._timer.unref?.();
    this.evaluate();
  }

  dispose() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this.intercom?.events?.off) {
      this.intercom.events.off('task:transition', this._onTransition);
    }
    this.keepAwake.dispose();
  }

  /**
   * Computes whether sleep prevention is currently desired:
   * Wanted = setting on && (any agent terminal working || any task CLAIMED/RUNNING || queued tasks for autoPickup worker)
   */
  computeWanted() {
    if (!this.isEnabled()) {
      return { wanted: false, reason: null, agents: [] };
    }

    const workingAgents = [];

    // 1. Check agent terminals in working state
    if (this.terminalManager) {
      for (const inst of this.terminalManager.listAgentInstances()) {
        if (inst.role === 'delegator') continue;
        const act = this.activity ? this.activity.compute(inst.id) : null;
        if (act && act.state === 'working') {
          const name = inst.name || inst.label || inst.id;
          if (!workingAgents.includes(name)) workingAgents.push(name);
        }
      }
    }

    // 2. Check active delegations
    if (this.intercom && this.intercom.delegations) {
      for (const t of this.intercom.delegations.values()) {
        if (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING) {
          const targetId = t.toAgent;
          const inst = this.terminalManager?.getInstance(targetId);
          if (inst && inst.role === 'delegator') continue;
          const name = inst?.name || inst?.label || targetId;
          if (name && !workingAgents.includes(name)) workingAgents.push(name);
        }
      }
    }

    // 3. Check queued tasks waiting for workers with auto-pickup enabled
    if (this.intercom && this.terminalManager) {
      for (const inst of this.terminalManager.listAgentInstances()) {
        if (inst.role === 'delegator' || inst.autoPickup === false) continue;
        const peer = this.intercom.activePeers?.get(inst.id);
        const inbox = this.intercom.getInbox(inst.id, peer?.cwd || null);
        if (inbox.length > 0) {
          const name = inst.name || inst.label || inst.id;
          if (!workingAgents.includes(name)) workingAgents.push(name);
        }
      }
    }

    if (workingAgents.length > 0) {
      const reason = `${workingAgents.length} agent(s) working`;
      return { wanted: true, reason, agents: workingAgents };
    }

    return { wanted: false, reason: null, agents: [] };
  }

  evaluate() {
    if (!this.isEnabled()) {
      if (this.keepAwake.isHeld) {
        this.keepAwake.release();
        this._unwantedSince = null;
        this.intercom?._emitEvent?.({
          eventType: 'KEEP_AWAKE_ENDED',
          summary: 'Computer allowed to sleep: keep-awake setting disabled',
          details: {}
        });
        this._broadcastStatus();
      }
      return;
    }

    const { wanted, reason, agents } = this.computeWanted();

    if (wanted) {
      this._unwantedSince = null;
      if (!this.keepAwake.isHeld) {
        const acquired = this.keepAwake.acquire(reason);
        if (acquired) {
          this.intercom?._emitEvent?.({
            eventType: 'KEEP_AWAKE_STARTED',
            summary: `Keeping your computer awake: ${reason}`,
            details: { agents, reason }
          });
          this._broadcastStatus();
        }
      } else if (reason !== this.keepAwake.reason) {
        this.keepAwake.acquire(reason);
        this._broadcastStatus();
      }
    } else {
      if (this.keepAwake.isHeld) {
        const now = this.now();
        if (this._unwantedSince === null) {
          this._unwantedSince = now;
        } else if (now - this._unwantedSince >= this.hysteresisMs) {
          this.keepAwake.release();
          this._unwantedSince = null;
          this.intercom?._emitEvent?.({
            eventType: 'KEEP_AWAKE_ENDED',
            summary: 'Computer allowed to sleep: all agents idle',
            details: {}
          });
          this._broadcastStatus();
        }
      } else {
        this._unwantedSince = null;
      }
    }
  }

  getStatus() {
    const { wanted, reason, agents } = this.computeWanted();
    return {
      enabled: this.isEnabled(),
      held: this.keepAwake.isHeld,
      reason: this.keepAwake.reason || null,
      agents
    };
  }

  _broadcastStatus() {
    if (!this.broadcast) return;
    const st = this.getStatus();
    const key = JSON.stringify(st);
    if (key !== this._lastBroadcastKey) {
      this._lastBroadcastKey = key;
      this.broadcast('keep_awake_changed', st);
    }
  }
}
