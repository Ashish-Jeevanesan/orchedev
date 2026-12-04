// server/resource_guard.js
// Keeps OrcheDev's memory footprint under a share of the computer's RAM (default 70%).
//
// What counts: the Node server and every process under it. That covers the PTYs, the
// agent CLIs, the processes they start and the MCP bridges. The desktop WebView belongs to
// the Tauri shell and is not counted here.
//
// What happens over the limit: nothing running is touched, and no agent is ever killed.
// New terminals are refused and queued tasks are not handed out (they simply wait in the
// queue). The UI shows a banner naming the terminal that uses the most memory, with a
// Restart button the user can choose to press.
//
// Cost: one process-table snapshot per tick (a single PowerShell/CIM call on Windows, a
// single `ps` elsewhere), and only while at least one terminal is running. Otherwise only
// the server's own RSS is read, which costs nothing.

import os from 'os';
import { execFile } from 'child_process';
import { logger } from './logger.js';

export const DEFAULT_MAX_RAM_PCT = 70;
export const MIN_RAM_PCT = 50;
export const MAX_RAM_PCT = 90;
const DEFAULT_INTERVAL_MS = 15 * 1000;
const REBROADCAST_MS = 60 * 1000;
// Fractions of the limit. Hysteresis keeps the state from flapping near a boundary.
const WARN_AT = 0.85;
const WARN_CLEAR = 0.80;
const OVER_CLEAR = 0.95;

function defaultExec(file, args, opts, cb) {
  return execFile(file, args, opts, cb);
}

export function parseProcessTable(stdout, { kilobytes = false } = {}) {
  const entries = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const size = Number(parts[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isFinite(size)) continue; // headers, blanks
    entries.push({ pid, ppid, bytes: kilobytes ? size * 1024 : size });
  }
  return entries;
}

export class ResourceGuard {
  constructor({
    serverPid = process.pid,
    terminalManager = null,
    intercom = null,
    store = null,
    broadcast = null,
    intervalMs = DEFAULT_INTERVAL_MS,
    now = () => Date.now(),
    execFn = null,
    platform = process.platform,
    totalmem = () => os.totalmem(),
    selfRss = () => process.memoryUsage().rss
  } = {}) {
    this.serverPid = serverPid;
    this.terminalManager = terminalManager;
    this.intercom = intercom;
    this.store = store;
    this.broadcast = broadcast;
    this.intervalMs = intervalMs;
    this.now = now;
    this.execFn = execFn || defaultExec;
    this.platform = platform;
    this.totalmem = totalmem;
    this.selfRss = selfRss;

    this.timer = null;
    this.state = 'ok';           // 'ok' | 'warn' | 'over'
    this.isCapped = false;       // state === 'over'; read by the dispatcher and terminal starts
    this.lastStats = null;
    this._lastBroadcastAt = 0;
    this._lastBroadcastState = null;
    this._probeErrorLogged = false;
    this._polling = false;
  }

  getCapPct() {
    const v = this.store ? Number(this.store.getSetting('resources.maxRamPct', DEFAULT_MAX_RAM_PCT)) : DEFAULT_MAX_RAM_PCT;
    if (!Number.isFinite(v)) return DEFAULT_MAX_RAM_PCT;
    return Math.min(MAX_RAM_PCT, Math.max(MIN_RAM_PCT, Math.round(v)));
  }

