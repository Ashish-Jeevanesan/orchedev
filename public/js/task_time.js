// public/js/task_time.js
// Pure helper functions for computing task elapsed time and timeline step durations.
// Guarantees that any task in a terminal state (COMPLETED, FAILED, TIMED_OUT,
// CANCELLED, REJECTED, EXPIRED) freezes its duration at the moment of completion/rejection
// and never continues ticking with Date.now().

export const TERMINAL_STATES = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'REJECTED',
  'EXPIRED'
]);

export function isTerminalState(state) {
  return TERMINAL_STATES.has(state);
}

/**
 * Formats a duration the way people read it, moving up a unit at each boundary:
 *   under 1 minute  -> "45.0s"
 *   under 1 hour    -> "10m 1s"
 *   under 1 day     -> "1h 3m"
 *   1 day or more   -> "2d 4h"
 * Seconds keep one decimal only under a minute, so the cards and inspector stay compact.
 */
export function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0.0s';
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const totalSeconds = Math.floor(n / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * Computes human-readable elapsed duration (e.g. "45.0s", "10m 1s", "1h 3m", "2d 4h") for a task card or inspector.
 * For terminal states, duration is frozen at the completion/rejection timestamp.
 * For active tasks, duration ticks up to Date.now().
 */
export function computeElapsed(task, now = Date.now()) {
  if (!task) return '0.0s';

  if (typeof task.durationMs === 'number' && task.durationMs >= 0) {
    return formatDuration(task.durationMs);
  }

  const isTerminal = isTerminalState(task.state);

  // End timestamp: for terminal tasks, look for completion/rejection/cancellation/history
  let end;
  if (isTerminal) {
    let lastHistoryTs = null;
    if (Array.isArray(task.stateHistory) && task.stateHistory.length > 0) {
      const last = task.stateHistory[task.stateHistory.length - 1];
      if (typeof last?.timestamp === 'number') lastHistoryTs = last.timestamp;
    }
    end = task.completedAt || task.rejectedAt || task.cancelledAt || lastHistoryTs || task.updatedAt || task.createdAt || now;
  } else {
    end = now;
  }

  const start = task.startedAt || task.createdAt || end;
  const ms = Math.max(0, end - start);
  return formatDuration(ms);
}

/**
 * Computes step durations for the state transition timeline.
 * Guaranteed never to flag a terminal task as "active" or tick against Date.now().
 */
export function getTaskTimelineDurations(task, now = Date.now()) {
  if (!task || !Array.isArray(task.stateHistory)) return [];

  const isTerminal = isTerminalState(task.state);
  let lastHistoryTs = null;
  if (isTerminal && task.stateHistory.length > 0) {
    const last = task.stateHistory[task.stateHistory.length - 1];
    if (typeof last?.timestamp === 'number') lastHistoryTs = last.timestamp;
  }
  const terminalEnd = task.completedAt || task.rejectedAt || task.cancelledAt || lastHistoryTs || task.updatedAt || task.createdAt || now;

  return task.stateHistory.map((h, idx) => {
    const entryTime = typeof h.timestamp === 'number' && !isNaN(h.timestamp) ? h.timestamp : task.createdAt || now;
    const nextEntry = task.stateHistory[idx + 1];
    let durationMs = 0;
    let isLive = false;

    if (nextEntry && typeof nextEntry.timestamp === 'number') {
      durationMs = Math.max(0, nextEntry.timestamp - entryTime);
    } else if (isTerminal) {
      durationMs = Math.max(0, terminalEnd - entryTime);
      isLive = false;
    } else {
      durationMs = Math.max(0, now - entryTime);
      isLive = true;
    }

    let durStr = durationMs >= 1000 ? formatDuration(durationMs) : `${durationMs}ms`;
    if (isLive) durStr = `${durStr} active`;

    return {
      durationMs,
      durStr,
      isLive,
      entryTime
    };
  });
}

/**
 * How long ago something happened, for tooltips (BUG-044): "just now" under a minute,
 * then "2 min ago", "3 h ago", "2 d ago".
 */
export function formatAgo(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 60_000) return 'just now';
  if (n < 3_600_000) return `${Math.floor(n / 60_000)} min ago`;
  if (n < 86_400_000) return `${Math.floor(n / 3_600_000)} h ago`;
  return `${Math.floor(n / 86_400_000)} d ago`;
}
