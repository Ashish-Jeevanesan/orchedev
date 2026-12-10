// server/worker_sessions.js
// BUG-041: Worker CLI session lifecycle, context monitoring, handoff, and clean-up

import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';
import { findGeminiProjectDir, firstLineSessionId, CONTEXT_WINDOWS } from './gemini_active_session.js';

export class WorkerSessions {
  /**
   * @param {object} opts
   * @param {import('./work_store.js').WorkStore} opts.store
   * @param {object} opts.terminals
   * @param {object} [opts.intercom]
   * @param {object} [opts.transcriptMirror]
   * @param {function} [opts.broadcast]
   * @param {string} [opts.homeDir]
   * @param {string} [opts.cwd]
   * @param {function} [opts.onThreshold]
   */
  constructor({ store, terminals, intercom, transcriptMirror, broadcast, homeDir, cwd, onThreshold } = {}) {
    this.store = store;
    this.terminals = terminals;
    this.intercom = intercom;
    this.transcriptMirror = transcriptMirror;
    this.broadcast = broadcast;
    this.homeDir = homeDir || process.env.HOME || process.env.USERPROFILE || '';
    this.cwd = cwd || process.cwd();
    this.onThreshold = onThreshold || null;

    this.activeSessions = new Map(); // terminalId -> row object
    this.terminalGenerations = new Map(); // terminalId -> number

    // Rows still open from a previous run that did not shut down cleanly
    for (const row of this.store?.listWorkerSessions?.({ retired: false }) || []) {
      this.store.endWorkerSession(row.id, 'app_exit', Date.now());
    }

    // Clean-up at start (after a minute, once auto-started terminals are running) and hourly
    this.startupCleanupTimer = setTimeout(() => {
      this.startupCleanupTimer = null;
      try { this.cleanup(); } catch (err) {
        logger.error('SESSIONS:CLEANUP_ERROR', `Error during start-up session cleanup: ${err.message}`, { error: err.message });
      }
    }, 60 * 1000);
    this.startupCleanupTimer.unref?.();

    // Hourly cleanup timer (unref'd so it does not hold the Node process open)
    this.cleanupTimer = setInterval(() => {
      try {
        this.cleanup();
      } catch (err) {
        logger.error('SESSIONS:CLEANUP_ERROR', `Error during periodic session cleanup: ${err.message}`, { error: err.message });
      }
    }, 60 * 60 * 1000);
    if (this.cleanupTimer && typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  getSetting(key, fallback = null) {
    if (this.store && typeof this.store.getSetting === 'function') {
      return this.store.getSetting(key, fallback);
    }
    return fallback;
  }

  getPolicy(terminalId) {
    const inst = this.terminals?.getInstance?.(terminalId);
    const agent = inst?.integration || (terminalId.startsWith('claude') ? 'claude' : terminalId.startsWith('codex') ? 'codex' : 'gemini');
    if (agent === 'claude') {
      return this.getSetting('agents.sessionPolicy.claude', 'continue');
    } else if (agent === 'codex') {
      return this.getSetting('agents.sessionPolicy.codex', 'per_task');
    }
    return this.getSetting('agents.sessionPolicy.gemini', 'per_task');
  }

  getContextWindows() {
    const raw = this.getSetting('agents.contextWindows', null);
    if (raw) {
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (typeof parsed === 'object' && parsed !== null) {
          return { ...CONTEXT_WINDOWS, ...parsed };
        }
      } catch (e) {}
    }
    return CONTEXT_WINDOWS;
  }

  _detectAgent(terminalId) {
    const inst = this.terminals?.getInstance?.(terminalId);
    if (inst?.integration) return inst.integration;
    if (terminalId.startsWith('claude')) return 'claude';
    if (terminalId.startsWith('codex')) return 'codex';
    return 'gemini';
  }

  onTerminalStarted(terminalId, cliSessionId, resumed = false) {
    if (!terminalId || !cliSessionId) return null;
    const agent = this._detectAgent(terminalId);

    // Reuse existing open row if resuming same CLI session ID
    if (resumed) {
      const active = this.activeSessions.get(terminalId);
      if (active && active.cliSessionId === cliSessionId) {
        return active;
      }
      const openRows = this.store.listWorkerSessions({ terminalId, retired: false });
      const matching = openRows.find(r => r.cliSessionId === cliSessionId);
      if (matching) {
        this.activeSessions.set(terminalId, matching);
        return matching;
      }
    }

    // End existing session if open
    const current = this.activeSessions.get(terminalId);
    if (current) {
      this.retireSession(terminalId, 'exited');
    }

    const gen = (this.terminalGenerations.get(terminalId) || 0) + 1;
    this.terminalGenerations.set(terminalId, gen);

    const row = this.store.openWorkerSession({
      terminalId,
      agent,
      cliSessionId,
      generation: gen,
      owned: 1,
      startedAt: Date.now(),
      cwd: this._projectCwd()
    });

    this.activeSessions.set(terminalId, row);
    return row;
  }

  onSessionSwitched(terminalId, fromSessionId, toSessionId) {
    if (!terminalId || !toSessionId) return null;
    const agent = this._detectAgent(terminalId);

    const current = this.activeSessions.get(terminalId);
    if (current) {
      this.retireSession(terminalId, 'user_restart');
    }

    const gen = (this.terminalGenerations.get(terminalId) || 0) + 1;
    this.terminalGenerations.set(terminalId, gen);

    // User switched session is unowned (owned = 0)
    const row = this.store.openWorkerSession({
      terminalId,
      agent,
      cliSessionId: toSessionId,
      generation: gen,
      owned: 0,
      startedAt: Date.now(),
      cwd: this._projectCwd()
    });

    this.activeSessions.set(terminalId, row);
    return row;
  }

  onTaskClaimed(terminalId, taskId) {
    if (!terminalId || !taskId) return;
    let row = this.activeSessions.get(terminalId);
    if (!row) {
      const openRows = this.store.listWorkerSessions({ terminalId, retired: false });
      if (openRows.length > 0) {
        row = openRows[0];
        this.activeSessions.set(terminalId, row);
      }
    }

    if (row) {
      const nextCount = (row.taskCount || 0) + 1;
      this.store.updateWorkerSession(row.id, {
        taskCount: nextCount,
        lastTaskId: taskId
      });
      row.taskCount = nextCount;
      row.lastTaskId = taskId;
    }

    // Update task object with phase and sessionCount
    const task = this.intercom?.getTask?.(taskId) || this.intercom?.delegations?.get?.(taskId);
    if (task) {
      task.sessionCount = (task.sessionCount || 0) + 1;
      task.phase = 'working';
      if (typeof this.intercom._persist === 'function') {
        this.intercom._persist();
      }
    }
  }

  onTerminalExited(terminalId, reason = 'exited') {
    if (!terminalId) return;
    this.retireSession(terminalId, reason);
  }

  retireSession(terminalId, reason = 'exited') {
    let row = this.activeSessions.get(terminalId);
    if (!row) {
      const openRows = this.store.listWorkerSessions({ terminalId, retired: false });
      if (openRows.length > 0) {
        row = openRows[0];
      }
    }
    if (!row) return;

    this.store.endWorkerSession(row.id, reason, Date.now());
    if (row.lastTaskId) {
      this.store.addEvent(row.lastTaskId, 'SESSION_RETIRED', 'worker_sessions', `Worker session retired: ${row.cliSessionId} (${reason})`);
    }
    this.activeSessions.delete(terminalId);
  }

  needsFreshSession(terminalId) {
    const policy = this.getPolicy(terminalId);
    if (policy === 'continue') return false;

    let row = this.activeSessions.get(terminalId);
    if (!row) {
      const openRows = this.store.listWorkerSessions({ terminalId, retired: false });
      if (openRows.length > 0) {
        row = openRows[0];
        this.activeSessions.set(terminalId, row);
      }
    }
    if (!row) return false;

    const taskCount = row.taskCount || 0;
    if (policy === 'per_task') {
      return taskCount >= 1;
    }
    if (policy === 'every_n') {
      const n = Math.max(2, Math.min(20, Number(this.getSetting('agents.sessionEveryN', 5)) || 5));
      return taskCount >= n;
    }
    return false;
  }

  getActiveSession(terminalId) {
    let row = this.activeSessions.get(terminalId);
    if (!row) {
      const openRows = this.store.listWorkerSessions({ terminalId, retired: false });
      if (openRows.length > 0) {
        row = openRows[0];
        this.activeSessions.set(terminalId, row);
      }
    }
    return row || null;
  }

  getActiveSessionId(terminalId) {
    return this.getActiveSession(terminalId)?.cliSessionId || null;
  }

  updateContext(terminalId, ctx) {
    if (!terminalId || !ctx) return;
    const row = this.getActiveSession(terminalId);
    if (!row) return;

    const updates = { fileBytes: ctx.bytes };
    if (ctx.inputTokens !== null && ctx.inputTokens !== undefined) {
      updates.lastInputTokens = ctx.inputTokens;
      if (!row.peakInputTokens || ctx.inputTokens > row.peakInputTokens) {
        updates.peakInputTokens = ctx.inputTokens;
        row.peakInputTokens = ctx.inputTokens;
      }
      row.lastInputTokens = ctx.inputTokens;
    }
    if (ctx.model) {
      updates.model = ctx.model;
      row.model = ctx.model;
    }
    this.store.updateWorkerSession(row.id, updates);

    const windows = this.getContextWindows();
    const windowTokens = (ctx.model && windows[ctx.model]) || windows.default || 1_000_000;
    const pct = (windowTokens > 0 && ctx.inputTokens !== null && ctx.inputTokens !== undefined)
      ? Math.round((ctx.inputTokens / windowTokens) * 100)
      : null;

    if (this.broadcast) {
      this.broadcast('worker_context', {
        terminalId,
        inputTokens: ctx.inputTokens,
        windowTokens,
        pct,
        model: ctx.model
      });
    }

    const rawPct = Number(this.getSetting('agents.handoffThresholdPct', 60));
    const thresholdPct = Number.isFinite(rawPct) ? Math.max(30, Math.min(90, rawPct)) : 60;
    const rawTokens = Number(this.getSetting('agents.handoffMaxTokens', 400000));
    const maxTokens = Number.isFinite(rawTokens) ? Math.max(50000, Math.min(2000000, rawTokens)) : 400000;

    const thresholdCrossed = (pct !== null && pct >= thresholdPct) ||
      (ctx.inputTokens !== null && ctx.inputTokens !== undefined && ctx.inputTokens >= maxTokens);

    if (thresholdCrossed) {
      // Once per session row and task: a worker that finished its task instead of writing
      // the handoff keeps this big session, and its next task must be asked again.
      const task = this.intercom?.getActiveTask?.(terminalId);
      if (task && (task.phase === 'working' || task.phase === 'resumed') && row.thresholdFiredFor !== task.correlationId) {
        row.thresholdFiredFor = task.correlationId;
        if (typeof this.onThreshold === 'function') {
          this.onThreshold(terminalId, { ...ctx, pct, windowTokens });
        }
      }
    }
  }

  /** The project folder terminals run in now (it changes when a workspace is opened). */
  _projectCwd() {
    return this.terminals?.projectCwd || this.cwd;
  }

  /** Session IDs whose chat files must never be deleted: running, hibernated (waking
   *  resumes them) and every open row. */
  _protectedSessionIds() {
    const ids = new Set();
    for (const inst of this.terminals?.listAgentInstances?.() || []) {
      const st = this.terminals.getStatus?.(inst.id);
      if (st?.cliSessionId) ids.add(st.cliSessionId);
    }
    for (const id of this.terminals?.getHibernatedSessionIds?.() || []) ids.add(id);
    for (const row of this.store.listWorkerSessions({ retired: false })) ids.add(row.cliSessionId);
    return ids;
  }

  /** Deletes the one .jsonl in `dir` named `*-<id8>.jsonl` whose first line has this sessionId. */
  _deleteSessionFile(dir, row, kind, now) {
    if (!dir || !fs.existsSync(dir)) return false;
    const suffix = `-${row.cliSessionId.slice(0, 8)}.jsonl`;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(suffix)) continue;
      const fp = path.join(dir, f);
      if (firstLineSessionId(fp) !== row.cliSessionId) continue;
      try {
        fs.unlinkSync(fp);
      } catch (e) {
        logger.warn('SESSION:FILE_DELETE_FAILED', `Could not delete ${fp}: ${e.message}`, { path: fp, sessionId: row.cliSessionId, kind });
        return false;
      }
      logger.info('SESSION:FILE_DELETED', `Deleted retired ${kind === 'cli' ? 'CLI session' : 'mirror'} file ${fp}`, { path: fp, sessionId: row.cliSessionId, kind });
      if (row.lastTaskId) {
        this.store.addEvent(row.lastTaskId, 'SESSION_FILE_DELETED', 'worker_sessions', `Deleted ${kind} session file for ${row.cliSessionId}`);
      }
      return true;
    }
    return false;
  }

  cleanup(now = Date.now()) {
    const protectedIds = this._protectedSessionIds();
    const rawDays = Number(this.getSetting('agents.keepRetiredSessionDays', 7));
    const keepDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(90, Math.floor(rawDays))) : 7;
    const keepMs = keepDays * 24 * 60 * 60 * 1000;

    for (const row of this.store.listWorkerSessions({ retired: true })) {
      // Never Claude's sessions (the orchestrator), unowned rows, or a protected session
      if (row.agent === 'claude' || row.owned === 0 || protectedIds.has(row.cliSessionId)) continue;
      const cwd = row.cwd || this._projectCwd();

      if (row.deletedAt === null) {
        const projectDir = findGeminiProjectDir(this.homeDir, cwd);
        const chatsDir = projectDir ? path.join(projectDir, 'chats') : null;
        try {
          if (this._deleteSessionFile(chatsDir, row, 'cli', now)) {
            this.store.updateWorkerSession(row.id, { deletedAt: now });
          }
        } catch (e) {}
      }

      if (row.mirrorDeletedAt === null && row.endedAt && now - row.endedAt >= keepMs) {
        try {
          if (this._deleteSessionFile(path.join(cwd, '.workbench_cli_sessions', 'gemini'), row, 'mirror', now)) {
            this.store.updateWorkerSession(row.id, { mirrorDeletedAt: now });
          }
        } catch (e) {}
      }
    }
  }

  shutdown() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.startupCleanupTimer) {
      clearTimeout(this.startupCleanupTimer);
      this.startupCleanupTimer = null;
    }
    const now = Date.now();
    for (const [id, row] of this.activeSessions.entries()) {
      try {
        this.store.endWorkerSession(row.id, 'app_exit', now);
      } catch (e) {}
    }
    this.activeSessions.clear();
  }
}
