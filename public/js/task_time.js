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
 * Computes human-readable elapsed duration (e.g. "1.2s", "45.0s") for a task card or inspector.
 * For terminal states, duration is frozen at the completion/rejection timestamp.
 * For active tasks, duration ticks up to Date.now().
 */
export function computeElapsed(task, now = Date.now()) {
  if (!task) return '0.0s';

  if (typeof task.durationMs === 'number' && task.durationMs >= 0) {
    return `${(task.durationMs / 1000).toFixed(1)}s`;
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
  return `${(ms / 1000).toFixed(1)}s`;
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

    let durStr = durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
    if (isLive) durStr = `${durStr} active`;

    return {
      durationMs,
      durStr,
      isLive,
      entryTime
    };
  });
}
