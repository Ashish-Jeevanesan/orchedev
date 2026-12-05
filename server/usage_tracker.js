// server/usage_tracker.js
// Plan usage per provider for the header meters. Limits belong to an account, not to a
// terminal, so two Claude terminals share one meter; each terminal additionally reports
// its own context-window use.
//
//   claude  exact: rate_limits from Claude Code's statusLine payload (relayed by
//           server/hooks/agent_hook.mjs). Pro/Max plans, after the first reply.
//   codex   exact: latest rate_limits event in ~/.codex/sessions rollout files.
//   gemini  exact when a Gemini terminal shows it: the "quota  N% used" column in Gemini
//           CLI's footer, which Gemini gets from Google for the signed-in account
//           (parseGeminiFooterQuota, fed from the terminal output by server.js).
//           Otherwise an estimate: unique model responses since the daily reset
//           (midnight Pacific) in Gemini CLI's session logs, against a daily limit you set.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from './logger.js';
import { stripAnsi } from './gemini_approval_policy.js';

const GEMINI_DEFAULT_DAILY_LIMIT = 1000;
const SCAN_INTERVAL_MS = 60 * 1000;

function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const n = Number(v);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

/** Calendar day in US Pacific time, the reset boundary for Gemini CLI quotas. */
function pacificDay(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

/** Next midnight in US Pacific time, as epoch ms. */
function nextPacificMidnight(now) {
  let t = now + 60 * 1000;
  const today = pacificDay(now);
  // Step forward in 15-minute increments until the Pacific date changes (<= 24h of steps)
  for (let i = 0; i < 24 * 4 + 8; i++) {
    if (pacificDay(t) !== today) return t - (t % (15 * 60 * 1000));
    t += 15 * 60 * 1000;
  }
  return null;
}

/**
 * Gemini CLI's footer is a row of column headers with their values on the next line, e.g.
 *   " workspace (/directory)        sandbox      /model        quota "
 *   " D:\\proj                       no sandbox   Auto       28% used"
 * (QuotaDisplay in @google/gemini-cli: "${n}% used", lower-cased, or "limit reached").
 * The context column also says "N% used", so the value is taken from the column under
 * the "quota" header. Returns { usedPct } or null when no quota column is on screen.
 */
export function parseGeminiFooterQuota(raw) {
  if (!raw || !raw.includes('quota')) return null;
  const lines = stripAnsi(String(raw)).split(/\r?\n/).map(l => l.replace(/\r/g, ''));
  for (let i = lines.length - 2; i >= 0; i--) {
    const header = lines[i];
    const m = /(^|\s)quota(?=\s|$)/.exec(header);
    if (!m) continue;
    // A header row is short labels separated by wide gaps, not a sentence mentioning quota
    const cells = header.trim().split(/\s{2,}/);
    if (cells.length < 2 || cells.some(c => c.length > 30) || !cells.includes('quota')) continue;
    const qStart = m.index + m[1].length;
    const qCenter = qStart + 2.5;
    let valueLine = '';
    for (let j = i + 1; j < lines.length && j <= i + 2; j++) {
      if (lines[j].trim()) { valueLine = lines[j]; break; }
    }
    let best = null;
    const re = /(\d{1,3})% used|limit reached/gi;
    let v;
    while ((v = re.exec(valueLine))) {
      const dist = Math.abs((v.index + v[0].length / 2) - qCenter);
      if (dist <= 15 && (!best || dist < best.dist)) {
        best = { dist, usedPct: v[1] !== undefined ? Math.min(100, Number(v[1])) : 100 };
      }
    }
    if (best) return { usedPct: best.usedPct };
  }
  return null;
}

export class UsageTracker {
  constructor({ broadcast = null, getSetting = null, homeDir = os.homedir(), now = () => Date.now(), tempDirs = null } = {}) {
    this.broadcast = broadcast;
    this.getSetting = getSetting || (() => undefined);
    this.home = homeDir;
    this.now = now;
    this.providers = {};
    this.context = {};
    this.timer = null;
    this._lastKey = '';
    this._geminiFileCache = new Map();
    this._projectRootCache = new Map();
    this._geminiExact = null; // { pct, at, terminalId } from a Gemini footer
    this._loggedErrors = new Set();
    // Gemini project folders under these are OrcheDev's own test runs and other temp work
    this._tempDirs = (tempDirs || defaultTempDirs()).map(d => normDir(d)).filter(Boolean);
  }

  start() {
    this.scan();
    this.timer = setInterval(() => this.scan(), SCAN_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Claude Code statusLine payload (rate_limits, context_window, cost). */
  recordClaudeStatus(terminalId, { rateLimits, contextWindow, model } = {}) {
    if (contextWindow && contextWindow.used_percentage !== undefined) {
      this.context[terminalId] = { pct: pct(contextWindow.used_percentage), model: model || null, at: this.now() };
    }
    if (rateLimits && typeof rateLimits === 'object') {
      const windows = [];
      const add = (key, label, w) => {
        if (!w || w.used_percentage === undefined) return;
        windows.push({ key, label, pct: pct(w.used_percentage), resetsAt: toMs(w.resets_at) });
      };
      add('five_hour', '5h', rateLimits.five_hour);
      add('seven_day', 'Week', rateLimits.seven_day);
      for (const [key, w] of Object.entries(rateLimits)) {
        if (key === 'five_hour' || key === 'seven_day') continue;
        add(key, key.replace(/_/g, ' '), w);
      }
      if (windows.length) {
        this.providers.claude = { label: 'Claude', windows, updatedAt: this.now(), estimate: false, source: 'Claude Code status line' };
      }
    }
    this._emit();
  }

  /** The quota Gemini CLI shows in its footer (server.js parses it from the terminal). */
  recordGeminiQuota(terminalId, reading) {
    if (!reading || !Number.isFinite(reading.usedPct)) return;
    this._geminiExact = { pct: pct(reading.usedPct), at: this.now(), terminalId };
    this.providers.gemini = this._geminiExactProvider();
    this._emit();
  }

  _geminiExactProvider() {
    const e = this._geminiExact;
    return {
      label: 'Gemini',
      // The footer has no reset time. Gemini's limits reset daily; like the estimate, the
      // reading is treated as valid until the next midnight Pacific, then shown as reset.
      windows: [{ key: 'today', label: 'Today', pct: e.pct, resetsAt: nextPacificMidnight(e.at) }],
      updatedAt: e.at,
      estimate: false,
      source: 'Gemini CLI quota (reported by Google for your account)'
    };
  }

  forgetTerminal(id) {
    if (this.context[id]) {
      delete this.context[id];
      this._emit();
    }
  }

  scan() {
    try {
      this._scanCodex();
    } catch (e) {
      const msg = `Codex scan error: ${e.message}`;
      if (!this._loggedErrors.has(msg)) {
        this._loggedErrors.add(msg);
        logger.warn('USAGE:CODEX_SCAN_ERROR', msg);
      }
    }
    try {
      this._scanGemini();
    } catch (e) {
      const msg = `Gemini scan error: ${e.message}`;
      if (!this._loggedErrors.has(msg)) {
        this._loggedErrors.add(msg);
        logger.warn('USAGE:GEMINI_SCAN_ERROR', msg);
      }
    }
    this._emit();
  }

  _newestFiles(dir, predicate, limit, maxDepth = 4) {
    const found = [];
    const walk = (d, depth) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (depth < maxDepth) walk(p, depth + 1);
        } else if (predicate(e.name, p)) {
          try {
            const st = fs.statSync(p);
            found.push({ p, m: st.mtimeMs, size: st.size });
          } catch (err) {}
        }
      }
    };
    walk(dir, 0);
    return found.sort((a, b) => b.m - a.m).slice(0, limit);
  }

  _scanCodex() {
    const dir = path.join(this.home, '.codex', 'sessions');
    if (!fs.existsSync(dir)) return;
    const files = this._newestFiles(dir, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), 3);
    for (const f of files) {
      if (this.now() - f.m > 8 * 24 * 3600 * 1000) break;
      const lines = this._tail(f.p, 512 * 1024).split(/\r?\n/).reverse();
      for (const line of lines) {
        if (!line.includes('rate_limits')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; }
        const rl = findKey(rec, 'rate_limits');
        if (!rl) continue;
        const windows = [];
        const add = (key, w, fallback) => {
          if (!w || w.used_percent === undefined) return;
          const mins = Number(w.window_minutes);
          const label = mins === 300 ? '5h' : mins === 10080 ? 'Week' : mins ? `${Math.round(mins / 60)}h` : fallback;
          const resetsAt = toMs(w.resets_at) || (w.resets_in_seconds !== undefined ? f.m + Number(w.resets_in_seconds) * 1000 : null);
          windows.push({ key, label, pct: pct(w.used_percent), resetsAt });
        };
        add('primary', rl.primary, '5h');
        add('secondary', rl.secondary, 'Week');
        if (windows.length) {
          this.providers.codex = { label: 'Codex', windows, updatedAt: f.m, estimate: false, source: 'Codex session log' };
          return;
        }
      }
    }
  }

  _scanGemini() {
    const root = path.join(this.home, '.gemini', 'tmp');
    if (!fs.existsSync(root)) return;
    const now = this.now();
    const today = pacificDay(now);
    const files = this._newestFiles(root, (n, p) => n.endsWith('.jsonl') && p.includes(`${path.sep}chats${path.sep}`), 200, 3)
      .filter(f => now - f.m < 26 * 3600 * 1000);
    let requests = 0;
    let tokens = 0;
    for (const f of files) {
      if (this._isTempProject(f.p)) continue;
      const cached = this._geminiFileCache.get(f.p);
      if (cached && cached.mtimeMs === f.m && cached.size === f.size) {
        const dayCounts = cached.countsByDay[today];
        if (dayCounts) {
          requests += dayCounts.requests;
          tokens += dayCounts.tokens;
        }
        continue;
      }

      let text = '';
      try {
        text = fs.readFileSync(f.p, 'utf8');
      } catch (e) {
        if (e.code === 'EBUSY' || e.code === 'EPERM') {
          // File is currently being written by Gemini CLI; skip without error
          continue;
        }
        const errMsg = `Gemini log file read error (${f.p}): ${e.message}`;
        if (!this._loggedErrors.has(errMsg)) {
          this._loggedErrors.add(errMsg);
          logger.warn('USAGE:GEMINI_FILE_ERROR', errMsg);
        }
        continue;
      }

      // Gemini CLI rewrites a response's record while it streams and as its tool calls
      // finish, so one response appears several times under the same id. Count each id
      // once, on the day it first appeared, with its last (final) token count. Records
      // without an id (e.g. synthetic test fixtures) are each treated as distinct.
      const byId = new Map();
      let anonIdx = 0;
      for (const line of text.split(/\r?\n/)) {
        if (!line.includes('"type":"gemini"')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; }
        if (rec.type !== 'gemini' || !rec.timestamp) continue;
        const key = rec.id || `_anon_${++anonIdx}`;
        const prev = byId.get(key);
        const tokensTotal = Number(rec.tokens && rec.tokens.total) || 0;
        if (prev) prev.tokens = tokensTotal || prev.tokens;
        else byId.set(key, { day: pacificDay(Date.parse(rec.timestamp)), tokens: tokensTotal });
      }
      const countsByDay = {};
      for (const { day, tokens: t } of byId.values()) {
        if (!countsByDay[day]) countsByDay[day] = { requests: 0, tokens: 0 };
        countsByDay[day].requests++;
        countsByDay[day].tokens += t;
      }

      this._geminiFileCache.set(f.p, { mtimeMs: f.m, size: f.size, countsByDay });
      const dayCounts = countsByDay[today];
      if (dayCounts) {
        requests += dayCounts.requests;
        tokens += dayCounts.tokens;
      }
    }
    // Forget files that dropped out of the 26-hour window, so the cache stays small
    const current = new Set(files.map(f => f.p));
    for (const p of this._geminiFileCache.keys()) {
      if (!current.has(p)) this._geminiFileCache.delete(p);
    }
    // A reading from Gemini's own footer today beats any estimate
    if (this._geminiExact && pacificDay(this._geminiExact.at) === today) {
      this.providers.gemini = this._geminiExactProvider();
      return;
    }
    if (requests === 0 && !this.providers.gemini) return;
    const limit = Number(this.getSetting('usage.geminiDailyLimit')) || GEMINI_DEFAULT_DAILY_LIMIT;
    this.providers.gemini = {
      label: 'Gemini',
      windows: [{ key: 'today', label: 'Today', pct: pct((requests / limit) * 100), resetsAt: nextPacificMidnight(now), used: requests, limit }],
      tokensToday: tokens,
      updatedAt: now,
      estimate: true,
      source: `Estimate: ${requests} Gemini responses today against a ${limit}/day limit (set it in Settings). Open a Gemini terminal to see the exact quota.`
    };
  }

  /** Is this chats/*.jsonl file in a Gemini project rooted in a temp folder? */
  _isTempProject(chatFile) {
    if (!this._tempDirs.length) return false;
    const projectDir = path.dirname(path.dirname(chatFile));
    if (!this._projectRootCache.has(projectDir)) {
      let root = null;
      try { root = normDir(fs.readFileSync(path.join(projectDir, '.project_root'), 'utf8').trim()); } catch (e) {}
      this._projectRootCache.set(projectDir, root);
    }
    const root = this._projectRootCache.get(projectDir);
    return !!root && this._tempDirs.some(t => root === t || root.startsWith(t + '/'));
  }

  _tail(file, bytes) {
    const size = fs.statSync(file).size;
    const len = Math.min(size, bytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  snapshot() {
    const now = this.now();
    const providers = {};
    for (const [pKey, provider] of Object.entries(this.providers)) {
      if (!provider || !Array.isArray(provider.windows)) {
        providers[pKey] = provider;
        continue;
      }
      const windows = provider.windows.map((w) => {
        if (w.resetsAt && w.resetsAt <= now) {
          return { ...w, pct: 0, reset: true };
        }
        return { ...w };
      });
      providers[pKey] = { ...provider, windows };
    }
    return { providers, context: this.context };
  }

  _emit() {
    const snap = this.snapshot();
    const key = JSON.stringify({
      p: Object.fromEntries(
        Object.entries(snap.providers).map(([k, v]) => [
          k,
          { windows: v.windows, updatedAt: v.updatedAt }
        ])
      ),
      c: snap.context
    });
    if (key === this._lastKey) return;
    this._lastKey = key;
    if (this.broadcast) this.broadcast('usage_status', snap);
  }
}

function findKey(obj, key, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] && typeof obj[key] === 'object') return obj[key];
  for (const v of Object.values(obj)) {
    const r = findKey(v, key, depth + 1);
    if (r) return r;
  }
  return null;
}

/** Lower-case on Windows, forward slashes, no trailing slash. */
function normDir(p) {
  if (!p) return null;
  let s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') s = s.toLowerCase();
  return s;
}

/** os.tmpdir() in both its short (8.3) and long form. */
function defaultTempDirs() {
  const dirs = [os.tmpdir()];
  try { dirs.push(fs.realpathSync.native(os.tmpdir())); } catch (e) {}
  return [...new Set(dirs)];
}

export const _test = { pacificDay, nextPacificMidnight, toMs };
