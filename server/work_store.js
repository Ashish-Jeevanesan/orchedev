// D:\Ashish_P\AI-Tools\custom-OCT\server\work_store.js
// Durable local work store (SQLite via Node's built-in node:sqlite — no network, no extra dependency).
// Created on first start, reopened and resumed on every later start.
//
// Tables
//   tasks        every delegated task (full JSON + indexed columns for FIFO queries)
//   task_events  append-only lifecycle log (queued, claimed, advice, completed, notified, ...)
//   deliveries   outbox of messages OrcheDev must type into a terminal (wake-ups, reports, advice)
//   terminals    extra terminal instances so they (and their queues) come back after a restart
//   settings     small key/value settings (e.g. agent approval policy)

import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

// node:sqlite prints a one-time ExperimentalWarning on Node 22; keep the console clean for that one warning.
const originalEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const text = typeof warning === 'string' ? warning : warning?.message || '';
  if (/SQLite is an experimental feature/i.test(text)) return;
  return originalEmitWarning.call(process, warning, ...args);
};
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = originalEmitWarning;

export const SCHEMA_VERSION = 4;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS tasks (
    correlation_id TEXT PRIMARY KEY,
    queue_seq      INTEGER,
    from_agent     TEXT,
    to_agent       TEXT,
    state          TEXT,
    created_at     INTEGER,
    queued_at      INTEGER,
    updated_at     INTEGER,
    workspace_id   TEXT,
    data           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks (to_agent, state, queue_seq);
  CREATE TABLE IF NOT EXISTS workspaces (
    id             TEXT PRIMARY KEY,
    name           TEXT UNIQUE NOT NULL,
    root_dir       TEXT NOT NULL,
    terminals      TEXT,
    created_at     INTEGER,
    updated_at     INTEGER,
    last_opened_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_workspaces_name ON workspaces (name);
  CREATE TABLE IF NOT EXISTS task_events (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    correlation_id TEXT,
    ts             INTEGER NOT NULL,
    type           TEXT NOT NULL,
    actor          TEXT,
    summary        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_events_task ON task_events (correlation_id, id);
  CREATE TABLE IF NOT EXISTS deliveries (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    terminal_id    TEXT NOT NULL,
    correlation_id TEXT,
    kind           TEXT NOT NULL,
    message        TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    delivered_at   INTEGER,
    attempts       INTEGER NOT NULL DEFAULT 0,
    status         TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON deliveries (status, terminal_id, id);
  CREATE TABLE IF NOT EXISTS terminals (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL,
    label       TEXT,
    created_at  INTEGER,
    auto_pickup INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS worker_sessions (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    terminal_id        TEXT NOT NULL,
    agent              TEXT NOT NULL,
    cli_session_id     TEXT NOT NULL,
    generation         INTEGER NOT NULL,
    owned              INTEGER NOT NULL DEFAULT 1,
    started_at         INTEGER NOT NULL,
    ended_at           INTEGER,
    end_reason         TEXT,
    task_count         INTEGER NOT NULL DEFAULT 0,
    last_task_id       TEXT,
    model              TEXT,
    last_input_tokens  INTEGER,
    peak_input_tokens  INTEGER,
    file_bytes         INTEGER,
    deleted_at         INTEGER,
    mirror_deleted_at  INTEGER,
    cwd                TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ws_terminal ON worker_sessions (terminal_id, ended_at);
  CREATE TABLE IF NOT EXISTS task_handoffs (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id            TEXT NOT NULL,
    from_session_id    TEXT,
    to_session_id      TEXT,
    created_at         INTEGER NOT NULL,
    source             TEXT NOT NULL,
    content            TEXT NOT NULL,
    context_tokens     INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_handoff_task ON task_handoffs (task_id, id);
  CREATE TABLE IF NOT EXISTS direct_prompts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    terminal_id     TEXT NOT NULL,
    agent           TEXT NOT NULL,
    cli_session_id  TEXT,
    ts              INTEGER NOT NULL,
    kind            TEXT NOT NULL,
    text            TEXT,
    chars           INTEGER NOT NULL,
    truncated       INTEGER NOT NULL DEFAULT 0,
    source          TEXT NOT NULL,
    task_id         TEXT,
    tracked_task_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_direct_ts ON direct_prompts (ts);
`;

export class WorkStore {
  /**
   * @param {object} opts
   * @param {string} opts.dbPath  file path, or ':memory:' for an ephemeral store (tests)
   */
  constructor({ dbPath = ':memory:' } = {}) {
    this.dbPath = dbPath;
    this.isMemory = dbPath === ':memory:';
    this.created = false;
    this.db = this._open();
    this._prepare();
  }

  _open() {
    if (!this.isMemory) {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      this.created = !fs.existsSync(this.dbPath);
    }

    const openAndInit = () => {
      let db = null;
      try {
        db = new DatabaseSync(this.dbPath);
        db.exec('PRAGMA journal_mode = WAL;');
        db.exec('PRAGMA synchronous = NORMAL;');
        db.exec('PRAGMA busy_timeout = 3000;');
        db.exec(SCHEMA);

        // Idempotent migrations for existing databases
        const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
        if (!taskCols.includes('workspace_id')) {
          db.exec('ALTER TABLE tasks ADD COLUMN workspace_id TEXT;');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks (workspace_id);');
        // BUG-041: a worker session's project folder, so clean-up finds its chat files after a workspace switch
        const wsCols = db.prepare('PRAGMA table_info(worker_sessions)').all().map(c => c.name);
        if (!wsCols.includes('cwd')) {
          db.exec('ALTER TABLE worker_sessions ADD COLUMN cwd TEXT;');
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS workspaces (
            id             TEXT PRIMARY KEY,
            name           TEXT UNIQUE NOT NULL,
            root_dir       TEXT NOT NULL,
            terminals      TEXT,
            created_at     INTEGER,
            updated_at     INTEGER,
            last_opened_at INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_workspaces_name ON workspaces (name);
        `);
        // BUG-044: direct prompts table for recording user steering & prompts
        db.exec(`
          CREATE TABLE IF NOT EXISTS direct_prompts (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            terminal_id     TEXT NOT NULL,
            agent           TEXT NOT NULL,
            cli_session_id  TEXT,
            ts              INTEGER NOT NULL,
            kind            TEXT NOT NULL,
            text            TEXT,
            chars           INTEGER NOT NULL,
            truncated       INTEGER NOT NULL DEFAULT 0,
            source          TEXT NOT NULL,
            task_id         TEXT,
            tracked_task_id TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_direct_ts ON direct_prompts (ts);
        `);

        // Integrity probe so a damaged file is detected at boot, not mid-task
        db.prepare('SELECT COUNT(*) AS n FROM tasks').get();
        return db;
      } catch (err) {
        // Release the file handle so a damaged file can be moved aside (Windows locks open files)
        try { if (db) db.close(); } catch (e) {}
        throw err;
      }
    };

    try {
      const db = openAndInit();
      db.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run('schema_version', String(SCHEMA_VERSION));
      db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('created_at', String(Date.now()));
      logger.info(
        'STORE:OPENED',
        this.isMemory
          ? 'Opened in-memory work store'
          : `${this.created ? 'Created new' : 'Resumed existing'} work store at ${this.dbPath}`,
        { dbPath: this.dbPath, created: this.created }
      );
      return db;
    } catch (err) {
      if (this.isMemory) throw err;
      // Preserve a damaged database for inspection and start a fresh one
      const backup = `${this.dbPath}.corrupt_${Date.now()}`;
      try {
        fs.renameSync(this.dbPath, backup);
        for (const suffix of ['-wal', '-shm']) {
          if (fs.existsSync(this.dbPath + suffix)) fs.renameSync(this.dbPath + suffix, backup + suffix);
        }
      } catch (e) {}
      logger.error('STORE:CORRUPT_BACKUP_CREATED', `Work store could not be opened (${err.message}); preserved at ${backup}`, {
        error: err.message,
        backup
      });
      this.created = true;
      return openAndInit();
    }
  }

  _prepare() {
    const db = this.db;
    this.stmts = {
      upsertTask: db.prepare(`
        INSERT INTO tasks (correlation_id, queue_seq, from_agent, to_agent, state, created_at, queued_at, updated_at, workspace_id, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(correlation_id) DO UPDATE SET
          queue_seq = excluded.queue_seq, from_agent = excluded.from_agent, to_agent = excluded.to_agent,
          state = excluded.state, created_at = excluded.created_at, queued_at = excluded.queued_at,
          updated_at = excluded.updated_at, workspace_id = excluded.workspace_id, data = excluded.data
      `),
      loadTasks: db.prepare('SELECT workspace_id, data FROM tasks ORDER BY COALESCE(queue_seq, 0), created_at'),
      countTasks: db.prepare('SELECT COUNT(*) AS n FROM tasks'),
      tasksForWorkspace: db.prepare(`
        SELECT workspace_id, data FROM tasks
        WHERE workspace_id = ?
        ORDER BY created_at DESC
      `),
      countTasksForWorkspace: db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ?'),
      listWorkspaces: db.prepare(`
        SELECT id, name, root_dir AS rootDir, terminals, created_at AS createdAt, updated_at AS updatedAt, last_opened_at AS lastOpenedAt
        FROM workspaces
        ORDER BY name COLLATE NOCASE ASC
      `),
      getWorkspace: db.prepare(`
        SELECT id, name, root_dir AS rootDir, terminals, created_at AS createdAt, updated_at AS updatedAt, last_opened_at AS lastOpenedAt
        FROM workspaces
        WHERE id = ?
      `),
      getWorkspaceByName: db.prepare(`
        SELECT id, name, root_dir AS rootDir, terminals, created_at AS createdAt, updated_at AS updatedAt, last_opened_at AS lastOpenedAt
        FROM workspaces
        WHERE LOWER(name) = LOWER(?)
      `),
      upsertWorkspace: db.prepare(`
        INSERT INTO workspaces (id, name, root_dir, terminals, created_at, updated_at, last_opened_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          root_dir = excluded.root_dir,
          terminals = excluded.terminals,
          updated_at = excluded.updated_at,
          last_opened_at = COALESCE(excluded.last_opened_at, workspaces.last_opened_at)
      `),
      deleteWorkspace: db.prepare('DELETE FROM workspaces WHERE id = ?'),
      addEvent: db.prepare('INSERT INTO task_events (correlation_id, ts, type, actor, summary) VALUES (?, ?, ?, ?, ?)'),
      listEvents: db.prepare('SELECT id, correlation_id AS correlationId, ts, type, actor, summary FROM task_events WHERE correlation_id = ? ORDER BY id'),
      addDelivery: db.prepare(`
        INSERT INTO deliveries (terminal_id, correlation_id, kind, message, created_at)
        VALUES (?, ?, ?, ?, ?)
      `),
      pendingDeliveries: db.prepare(`SELECT id, terminal_id AS terminalId, correlation_id AS correlationId, kind, message,
        created_at AS createdAt, attempts FROM deliveries WHERE status = 'pending' ORDER BY id`),
      deliveriesForTask: db.prepare(`SELECT id, terminal_id AS terminalId, kind, created_at AS createdAt, delivered_at AS deliveredAt,
        status, attempts FROM deliveries WHERE correlation_id = ? ORDER BY id`),
      markDelivered: db.prepare(`UPDATE deliveries SET status = 'delivered', delivered_at = ?, attempts = attempts + 1 WHERE id = ?`),
      markDropped: db.prepare(`UPDATE deliveries SET status = ?, attempts = attempts + 1 WHERE id = ?`),
      saveTerminal: db.prepare(`
        INSERT INTO terminals (id, profile_id, label, created_at, auto_pickup) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET profile_id = excluded.profile_id, label = excluded.label, auto_pickup = excluded.auto_pickup
      `),
      deleteTerminal: db.prepare('DELETE FROM terminals WHERE id = ?'),
      listTerminals: db.prepare('SELECT id, profile_id AS profileId, label, created_at AS createdAt, auto_pickup AS autoPickup FROM terminals ORDER BY created_at'),
      getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
      setSetting: db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
      deleteSetting: db.prepare('DELETE FROM settings WHERE key = ?'),
      addDirectPrompt: db.prepare(`
        INSERT INTO direct_prompts (terminal_id, agent, cli_session_id, ts, kind, text, chars, truncated, source, task_id, tracked_task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getDirectPrompt: db.prepare(`
        SELECT id, terminal_id, agent, cli_session_id, ts, kind, text, chars, truncated, source, task_id, tracked_task_id
        FROM direct_prompts WHERE id = ?
      `),
      listDirectPrompts: db.prepare(`
        SELECT * FROM (
          SELECT id, terminal_id, agent, cli_session_id, ts, kind, text, chars, truncated, source, task_id, tracked_task_id
          FROM direct_prompts WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT ?
        ) ORDER BY ts ASC, id ASC
      `),
      clearDirectPromptTracked: db.prepare(`
        UPDATE direct_prompts SET tracked_task_id = NULL WHERE id = ? AND tracked_task_id = ?
      `),
      setDirectPromptTracked: db.prepare(`
        UPDATE direct_prompts SET tracked_task_id = ? WHERE id = ? AND tracked_task_id IS NULL
      `),
      pruneDirectPrompts: db.prepare(`
        DELETE FROM direct_prompts WHERE ts < ?
      `),
      clearDirectPromptText: db.prepare(`
        UPDATE direct_prompts SET text = NULL WHERE text IS NOT NULL
      `),
      redactDirectPromptEvents: db.prepare(`
        UPDATE task_events SET summary = ? WHERE type = 'USER_DIRECT_PROMPT' AND ts < ?
      `)
    };
  }

  // ── Tasks ──────────────────────────────────────────────────────────────────

  saveTasks(tasks) {
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const t of tasks) {
        const taskData = { ...t };
        if (taskData.phase === undefined) taskData.phase = 'working';
        if (taskData.sessionCount === undefined) taskData.sessionCount = 0;
        this.stmts.upsertTask.run(
          t.correlationId,
          Number.isFinite(t.queueSeq) ? t.queueSeq : null,
          t.fromAgent || null,
          t.toAgent || null,
          t.state || null,
          t.createdAt || now,
          t.queuedAt || null,
          now,
          t.workspaceId || t.workspace_id || null,
          JSON.stringify(taskData)
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch (e) {}
      throw err;
    }
  }

  loadTasks() {
    const out = [];
    for (const row of this.stmts.loadTasks.all()) {
      try {
        const t = JSON.parse(row.data);
        if (row.workspace_id && !t.workspaceId) {
          t.workspaceId = row.workspace_id;
        }
        if (t.phase === undefined) t.phase = 'working';
        if (t.sessionCount === undefined) t.sessionCount = 0;
        out.push(t);
      } catch (e) {
        logger.warn('STORE:TASK_ROW_SKIPPED', `Skipped unreadable task row: ${e.message}`);
      }
    }
    return out;
  }

  listTasksForWorkspace(workspaceId) {
    if (!workspaceId) return [];
    const out = [];
    for (const row of this.stmts.tasksForWorkspace.all(workspaceId)) {
      try {
        const t = JSON.parse(row.data);
        t.workspaceId = t.workspaceId || row.workspace_id;
        out.push(t);
      } catch (e) {
        logger.warn('STORE:TASK_ROW_SKIPPED', `Skipped unreadable task row: ${e.message}`);
      }
    }
    return out;
  }

  taskCount() {
    return this.stmts.countTasks.get().n;
  }

  // ── Workspaces ─────────────────────────────────────────────────────────────

  listWorkspaces() {
    const rows = this.stmts.listWorkspaces.all();
    return rows.map(r => {
      let terminals = [];
      try {
        terminals = r.terminals ? JSON.parse(r.terminals) : [];
      } catch (e) {}
      let taskCount = 0;
      try {
        taskCount = this.stmts.countTasksForWorkspace.get(r.id)?.n || 0;
      } catch (e) {}
      return {
        id: r.id,
        name: r.name,
        rootDir: r.rootDir,
        terminals,
        terminalCount: terminals.length,
        taskCount,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        lastOpenedAt: r.lastOpenedAt
      };
    });
  }

  getWorkspace(id) {
    if (!id) return null;
    const r = this.stmts.getWorkspace.get(id);
    if (!r) return null;
    let terminals = [];
    try {
      terminals = r.terminals ? JSON.parse(r.terminals) : [];
    } catch (e) {}
    let taskCount = 0;
    try {
      taskCount = this.stmts.countTasksForWorkspace.get(r.id)?.n || 0;
    } catch (e) {}
    return {
      id: r.id,
      name: r.name,
      rootDir: r.rootDir,
      terminals,
      terminalCount: terminals.length,
      taskCount,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastOpenedAt: r.lastOpenedAt
    };
  }

  getWorkspaceByName(name) {
    if (!name) return null;
    const r = this.stmts.getWorkspaceByName.get(name.trim());
    if (!r) return null;
    let terminals = [];
    try {
      terminals = r.terminals ? JSON.parse(r.terminals) : [];
    } catch (e) {}
    let taskCount = 0;
    try {
      taskCount = this.stmts.countTasksForWorkspace.get(r.id)?.n || 0;
    } catch (e) {}
    return {
      id: r.id,
      name: r.name,
      rootDir: r.rootDir,
      terminals,
      terminalCount: terminals.length,
      taskCount,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastOpenedAt: r.lastOpenedAt
    };
  }

  saveWorkspace({ id, name, rootDir, terminals = [], createdAt = null, updatedAt = null, lastOpenedAt = null }) {
    if (!id || !name || !rootDir) {
      throw new Error('Workspace id, name, and rootDir are required');
    }
    const now = Date.now();
    const terminalsJson = typeof terminals === 'string' ? terminals : JSON.stringify(terminals || []);
    this.stmts.upsertWorkspace.run(
      id,
      name.trim(),
      rootDir,
      terminalsJson,
      createdAt || now,
      updatedAt || now,
      lastOpenedAt || null
    );
    return this.getWorkspace(id);
  }

  deleteWorkspace(id) {
    if (!id) return false;
    const res = this.stmts.deleteWorkspace.run(id);
    const active = this.getActiveWorkspaceId();
    if (active === id) {
      this.setActiveWorkspace(null);
    }
    return res.changes > 0;
  }

  setActiveWorkspace(id) {
    if (id) {
      this.setSetting('active_workspace_id', String(id));
    } else {
      this.stmts.deleteSetting.run('active_workspace_id');
    }
  }

  getActiveWorkspaceId() {
    return this.getSetting('active_workspace_id', null);
  }

  getActiveWorkspace() {
    const id = this.getActiveWorkspaceId();
    if (!id) return null;
    return this.getWorkspace(id);
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  addEvent(first, type, actor = 'system', summary = '') {
    if (typeof first === 'object' && first !== null) {
      const { correlationId = null, type: t, actor: a = 'system', summary: s = '' } = first;
      this.stmts.addEvent.run(correlationId, Date.now(), String(t), String(a || 'system'), String(s || '').slice(0, 2000));
    } else {
      this.stmts.addEvent.run(first || null, Date.now(), String(type), String(actor || 'system'), String(summary || '').slice(0, 2000));
    }
  }

  listEvents(correlationId) {
    return this.stmts.listEvents.all(correlationId);
  }

  // ── Deliveries (outbox) ────────────────────────────────────────────────────

  enqueueDelivery({ terminalId, correlationId = null, kind, message }) {
    const res = this.stmts.addDelivery.run(terminalId, correlationId, kind, message, Date.now());
    return Number(res.lastInsertRowid);
  }

  pendingDeliveries() {
    return this.stmts.pendingDeliveries.all();
  }

  deliveriesForTask(correlationId) {
    return this.stmts.deliveriesForTask.all(correlationId);
  }

  markDelivered(id) {
    this.stmts.markDelivered.run(Date.now(), id);
  }

  markDropped(id, status = 'dropped') {
    this.stmts.markDropped.run(status, id);
  }

  // ── Terminals ──────────────────────────────────────────────────────────────

  saveTerminal({ id, profileId, label, createdAt, autoPickup = true }) {
    this.stmts.saveTerminal.run(id, profileId, label || null, createdAt || Date.now(), autoPickup ? 1 : 0);
  }

  deleteTerminal(id) {
    this.stmts.deleteTerminal.run(id);
  }

  listTerminals() {
    return this.stmts.listTerminals.all().map(r => ({ ...r, autoPickup: !!r.autoPickup }));
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  getSetting(key, fallback = null) {
    const row = this.stmts.getSetting.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch (e) {
      return row.value;
    }
  }

  setSetting(key, value) {
    this.stmts.setSetting.run(key, JSON.stringify(value));
  }

  // ── Worker Sessions & Handoffs ─────────────────────────────────────────────

  openWorkerSession({ terminalId, agent, cliSessionId, generation, owned = 1, startedAt = Date.now(), cwd = null }) {
    const res = this.db.prepare(`
      INSERT INTO worker_sessions (terminal_id, agent, cli_session_id, generation, owned, started_at, task_count, cwd)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `).run(terminalId, agent, cliSessionId, generation, owned ? 1 : 0, startedAt, cwd);
    return {
      id: Number(res.lastInsertRowid),
      terminalId,
      agent,
      cliSessionId,
      generation,
      owned: owned ? 1 : 0,
      startedAt,
      taskCount: 0,
      cwd
    };
  }

  endWorkerSession(id, endReason, endedAt = Date.now()) {
    return this.db.prepare(`
      UPDATE worker_sessions
      SET ended_at = ?, end_reason = ?
      WHERE id = ? AND ended_at IS NULL
    `).run(endedAt, endReason, id);
  }

  updateWorkerSession(id, updates = {}) {
    const fields = [];
    const values = [];
    const map = {
      taskCount: 'task_count',
      lastTaskId: 'last_task_id',
      model: 'model',
      lastInputTokens: 'last_input_tokens',
      peakInputTokens: 'peak_input_tokens',
      fileBytes: 'file_bytes',
      deletedAt: 'deleted_at',
      mirrorDeletedAt: 'mirror_deleted_at',
      endedAt: 'ended_at',
      endReason: 'end_reason'
    };
    for (const [key, col] of Object.entries(map)) {
      if (updates[key] !== undefined) {
        fields.push(`${col} = ?`);
        values.push(updates[key]);
      }
    }
    if (fields.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE worker_sessions SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  listWorkerSessions({ terminalId, retired } = {}) {
    let sql = 'SELECT * FROM worker_sessions';
    const conds = [];
    const params = [];
    if (terminalId) {
      conds.push('terminal_id = ?');
      params.push(terminalId);
    }
    if (retired === true) {
      conds.push('ended_at IS NOT NULL');
    } else if (retired === false) {
      conds.push('ended_at IS NULL');
    }
    if (conds.length > 0) {
      sql += ' WHERE ' + conds.join(' AND ');
    }
    sql += ' ORDER BY started_at DESC, id DESC';
    const rows = this.db.prepare(sql).all(...params);
    return rows.map(r => ({
      id: r.id,
      terminalId: r.terminal_id,
      agent: r.agent,
      cliSessionId: r.cli_session_id,
      generation: r.generation,
      owned: r.owned,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      endReason: r.end_reason,
      taskCount: r.task_count,
      lastTaskId: r.last_task_id,
      model: r.model,
      lastInputTokens: r.last_input_tokens,
      peakInputTokens: r.peak_input_tokens,
      fileBytes: r.file_bytes,
      deletedAt: r.deleted_at,
      mirrorDeletedAt: r.mirror_deleted_at,
      cwd: r.cwd
    }));
  }

  addHandoff({ taskId, fromSessionId = null, toSessionId = null, source = 'agent', content, contextTokens = null, createdAt = Date.now() }) {
    const res = this.db.prepare(`
      INSERT INTO task_handoffs (task_id, from_session_id, to_session_id, created_at, source, content, context_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(taskId, fromSessionId, toSessionId, createdAt, source, content, contextTokens);
    return Number(res.lastInsertRowid);
  }

  /** Records which CLI session a handoff was resumed in. */
  setHandoffToSession(handoffId, toSessionId) {
    this.db.prepare('UPDATE task_handoffs SET to_session_id = ? WHERE id = ?').run(toSessionId, handoffId);
  }

  listHandoffs(taskId) {
    const rows = this.db.prepare(`
      SELECT id, task_id AS taskId, from_session_id AS fromSessionId, to_session_id AS toSessionId,
             created_at AS createdAt, source, content, context_tokens AS contextTokens
      FROM task_handoffs WHERE task_id = ? ORDER BY id ASC
    `).all(taskId);
    return rows;
  }

  // ── Direct Prompts (BUG-044) ───────────────────────────────────────────────

  addDirectPrompt({
    terminal_id,
    agent,
    cli_session_id = null,
    ts,
    kind,
    text = null,
    chars = 0,
    truncated = 0,
    source,
    task_id = null,
    tracked_task_id = null
  }) {
    const res = this.stmts.addDirectPrompt.run(
      terminal_id,
      agent,
      cli_session_id,
      ts,
      kind,
      text,
      chars,
      truncated ? 1 : 0,
      source,
      task_id,
      tracked_task_id
    );
    return Number(res.lastInsertRowid);
  }

  getDirectPrompt(id) {
    if (!id) return null;
    const r = this.stmts.getDirectPrompt.get(Number(id));
    if (!r) return null;
    return { ...r };
  }

  listDirectPrompts({ limit = 200, sinceTs = 0 } = {}) {
    const lim = Math.max(1, Number(limit) || 200);
    const since = Number(sinceTs) || 0;
    return this.stmts.listDirectPrompts.all(since, lim).map(r => ({ ...r }));
  }

  setDirectPromptTracked(id, taskId) {
    if (!id || !taskId) return false;
    const res = this.stmts.setDirectPromptTracked.run(taskId, Number(id));
    return res.changes > 0;
  }

  /** Undo setDirectPromptTracked when the task could not be created (only if it still points at that task). */
  clearDirectPromptTracked(id, taskId) {
    if (!id || !taskId) return false;
    return this.stmts.clearDirectPromptTracked.run(Number(id), taskId).changes > 0;
  }

  pruneDirectPrompts(beforeTs) {
    const res = this.stmts.pruneDirectPrompts.run(Number(beforeTs));
    return res.changes;
  }

  clearDirectPromptText() {
    const res = this.stmts.clearDirectPromptText.run();
    return res.changes;
  }

  redactDirectPromptEvents(beforeTs, summary) {
    const res = this.stmts.redactDirectPromptEvents.run(summary, Number(beforeTs));
    return res.changes;
  }

  close() {
    this.closed = true;
    try {
      this.db.close();
    } catch (e) {}
  }
}
