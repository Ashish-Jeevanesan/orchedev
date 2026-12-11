// D:\Ashish_P\AI-Tools\custom-OCT\server\intercom_service.js
// Central Agent Intercom & Coordination Service for Workbench MCP Bridges
// Workstreams A & B: Formal Transition Matrix, Serialized Persistence Queue, & Fault Recovery

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { EventEmitter } from 'events';
import { logger } from './logger.js';
import { WorkspaceAuthorizationService } from './workspace_authorization.js';

const execFileAsync = promisify(execFile);
const FIVE_MB = 5 * 1024 * 1024;
const MAX_BASELINE_ENTRIES = 2000;

function hashFileOrStat(fullPath) {
  try {
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) return 'dir';
    if (stat.size > FIVE_MB) {
      return `size_mtime:${stat.size}:${stat.mtimeMs}`;
    }
    const buf = fs.readFileSync(fullPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return 'missing';
  }
}

/**
 * BUG-036 (C3, C4, D1): Asynchronously captures baseline git snapshot at task claim time.
 * Uses `git status --porcelain=v1 -z --untracked-files=all` and hashes existing files.
 * Capped at 2,000 entries.
 */
export async function captureWorkspaceBaseline(cwd) {
  if (!cwd) return null;
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024
    });

    const entries = stdout.split('\0').filter(Boolean);
    if (entries.length > MAX_BASELINE_ENTRIES) {
      logger.warn('INTERCOM:BASELINE_TRUNCATED', `Baseline snapshot in ${cwd} exceeded ${MAX_BASELINE_ENTRIES} entries (${entries.length}); truncated`, { cwd, count: entries.length });
    }

    const baseline = new Map();
    for (const entry of entries.slice(0, MAX_BASELINE_ENTRIES)) {
      const code = entry.slice(0, 2);
      const relPath = entry.slice(3).trim();
      if (!relPath) continue;
      const fullPath = path.resolve(cwd, relPath);
      const signature = hashFileOrStat(fullPath);
      baseline.set(relPath, { code, signature });
    }

    return {
      entries: baseline,
      truncated: entries.length > MAX_BASELINE_ENTRIES
    };
  } catch {
    return null;
  }
}

/**
 * BUG-036 (D2, Apollo): true when any uncommitted file in cwd (tracked or untracked) was
 * modified at or after sinceMs. Async git (no shell, 2 s timeout); false when cwd isn't a repo.
 */
export async function hasRecentWorkingTreeChangeSince(cwd, sinceMs) {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd, encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024
    });
    for (const entry of stdout.split('\0').filter(Boolean).slice(0, MAX_BASELINE_ENTRIES)) {
      const relPath = entry.slice(3).trim();
      if (!relPath) continue;
      const st = fs.statSync(path.resolve(cwd, relPath), { throwIfNoEntry: false });
      if (st && st.mtimeMs >= sinceMs) return true;
    }
  } catch {}
  return false;
}

/**
 * BUG-036 (C3, C4, D1): Asynchronously computes files modified since claim baseline.
 * Reports only newly added files or files whose code/content hash changed.
 * Capped at 50 files and 2 KB text.
 */