  start() {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getStats() {
    if (this.lastStats) return this.lastStats;
    const totalBytes = this.totalmem();
    const capPct = this.getCapPct();
    return {
      state: this.state, isCapped: this.isCapped, totalBytes, usedBytes: this.selfRss(), pct: 0,
      capPct, limitBytes: Math.round(totalBytes * capPct / 100), terminals: [], top: null, updatedAt: null
    };
  }

  /** Short human text for refusals, e.g. "OrcheDev is using 11.4 GB of its 11.2 GB memory limit." */
  describe() {
    const s = this.getStats();
    const gb = (b) => (b / 1024 ** 3).toFixed(1);
    return `OrcheDev is using ${gb(s.usedBytes)} GB of its ${gb(s.limitBytes)} GB memory limit (${s.capPct}% of RAM).`;
  }

  async poll() {
    if (this._polling) return; // a slow probe must not pile up
    this._polling = true;
    try {
      const terminalPids = this.terminalManager?.getActivePids ? this.terminalManager.getActivePids() : new Map();
      let usedBytes;
      const terminals = [];

      if (terminalPids.size === 0) {
        usedBytes = this.selfRss();
      } else {
        const table = await this._queryProcessTable();
        if (table.length === 0) {
          usedBytes = this.selfRss(); // probe failed: keep going with what we know
        } else {
          usedBytes = this._sumProcessTrees(new Set([this.serverPid, ...terminalPids.values()]), table);
          for (const [id, pid] of terminalPids) {
            const bytes = this._sumProcessTrees(new Set([pid]), table, { fallback: 0 });
            const inst = this.terminalManager.getInstance ? this.terminalManager.getInstance(id) : null;
            let busy = false;
            try { busy = !!(this.intercom && this.intercom.getActiveTask && this.intercom.getActiveTask(id)); } catch (e) {}
            terminals.push({ id, name: inst?.name || inst?.label || id, bytes, busy });
          }
          terminals.sort((a, b) => b.bytes - a.bytes);
        }
      }

      const totalBytes = this.totalmem();
      const capPct = this.getCapPct();
      const limitBytes = Math.round(totalBytes * capPct / 100);
      const ratio = limitBytes > 0 ? usedBytes / limitBytes : 0;
      const previous = this.state;
      this.state = this._nextState(previous, ratio);
      this.isCapped = this.state === 'over';

      const nowMs = this.now();
      this.lastStats = {
        state: this.state,
        isCapped: this.isCapped,
        totalBytes,
        usedBytes,
        limitBytes,
        pct: Math.round((usedBytes / totalBytes) * 1000) / 10,
        capPct,
        terminals,
        top: terminals[0] ? { id: terminals[0].id, name: terminals[0].name, bytes: terminals[0].bytes, busy: terminals[0].busy } : null,
        updatedAt: nowMs
      };

      if (this.state !== previous) {
        const log = this.state === 'ok' ? logger.info.bind(logger) : logger.warn.bind(logger);
        log('RESOURCE_GUARD:STATE', `Memory ${previous} -> ${this.state}: ${this.describe()}${this.isCapped ? ' New terminals and queued tasks are paused.' : ''}`, {
          usedBytes, limitBytes, capPct, top: this.lastStats.top
        });
      }
      this._maybeBroadcast(nowMs);
    } catch (err) {
      this._logProbeError(err);
    } finally {
      this._polling = false;
    }
  }

  _nextState(previous, ratio) {
    if (ratio >= 1) return 'over';
    if (previous === 'over' && ratio >= OVER_CLEAR) return 'over';
    if (ratio >= WARN_AT) return 'warn';
    if ((previous === 'warn' || previous === 'over') && ratio >= WARN_CLEAR) return 'warn';
    return 'ok';
  }

  _maybeBroadcast(nowMs) {
    if (!this.broadcast) return;
    const changed = this.state !== this._lastBroadcastState;
    const due = this.state !== 'ok' && nowMs - this._lastBroadcastAt >= REBROADCAST_MS;
    if (!changed && !due) return;
    this._lastBroadcastState = this.state;
    this._lastBroadcastAt = nowMs;
    this.broadcast('resource_status', this.lastStats);
  }

  _logProbeError(err) {
    if (this._probeErrorLogged) return;
    this._probeErrorLogged = true;
    logger.warn('RESOURCE_GUARD:PROBE_ERROR', `Memory probe failed (only the server is counted until it works): ${err?.message || err}`);
  }

  _queryProcessTable() {
    const isWin = this.platform === 'win32';
    const file = isWin ? 'powershell.exe' : 'ps';
    const args = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }']
      : ['-A', '-o', 'pid=,ppid=,rss='];
    return new Promise((resolve) => {
      try {
        this.execFn(file, args, { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout) {
            if (err) this._logProbeError(err);
            return resolve([]);
          }
          resolve(parseProcessTable(stdout, { kilobytes: !isWin }));
        });
      } catch (e) {
        this._logProbeError(e);
        resolve([]);
      }
    });
  }

  /** Bytes used by the given root PIDs and all their descendants (each PID counted once). */
  _sumProcessTrees(rootPids, procTable, { fallback = null } = {}) {
    const fb = () => (fallback === null ? this.selfRss() : fallback);
    if (!Array.isArray(procTable) || procTable.length === 0) return fb();

    const byPid = new Map();
    const childrenByParent = new Map();
    for (const entry of procTable) {
      byPid.set(entry.pid, entry.bytes);
      if (entry.pid === entry.ppid) continue; // PID 0 / malformed self-parent
      if (!childrenByParent.has(entry.ppid)) childrenByParent.set(entry.ppid, []);
      childrenByParent.get(entry.ppid).push(entry.pid);
    }

    const seen = new Set();
    const queue = Array.from(rootPids);
    while (queue.length > 0) {
      const pid = queue.pop();
      if (seen.has(pid)) continue; // also guards against cycles from PID reuse
      seen.add(pid);
      for (const child of childrenByParent.get(pid) || []) {
        if (!seen.has(child)) queue.push(child);
      }
    }

    let sum = 0;
    for (const pid of seen) {
      const bytes = byPid.get(pid);
      if (typeof bytes === 'number') sum += bytes;
    }
    return sum > 0 ? sum : fb();
  }
}