export async function capturePartialWorkSinceBaseline(cwd, baselineSnapshot) {
  if (!cwd) return null;
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024
    });

    const currentEntries = stdout.split('\0').filter(Boolean);
    // No usable claim-time baseline (git failed at claim, or the server restarted: a Map
    // does not survive the JSON work store). Then nothing can be attributed to the worker:
    // say so instead of blaming it for every file that was already dirty.
    if (!(baselineSnapshot?.entries instanceof Map)) {
      return {
        modifiedCount: null,
        files: [],
        summary: `No claim-time baseline, so the worker's changes can't be separated from earlier uncommitted work (${currentEntries.length} uncommitted file(s) in ${cwd}). Check git status there.`
      };
    }
    const baselineMap = baselineSnapshot.entries;
    const baselineTruncated = baselineSnapshot?.truncated || false;

    if (baselineTruncated || currentEntries.length > MAX_BASELINE_ENTRIES) {
      return {
        modifiedCount: currentEntries.length,
        files: [],
        summary: 'Too many changes to list (baseline exceeded 2,000 files)'
      };
    }

    const changedFiles = [];

    for (const entry of currentEntries) {
      const code = entry.slice(0, 2);
      const relPath = entry.slice(3).trim();
      if (!relPath) continue;
      const fullPath = path.resolve(cwd, relPath);

      if (!baselineMap.has(relPath)) {
        changedFiles.push({ path: relPath, code });
      } else {
        const base = baselineMap.get(relPath);
        if (base.code !== code) {
          changedFiles.push({ path: relPath, code });
        } else {
          const currentSig = hashFileOrStat(fullPath);
          if (currentSig !== base.signature) {
            changedFiles.push({ path: relPath, code });
          }
        }
      }
    }

    if (changedFiles.length === 0) {
      return {
        modifiedCount: 0,
        files: [],
        summary: 'Working directory clean relative to task claim baseline (no worker changes)'
      };
    }

    const fileList = changedFiles.slice(0, 50).map(f => `${f.code} ${f.path}`);
    const summaryLines = [
      `Partial work: ${changedFiles.length} file(s) modified since task claim.`,
      `Files (up to 50):`,
      ...fileList.map(f => `  ${f}`)
    ];
    if (changedFiles.length > 50) {
      summaryLines.push(`  ... (${changedFiles.length - 50} more)`);
    }

    return {
      modifiedCount: changedFiles.length,
      files: changedFiles.slice(0, 50).map(f => f.path),
      summary: summaryLines.join('\n').slice(0, 2048)
    };
  } catch (err) {
    return {
      modifiedCount: 0,
      files: [],
      summary: `Unable to inspect git workspace: ${err.message}`
    };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Structured Typed Errors
// ────────────────────────────────────────────────────────────────────────────

// How long after its last poll an inline (wait=true) delegate caller still counts as waiting
const INLINE_WAIT_GRACE_MS = 2 * 60 * 1000;

export function canonicalizePath(p, cache = null) {
  if (!p) return null;
  const raw = String(p);
  if (cache && cache.has(raw)) return cache.get(raw);

  let resolved;
  try {
    resolved = fs.realpathSync.native(raw);
  } catch (e) {
    resolved = path.resolve(raw);
  }

  // Strip trailing separators (e.g. C:\foo\ -> C:\foo), keeping root intact
  if (resolved.length > 1 && (resolved.endsWith('/') || resolved.endsWith('\\'))) {
    resolved = resolved.replace(/[/\\]+$/, '');
  }

  if (process.platform === 'win32') {
    resolved = resolved.toLowerCase();
  }

  if (cache) cache.set(raw, resolved);
  return resolved;
}

export class TaskStateError extends Error {
  constructor(message, code = 'ERR_INVALID_TRANSITION', details = {}) {
    super(message);
    this.name = 'TaskStateError';
    this.code = code;
    this.details = details;
  }
}

export class TaskTerminalError extends TaskStateError {
  constructor(message, details = {}) {
    super(message, 'ERR_TERMINAL_STATE', details);
    this.name = 'TaskTerminalError';
  }
}

export class TaskDuplicateError extends TaskStateError {
  constructor(message, details = {}) {
    super(message, 'ERR_DUPLICATE_TASK', details);
    this.name = 'TaskDuplicateError';
  }
}

export class TaskSecurityError extends TaskStateError {
  constructor(message, code = 'ERR_SECURITY_VIOLATION', details = {}) {
    if (typeof code === 'object' && code !== null) {
      super(message, 'ERR_SECURITY_VIOLATION', code);
    } else {
      super(message, code, details);
    }
    this.name = 'TaskSecurityError';
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Lifecycle States & Strict Allowed Transitions Matrix
// ────────────────────────────────────────────────────────────────────────────

export const AgentStatus = Object.freeze({
  ONLINE: 'ONLINE',
  BUSY: 'BUSY',
  UNREACHABLE: 'UNREACHABLE',
  OFFLINE: 'OFFLINE'
});

export const DelegationState = Object.freeze({
  CREATED: 'CREATED',
  APPROVAL_REQUESTED: 'APPROVAL_REQUESTED',
  APPROVED: 'APPROVED',
  QUEUED_FOR_CLAIM: 'QUEUED_FOR_CLAIM',
  QUEUED: 'QUEUED_FOR_CLAIM', // Backward-compatibility alias
  CLAIMED: 'CLAIMED',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED'
});

export const TERMINAL_STATES = new Set([
  DelegationState.COMPLETED,
  DelegationState.FAILED,
  DelegationState.CANCELLED,
  DelegationState.TIMED_OUT,
  DelegationState.REJECTED,
  DelegationState.EXPIRED
]);

export const ALLOWED_TRANSITIONS = Object.freeze({
  [DelegationState.CREATED]: new Set([
    DelegationState.APPROVAL_REQUESTED,
    DelegationState.QUEUED_FOR_CLAIM,
    DelegationState.CANCELLED
  ]),
  [DelegationState.APPROVAL_REQUESTED]: new Set([
    DelegationState.APPROVED,
    DelegationState.REJECTED,
    DelegationState.CANCELLED,
    DelegationState.TIMED_OUT,
    DelegationState.EXPIRED
  ]),
  [DelegationState.APPROVED]: new Set([
    DelegationState.QUEUED_FOR_CLAIM,
    DelegationState.CANCELLED
  ]),
  [DelegationState.QUEUED_FOR_CLAIM]: new Set([
    DelegationState.CLAIMED,
    DelegationState.CANCELLED,
    DelegationState.TIMED_OUT,
    DelegationState.EXPIRED
  ]),
  [DelegationState.CLAIMED]: new Set([
    DelegationState.RUNNING,
    DelegationState.FAILED,
    DelegationState.CANCELLED,
    DelegationState.TIMED_OUT
  ]),
  [DelegationState.RUNNING]: new Set([
    DelegationState.COMPLETED,
    DelegationState.FAILED,
    DelegationState.CANCELLED,
    DelegationState.TIMED_OUT
  ]),
  // Terminal states allow NO further transitions:
  [DelegationState.COMPLETED]: new Set(),
  [DelegationState.FAILED]: new Set(),
  [DelegationState.CANCELLED]: new Set(),
  [DelegationState.TIMED_OUT]: new Set(),
  [DelegationState.REJECTED]: new Set(),
  [DelegationState.EXPIRED]: new Set()
});

export class IntercomService {
  constructor({
    cwd = process.cwd(),
    eventBroadcaster,
    defaultTimeoutMs = 900000,
    approvalTimeoutMs = 900000,
    claimTimeoutMs = 900000,
    executionTimeoutMs = 900000,
    workspaceAuth = null,
    allowedRoots = [],
    store = null,
    queueMode = false,
    resumeInterrupted = false,
    approvalPolicy = null,
    activeWorkspaceId = null,
    taskTimeoutExtension = true,
    pauseClockWhileSteering = true,
    workerReconnectGraceMs = 90000,
    timeouts = null
  } = {}) {
    this.cwd = path.resolve(cwd);
    this.broadcastEvent = eventBroadcaster; // (type, payload) => void
    this.storageFile = path.join(this.cwd, '.workbench_tasks.json');
    this.tasksDir = path.join(this.cwd, '.workbench', 'tasks');
    this.activeWorkspaceId = activeWorkspaceId || null;

    // Centralized CWD authorization service
    this.workspaceAuth = workspaceAuth || new WorkspaceAuthorizationService({
      baseCwd: this.cwd,
      allowedRoots
    });

    // Configurable decoupled timeout budgets
    this.timeouts = {
      defaultTimeoutMs: timeouts?.defaultTimeoutMs || defaultTimeoutMs,
      approvalTimeoutMs: timeouts?.approvalTimeoutMs || approvalTimeoutMs,
      claimTimeoutMs: timeouts?.claimTimeoutMs || claimTimeoutMs,
      executionTimeoutMs: timeouts?.executionTimeoutMs || executionTimeoutMs,
      workerReconnectGraceMs: timeouts?.workerReconnectGraceMs || workerReconnectGraceMs
    };

    // BUG-042: Planned reconnect markers: agentId -> { reason: string, expiresAt: number }
    this.plannedReconnects = new Map();

    // Registered agent peers: agentId -> PeerRecord
    this.activePeers = new Map();

    // Coordinator-controlled monotonic registration generations: agentId -> number
    this.agentGenerations = new Map();

    // Durable delegation task store: correlationId -> TaskRecord
    this.delegations = new Map();

    // Pending delegation response promises: correlationId -> { resolve, reject, timer }
    this.pendingResolutions = new Map();

    // Serialized asynchronous persistence queue
    this.isPersisting = false;
    this.persistWaiters = [];

    // Durable work queue options
    this.store = store;                           // WorkStore (SQLite) — authoritative when present
    this.queueMode = !!queueMode;                 // FIFO, one task per worker, queued tasks never expire
    this.taskTimeoutExtension = taskTimeoutExtension !== false; // BUG-036: Activity-based clock extension
    this.pauseClockWhileSteering = pauseClockWhileSteering !== false; // BUG-044: Pause clock while user steers
    this.recentlyTimedOutTasks = new Map();       // BUG-036: Recently timed-out tasks for policy recognition (TTL 15m)
    this.resumeInterrupted = !!resumeInterrupted; // re-queue in-flight tasks after a restart instead of failing them
    this.approvalPolicy = typeof approvalPolicy === 'function' ? approvalPolicy : null;
    this.events = new EventEmitter();             // in-process hooks for the work dispatcher
    this.events.setMaxListeners(50);
    this.adviceWaiters = new Map();               // correlationId -> Set<{ resolve, timer }>
    this.nextQueueSeq = 1;
    this._canonicalPathCache = new Map();

    // Clean up any orphaned temporary files left by abnormal crashes
    this._cleanOrphanedTempFiles();

    // Load persisted tasks (work store first, legacy JSON otherwise) with crash recovery and expiry catch-up
    if (this.store && this.store.taskCount() > 0) {
      this._ingestTasks(this.store.loadTasks(), `work store ${this.store.dbPath}`);
    } else {
      this._loadPersistedTasks();
      if (this.store && this.delegations.size > 0) {
        // One-time migration of the legacy JSON task file into the work store
        this._saveToStore();
        logger.info('STORE:MIGRATED', `Imported ${this.delegations.size} tasks from ${this.storageFile} into the work store`);
      }
    }
    for (const t of this.delegations.values()) {
      if (Number.isFinite(t.queueSeq) && t.queueSeq >= this.nextQueueSeq) this.nextQueueSeq = t.queueSeq + 1;
    }

    // BUG-036: Track last tick timestamp for clock suspend / system sleep detection
    this.lastLifecycleTickAt = Date.now();

    // Heartbeat & lifecycle timeout check interval (2500ms evaluation cadence)
    this.heartbeatTimer = setInterval(() => {
      this._onHeartbeatAndLifecycleTick();
    }, 2500);
    this.heartbeatTimer.unref();
  }

  /**
   * BUG-036 (C6a–C6d): Evaluates clock suspend / system sleep detection, adjusts
   * active task pausedMs budgets, postpones heartbeat timeouts on sleep resumption,
   * and triggers lifecycle timeout checks.
   */
  _onHeartbeatAndLifecycleTick() {
    const now = Date.now();
    const tickDelta = now - (this.lastLifecycleTickAt || now);
    this.lastLifecycleTickAt = now;

    let sleepDetected = false;
    // C6a: Threshold is 60s (60,000ms) to avoid false positives during heavy event loop load
    if (tickDelta > 60000) {
      sleepDetected = true;
      const sleepMs = tickDelta - 2500;
      logger.info('INTERCOM:CLOCK_SUSPEND_DETECTED',
        `System sleep detected: ${Math.round(sleepMs / 1000)}s pause added to active task clocks`,
        { sleepMs, tickDelta }
      );

      // C6b: Do not add sleepMs to tasks with humanWaitSince set (to avoid double-counting on resume)
      for (const task of this.delegations.values()) {
        if (TERMINAL_STATES.has(task.state)) continue;
        if (!task.humanWaitSince) {
          task.pausedMs = (task.pausedMs || 0) + sleepMs;
        }
      }
    }

    // C6d: after a sleep every peer looks hours late. Skipping one 2.5 s tick isn't enough
    // (the check is now - lastHeartbeat >= 30 s), so restart each live peer's heartbeat clock:
    // it gets the full 30 s to send its next heartbeat (bridges send one every 10 s).
    if (!sleepDetected) {
      this._checkHeartbeats();
    } else {
      for (const peer of this.activePeers.values()) {
        if (peer.status !== AgentStatus.OFFLINE) peer.lastHeartbeat = now;
      }
      logger.info('INTERCOM:HEARTBEAT_CHECK_POSTPONED',
        'Heartbeat clocks restarted after system sleep; peers have one full timeout to check in'
      );
    }

    // C6c: Evaluated after suspend detection so task clocks are updated
    this._checkLifecycleTimeouts();
  }

  addAllowedRoot(rootPath) {
    return this.workspaceAuth.addAllowedRoot(rootPath);
  }

  removeAllowedRoot(rootPath) {
    return this.workspaceAuth.removeAllowedRoot(rootPath);
  }

  getAllowedRoots() {
    return this.workspaceAuth.getAllowedRoots();
  }

  setActiveWorkspaceId(id) {
    this.activeWorkspaceId = id || null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Workstream B: Serialized Atomic Persistence & Crash Recovery
  // ──────────────────────────────────────────────────────────────────────────

  _cleanOrphanedTempFiles() {
    try {
      const files = fs.readdirSync(this.cwd);
      const now = Date.now();
      for (const file of files) {
        if (file.startsWith('.workbench_tasks.json.tmp_')) {
          const filePath = path.join(this.cwd, file);
          try {
            const stat = fs.statSync(filePath);
            // Only clean temp files older than 5 seconds to prevent racing active in-flight writers
            if (now - stat.mtimeMs > 5000) {
              fs.unlinkSync(filePath);
              logger.info('INTERCOM:CLEAN_TEMP_FILE', `Cleaned orphaned persistence temp file: ${file}`);
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      logger.error('INTERCOM:CLEAN_TEMP_ERROR', `Failed to scan for temp files: ${err.message}`);
    }
  }

  _loadPersistedTasks() {
    try {
      const taskMap = new Map();

      const getTaskTimestamp = (task) => {
        if (!task) return 0;
        let ts = task.updatedAt || task.completedAt || task.approvedAt || task.createdAt || 0;
        if (typeof ts === 'string') ts = new Date(ts).getTime();
        if (Array.isArray(task.stateHistory) && task.stateHistory.length > 0) {
          const lastHist = task.stateHistory[task.stateHistory.length - 1];
          if (lastHist && lastHist.timestamp) {
            const hts = typeof lastHist.timestamp === 'string' ? new Date(lastHist.timestamp).getTime() : lastHist.timestamp;
            if (hts > ts) ts = hts;
          }
        }
        return ts;
      };

      const ingestTask = (task) => {
        if (!task || !task.correlationId) return;
        const existing = taskMap.get(task.correlationId);
        if (!existing || getTaskTimestamp(task) >= getTaskTimestamp(existing)) {
          taskMap.set(task.correlationId, task);
        }
      };

      // 1. Read primary storageFile if present
      if (fs.existsSync(this.storageFile)) {
        const raw = fs.readFileSync(this.storageFile, 'utf8');
        if (raw && raw.trim()) {
          try {
            const tasks = JSON.parse(raw);
            if (Array.isArray(tasks)) {
              for (const t of tasks) ingestTask(t);
            }
          } catch (parseErr) {
            const backupPath = `${this.storageFile}.corrupt_${Date.now()}`;
            try {
              fs.writeFileSync(backupPath, raw, 'utf8');
              logger.error('INTERCOM:CORRUPTION_BACKUP_CREATED', `Corrupted tasks file preserved at ${backupPath}`, {
                error: parseErr.message,
                backupPath
              });
            } catch (e) {}
            throw parseErr;
          }
        }
      }

      // 2. Scan and merge any OneDrive conflict copies (.workbench_tasks-*.json)
      try {
        const cwdFiles = fs.readdirSync(this.cwd);
        for (const file of cwdFiles) {
          if (file.startsWith('.workbench_tasks-') && file.endsWith('.json')) {
            try {
              const conflictRaw = fs.readFileSync(path.join(this.cwd, file), 'utf8');
              const conflictTasks = JSON.parse(conflictRaw);
              if (Array.isArray(conflictTasks)) {
                for (const t of conflictTasks) ingestTask(t);
              }
            } catch (e) {}
          }
        }
      } catch (e) {}

      // 3. Scan and merge partitioned task files in .workbench/tasks/<id>.json
      if (fs.existsSync(this.tasksDir)) {
        try {
          const taskFiles = fs.readdirSync(this.tasksDir).filter(f => f.endsWith('.json'));
          for (const f of taskFiles) {
            try {
              const rawTask = fs.readFileSync(path.join(this.tasksDir, f), 'utf8');
              const t = JSON.parse(rawTask);
              ingestTask(t);
            } catch (e) {}
          }
        } catch (e) {}
      }

      const tasks = Array.from(taskMap.values());
      if (tasks.length > 0) {
        this._ingestTasks(tasks, this.storageFile);
      }
    } catch (err) {
      logger.error('INTERCOM:STORAGE_READ_ERROR', `Failed to load persisted tasks: ${err.message}`, { error: err.message });
    }
  }

  _claimBudget(task) {
    if (task.claimTimeoutMs === 0) return null; // queued work never expires
    return task.claimTimeoutMs || this.timeouts.claimTimeoutMs;
  }

  /** Load tasks (from JSON or the work store) applying crash / expiry recovery. */
  _ingestTasks(tasks, source) {
    const now = Date.now();
    let recoveryChanges = false;

    for (const task of tasks) {
      if (!task || !task.correlationId) continue;
      task.stateHistory = task.stateHistory || [];

      // 1. In-flight work at restart: resume (re-queue at its original FIFO position) or fail
      if (task.state === DelegationState.CLAIMED || task.state === DelegationState.RUNNING) {
        const previousState = task.state;
        if (this.resumeInterrupted) {
          task.state = DelegationState.QUEUED_FOR_CLAIM;
          task.resumeCount = (task.resumeCount || 0) + 1;
          task.queuedAt = now;
          task.claimTime = null;
          task.startedAt = null;
          task.executionDeadline = null;
          task.claimedBySession = null;
          task.toSessionId = null;
          task.lastWakeAt = null;
          task.wakeCount = 0;
          if (['handoff_requested', 'handoff_written', 'restarting'].includes(task.phase)) {
            task.phase = 'working';
          }
          if (task.adviceStatus === 'PENDING') task.adviceStatus = null;
          task.stateHistory.push({
            from: previousState,
            to: DelegationState.QUEUED_FOR_CLAIM,
            timestamp: now,
            reason: 'Resumed after restart: interrupted task re-queued at its original position',
            actor: 'coordinator_recovery'
          });
        } else {
          task.state = DelegationState.FAILED;
          task.error = `Server or coordinator restarted while task was in state ${previousState}`;
          task.completedAt = now;
          task.stateHistory.push({
            from: previousState,
            to: DelegationState.FAILED,
            timestamp: now,
            reason: 'Crash recovery: in-flight task marked FAILED on startup',
            actor: 'coordinator_recovery'
          });
        }
        recoveryChanges = true;
      }
      // 2. Expiry catch-up: unapproved tasks that expired while offline
      else if (task.state === DelegationState.APPROVAL_REQUESTED) {
        const budget = task.approvalTimeoutMs || this.timeouts.approvalTimeoutMs;
        if (now - (task.approvalRequestedAt || task.createdAt) > budget) {
          const previousState = task.state;
          task.state = DelegationState.EXPIRED;
          task.error = `Delegation approval timed out after ${budget}ms while offline`;
          task.completedAt = now;
          task.stateHistory.push({
            from: previousState,
            to: DelegationState.EXPIRED,
            timestamp: now,
            reason: 'Boot recovery: approval budget expired while offline',
            actor: 'coordinator_recovery'
          });
          recoveryChanges = true;
        }
      }
      // 3. Expiry catch-up: unclaimed queued tasks
      else if (task.state === DelegationState.QUEUED_FOR_CLAIM || task.state === 'QUEUED') {
        const budget = this._claimBudget(task);
        if (budget !== null && now - (task.approvedAt || task.createdAt) > budget) {
          const previousState = task.state;
          task.state = DelegationState.EXPIRED;
          task.error = `Task claim timed out after ${budget}ms while offline`;
          task.completedAt = now;
          task.stateHistory.push({
            from: previousState,
            to: DelegationState.EXPIRED,
            timestamp: now,
            reason: 'Boot recovery: claim budget expired while offline',
            actor: 'coordinator_recovery'
          });
          recoveryChanges = true;
        } else {
          // Revalidate CWD against authorized roots on boot recovery
          try {
            this.workspaceAuth.authorizeCwd(task.cwd, this.cwd);
          } catch (authErr) {
            const previousState = task.state;
            task.state = DelegationState.EXPIRED;
            task.error = `ERR_CWD_NOT_AUTHORIZED: Persisted task working directory is outside authorized roots: ${task.cwd}`;
            task.completedAt = now;
            task.stateHistory.push({
              from: previousState,
              to: DelegationState.EXPIRED,
              timestamp: now,
              reason: 'Boot recovery: CWD outside authorized roots',
              actor: 'coordinator_recovery'
            });
            recoveryChanges = true;
          }
        }
      }

      this.delegations.set(task.correlationId, task);
    }

    logger.info('INTERCOM:TASKS_LOADED', `Loaded ${this.delegations.size} persisted tasks from ${source}`);
    if (recoveryChanges) {
      this._persist();
    }
  }

  _saveToStore() {
    if (!this.store || this.store.closed) return; // closed during shutdown: nothing left to save
    try {
      this.store.saveTasks(this.delegations.values());
    } catch (err) {
      logger.error('STORE:WRITE_ERROR', `Failed to save tasks to the work store: ${err.message}`, { error: err.message });
    }
  }

  // Serialized asynchronous persistence queue
  _persist() {
    // The work store is written synchronously so every state change is on disk before we continue
    this._saveToStore();
    return new Promise((resolve, reject) => {
      this.persistWaiters.push({ resolve, reject });
      if (!this.isPersisting) {
        this._drainPersistQueue();
      }
    });
  }

  async _drainPersistQueue() {
    if (this.isPersisting || this.persistWaiters.length === 0) return;
    this.isPersisting = true;

    // Snapshot current batch of waiters
    const currentWaiters = this.persistWaiters;
    this.persistWaiters = [];

    let persistError = null;
    try {
      await this._atomicWriteWithRetry();
    } catch (err) {
      persistError = err;
      logger.error('INTERCOM:STORAGE_WRITE_ERROR', `Failed to persist tasks: ${err.message}`, { error: err.message });
    } finally {
      this.isPersisting = false;
      for (const { resolve, reject } of currentWaiters) {
        if (persistError) reject(persistError);
        else resolve();
      }

      // If overlapping state updates arrived while writing, drain the next batch immediately
      if (this.persistWaiters.length > 0) {
        this._drainPersistQueue();
      }
    }
  }

  async _atomicWriteWithRetry() {
    const serialized = Array.from(this.delegations.values());

    // 1. Partitioned persistence: write each task to .workbench/tasks/<correlationId>.json.
    //    Only without a work store -- with one, SQLite is the source of truth and the
    //    per-task files would only resurrect stale tasks on the next store-less start.
    if (!this.store) try {
      if (!fs.existsSync(this.tasksDir)) {
        fs.mkdirSync(this.tasksDir, { recursive: true });
      }
      for (const task of serialized) {
        if (task.correlationId) {
          const taskFile = path.join(this.tasksDir, `${task.correlationId}.json`);
          await fs.promises.writeFile(taskFile, JSON.stringify(task, null, 2), 'utf8');
        }
      }
    } catch (err) {
      logger.warn('INTERCOM:TASKS_DIR_WRITE_WARN', `Failed to write partitioned task files: ${err.message}`);
    }

    // 2. Aggregate persistence with atomic rename
    const tempFile = path.join(
      this.cwd,
      `.workbench_tasks.json.tmp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
    );

    // Write full content to unique temporary file
    await fs.promises.writeFile(tempFile, JSON.stringify(serialized, null, 2), 'utf8');

    // Windows atomic rename with exponential backoff retry for transient EPERM/EBUSY locks
    let lastErr = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await fs.promises.rename(tempFile, this.storageFile);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code) && attempt < 5) {
          await new Promise((r) => setTimeout(r, attempt * 20));
          continue;
        }
        break;
      }
    }

    if (lastErr) {
      try { await fs.promises.unlink(tempFile); } catch (e) {}
      throw lastErr;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Workstream A: State Machine Validation & State Transitions
  // ──────────────────────────────────────────────────────────────────────────

  // ──────────────────────────────────────────────────────────────────────────
  // Workstream D: Canonical WorkbenchEvent Emission
  // ──────────────────────────────────────────────────────────────────────────

  _emitEvent({ eventType, level = 'INFO', correlationId = null, agentId = 'system', summary, details = {}, eventId = null }) {
    if (this.store && correlationId) {
      try {
        this.store.addEvent({ correlationId, type: eventType, actor: agentId, summary });
      } catch (e) {}
    }
    const event = {
      eventId: eventId || `EVT_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      eventType,
      level,
      timestamp: Date.now(),
      correlationId: correlationId || null,
      agentId: agentId || 'system',
      summary: summary || eventType,
      details: details || {}
    };

    if (this.broadcastEvent) {
      // 1. Canonical WorkbenchEvent broadcast (single source of truth for Activity Feed & event loggers)
      this.broadcastEvent('workbench_event', event);

      // 2. Backward compatibility broadcasts for existing listeners and tests
      this.broadcastEvent('intercom_event', {
        eventType,
        task: details.task || null,
        ...event
      });

      if (details.task) {
        this.broadcastEvent('task_state_changed', {
          correlationId: details.task.correlationId,
          from: details.from,
          to: details.to || details.task.state,
          reason: details.reason,
          actor: details.actor || agentId,
          task: details.task
        });
      }
    }

    return event;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Workstream A: State Machine Validation & State Transitions
  // ──────────────────────────────────────────────────────────────────────────

  _transitionTask(task, newState, reason = '', actor = 'system') {
    if (TERMINAL_STATES.has(task.state)) {
      throw new TaskTerminalError(
        `Invalid state transition: Cannot transition task '${task.correlationId}' from terminal state '${task.state}' to '${newState}'`,
        { correlationId: task.correlationId, currentState: task.state, requestedState: newState }
      );
    }

    const allowed = ALLOWED_TRANSITIONS[task.state];
    if (!allowed || !allowed.has(newState)) {
      throw new TaskStateError(
        `Invalid state transition: Transition from '${task.state}' to '${newState}' is not permitted for task '${task.correlationId}'`,
        'ERR_INVALID_TRANSITION',
        { correlationId: task.correlationId, currentState: task.state, requestedState: newState }
      );
    }

    const previousState = task.state;
    task.state = newState;
    const now = Date.now();
    task.stateHistory = task.stateHistory || [];
    task.stateHistory.push({
      from: previousState,
      to: newState,
      timestamp: now,
      reason,
      actor
    });
    if (newState === DelegationState.QUEUED_FOR_CLAIM) {
      task.queuedAt = now;
    }
    if (TERMINAL_STATES.has(newState) && !task.completedAt) {
      task.completedAt = now;
    }

    this._persist();

    // Dispatcher hook. hasWaiters tells it whether the parent is blocked waiting on this task inline.
    try {
      this.events.emit('task:transition', {
        task,
        from: previousState,
        to: newState,
        hasWaiters: this.isAwaitedInline(task)
      });
    } catch (e) {
      logger.warn('INTERCOM:HOOK_ERROR', `Transition hook failed: ${e.message}`);
    }

    logger.info('INTERCOM:STATE_TRANSITION', `Task ${task.correlationId} transitioned: ${previousState} -> ${newState} (${reason})`, {
      correlationId: task.correlationId,
      from: previousState,
      to: newState,
      actor
    });

    // Determine eventType and severity level
    let eventType = `TASK_${newState}`;
    let level = 'INFO';
    if (newState === DelegationState.FAILED || newState === DelegationState.TIMED_OUT) {
      level = 'ERROR';
    } else if (newState === DelegationState.CANCELLED || newState === DelegationState.REJECTED || newState === DelegationState.EXPIRED) {
      level = 'WARN';
    } else if (newState === DelegationState.APPROVED) {
      eventType = 'APPROVAL_GRANTED';
    } else if (newState === DelegationState.QUEUED_FOR_CLAIM) {
      eventType = 'TASK_QUEUED';
    } else if (newState === DelegationState.RUNNING) {
      eventType = 'EXECUTION_STARTED';
    }

    // Informative 1-line summary
    let summary = `Task ${task.correlationId} transitioned to ${newState}`;
    if (newState === DelegationState.APPROVED) summary = `Delegation ${task.correlationId} approved by ${actor}`;
    else if (newState === DelegationState.REJECTED) summary = `Delegation ${task.correlationId} rejected by ${actor}: ${reason}`;
    else if (newState === DelegationState.QUEUED_FOR_CLAIM) summary = `Task ${task.correlationId} queued in ${task.toAgent} inbox`;
    else if (newState === DelegationState.CLAIMED) summary = `Task ${task.correlationId} claimed by ${actor}`;
    else if (newState === DelegationState.RUNNING) summary = `Task ${task.correlationId} execution started by ${actor}`;
    else if (newState === DelegationState.COMPLETED) {
      const dur = task.completedAt ? (task.completedAt - (task.startedAt || task.createdAt)) : 0;
      summary = `Task ${task.correlationId} completed in ${dur}ms: ${task.result?.substring(0, 80) || 'Done'}`;
    }
    else if (newState === DelegationState.FAILED) summary = `Task ${task.correlationId} failed: ${reason || task.error}`;
    else if (newState === DelegationState.TIMED_OUT) summary = `Task ${task.correlationId} timed out in state ${previousState}: ${reason || task.error}`;
    else if (newState === DelegationState.CANCELLED) summary = `Task ${task.correlationId} cancelled: ${reason}`;
    else if (newState === DelegationState.EXPIRED) summary = `Task ${task.correlationId} expired: ${reason || task.error}`;

    this._emitEvent({
      eventType,
      level,
      correlationId: task.correlationId,
      agentId: actor,
      summary,
      details: { from: previousState, to: newState, reason, actor, task }
    });

    return task;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Agent Registration & Discovery
  // ──────────────────────────────────────────────────────────────────────────

  registerAgent({ agentId, sessionId, pid, cliVersion, cwd = null, capabilities = [] }) {
    if (!agentId || !sessionId) {
      throw new TaskSecurityError('agentId and sessionId are required for registration', 'ERR_SECURITY_VIOLATION');
    }

    const existingPeer = this.activePeers.get(agentId);
    const currentGen = this.agentGenerations.get(agentId) || 0;
    const now = Date.now();

    // Idempotent duplicate registration from the exact same active session
    if (existingPeer && existingPeer.sessionId === sessionId) {
      existingPeer.lastHeartbeat = now;
      if (cwd) existingPeer.cwd = path.resolve(cwd);
      if (pid) existingPeer.pid = pid;
      if (Array.isArray(capabilities) && capabilities.length > 0) {
        existingPeer.capabilities = capabilities;
      }
      // If peer was UNREACHABLE or OFFLINE, restore appropriate state
      if (existingPeer.status === AgentStatus.UNREACHABLE || existingPeer.status === AgentStatus.OFFLINE) {
        const hasRunningTask = Array.from(this.delegations.values()).some(
          t => t.toAgent === agentId && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
        );
        existingPeer.status = hasRunningTask ? AgentStatus.BUSY : AgentStatus.ONLINE;
      }
      logger.info('INTERCOM:AGENT_RE_REGISTERED_SAME_SESSION', `Idempotent re-registration for agent '${agentId}' session '${sessionId}'`, {
        agentId,
        sessionId,
        generation: existingPeer.generation
      });
      if (this.broadcastEvent) {
        this.broadcastEvent('peer_status', this.getPeers());
      }
      return existingPeer;
    }

    // Stale session protection:
    // If an existing session is registered and actively ONLINE or BUSY with fresh heartbeats (< 15s),
    // and a DIFFERENT session attempts to register without an explicit disconnect, reject with conflict.
    if (existingPeer && (existingPeer.status === AgentStatus.ONLINE || existingPeer.status === AgentStatus.BUSY)) {
      if (now - existingPeer.lastHeartbeat < 15000) {
        logger.warn('INTERCOM:SESSION_CONFLICT', `Rejected stale registration attempt for agent '${agentId}'. Active session '${existingPeer.sessionId}' is healthy (last heartbeat ${now - existingPeer.lastHeartbeat}ms ago)`, {
          agentId,
          activeSessionId: existingPeer.sessionId,
          rejectedSessionId: sessionId
        });
        throw new TaskSecurityError(
          `Session conflict: Agent '${agentId}' already has an active session '${existingPeer.sessionId}' (generation ${existingPeer.generation}). Stale or concurrent registration rejected.`,
          'ERR_SESSION_CONFLICT',
          {
            agentId,
            activeSessionId: existingPeer.sessionId,
            activeGeneration: existingPeer.generation,
            attemptedSessionId: sessionId
          }
        );
      }
    }

    // New authoritative session accepted: increment monotonic generation counter
    const nextGen = currentGen + 1;
    this.agentGenerations.set(agentId, nextGen);

    const peer = {
      agentId,
      sessionId,
      generation: nextGen,
      pid: pid || null,
      cliVersion: cliVersion || 'unknown',
      cwd: cwd ? path.resolve(cwd) : this.cwd,
      capabilities: Array.isArray(capabilities) ? capabilities : [],
      status: AgentStatus.ONLINE,
      registeredAt: now,
      lastHeartbeat: now
    };

    this.activePeers.set(agentId, peer);

    // BUG-042: Reconnected worker task resumption
    let hasReconnectedTask = false;
    for (const task of this.delegations.values()) {
      if (task.toAgent === agentId && task.reconnectWaitUntil) {
        hasReconnectedTask = true;
        const downMs = task.humanWaitSince ? (now - task.humanWaitSince) : 0;
        if (task.humanWaitSince) {
          task.pausedMs = (task.pausedMs || 0) + downMs;
          task.humanWaitSince = null;
          task.pauseReason = null;
        }
        const reason = task.reconnectReason || 'reconnect';
        task.reconnectWaitUntil = null;
        task.reconnectReason = null;
        task.toSessionId = sessionId;
        task.claimedBySession = sessionId;

        logger.info('INTERCOM:WORKER_RECONNECTED', `Worker '${agentId}' reconnected after ${Math.round(downMs / 1000)}s for task ${task.correlationId}`, {
          correlationId: task.correlationId,
          agentId,
          downMs,
          sessionId
        });

        this._emitEvent({
          eventType: 'WORKER_RECONNECTED',
          correlationId: task.correlationId,
          agentId,
          summary: `Worker '${agentId}' reconnected after ${Math.round(downMs / 1000)}s for task ${task.correlationId}`,
          details: { correlationId: task.correlationId, agentId, downMs, sessionId }
        });

        this.events.emit('task:worker_reconnected', { task, reason });
      }
    }

    if (hasReconnectedTask) {
      peer.status = AgentStatus.BUSY;
    }
    // (Apollo) The planned restart is over once the new session is in.
    this.plannedReconnects.delete(agentId);

    logger.info('INTERCOM:AGENT_REGISTERED', `Agent '${agentId}' registered (session: ${sessionId}, gen: ${nextGen}, PID: ${pid}, CWD: ${peer.cwd})`, {
      agentId,
      sessionId,
      generation: nextGen,
      pid,
      cwd: peer.cwd,
      capabilities: peer.capabilities
    });

    this._emitEvent({
      eventType: 'SESSION_REGISTERED',
      level: 'INFO',
      agentId,
      summary: `Agent '${agentId}' connected (session ${sessionId}, gen ${nextGen}, PID: ${pid || '-'})`,
      details: { peer }
    });

    if (this.broadcastEvent) {
      this.broadcastEvent('peer_status', this.getPeers());
    }

    return peer;
  }

  recordHeartbeat({ agentId, sessionId, status }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || peer.sessionId !== sessionId) {
      return false;
    }

    peer.lastHeartbeat = Date.now();

    // Check if the agent is actively executing a task
    const hasRunningTask = Array.from(this.delegations.values()).some(
      t => t.toAgent === agentId && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
    );

    // If status was UNREACHABLE or OFFLINE, heartbeat recovers it to appropriate active state
    if (peer.status === AgentStatus.UNREACHABLE || peer.status === AgentStatus.OFFLINE) {
      peer.status = hasRunningTask ? AgentStatus.BUSY : AgentStatus.ONLINE;
      logger.info('INTERCOM:AGENT_RECOVERED', `Agent '${agentId}' recovered from connectivity degradation (status: ${peer.status})`, {
        agentId,
        sessionId,
        status: peer.status
      });

      this._emitEvent({
        eventType: 'SESSION_RECOVERED',
        level: 'INFO',
        agentId,
        summary: `Agent '${agentId}' connectivity restored (ONLINE)`,
        details: { peer }
      });

      if (this.broadcastEvent) {
        this.broadcastEvent('peer_status', this.getPeers());
      }
    } else if (status && Object.values(AgentStatus).includes(status)) {
      peer.status = hasRunningTask ? AgentStatus.BUSY : (status === AgentStatus.BUSY ? AgentStatus.BUSY : AgentStatus.ONLINE);
    }

    return true;
  }

  /**
   * BUG-042: Marks that the next disconnect of this agent is planned (reconnect expected within 60s).
   * @param {string} agentId
   * @param {string} [reason='planned restart']
   */
  expectReconnect(agentId, reason = 'planned restart') {
    if (!agentId) return;
    this.plannedReconnects.set(agentId, {
      reason,
      expiresAt: Date.now() + 60000
    });
  }

  /** BUG-042: true while a planned restart of this agent is expected to reconnect. */
  isReconnectExpected(agentId) {
    const planned = this.plannedReconnects.get(agentId);
    return !!planned && Date.now() <= planned.expiresAt;
  }

  /**
   * BUG-042: Immediately fails every task of the agent waiting for reconnect.
   * @param {string} agentId
   * @param {string} [error='Worker disconnected']
   * @returns {number} Number of abandoned tasks failed
   */
  abandonReconnect(agentId, error = 'Worker disconnected') {
    if (!agentId) return 0;
    this.plannedReconnects.delete(agentId);
    let count = 0;
    for (const [corrId, task] of this.delegations.entries()) {
      if (task.toAgent === agentId && task.reconnectWaitUntil) {
        task.reconnectWaitUntil = null;
        task.reconnectReason = null;
        if (task.humanWaitSince) {
          task.pausedMs = (task.pausedMs || 0) + (Date.now() - task.humanWaitSince);
          task.humanWaitSince = null;
          task.pauseReason = null;
        }
        this.failTask({
          agentId,
          correlationId: corrId,
          error
        });
        count++;
      }
    }
    return count;
  }

  disconnectAgent({ agentId, sessionId, tasks = 'fail', error = null }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      return false;
    }

    peer.status = AgentStatus.OFFLINE;

    logger.info('INTERCOM:AGENT_DISCONNECTED', `Agent '${agentId}' disconnected (session: ${sessionId || peer.sessionId})`, {
      agentId,
      sessionId: sessionId || peer.sessionId
    });

    this._emitEvent({
      eventType: 'SESSION_DISCONNECTED',
      level: 'WARN',
      agentId,
      summary: `Agent '${agentId}' disconnected (session: ${sessionId || peer.sessionId})`,
      details: { agentId, sessionId: sessionId || peer.sessionId }
    });

    // Check if a planned reconnect was expected
    let taskHandling = tasks;
    let plannedReason = null;
    const planned = this.plannedReconnects.get(agentId);
    if (planned) {
      if (Date.now() <= planned.expiresAt) {
        taskHandling = 'grace';
        plannedReason = planned.reason;
      } else {
        this.plannedReconnects.delete(agentId);
      }
      // (Apollo) Keep a live plan: the planned restart also kills the old process, and the
      // exit listener must still see the plan then. It ends when the worker re-registers.
    }

    const now = Date.now();
    for (const [corrId, task] of this.delegations.entries()) {
      if (task.toAgent === agentId && (task.state === DelegationState.CLAIMED || task.state === DelegationState.RUNNING)) {
        if (taskHandling === 'grace') {
          const graceMs = this.timeouts.workerReconnectGraceMs || 90000;
          task.reconnectWaitUntil = now + graceMs;
          task.reconnectReason = plannedReason || 'MCP connection closed';
          if (!task.humanWaitSince) {
            task.humanWaitSince = now;
            task.pauseReason = 'reconnect';
          }
          logger.info('INTERCOM:WORKER_RECONNECT_WAIT', `Task ${corrId} waiting up to ${Math.round(graceMs / 1000)}s for agent '${agentId}' to reconnect (${task.reconnectReason})`, {
            correlationId: corrId,
            agentId,
            graceMs,
            reason: task.reconnectReason
          });
          this._emitEvent({
            eventType: 'WORKER_RECONNECT_WAIT',
            correlationId: corrId,
            agentId,
            summary: `Waiting for ${agentId} to reconnect (${task.reconnectReason})`,
            details: { correlationId: corrId, agentId, graceMs, reason: task.reconnectReason }
          });
          this._persist();
        } else {
          this.failTask({
            agentId,
            correlationId: corrId,
            error: error || `Agent '${agentId}' disconnected during execution`
          });
        }
      }
    }

    if (this.broadcastEvent) {
      this.broadcastEvent('peer_status', this.getPeers());
    }

    return true;
  }

  getPeers() {
    const list = [];
    for (const peer of this.activePeers.values()) {
      list.push({
        agentId: peer.agentId,
        sessionId: peer.sessionId,
        generation: peer.generation,
        status: peer.status,
        cwd: peer.cwd,
        capabilities: peer.capabilities,
        lastHeartbeat: peer.lastHeartbeat,
        registeredAt: peer.registeredAt
      });
    }
    return list;
  }

  _checkHeartbeats() {
    const now = Date.now();
    let changed = false;

    for (const peer of this.activePeers.values()) {
      if (peer.status === AgentStatus.OFFLINE) continue;

      const elapsed = now - peer.lastHeartbeat;

      if (elapsed >= 30000 && peer.status !== AgentStatus.OFFLINE) {
        const prev = peer.status;
        peer.status = AgentStatus.OFFLINE;
        changed = true;
        logger.error('INTERCOM:AGENT_HEARTBEAT_TIMEOUT', `Agent '${peer.agentId}' missed heartbeats for ${elapsed}ms; transitioned from ${prev} to OFFLINE`, {
          agentId: peer.agentId,
          sessionId: peer.sessionId,
          elapsed
        });

        this._emitEvent({
          eventType: 'SESSION_DISCONNECTED',
          level: 'WARN',
          agentId: peer.agentId,
          summary: `Agent '${peer.agentId}' disconnected (heartbeat timeout after ${elapsed}ms)`,
          details: { peer, elapsed }
        });
      } else if (elapsed >= 15000 && elapsed < 30000 && peer.status !== AgentStatus.UNREACHABLE) {
        const prev = peer.status;
        peer.status = AgentStatus.UNREACHABLE;
        changed = true;
        logger.warn('INTERCOM:AGENT_UNREACHABLE', `Agent '${peer.agentId}' missed heartbeats for ${elapsed}ms; transitioned from ${prev} to UNREACHABLE (grace period active)`, {
          agentId: peer.agentId,
          sessionId: peer.sessionId,
          elapsed
        });

        this._emitEvent({
          eventType: 'SESSION_DEGRADED',
          level: 'WARN',
          agentId: peer.agentId,
          summary: `Agent '${peer.agentId}' connectivity degraded (UNREACHABLE, missed heartbeats for ${elapsed}ms)`,
          details: { peer, elapsed }
        });
      }
    }

    if (changed && this.broadcastEvent) {
      this.broadcastEvent('peer_status', this.getPeers());
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Delegation Lifecycle, Human Approvals & Cancellation
  // ──────────────────────────────────────────────────────────────────────────

  createDelegation({
    fromAgent,
    toAgent,
    plan,
    instructions,
    expectedFiles = [],
    cwd = null,
    correlationId = null,
    requiresApproval = true,
    approvalTimeoutMs = null,
    claimTimeoutMs = null,
    executionTimeoutMs = null,
    deliverInline = false
  }) {
    if (!fromAgent || !toAgent || !instructions) {
      throw new TaskStateError('fromAgent, toAgent, and instructions are required', 'ERR_INVALID_PARAMETERS');
    }
    if (String(fromAgent).toLowerCase() === String(toAgent).toLowerCase()) {
      throw new TaskStateError(`Agent '${fromAgent}' cannot delegate a task to itself`, 'ERR_SELF_DELEGATION');
    }

    // Agent-to-agent work can bypass the approval gate when the policy says so
    if (fromAgent !== 'user' && this.approvalPolicy && this.approvalPolicy() === 'auto') {
      requiresApproval = false;
    }
    // In queue mode, queued work waits its turn and never expires
    if (this.queueMode) {
      claimTimeoutMs = 0;
    }

    const corrId = correlationId || `CORR_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    if (this.delegations.has(corrId)) {
      throw new TaskDuplicateError(`Duplicate task rejected: Task with correlation ID '${corrId}' already exists`, { correlationId: corrId });
    }

    // Authorize task working directory against configured workspace roots
    const taskCwd = this.workspaceAuth.authorizeCwd(cwd || this.cwd, this.cwd);

    const fromPeer = this.activePeers.get(fromAgent);

    const initialState = requiresApproval
      ? DelegationState.APPROVAL_REQUESTED
      : DelegationState.QUEUED_FOR_CLAIM;

    const now = Date.now();
    const task = {
      correlationId: corrId,
      workspaceId: this.activeWorkspaceId || null,
      fromAgent,
      fromSessionId: fromPeer?.sessionId || null,
      toAgent,
      toSessionId: null,
      plan: plan || instructions,
      instructions,
      originalInstructions: instructions,
      cwd: taskCwd,
      expectedFiles: Array.isArray(expectedFiles) ? expectedFiles : [],
      potentialImpact: `Modifies workspace files in ${taskCwd}`,
      state: initialState,
      createdAt: now,
      approvalRequestedAt: requiresApproval ? now : null,
      approvalDeadline: requiresApproval ? (now + (approvalTimeoutMs || this.timeouts.approvalTimeoutMs)) : null,
      approvedAt: requiresApproval ? null : now,
      approvedBy: requiresApproval ? null : 'auto',
      claimDeadline: requiresApproval || claimTimeoutMs === 0 ? null : (now + (claimTimeoutMs || this.timeouts.claimTimeoutMs)),
      queueSeq: this.nextQueueSeq++,
      queuedAt: requiresApproval ? null : now,
      adviceRequests: [],
      adviceStatus: null,
      pausedMs: 0,
      rejectedAt: null,
      rejectedBy: null,
      rejectionReason: null,
      claimTime: null,
      executionDeadline: null,
      claimedBySession: null,
      startedAt: null,
      completedAt: null,
      cancellationRequested: false,
      cancellationRequestedAt: null,
      cancellationReason: null,
      cancellationConfirmed: false,
      lateCompletion: null,
      result: null,
      error: null,
      modifiedFiles: [],
      testResults: null,
      approvalTimeoutMs: approvalTimeoutMs || this.timeouts.approvalTimeoutMs,
      claimTimeoutMs: claimTimeoutMs === 0 ? 0 : (claimTimeoutMs || this.timeouts.claimTimeoutMs),
      executionTimeoutMs: executionTimeoutMs || this.timeouts.executionTimeoutMs,
      // Set when the parent is waiting for the result inside its tool call (delegate wait=true),
      // collecting it via short long-polls instead of one request held open for the whole task.
      deliverInline: !!deliverInline,
      inlineWaitSeenAt: deliverInline ? Date.now() : null,
      stateHistory: [
        {
          from: null,
          to: initialState,
          timestamp: now,
          reason: requiresApproval ? 'Task delegation submitted; awaiting human approval' : 'Task directly queued',
          actor: fromAgent
        }
      ]
    };

    this.delegations.set(corrId, task);
    this._persist();

    logger.info('INTERCOM:DELEGATION_CREATED', `Delegation ${corrId} created (${initialState}) from ${fromAgent} to ${toAgent} in ${taskCwd}`, {
      correlationId: corrId,
      fromAgent,
      toAgent,
      cwd: taskCwd,
      state: initialState,
      expectedFiles: task.expectedFiles
    });

    const eventType = requiresApproval ? 'APPROVAL_REQUESTED' : 'TASK_CREATED';
    const summary = requiresApproval
      ? `Human approval requested for delegation ${corrId} from ${fromAgent} to ${toAgent}`
      : `Task ${corrId} created by ${fromAgent} for ${toAgent}`;

    this._emitEvent({
      eventType,
      level: 'INFO',
      correlationId: corrId,
      agentId: fromAgent,
      summary,
      details: { task }
    });

    if (!requiresApproval) {
      try {
        this.events.emit('task:transition', { task, from: null, to: initialState, hasWaiters: false });
      } catch (e) {}
    }

    if (this.broadcastEvent) {
      this.broadcastEvent('intercom_event', {
        eventType,
        task
      });
      if (requiresApproval) {
        this.broadcastEvent('approval_requested', {
          correlationId: corrId,
          task
        });
      }
    }

    return task;
  }

  createTrackedTask({ agentId, text, directPromptId, correlationId = null, cwd = null }) {
    const instructions = text || '(direct prompt; text not kept)';
    const task = this.createDelegation({
      fromAgent: 'user',
      toAgent: agentId,
      instructions,
      cwd,
      correlationId,
      requiresApproval: false
    });
    // Same fields and transitions as claimTask: the agent is already doing this work.
    const now = Date.now();
    task.claimTime = now;
    task.startedAt = now;
    task.executionDeadline = now + (task.executionTimeoutMs || this.timeouts.executionTimeoutMs);
    task.trackedFromDirectPrompt = directPromptId;
    const peer = this.activePeers.get(agentId);
    if (peer) {
      task.claimedBySession = peer.sessionId;
      task.toSessionId = peer.sessionId;
    }
    this._transitionTask(task, DelegationState.CLAIMED, 'Tracked from direct prompt', 'user');
    this._transitionTask(task, DelegationState.RUNNING, 'Execution started (tracked from direct prompt)', 'user');
    this._emitEvent({
      eventType: 'TASK_TRACKED_FROM_DIRECT',
      correlationId: task.correlationId,
      agentId: 'user',
      summary: `Direct prompt tracked as task ${task.correlationId}`,
      details: { task }
    });
    return task;
  }

  /**
   * BUG-044: pause the task's clock the moment the user steers, not at the next 2.5 s tick
   * (a short steered turn can start and end between two ticks and would never be paused).
   */
  beginSteeringPause(task, at = Date.now()) {
    if (!task || this.pauseClockWhileSteering === false || task.humanWaitSince) return false;
    task.humanWaitSince = at;
    task.pauseReason = 'user_steering';
    logger.info('INTERCOM:CLOCK_PAUSED', `Time limit for ${task.correlationId} paused: you are steering`, { correlationId: task.correlationId, reason: 'user_steering' });
    this._emitEvent({ eventType: 'TASK_CLOCK_PAUSED', correlationId: task.correlationId, agentId: 'user', summary: 'Time limit paused: you are steering' });
    return true;
  }

  /** BUG-044: resume at once when steering ends (only a pause that steering started). */
  endSteeringPause(task, at = Date.now()) {
    if (!task || task.pauseReason !== 'user_steering' || !task.humanWaitSince) return false;
    const pausedSec = Math.round((at - task.humanWaitSince) / 1000);
    task.pausedMs = (task.pausedMs || 0) + Math.max(0, at - task.humanWaitSince);
    task.humanWaitSince = null;
    task.pauseReason = null;
    logger.info('INTERCOM:CLOCK_RESUMED', `Time limit for ${task.correlationId} resumed after ${pausedSec}s paused (user_steering)`, { correlationId: task.correlationId });
    this._emitEvent({ eventType: 'TASK_CLOCK_RESUMED', correlationId: task.correlationId, agentId: 'user', summary: `Time limit resumed after ${pausedSec}s (you were steering)` });
    return true;
  }

  /**
   * BUG-044: direct prompts are also kept in a task's stateHistory (the task view's timeline),
   * which lives in the task's JSON, not in direct_prompts. Retention must reach it too.
   * Returns how many entries were changed.
   */
  redactDirectPromptHistory(beforeTs, summary) {
    let changed = 0;
    for (const task of this.delegations.values()) {
      for (const h of task.stateHistory || []) {
        if (h && h.state === 'USER_DIRECT_PROMPT' && (h.timestamp || 0) < beforeTs && h.reason !== summary) {
          h.reason = summary;
          changed++;
        }
      }
    }
    if (changed > 0) this._persist();
    return changed;
  }

  approveDelegation({ correlationId, editedInstructions = null, approver = 'human-ui' }) {
    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (task.state !== DelegationState.APPROVAL_REQUESTED) {
      throw new TaskStateError(
        `Invalid state: Cannot approve task '${correlationId}' in state '${task.state}'`,
        'ERR_INVALID_TRANSITION',
        { correlationId, state: task.state }
      );
    }

    if (editedInstructions && typeof editedInstructions === 'string' && editedInstructions.trim() !== '') {
      task.originalInstructions = task.instructions;
      task.instructions = editedInstructions.trim();
      logger.info('INTERCOM:INSTRUCTIONS_EDITED', `Task ${correlationId} instructions edited before approval`, {
        correlationId,
        original: task.originalInstructions,
        updated: task.instructions
      });
    }

    task.approvedAt = Date.now();
    task.approvedBy = approver;
    const claimBudget = this._claimBudget(task);
    task.claimDeadline = claimBudget === null ? null : task.approvedAt + claimBudget;

    // Transition from APPROVAL_REQUESTED -> APPROVED -> QUEUED_FOR_CLAIM
    this._transitionTask(task, DelegationState.APPROVED, 'Approved by human user', approver);
    this._transitionTask(task, DelegationState.QUEUED_FOR_CLAIM, 'Task queued in target agent inbox', 'coordinator');

    if (this.broadcastEvent) {
      this.broadcastEvent('approval_decision', {
        correlationId,
        decision: 'APPROVED',
        approver,
        task
      });
    }

    return task;
  }

  rejectDelegation({ correlationId, reason = 'Rejected by human reviewer', rejecter = 'human-ui' }) {
    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (task.state !== DelegationState.APPROVAL_REQUESTED) {
      throw new TaskStateError(
        `Invalid state: Cannot reject task '${correlationId}' in state '${task.state}'`,
        'ERR_INVALID_TRANSITION',
        { correlationId, state: task.state }
      );
    }

    task.rejectedAt = Date.now();
    task.rejectedBy = rejecter;
    task.rejectionReason = reason;
    task.error = `Delegation rejected by user: ${reason}`;

    this._transitionTask(task, DelegationState.REJECTED, reason, rejecter);

    // Resolve Claude's pending delegation promise with clean rejection
    this._resolveWaiters(correlationId, {
      success: false,
      rejected: true,
      correlationId,
      error: task.error,
      rejectionReason: reason
    });

    if (this.broadcastEvent) {
      this.broadcastEvent('approval_decision', {
        correlationId,
        decision: 'REJECTED',
        rejecter,
        reason,
        task
      });
    }

    return task;
  }

  cancelDelegation(arg, reasonArg = 'Cancelled by user', actorArg = 'human-ui') {
    const correlationId = (typeof arg === 'object' && arg !== null) ? arg.correlationId : arg;
    const reason = (typeof arg === 'object' && arg !== null) ? (arg.reason || 'Cancelled by user') : reasonArg;
    const actor = (typeof arg === 'object' && arg !== null) ? (arg.actor || 'human-ui') : actorArg;

    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (TERMINAL_STATES.has(task.state)) {
      throw new TaskTerminalError(
        `Cannot cancel task '${correlationId}' already in terminal state '${task.state}'`,
        { correlationId, state: task.state }
      );
    }

    // Active tasks: Flag cancellation requested; do NOT lie that operation has stopped
    if (task.state === DelegationState.CLAIMED || task.state === DelegationState.RUNNING) {
      task.cancellationRequested = true;
      task.cancellationRequestedAt = Date.now();
      task.cancellationReason = reason;

      task.stateHistory = task.stateHistory || [];
      task.stateHistory.push({
        from: task.state,
        to: task.state,
        timestamp: Date.now(),
        reason: `Cancellation requested: ${reason}`,
        actor
      });

      this._persist();

      logger.warn('INTERCOM:CANCELLATION_REQUESTED', `Cancellation requested for active task ${correlationId}`, {
        correlationId,
        state: task.state
      });

      this._emitEvent({
        eventType: 'CANCELLATION_REQUESTED',
        level: 'WARN',
        correlationId,
        agentId: actor,
        summary: `Cancellation requested for active task ${correlationId}: ${reason}`,
        details: { task, reason, actor }
      });

      if (this.broadcastEvent) {
        this.broadcastEvent('task_cancellation_requested', { correlationId, reason, actor, task });
      }
      return { status: 'cancellation_requested', task };
    }

    // Unclaimed or unapproved tasks: Transition cleanly to CANCELLED
    task.completedAt = Date.now();
    task.error = reason;

    this._transitionTask(task, DelegationState.CANCELLED, reason, actor);

    const pending = this.pendingResolutions.get(correlationId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingResolutions.delete(correlationId);
      pending.resolve({
        success: false,
        cancelled: true,
        correlationId,
        error: `Delegation cancelled: ${reason}`
      });
    }

    return { status: 'cancelled', task };
  }

  confirmCancellation({ agentId, sessionId, correlationId, reason = 'Worker confirmed cancellation' }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      throw new TaskSecurityError(`Security violation: Stale or unauthenticated session ID for agent '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (task.toAgent !== agentId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' is assigned to '${task.toAgent}', not '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    if (task.toSessionId && sessionId && task.toSessionId !== sessionId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' was claimed by session '${task.toSessionId}', not '${sessionId}'`, 'ERR_SECURITY_VIOLATION');
    }

    if (TERMINAL_STATES.has(task.state)) {
      return { status: 'already_terminal', task };
    }

    task.completedAt = Date.now();
    task.cancellationConfirmed = true;
    task.error = reason;

    const hasOtherActiveTasks = Array.from(this.delegations.values()).some(
      t => t.correlationId !== correlationId && t.toAgent === agentId && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
    );
    peer.status = hasOtherActiveTasks ? AgentStatus.BUSY : AgentStatus.ONLINE;

    this._transitionTask(task, DelegationState.CANCELLED, reason, agentId);

    this._resolveWaiters(correlationId, {
      success: false,
      cancelled: true,
      correlationId,
      error: `Worker confirmed cancellation: ${reason}`
    });

    return { status: 'cancelled', task };
  }

  claimTask({ agentId, sessionId, correlationId, cwd = null }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      throw new TaskSecurityError(`Security violation: Stale or unauthenticated session ID for agent '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    if (peer.status === AgentStatus.OFFLINE || peer.status === AgentStatus.UNREACHABLE) {
      throw new TaskSecurityError(
        `Security violation: Agent '${agentId}' cannot claim task while session is in '${peer.status}' state`,
        'ERR_SECURITY_VIOLATION',
        { agentId, sessionId, status: peer.status }
      );
    }

    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (task.toAgent !== agentId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' is assigned to '${task.toAgent}', not '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    if (task.state === DelegationState.TIMED_OUT) {
      throw new TaskStateError(`ERR_TASK_TIMED_OUT: Task '${correlationId}' has timed out`, 'ERR_TASK_TIMED_OUT', { correlationId });
    }

    // Working-directory isolation check: Must match task requirement
    const agentCwd = cwd ? path.resolve(cwd) : peer.cwd;
    if (task.cwd && path.resolve(task.cwd).toLowerCase() !== path.resolve(agentCwd).toLowerCase()) {
      throw new TaskSecurityError(
        `Working directory mismatch: Task requires '${task.cwd}', but agent session '${agentId}' is in '${agentCwd}'`,
        'ERR_SECURITY_VIOLATION'
      );
    }

    // Revalidate task and agent CWD against authorized roots policy at claim time
    const authorizedTaskCwd = this.workspaceAuth.authorizeCwd(task.cwd, this.cwd);
    const authorizedAgentCwd = this.workspaceAuth.authorizeCwd(agentCwd, this.cwd);

    if (task.state !== DelegationState.QUEUED_FOR_CLAIM && task.state !== 'QUEUED') {
      throw new TaskStateError(
        `Duplicate claim rejected: Task '${correlationId}' is in state '${task.state}', must be 'QUEUED_FOR_CLAIM'`,
        'ERR_DUPLICATE_CLAIM',
        { correlationId, state: task.state }
      );
    }

    if (this.queueMode) {
      // One task at a time per worker
      const active = this.getActiveTask(agentId);
      if (active) {
        throw new TaskStateError(
          `Worker '${agentId}' is already working on task '${active.correlationId}'. Finish it (report_task_completion / report_task_failure) before claiming another.`,
          'ERR_WORKER_BUSY',
          { agentId, activeTask: active.correlationId }
        );
      }
      // Strict FIFO: only the oldest queued task for this worker can be claimed
      const head = this.getInbox(agentId, agentCwd)[0];
      if (head && head.correlationId !== correlationId) {
        throw new TaskStateError(
          `Task '${correlationId}' is not next in line. Claim '${head.correlationId}' first (FIFO order).`,
          'ERR_NOT_NEXT_IN_QUEUE',
          { agentId, next: head.correlationId }
        );
      }
    }

    task.claimTime = Date.now();
    task.startedAt = Date.now();
    task.executionDeadline = task.startedAt + (task.executionTimeoutMs || this.timeouts.executionTimeoutMs);
    task.claimedBySession = peer.sessionId;
    task.toSessionId = peer.sessionId;

    peer.status = AgentStatus.BUSY;

    this._transitionTask(task, DelegationState.CLAIMED, `Claimed by ${agentId} session ${peer.sessionId}`, agentId);
    this._transitionTask(task, DelegationState.RUNNING, 'Execution started', agentId);

    // BUG-036 (C3, C4, D1): Asynchronously capture pre-existing dirty files baseline snapshot
    this._trackGit(captureWorkspaceBaseline(task.cwd)).then((baseline) => {
      task.baselineSnapshot = baseline;
    }).catch(() => {
      task.baselineSnapshot = null;
    });

    if (this.broadcastEvent) {
      this.broadcastEvent('peer_status', this.getPeers());
    }

    return task;
  }

  completeTask({ agentId, sessionId, correlationId, summary, modifiedFiles = [], testResults = null }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      throw new TaskSecurityError(`Security violation: Stale or unauthenticated session ID for agent '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }
    peer.lastToolCallAt = Date.now();

    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (task.toAgent !== agentId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' was not claimed by '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    // Workstream E: Late completion after timeout
    if (task.state === DelegationState.TIMED_OUT) {
      task.lateCompletion = {
        summary: summary || 'Completed without summary',
        modifiedFiles: Array.isArray(modifiedFiles) ? modifiedFiles : [],
        testResults: testResults || null,
        agentId,
        sessionId,
        receivedAt: Date.now()
      };
      this._persist();

      logger.warn('INTERCOM:LATE_COMPLETION_AFTER_TIMEOUT', `Worker '${agentId}' reported completion after task '${correlationId}' timed out; archived in lateCompletion`, {
        correlationId,
        summary: task.lateCompletion.summary
      });

      this.events.emit('task:late_completed', { task });

      this._emitEvent({
        eventType: 'TASK_LATE_COMPLETED',
        level: 'WARN',
        correlationId,
        agentId,
        summary: `Late completion recorded after timeout for task ${correlationId}`,
        details: { lateCompletion: task.lateCompletion, task }
      });

      return {
        success: true,
        timedOut: true,
        lateRecorded: true,
        message: 'recorded as late; your parent has it',
        summary: task.lateCompletion.summary,
        correlationId
      };
    }

    if (TERMINAL_STATES.has(task.state)) {
      throw new TaskTerminalError(`Invalid operation: Cannot complete task '${correlationId}' already in terminal state '${task.state}'`);
    }

    if (task.state !== DelegationState.CLAIMED && task.state !== DelegationState.RUNNING) {
      throw new TaskStateError(`Invalid state transition: Cannot complete task in state '${task.state}'`, 'ERR_INVALID_TRANSITION');
    }

    // Guard: If cancellation was requested, never silently overwrite with COMPLETED
    if (task.cancellationRequested) {
      task.completedAt = Date.now();
      task.lateCompletion = {
        summary: summary || 'Completed without summary',
        modifiedFiles: Array.isArray(modifiedFiles) ? modifiedFiles : [],
        testResults: testResults || null,
        agentId,
        sessionId,
        receivedAt: Date.now()
      };
      task.error = `Task was cancelled; late completion result was recorded for audit`;

      const hasOtherActiveTasks = Array.from(this.delegations.values()).some(
        t => t.correlationId !== correlationId && t.toAgent === agentId && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
      );
      peer.status = hasOtherActiveTasks ? AgentStatus.BUSY : AgentStatus.ONLINE;

      this._transitionTask(
        task,
        DelegationState.CANCELLED,
        'Late completion arrived after cancellation was requested; task marked CANCELLED with work preserved',
        agentId
      );

      this._resolveWaiters(correlationId, {
        success: false,
        cancelled: true,
        correlationId,
        error: task.error,
        lateCompletion: task.lateCompletion
      });

      return task;
    }

    task.completedAt = Date.now();
    task.result = summary || 'Completed successfully without summary';
    task.modifiedFiles = Array.isArray(modifiedFiles) ? modifiedFiles : [];
    task.testResults = testResults || null;

    const hasOtherActiveTasks = Array.from(this.delegations.values()).some(
      t => t.correlationId !== correlationId && t.toAgent === agentId && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
    );
    peer.status = hasOtherActiveTasks ? AgentStatus.BUSY : AgentStatus.ONLINE;

    this._transitionTask(task, DelegationState.COMPLETED, 'Implementation completed by worker', agentId);

    if (this.broadcastEvent) {
      this.broadcastEvent('peer_status', this.getPeers());
    }

    this._resolveWaiters(correlationId, {
      success: true,
      correlationId,
      agent: agentId,
      summary: task.result,
      modifiedFiles: task.modifiedFiles,
      testResults: task.testResults,
      durationMs: task.completedAt - (task.startedAt || task.createdAt)
    });

    return task;
  }

  failTask({ agentId, sessionId, correlationId, error }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      throw new TaskSecurityError(`Security violation: Stale or unauthenticated session ID for agent '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    const task = this.delegations.get(correlationId);
    if (!task) return false;

    if (task.toAgent !== agentId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' is not assigned to '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    if (task.toSessionId && sessionId && task.toSessionId !== sessionId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' was claimed by session '${task.toSessionId}', not '${sessionId}'`, 'ERR_SECURITY_VIOLATION');
    }

    // Pre-check: If task is already in terminal state, ignore failure report and do not mutate properties
    if (TERMINAL_STATES.has(task.state)) {
      return false;
    }

    task.completedAt = Date.now();
    task.error = error || 'Task failed without specific error';

    if (peer && peer.status !== AgentStatus.OFFLINE) {
      const hasOtherActiveTasks = Array.from(this.delegations.values()).some(
        t => t.correlationId !== correlationId && t.toAgent === agentId && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
      );
      peer.status = hasOtherActiveTasks ? AgentStatus.BUSY : AgentStatus.ONLINE;
    }

    this._transitionTask(task, DelegationState.FAILED, task.error, agentId);

    if (this.broadcastEvent) {
      this.broadcastEvent('peer_status', this.getPeers());
    }

    this._resolveWaiters(correlationId, {
      error: task.error
    });

    return true;
  }

  reportProgress({ agentId, sessionId, correlationId, step, message = '', details = {} }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      throw new TaskSecurityError(`Security violation: Stale or unauthenticated session ID for agent '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }

    if (task.toAgent !== agentId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' is not assigned to '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }

    if (task.state === DelegationState.TIMED_OUT) {
      throw new TaskStateError(`ERR_TASK_TIMED_OUT: Task '${correlationId}' has timed out; cease execution`, 'ERR_TASK_TIMED_OUT', { correlationId });
    }

    if (task.state !== DelegationState.CLAIMED && task.state !== DelegationState.RUNNING) {
      throw new TaskStateError(`Invalid state: Cannot report progress on task in state '${task.state}'`, 'ERR_INVALID_TRANSITION');
    }

    // Rate-limiting / Coalescing: Minimum 400ms between progress events per correlationId
    const now = Date.now();
    peer.lastToolCallAt = now;
    this.lastProgressTimes = this.lastProgressTimes || new Map();
    const lastTime = this.lastProgressTimes.get(correlationId) || 0;
    if (now - lastTime < 400) {
      return { throttled: true, correlationId };
    }
    this.lastProgressTimes.set(correlationId, now);

    // Record in task progress history without mutating lifecycle state
    task.progressHistory = task.progressHistory || [];
    const progressEntry = {
      timestamp: now,
      step: String(step || 'Working...').trim(),
      message: String(message || '').trim(),
      agentId,
      sessionId
    };
    task.progressHistory.push(progressEntry);

    const summary = `Task ${correlationId} progress: ${progressEntry.step}${progressEntry.message ? ` (${progressEntry.message})` : ''}`;

    this._emitEvent({
      eventType: 'TASK_PROGRESS',
      level: 'INFO',
      correlationId,
      agentId,
      summary,
      details: { step: progressEntry.step, message: progressEntry.message, task }
    });

    return { success: true, correlationId, progress: progressEntry };
  }

  _checkLifecycleTimeouts() {
    const now = Date.now();

    for (const task of this.delegations.values()) {
      if (TERMINAL_STATES.has(task.state)) continue;

      // 1. Approval timeout
      if (task.state === DelegationState.APPROVAL_REQUESTED) {
        const budget = task.approvalTimeoutMs || this.timeouts.approvalTimeoutMs;
        const elapsed = now - (task.approvalRequestedAt || task.createdAt) - (task.pausedMs || 0);
        if (elapsed > budget) {
          task.completedAt = now;
          task.timeoutInfo = {
            code: 'ERR_APPROVAL_TIMEOUT',
            timeoutPhase: 'APPROVAL',
            budget,
            elapsed,
            timestamp: now,
            taskState: task.state
          };
          task.error = `ERR_APPROVAL_TIMEOUT: Delegation approval timed out after ${budget}ms awaiting human review (elapsed: ${elapsed}ms)`;
          this._transitionTask(task, DelegationState.TIMED_OUT, task.error, 'coordinator_timeout');
          this._resolveWaiters(task.correlationId, { error: task.error, timeoutInfo: task.timeoutInfo });
        }
      }
      // 2. Claim timeout
      else if (task.state === DelegationState.QUEUED_FOR_CLAIM || task.state === 'QUEUED') {
        const budget = this._claimBudget(task);
        const elapsed = now - (task.approvedAt || task.createdAt) - (task.pausedMs || 0);
        if (budget !== null && elapsed > budget) {
          task.completedAt = now;
          task.timeoutInfo = {
            code: 'ERR_CLAIM_TIMEOUT',
            timeoutPhase: 'CLAIM',
            budget,
            elapsed,
            timestamp: now,
            taskState: task.state
          };
          task.error = `ERR_CLAIM_TIMEOUT: Task claim timed out after ${budget}ms awaiting worker claim (elapsed: ${elapsed}ms)`;
          this._transitionTask(task, DelegationState.TIMED_OUT, task.error, 'coordinator_timeout');
          this._resolveWaiters(task.correlationId, { error: task.error, timeoutInfo: task.timeoutInfo });
        }
      }
      // 3. Execution timeout
      else if (task.state === DelegationState.CLAIMED || task.state === DelegationState.RUNNING) {
        // BUG-042: Reconnect grace period
        if (task.reconnectWaitUntil) {
          if (now > task.reconnectWaitUntil) {
            const reason = task.reconnectReason || 'MCP connection closed';
            const graceS = Math.round((this.timeouts.workerReconnectGraceMs || 90000) / 1000);
            task.reconnectWaitUntil = null;
            task.reconnectReason = null;
            if (task.humanWaitSince) {
              task.pausedMs = (task.pausedMs || 0) + (now - task.humanWaitSince);
              task.humanWaitSince = null;
              task.pauseReason = null;
            }
            this.failTask({
              agentId: task.toAgent,
              correlationId: task.correlationId,
              error: `Worker did not reconnect within ${graceS}s (${reason})`
            });
            continue;
          }
          if (!task.humanWaitSince) {
            task.humanWaitSince = now;
            logger.info('INTERCOM:CLOCK_PAUSED', `Time limit for ${task.correlationId} paused: waiting for worker to reconnect`, { correlationId: task.correlationId, reason: 'reconnect' });
          }
          task.pauseReason = 'reconnect';
          continue;
        }

        // Time spent waiting for the parent's advice does not count against the worker
        if (task.adviceStatus === 'PENDING') continue;
        // Nor does time between handoff_written and resume
        if (task.phase === 'handoff_written' || task.phase === 'restarting' || task.pauseReason === 'handoff') continue;
        // Steering by user (BUG-044)
        const steering = !!(task.steeringSince && this.pauseClockWhileSteering !== false);
        // Nor does time the worker spends waiting for the human (a permission prompt or a
        // question on its screen): a locked PC must not time the task out.
        const waitingOnHuman = !steering && (this.waitingOnHuman ? !!this.waitingOnHuman(task) : false);
        // Nor does time it spends waiting for work it handed off: a task that delegated to
        // another agent is paused while that sub-task is open and this agent is not busy with
        // something else in parallel (or is blocked in a waiting delegate call).
        const waitingOnSubtasks = !steering && !waitingOnHuman && this._isWaitingOnSubtasks(task);
        if (steering || waitingOnHuman || waitingOnSubtasks) {
          const reason = steering ? 'user_steering' : (waitingOnHuman ? 'human' : 'subtasks');
          if (!task.humanWaitSince) {
            task.humanWaitSince = now;
            logger.info('INTERCOM:CLOCK_PAUSED', `Time limit for ${task.correlationId} paused: ${reason === 'user_steering' ? 'you are steering' : (reason === 'human' ? 'waiting for you' : 'waiting for delegated work')}`, { correlationId: task.correlationId, reason });
            if (reason === 'user_steering') {
              this._emitEvent({ eventType: 'TASK_CLOCK_PAUSED', correlationId: task.correlationId, agentId: 'user', summary: 'Time limit paused: you are steering' });
            }
          }
          task.pauseReason = reason;
          continue;
        }
        if (task.humanWaitSince) {
          const pausedSec = Math.round((now - task.humanWaitSince) / 1000);
          task.pausedMs = (task.pausedMs || 0) + (now - task.humanWaitSince);
          logger.info('INTERCOM:CLOCK_RESUMED', `Time limit for ${task.correlationId} resumed after ${pausedSec}s paused (${task.pauseReason || 'human'})`, { correlationId: task.correlationId });
          if (task.pauseReason === 'user_steering') {
            this._emitEvent({ eventType: 'TASK_CLOCK_RESUMED', correlationId: task.correlationId, agentId: 'user', summary: `Time limit resumed after ${pausedSec}s (you were steering)` });
          }
          task.humanWaitSince = null;
          task.pauseReason = null;
        }
        const budget = task.executionTimeoutMs || this.timeouts.executionTimeoutMs;
        const elapsed = now - (task.startedAt || task.claimTime || task.createdAt) - (task.pausedMs || 0);
        if (elapsed > budget) {
          // BUG-036 (C5, D2): Activity extension check
          const allowExtension = this.taskTimeoutExtension !== false && !task.extendedOnce;
          if (allowExtension) {
            const peer = this.activePeers.get(task.toAgent);
            const lastToolCall = peer?.lastToolCallAt || 0;
            const lastProgress = (task.progressHistory?.length > 0)
              ? task.progressHistory[task.progressHistory.length - 1].timestamp
              : 0;
            const lastApproval = task.lastApprovalAt || 0;

            // D2 (Apollo): did any file in the working tree change in the last 5 minutes? That needs
            // the CURRENT git status (files the worker newly edits or creates aren't in the claim
            // baseline), which is async: start the check on this tick and decide on a later one.
            let hasRecentWorkingTreeChange = false;
            if (task.cwd) {
              if (!task.activityCheck) {
                task.activityCheck = 'pending';
                this._trackGit(hasRecentWorkingTreeChangeSince(task.cwd, now - 5 * 60 * 1000))
                  .then((recent) => { task.activityCheck = recent ? 'active' : 'idle'; })
                  .catch(() => { task.activityCheck = 'idle'; });
                continue;
              }
              if (task.activityCheck === 'pending') continue; // git has a 2 s timeout, so this ends
              hasRecentWorkingTreeChange = task.activityCheck === 'active';
              delete task.activityCheck;
            }

            const mostRecentActivity = Math.max(
              lastToolCall,
              lastProgress,
              lastApproval,
              hasRecentWorkingTreeChange ? now : 0,
              task.lastAdviceAt || 0
            );

            if (now - mostRecentActivity < 5 * 60 * 1000 && mostRecentActivity > (task.startedAt || task.claimTime || 0)) {
              const extensionMs = 15 * 60 * 1000;
              task.executionTimeoutMs = budget + extensionMs;
              task.extendedOnce = true;
              task.extendedAt = now;

              logger.info('INTERCOM:CLOCK_EXTENDED',
                `Time limit for ${task.correlationId} extended by ${Math.round(extensionMs / 60000)}m due to authentic worker activity`,
                { correlationId: task.correlationId, worker: task.toAgent, newBudgetMs: task.executionTimeoutMs }
              );

              this._emitEvent({
                eventType: 'TASK_CLOCK_EXTENDED',
                level: 'INFO',
                correlationId: task.correlationId,
                agentId: task.toAgent,
                summary: `Task ${task.correlationId} time limit extended by 15m due to active execution`,
                details: { newBudgetMs: task.executionTimeoutMs, extendedAt: now }
              });

              continue; // Extended! Do not time out
            }
          }

          task.completedAt = now;
          task.timeoutInfo = {
            code: 'ERR_EXECUTION_TIMEOUT',
            timeoutPhase: 'EXECUTION',
            budget,
            elapsed,
            timestamp: now,
            taskState: task.state
          };
          task.error = `ERR_EXECUTION_TIMEOUT: Task execution timed out after ${budget}ms during worker execution (elapsed: ${elapsed}ms)`;

          // Record in recentlyTimedOutTasks map (TTL 15 min) for approval policy
          this.recentlyTimedOutTasks.set(task.correlationId, {
            correlationId: task.correlationId,
            toAgent: task.toAgent,
            expectedFiles: Array.isArray(task.expectedFiles) ? task.expectedFiles : [],
            timedOutAt: now
          });

          // ConPTY process preservation & peer status check
          const peer = this.activePeers.get(task.toAgent);
          if (peer) {
            const hasOtherActiveTasks = Array.from(this.delegations.values()).some(
              t => t.correlationId !== task.correlationId && t.toAgent === task.toAgent && (t.state === DelegationState.CLAIMED || t.state === DelegationState.RUNNING)
            );
            peer.status = hasOtherActiveTasks ? AgentStatus.BUSY : AgentStatus.ONLINE;
          }

          this._transitionTask(task, DelegationState.TIMED_OUT, task.error, 'coordinator_timeout');

          // BUG-036 (C3, C4): Asynchronously capture differential partial work and resolve waiters
          const corrId = task.correlationId;
          const baseline = task.baselineSnapshot;
          let waitersResolved = false;

          const resolveOnce = (partialWork) => {
            // The git capture can finish after shutdown(): never write the store (or resolve) then.
            if (waitersResolved || this._shutDown) return;
            waitersResolved = true;
            task.partialWork = partialWork;
            this._resolveWaiters(corrId, { error: task.error, timeoutInfo: task.timeoutInfo, partialWork });
          };

          const fallbackTimer = setTimeout(() => {
            resolveOnce(task.partialWork || null);
          }, 3000);
          fallbackTimer.unref?.();

          this._trackGit(capturePartialWorkSinceBaseline(task.cwd, baseline)).then((partial) => {
            clearTimeout(fallbackTimer);
            resolveOnce(partial);
          }).catch(() => {
            clearTimeout(fallbackTimer);
            resolveOnce(null);
          });
        }
      }
    }
  }

  /**
   * True while the parent is blocked inside a waiting tool call for this task: either a
   * request is parked in waitForCompletion right now, or an inline (polling) waiter has
   * checked in recently. Results for such tasks are delivered inline, not typed in.
   */
  /** Open tasks that this task's worker delegated while working on it. */
  getOpenSubtasks(task) {
    const worker = task.toAgent;
    const since = task.startedAt || task.claimTime || task.createdAt || 0;
    const out = [];
    for (const t of this.delegations.values()) {
      if (t.correlationId === task.correlationId || t.fromAgent !== worker) continue;
      if (TERMINAL_STATES.has(t.state)) continue;
      if ((t.createdAt || 0) < since) continue;
      out.push(t);
    }
    return out;
  }

  /**
   * True when the task's worker is only waiting for work it delegated: a sub-task is open and
   * the worker is either blocked in a waiting delegate call for it, or not busy otherwise.
   * agentBusy(id) is set by the server from live terminal activity; without it, any open
   * sub-task counts as waiting.
   */
  _isWaitingOnSubtasks(task) {
    const subs = this.getOpenSubtasks(task);
    if (subs.length === 0) return false;
    if (subs.some(t => this.isAwaitedInline(t))) return true;
    let busy = false;
    try { busy = this.agentBusy ? !!this.agentBusy(task.toAgent) : false; } catch (e) { busy = false; }
    return !busy;
  }

  isAwaitedInline(task) {
    if (!task) return false;
    if (this.pendingResolutions.has(task.correlationId)) return true;
    return !!(task.deliverInline && task.inlineWaitSeenAt && Date.now() - task.inlineWaitSeenAt < INLINE_WAIT_GRACE_MS);
  }

  /** Record that an inline waiter is still polling for this task. */
  touchInlineWait(correlationId) {
    const task = this.delegations.get(correlationId);
    if (task && task.deliverInline) task.inlineWaitSeenAt = Date.now();
    return task || null;
  }

  waitForCompletion(correlationId, pollTimeoutMs = null, onRegisterWaiter = null) {
    const task = this.delegations.get(correlationId);
    if (!task) {
      return Promise.reject(new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId }));
    }

    if (task.state === DelegationState.COMPLETED) {
      return Promise.resolve({
        success: true,
        correlationId,
        agent: task.toAgent,
        summary: task.result,
        modifiedFiles: task.modifiedFiles,
        testResults: task.testResults,
        durationMs: (task.completedAt || Date.now()) - (task.startedAt || task.createdAt)
      });
    }

    if (task.state === DelegationState.REJECTED) {
      return Promise.resolve({
        success: false,
        rejected: true,
        correlationId,
        error: task.error,
        rejectionReason: task.rejectionReason
      });
    }

    if (TERMINAL_STATES.has(task.state)) {
      return Promise.reject(new Error(task.error || `Task ended in state ${task.state}`));
    }

    return new Promise((resolve, reject) => {
      let waiterRecord;
      let pollTimer = null;

      if (pollTimeoutMs && pollTimeoutMs > 0) {
        pollTimer = setTimeout(() => {
          this._removeWaiter(correlationId, waiterRecord);
          // Return valid contract for HTTP long-poll timeout
          resolve({
            status: 'still_running',
            correlationId,
            state: task.state
          });
        }, pollTimeoutMs);
      }

      waiterRecord = { resolve, reject, timer: pollTimer };

      if (!this.pendingResolutions.has(correlationId)) {
        this.pendingResolutions.set(correlationId, new Set());
      }
      this.pendingResolutions.get(correlationId).add(waiterRecord);

      if (typeof onRegisterWaiter === 'function') {
        onRegisterWaiter(waiterRecord);
      }
    });
  }

  _removeWaiter(correlationId, waiterRecord) {
    const set = this.pendingResolutions.get(correlationId);
    if (set && set instanceof Set) {
      if (waiterRecord && waiterRecord.timer) clearTimeout(waiterRecord.timer);
      set.delete(waiterRecord);
      if (set.size === 0) {
        this.pendingResolutions.delete(correlationId);
      }
    }
  }

  _resolveWaiters(correlationId, result) {
    const waiters = this.pendingResolutions.get(correlationId);
    if (!waiters) return;

    this.pendingResolutions.delete(correlationId);

    if (waiters instanceof Set) {
      for (const waiter of waiters) {
        if (waiter.timer) clearTimeout(waiter.timer);
        if (result.error && !result.rejected && !result.cancelled) {
          waiter.reject(new Error(result.error));
        } else {
          waiter.resolve(result);
        }
      }
    } else if (typeof waiters === 'object') {
      if (waiters.timer) clearTimeout(waiters.timer);
      if (result.error && !result.rejected && !result.cancelled) {
        waiters.reject(new Error(result.error));
      } else {
        waiters.resolve(result);
      }
    }
  }

  _handleTimeout(correlationId) {
    // Deprecated static handler; timeouts are now authoritatively driven by _checkLifecycleTimeouts()
    const task = this.delegations.get(correlationId);
    if (!task || TERMINAL_STATES.has(task.state)) return;
    this._checkLifecycleTimeouts();
  }

  /**
   * BUG-036: Return recently timed-out tasks (TTL 15m) for policy recognition.
   */
  getRecentlyTimedOutTasks(agentId = null) {
    const now = Date.now();
    const result = [];
    for (const [id, entry] of this.recentlyTimedOutTasks.entries()) {
      if (now - entry.timedOutAt > 15 * 60 * 1000) {
        this.recentlyTimedOutTasks.delete(id);
      } else if (!agentId || entry.toAgent === agentId) {
        result.push(entry);
      }
    }
    return result;
  }

  getPendingApprovals() {
    const list = [];
    for (const task of this.delegations.values()) {
      if (task.state === DelegationState.APPROVAL_REQUESTED) {
        list.push(task);
      }
    }
    return list;
  }

  getInbox(agentId, cwd = null) {
    const claimable = [];
    const targetCwd = cwd ? canonicalizePath(cwd, this._canonicalPathCache) : null;

    for (const task of this.delegations.values()) {
      if (task.toAgent === agentId && (task.state === DelegationState.QUEUED_FOR_CLAIM || task.state === 'QUEUED')) {
        const taskCwd = canonicalizePath(task.cwd, this._canonicalPathCache);
        if (!targetCwd || taskCwd === targetCwd) {
          claimable.push(task);
        }
      }
    }
    // FIFO: original queue order, then creation time
    claimable.sort((a, b) => (a.queueSeq ?? Infinity) - (b.queueSeq ?? Infinity) || (a.createdAt || 0) - (b.createdAt || 0));
    return claimable;
  }

  /** The task a worker is currently executing (CLAIMED or RUNNING), if any. */
  getActiveTask(agentId) {
    for (const task of this.delegations.values()) {
      if (task.toAgent === agentId && (task.state === DelegationState.CLAIMED || task.state === DelegationState.RUNNING)) {
        return task;
      }
    }
    return null;
  }

  /** Queue snapshot for one worker: active task plus FIFO-ordered waiting tasks. */
  getQueue(agentId) {
    return {
      agentId,
      active: this.getActiveTask(agentId),
      waiting: this.getInbox(agentId)
    };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Advice: a worker asks its parent (another terminal or the human) a question mid-task
  // ──────────────────────────────────────────────────────────────────────────

  requestAdvice({ agentId, sessionId, correlationId, question }) {
    const peer = this.activePeers.get(agentId);
    if (!peer || (sessionId && peer.sessionId !== sessionId)) {
      throw new TaskSecurityError(`Security violation: Stale or unauthenticated session ID for agent '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }
    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }
    if (task.toAgent !== agentId) {
      throw new TaskSecurityError(`Security violation: Task '${correlationId}' is assigned to '${task.toAgent}', not '${agentId}'`, 'ERR_SECURITY_VIOLATION');
    }
    if (peer) peer.lastToolCallAt = Date.now();
    if (task.state === DelegationState.TIMED_OUT) {
      throw new TaskStateError(`ERR_TASK_TIMED_OUT: Task '${correlationId}' has timed out; parent is no longer awaiting advice`, 'ERR_TASK_TIMED_OUT', { correlationId });
    }
    if (task.state !== DelegationState.RUNNING && task.state !== DelegationState.CLAIMED) {
      throw new TaskStateError(`Advice can only be requested while the task is running (state: ${task.state})`, 'ERR_INVALID_TRANSITION');
    }
    const text = typeof question === 'string' ? question.trim() : '';
    if (!text) {
      throw new TaskStateError('question is required', 'ERR_INVALID_PARAMETERS');
    }

    const now = Date.now();
    task.adviceRequests = task.adviceRequests || [];
    const request = {
      id: `ADV_${now}_${crypto.randomBytes(3).toString('hex')}`,
      question: text.slice(0, 8000),
      askedBy: agentId,
      askedAt: now,
      answer: null,
      answeredBy: null,
      answeredAt: null
    };
    task.adviceRequests.push(request);
    task.adviceStatus = 'PENDING';
    task.pausedSince = now;
    this._persist();

    this._emitEvent({
      eventType: 'ADVICE_REQUESTED',
      level: 'WARN',
      correlationId,
      agentId,
      summary: `${agentId} asked ${task.fromAgent} for advice on ${correlationId}: ${request.question.slice(0, 120)}`,
      details: { task, request }
    });
    if (this.broadcastEvent) this.broadcastEvent('intercom_event', { eventType: 'ADVICE_REQUESTED', task });
    try {
      this.events.emit('advice:requested', { task, request });
    } catch (e) {}
    return request;
  }

  answerAdvice({ correlationId, answer, answeredBy = 'human-ui' }) {
    const task = this.delegations.get(correlationId);
    if (!task) {
      throw new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId });
    }
    const pending = (task.adviceRequests || []).filter(r => !r.answeredAt).pop();
    if (!pending) {
      throw new TaskStateError(`Task '${correlationId}' has no open advice request`, 'ERR_NO_ADVICE_REQUEST');
    }
    const text = typeof answer === 'string' ? answer.trim() : '';
    if (!text) {
      throw new TaskStateError('answer is required', 'ERR_INVALID_PARAMETERS');
    }

    const now = Date.now();
    pending.answer = text.slice(0, 8000);
    pending.answeredBy = answeredBy;
    pending.answeredAt = now;
    task.adviceStatus = 'ANSWERED';
    if (task.pausedSince) {
      task.pausedMs = (task.pausedMs || 0) + (now - task.pausedSince);
      task.pausedSince = null;
    }
    this._persist();

    const waiters = this.adviceWaiters.get(correlationId);
    const workerWaiting = !!(waiters && waiters.size > 0);
    if (waiters) {
      this.adviceWaiters.delete(correlationId);
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve({ status: 'answered', correlationId, answer: pending.answer, answeredBy, adviceId: pending.id });
      }
    }

    this._emitEvent({
      eventType: 'ADVICE_ANSWERED',
      level: 'INFO',
      correlationId,
      agentId: answeredBy,
      summary: `${answeredBy} answered ${task.toAgent}'s question on ${correlationId}`,
      details: { task, request: pending }
    });
    if (this.broadcastEvent) this.broadcastEvent('intercom_event', { eventType: 'ADVICE_ANSWERED', task });
    try {
      this.events.emit('advice:answered', { task, request: pending, workerWaiting });
    } catch (e) {}
    return pending;
  }

  /** Long-poll for the answer to the latest advice request on a task. */
  waitForAdvice(correlationId, timeoutMs = 60000) {
    const task = this.delegations.get(correlationId);
    if (!task) {
      return Promise.reject(new TaskStateError(`Delegation task '${correlationId}' not found`, 'ERR_TASK_NOT_FOUND', { correlationId }));
    }
    const requests = task.adviceRequests || [];
    const latest = requests[requests.length - 1];
    if (!latest) {
      return Promise.resolve({ status: 'none', correlationId });
    }
    if (latest.answeredAt) {
      return Promise.resolve({ status: 'answered', correlationId, answer: latest.answer, answeredBy: latest.answeredBy, adviceId: latest.id });
    }
    return new Promise((resolve) => {
      const record = { resolve, timer: null };
      record.timer = setTimeout(() => {
        const set = this.adviceWaiters.get(correlationId);
        if (set) {
          set.delete(record);
          if (set.size === 0) this.adviceWaiters.delete(correlationId);
        }
        resolve({ status: 'pending', correlationId, adviceId: latest.id });
      }, Math.max(1000, Math.min(timeoutMs, 10 * 60 * 1000)));
      if (!this.adviceWaiters.has(correlationId)) this.adviceWaiters.set(correlationId, new Set());
      this.adviceWaiters.get(correlationId).add(record);
    });
  }

  getDelegation(correlationId) {
    return this.delegations.get(correlationId) || null;
  }

  getAllDelegations() {
    return Array.from(this.delegations.values());
  }

  /** BUG-036: remember a running git call so shutdown() can wait for it (each has a 2 s timeout). */
  _trackGit(promise) {
    if (!this._gitCalls) this._gitCalls = new Set();
    this._gitCalls.add(promise);
    const done = () => this._gitCalls.delete(promise);
    promise.then(done, done);
    return promise;
  }

  async shutdown() {
    this._shutDown = true; // BUG-036: late async results (partial-work capture) are dropped after this
    this.plannedReconnects.clear();
    clearInterval(this.heartbeatTimer);
    for (const set of this.adviceWaiters.values()) {
      for (const w of set) {
        clearTimeout(w.timer);
        w.resolve({ status: 'shutdown' });
      }
    }
    this.adviceWaiters.clear();
    for (const [corrId, waiters] of this.pendingResolutions.entries()) {
      if (waiters instanceof Set) {
        for (const pending of waiters) {
          if (pending.timer) clearTimeout(pending.timer);
          pending.reject(new Error('Intercom coordinator shutting down'));
        }
      } else if (waiters && waiters.timer) {
        clearTimeout(waiters.timer);
        waiters.reject(new Error('Intercom coordinator shutting down'));
      }
    }
    this.pendingResolutions.clear();
    this.activePeers.clear();

    // BUG-036: wait for running git calls (baseline, activity check, partial work). A git
    // process keeps the task's folder as its working folder, so a caller that deletes the
    // folder right after shutdown() would get EBUSY on Windows.
    if (this._gitCalls && this._gitCalls.size > 0) {
      await Promise.allSettled([...this._gitCalls]);
    }

    // Flush any pending write in the persistence queue before exiting. A finished batch can
    // chain the next one, so wait until nothing is running or queued (bounded): otherwise a
    // caller that deletes the folder after shutdown() races a half-written temp file (EBUSY).
    for (let i = 0; i < 50 && (this.isPersisting || this.persistWaiters.length > 0); i++) {
      try {
        await this._persist();
      } catch (e) {}
    }
  }
}
