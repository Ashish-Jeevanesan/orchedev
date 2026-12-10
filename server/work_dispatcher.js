// D:\Ashish_P\AI-Tools\custom-OCT\server\work_dispatcher.js
// Work dispatcher: keeps idle worker terminals busy with their FIFO queue and delivers
// reports / advice requests back to parent terminals.
//
// Terminals are interactive CLIs that only act on typed input, so the dispatcher types a short,
// clearly-labelled "[OrcheDev]" message into a terminal — but only when that terminal is idle:
//   - its process is running and its MCP bridge is ONLINE
//   - it produced no output recently (not mid-answer) and the user hasn't typed recently
//   - no permission / confirmation prompt is visible on screen
//   - (wake-ups only) the worker isn't already executing a task — it gets the next one after it finishes
// Every message is first written to the durable outbox (deliveries table) so nothing is lost on restart.

import { logger } from './logger.js';
import { DelegationState, TERMINAL_STATES } from './intercom_service.js';

export const PROMPT_GUARD = /(do you want to|allow (once|always|for this)|yes, and don't ask|\(y\/n\)|\[y\/n\]|apply this change|waiting for (your )?(approval|confirmation)|allow execution|trust this folder|press enter to continue|select an option|approve\?|confirm\?)/i;

export const DEFAULT_DISPATCH = Object.freeze({
  tickMs: 1500,
  outputQuietMs: 3500,
  userQuietMs: 8000,
  injectGapMs: 6000,
  wakeRetryMs: 120000,
  maxWakeAttempts: 3,
  maxDeliveryAttempts: 50
});

function truncate(text, max) {
  const s = String(text || '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function buildTurnNudgeMessage(task, errorText) {
  const err = errorText ? errorText : 'ended without reporting';
  return `[OrcheDev] Your last turn ended (${err}) before you reported task ${task.correlationId}. Continue it where you stopped, then call report_task_completion.`;
}

export function buildWorkerReconnectedMessage(task, reason, handoffContent = null) {
  if (reason === 'context handoff') {
    const content = handoffContent || '';
    return `[OrcheDev] Continue task ${task.correlationId} in this fresh session. Handoff:\n${content}\n\nOriginal instructions:\n${task.instructions || ''}`;
  }
  const r = reason || 'reconnected';
  let msg = `[OrcheDev] You were restarted (${r}) while working on task ${task.correlationId}. Continue it where you stopped and report with report_task_completion when done.`;
  if (reason === 'approval mode switch') {
    msg += ' A command that was waiting for approval was not run; run it again if you still need it.';
  }
  return msg;
}

export class WorkDispatcher {
  constructor({ intercom, terminalManager = null, terminals = null, store, resourceGuard = null, sessions = null, broadcast = null, options = {}, opts = {} } = {}) {
    this.intercom = intercom;
    this.terminals = terminalManager || terminals;
    this.store = store;
    this.resourceGuard = resourceGuard;
    this.sessions = sessions;
    this.broadcast = broadcast;
    this.opts = { ...DEFAULT_DISPATCH, ...options, ...opts };
    this.timer = null;
    this.busy = new Set(); // terminal ids with an injection in flight
    this.enabled = true;
    this.activity = null; // AgentActivity, set by the server: agent hooks say when it is busy
    this._lastPickupRequests = new Map(); // terminalId -> timestamp of last manual pick-up

    this._onTransition = (evt) => this._handleTransition(evt);
    this._onAdviceRequested = (evt) => this._handleAdviceRequested(evt);
    this._onAdviceAnswered = (evt) => this._handleAdviceAnswered(evt);
    this._onLateCompleted = (evt) => this._handleLateCompleted(evt);
    this._onWorkerReconnected = (evt) => this._handleWorkerReconnected(evt);
  }

  start() {
    this.intercom.events.on('task:transition', this._onTransition);
    this.intercom.events.on('advice:requested', this._onAdviceRequested);
    this.intercom.events.on('advice:answered', this._onAdviceAnswered);
    this.intercom.events.on('task:late_completed', this._onLateCompleted);
    this.intercom.events.on('task:worker_reconnected', this._onWorkerReconnected);
    this.timer = setInterval(() => this.tick().catch(err => {
      logger.error('DISPATCH:TICK_ERROR', `Dispatcher tick failed: ${err.message}`);
    }), this.opts.tickMs);
    this.timer.unref?.();
    const pending = this.store.pendingDeliveries().length;
    logger.info('DISPATCH:STARTED', `Work dispatcher started (${pending} undelivered notification(s) resumed from the work store)`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.intercom.events.off('task:transition', this._onTransition);
    this.intercom.events.off('advice:requested', this._onAdviceRequested);
    this.intercom.events.off('advice:answered', this._onAdviceAnswered);
    this.intercom.events.off('task:late_completed', this._onLateCompleted);
    this.intercom.events.off('task:worker_reconnected', this._onWorkerReconnected);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Event hooks → durable outbox
  // ──────────────────────────────────────────────────────────────────────────

  _isAgentTerminal(id) {
    const inst = this.terminals.getInstance(id);
    return !!(inst && inst.integration && inst.integration !== 'none');
  }

  _label(id) {
    const inst = this.terminals.getInstance(id);
    return inst ? inst.label : id;
  }

  _enqueue({ terminalId, correlationId, kind, message }) {
    const id = this.store.enqueueDelivery({ terminalId, correlationId, kind, message });
    this.store.addEvent({ correlationId, type: 'NOTIFICATION_QUEUED', actor: 'dispatcher', summary: `${kind} queued for ${terminalId}` });
    if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(terminalId)) {
      this.terminals.wakeTerminal(terminalId, `${kind} delivery queued`);
    }
    if (this.broadcast) this.broadcast('dispatch_status', this.getStatus());
    return id;
  }

  _handleTransition({ task, to, hasWaiters }) {
    if (this.broadcast) this.broadcast('dispatch_status', this.getStatus());
    if (to === DelegationState.QUEUED_FOR_CLAIM && task.toAgent) {
      if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(task.toAgent)) {
        this.terminals.wakeTerminal(task.toAgent, 'task queued in work queue');
      }
    }
    if (to === DelegationState.TIMED_OUT && task.toAgent && this._isAgentTerminal(task.toAgent)) {
      this._enqueue({
        terminalId: task.toAgent,
        correlationId: task.correlationId,
        kind: 'task_timeout_stop',
        message: this.buildTaskTimeoutStopMessage(task)
      });
    }
    if (!TERMINAL_STATES.has(to)) return;
    if (to === DelegationState.REJECTED) return; // the parent already got the rejection inline (it was waiting)
    // A parent blocked inside a waiting tool call receives the result inline; don't double-notify.
    if (hasWaiters) return;
    if (!task.fromAgent || task.fromAgent === 'user' || !this._isAgentTerminal(task.fromAgent)) return;
    if (task.parentNotifiedAt) return;

    this._enqueue({
      terminalId: task.fromAgent,
      correlationId: task.correlationId,
      kind: 'report',
      message: this.buildReportMessage(task)
    });
  }

  /** The worker finished after the task had timed out: the parent still needs the result. */
  _handleLateCompleted({ task }) {
    if (!task || !task.lateCompletion) return;
    if (!task.fromAgent || task.fromAgent === 'user' || !this._isAgentTerminal(task.fromAgent)) return;
    if (task.lateReportQueuedAt) return;
    task.lateReportQueuedAt = Date.now();
    this.intercom._persist();
    this._enqueue({
      terminalId: task.fromAgent,
      correlationId: task.correlationId,
      kind: 'late_report',
      message: this.buildLateReportMessage(task)
    });
  }

  _handleWorkerReconnected({ task, reason }) {
    if (!task || !task.toAgent || !this._isAgentTerminal(task.toAgent)) return;
    this._enqueue({
      terminalId: task.toAgent,
      correlationId: task.correlationId,
      kind: 'worker_reconnected',
      message: this.buildWorkerReconnectedMessage(task, reason)
    });
    if (reason === 'context handoff') {
      task.phase = 'resumed';
      const handoffs = this.store?.listHandoffs?.(task.correlationId) || [];
      const latest = handoffs[handoffs.length - 1];
      const newSessionId = this.sessions?.getActiveSessionId?.(task.toAgent)
        || this.terminals?.getStatus?.(task.toAgent)?.cliSessionId
        || task.toSessionId;
      if (latest && newSessionId) {
        try {
          this.store?.setHandoffToSession?.(latest.id, newSessionId);
        } catch (e) {
          logger.warn('SESSION:HANDOFF_LINK_FAILED', `Could not record the resumed session for ${task.correlationId}: ${e.message}`);
        }
      }
      task.sessionCount = (task.sessionCount || 0) + 1;
      this.store?.addEvent(task.correlationId, 'WORKER_RESUMED', 'dispatcher', `Worker resumed in fresh session for task ${task.correlationId}`);
      this.intercom?._persist?.();
    }
  }

  buildLateReportMessage(task) {
    const late = task.lateCompletion;
    const worker = this._label(task.toAgent);
    const lines = [`[OrcheDev] Late report from ${worker} (${task.toAgent}) for task ${task.correlationId}: it was marked ${task.state} earlier, but ${worker} has now finished the work.`];
    lines.push(`Task: ${truncate(task.instructions, 300)}`);
    lines.push(`Summary: ${truncate(late.summary, 3000)}`);
    lines.push(`Files changed: ${(late.modifiedFiles || []).join(', ') || 'none reported'}`);
    if (late.testResults) {
      const tests = typeof late.testResults === 'object' ? JSON.stringify(late.testResults) : String(late.testResults);
      lines.push(`Tests: ${truncate(tests, 1200)}`);
    }
    lines.push('Please review this result and continue (ignore the earlier timeout report for this task).');
    return lines.join('\n');
  }

  _handleAdviceRequested({ task, request }) {
    if (!task.fromAgent || task.fromAgent === 'user' || !this._isAgentTerminal(task.fromAgent)) {
      return; // the human answers from the inspector
    }
    if (this.intercom.isAwaitedInline(task)) {
      return; // the parent is blocked inside a waiting tool call on this task; the human answers from the inspector
    }
    this._enqueue({
      terminalId: task.fromAgent,
      correlationId: task.correlationId,
      kind: 'advice_request',
      message: this.buildAdviceRequestMessage(task, request)
    });
  }

  _handleAdviceAnswered({ task, request, workerWaiting }) {
    // If the worker is blocked in ask_parent / wait_for_advice it gets the answer inline.
    if (workerWaiting) return;
    if (!this._isAgentTerminal(task.toAgent)) return;
    this._enqueue({
      terminalId: task.toAgent,
      correlationId: task.correlationId,
      kind: 'advice_answer',
      message: this.buildAdviceAnswerMessage(task, request)
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Messages
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * BUG-036 (C8): Prompt typed into worker terminal on timeout.
   * Explicitly tells worker NOT to revert anything, but to report what changed via report_task_completion.
   */
  buildTaskTimeoutStopMessage(task) {
    return `[OrcheDev] Time limit expired: task ${task.correlationId} timed out. Stop working on it. Don't revert anything. Report what you changed with report_task_completion (it is recorded as late).`;
  }

  buildTurnNudgeMessage(task, errorText) {
    return buildTurnNudgeMessage(task, errorText);
  }

  buildWorkerReconnectedMessage(task, reason) {
    let handoffContent = null;
    if (reason === 'context handoff') {
      const handoffs = this.store?.listHandoffs?.(task.correlationId) || [];
      const latest = handoffs[handoffs.length - 1];
      handoffContent = latest?.content || '';
    }
    return buildWorkerReconnectedMessage(task, reason, handoffContent);
  }

  buildWakeMessage(task, remaining) {
    const more = remaining > 0 ? ` (${remaining} more waiting after this one)` : '';
    let msg = [
      `[OrcheDev] New task ${task.correlationId} from ${this._label(task.fromAgent)} is next in your work queue${more}.`,
      `Call the workbench tool claim_task with correlationId "${task.correlationId}", then do the work it describes in ${task.cwd}.`,
      `If you need a decision, call ask_parent. When finished, call report_task_completion with a short report of what you did, the files you changed and any test results (or report_task_failure if you cannot finish).`
    ].join(' ');

    const handoffs = this.store?.listHandoffs?.(task.correlationId) || [];
    if (handoffs.length > 0) {
      const latest = handoffs[handoffs.length - 1];
      if (latest?.content) {
        msg += `\n\nYour previous session left this handoff:\n${latest.content}`;
      }
    }
    return msg;
  }

  buildReportMessage(task) {
    const worker = this._label(task.toAgent);
    const dur = fmtDuration((task.completedAt || Date.now()) - (task.startedAt || task.createdAt));
    const lines = [`[OrcheDev] Report from ${worker} (${task.toAgent}) for task ${task.correlationId}: ${task.state} after ${dur}.`];
    lines.push(`Task: ${truncate(task.instructions, 300)}`);
    if (task.state === DelegationState.COMPLETED) {
      lines.push(`Summary: ${truncate(task.result, 3000)}`);
      lines.push(`Files changed: ${(task.modifiedFiles || []).join(', ') || 'none reported'}`);
      if (task.testResults) {
        const tests = typeof task.testResults === 'object' ? JSON.stringify(task.testResults) : String(task.testResults);
        lines.push(`Tests: ${truncate(tests, 1200)}`);
      }
      lines.push('Please review this result and continue.');
    } else {
      lines.push(`Reason: ${truncate(task.error || task.cancellationReason || 'not reported', 1500)}`);
      if (task.lateCompletion) {
        lines.push(`The worker still finished: ${truncate(task.lateCompletion.summary, 2000)}`);
        lines.push(`Files changed: ${(task.lateCompletion.modifiedFiles || []).join(', ') || 'none reported'}`);
      }
      lines.push('Decide whether to retry, change the plan, or tell the user.');
    }
    return lines.join('\n');
  }

  buildAdviceRequestMessage(task, request) {
    return [
      `[OrcheDev] ${this._label(task.toAgent)} (${task.toAgent}) needs your advice on task ${task.correlationId} ("${truncate(task.instructions, 160)}"):`,
      truncate(request.question, 3000),
      `Reply by calling the workbench tool answer_worker with correlationId "${task.correlationId}" and your answer.`
    ].join('\n');
  }

  buildAdviceAnswerMessage(task, request) {
    return [
      `[OrcheDev] Answer from ${this._label(task.fromAgent)} to your question on task ${task.correlationId}:`,
      truncate(request.answer, 3000),
      'Continue the task with this guidance.'
    ].join('\n');
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Idle detection & hard blockers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Evaluates mandatory blockers (stopped terminal, offline MCP, busy state, prompt guard).
   * Used by both automatic wake and user-requested pickUpNow.
   * Returns { reason, code } if blocked, or null if clear.
   */
  hardBlocker(terminalId, { allowWhileWorking = false } = {}) {
    const inst = this.terminals.getInstance(terminalId);
    if (!inst) return { reason: 'no such terminal', code: 'ERR_NO_TERMINAL' };
    const isAgent = inst.integration && inst.integration !== 'none';
    if (!isAgent || inst.role === 'delegator') {
      return { reason: 'terminal cannot claim work (role: delegator)', code: 'ERR_NOT_WORKER' };
    }
    const act = this.terminals.getActivity(terminalId);
    if (!act || act.status !== 'RUNNING') {
      if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(terminalId)) {
        this.terminals.wakeTerminal(terminalId, 'work queued');
        return { reason: 'waking from hibernation', code: 'ERR_WAKING' };
      }
      return { reason: 'terminal not running', code: 'ERR_TERMINAL_STOPPED' };
    }
    const peer = this.intercom.activePeers.get(terminalId);
    if (!peer || peer.status === 'OFFLINE' || peer.status === 'UNREACHABLE') {
      return { reason: 'MCP bridge not online', code: 'ERR_MCP_OFFLINE' };
    }
    if (!allowWhileWorking && this.intercom.getActiveTask(terminalId)) {
      return { reason: 'working on a task', code: 'ERR_TERMINAL_BUSY' };
    }
    for (const t of this.intercom.delegations.values()) {
      if (t.fromAgent === terminalId && !TERMINAL_STATES.has(t.state) && this.intercom.isAwaitedInline(t)) {
        return { reason: 'waiting inside a delegate call', code: 'ERR_AWAITED_INLINE' };
      }
    }
    if (this.busy.has(terminalId)) {
      return { reason: 'injection in progress', code: 'ERR_INJECTION_IN_PROGRESS' };
    }
    const screen = this.terminals.getScreenTail(terminalId, 1500);
    if (PROMPT_GUARD.test(screen)) {
      return { reason: 'a prompt is waiting for the user', code: 'ERR_PROMPT_WAITING' };
    }
    return null;
  }

  /** Returns null when the terminal is idle, otherwise a short reason. */
  idleBlocker(terminalId, { allowWhileWorking = false } = {}) {
    const hard = this.hardBlocker(terminalId, { allowWhileWorking });
    if (hard) return hard.reason;

    const hookBusy = this.activity ? this.activity.hookBlocker(terminalId) : null;
    if (hookBusy) return hookBusy;

    const act = this.terminals.getActivity(terminalId);
    const now = Date.now();
    if (act) {
      if (now - act.lastOutputAt < this.opts.outputQuietMs) return 'terminal is busy (recent output)';
      if (now - act.lastUserInputAt < this.opts.userQuietMs) return 'user is typing';
      if (now - act.lastInjectAt < this.opts.injectGapMs) return 'recently notified';
    }
    return null;
  }

  /**
   * User-triggered pick-up: types the next claimable task into the terminal immediately,
   * bypassing autoPickup=false, quiet guards, wakeRetryMs and maxWakeAttempts.
   * Enforces hard blockers, debouncing (5 s), and prompt guard.
   */
  async pickUpNow(terminalId, { correlationId = null, requestedBy = 'user' } = {}) {
    const inst = this.terminals.getInstance(terminalId);
    if (!inst) {
      return { ok: false, reason: 'Terminal not found', code: 'ERR_NO_TERMINAL' };
    }

    if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(terminalId)) {
      await this.terminals.wakeTerminal(terminalId, 'pick-up requested');
    }

    const hard = this.hardBlocker(terminalId, { allowWhileWorking: false });
    if (hard) {
      return { ok: false, reason: hard.reason, code: hard.code };
    }

    const now = Date.now();
    const lastPickup = this._lastPickupRequests.get(terminalId) || 0;
    if (now - lastPickup < 5000) {
      return { ok: false, reason: 'Pick-up was already requested within the last 5 seconds', code: 'ERR_DEBOUNCED' };
    }

    const peer = this.intercom.activePeers.get(terminalId);
    const claimable = this.intercom.getInbox(terminalId, peer?.cwd || null);
    if (claimable.length === 0) {
      return { ok: false, reason: 'No claimable tasks waiting in queue for this terminal', code: 'ERR_NOTHING_CLAIMABLE' };
    }

    let targetTask = null;
    if (correlationId) {
      const idx = claimable.findIndex(t => t.correlationId === correlationId);
      if (idx === -1) {
        const anyTask = this.intercom.getDelegation(correlationId);
        if (!anyTask) {
          return { ok: false, reason: `Task ${correlationId} not found`, code: 'ERR_TASK_NOT_FOUND' };
        }
        if (anyTask.toAgent !== terminalId) {
          return { ok: false, reason: `Task ${correlationId} is assigned to ${anyTask.toAgent}, not ${terminalId}`, code: 'ERR_TARGET_MISMATCH' };
        }
        if (anyTask.state !== DelegationState.QUEUED_FOR_CLAIM) {
          return { ok: false, reason: `Task ${correlationId} is in state ${anyTask.state}, not QUEUED_FOR_CLAIM`, code: 'ERR_TASK_NOT_CLAIMABLE' };
        }
        return { ok: false, reason: `Task ${correlationId} workspace does not match terminal workspace`, code: 'ERR_CWD_MISMATCH' };
      }
      targetTask = claimable[idx];
    } else {
      targetTask = claimable[0];
    }

    if (targetTask.lastWakeAt && now - targetTask.lastWakeAt < 5000) {
      return { ok: false, reason: 'Pick-up was already requested within the last 5 seconds', code: 'ERR_DEBOUNCED' };
    }

    this._lastPickupRequests.set(terminalId, now);
    // lastWakeAt stops auto-wake from re-typing right away. wakeCount is left alone:
    // manual pick-ups must not use up the automatic wake attempts.
    targetTask.lastWakeAt = now;

    const termName = inst.name || inst.label || terminalId;
    const summary = requestedBy === 'user'
      ? `Pick-up requested by you: ${termName} -> ${targetTask.correlationId}`
      : `Pick-up requested by ${requestedBy}: ${termName} -> ${targetTask.correlationId}`;

    targetTask.stateHistory = targetTask.stateHistory || [];
    targetTask.stateHistory.push({
      from: targetTask.state,
      to: targetTask.state,
      timestamp: now,
      reason: summary,
      actor: requestedBy
    });

    this.intercom._persist();

    const remaining = claimable.length - 1;
    const msg = this.buildWakeMessage(targetTask, remaining);
    await this._inject(terminalId, msg);

    this.intercom._emitEvent({
      eventType: 'PICKUP_REQUESTED',
      correlationId: targetTask.correlationId,
      agentId: requestedBy,
      summary,
      details: {
        task: targetTask,
        terminalId,
        requestedBy
      }
    });

    if (this.broadcast) {
      this.broadcast('task_state_changed', { task: targetTask });
    }

    return { ok: true, correlationId: targetTask.correlationId };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Main loop
  // ──────────────────────────────────────────────────────────────────────────

  async tick() {
    if (!this.enabled) return;
    await this._deliverOutbox();
    await this._wakeIdleWorkers();
    this._broadcastBlockersIfChanged();
  }

  async _deliverOutbox() {
    const pending = this.store.pendingDeliveries();
    const handled = new Set();
    for (const d of pending) {
      if (handled.has(d.terminalId)) continue; // one message per terminal per tick, in order
      handled.add(d.terminalId);

      if (!this.terminals.hasInstance(d.terminalId)) {
        // Parent terminal was closed; keep the record but stop trying
        this.store.markDropped(d.id, 'dropped_no_terminal');
        this.store.addEvent({ correlationId: d.correlationId, type: 'NOTIFICATION_DROPPED', actor: 'dispatcher', summary: `${d.kind} for ${d.terminalId} dropped: terminal closed` });
        continue;
      }
      const inst = this.terminals.getInstance(d.terminalId);
      if (inst.autoPickup === false) continue;
      if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(d.terminalId)) {
        await this.terminals.wakeTerminal(d.terminalId, `${d.kind} delivery queued`);
        continue;
      }
      // Every outbox message is for a terminal that is mid-task by design: advice goes to a
      // worker on its task, and a report goes to a parent whose own task is waiting for it
      // (blocking on that task would deadlock). The other checks still wait for its turn to end.
      const blocker = this.idleBlocker(d.terminalId, { allowWhileWorking: true });
      if (blocker) continue;

      await this._inject(d.terminalId, d.message);
      this.store.markDelivered(d.id);
      const task = d.correlationId ? this.intercom.getDelegation(d.correlationId) : null;
      if (task && (d.kind === 'report' || d.kind === 'late_report')) {
        task.parentNotifiedAt = Date.now();
        this.intercom._persist();
      }
      const type = (d.kind === 'report' || d.kind === 'late_report')
        ? 'PARENT_NOTIFIED'
        : d.kind === 'task_timeout_stop'
          ? 'TASK_TIMEOUT_NOTIFIED'
          : d.kind === 'turn_nudge'
            ? 'TURN_NUDGE_DELIVERED'
            : d.kind === 'worker_reconnected'
              ? 'WORKER_RECONNECTED_NOTIFIED'
              : d.kind === 'advice_request'
                ? 'ADVICE_DELIVERED'
                : 'ADVICE_ANSWER_DELIVERED';
      this.intercom._emitEvent({
        eventType: type,
        correlationId: d.correlationId,
        agentId: 'dispatcher',
        summary: `${d.kind.replace('_', ' ')} for ${d.correlationId || '-'} typed into ${d.terminalId}`,
        details: { task }
      });
      if (task && this.broadcast) this.broadcast('task_state_changed', { task });
    }
  }

  async _wakeIdleWorkers() {
    if (this.resourceGuard && this.resourceGuard.isCapped) return;
    const now = Date.now();
    for (const inst of this.terminals.listAgentInstances()) {
      if (inst.autoPickup === false) continue;
      if (inst.role === 'delegator') continue; // has no claim_task tool; never wake it for work
      const queue = this.intercom.getInbox(inst.id);
      if (queue.length === 0) continue;
      if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(inst.id)) {
        await this.terminals.wakeTerminal(inst.id, 'task waiting in work queue');
        continue;
      }
      if (this.idleBlocker(inst.id)) continue;

      const peer = this.intercom.activePeers.get(inst.id);
      // Only tasks whose folder matches the worker's session folder can be claimed by it
      const claimable = this.intercom.getInbox(inst.id, peer?.cwd || null);
      const head = claimable[0];
      if (!head) continue;

      // A fresh session for this task (BUG-041). The idleBlocker check above already ran in this
      // same tick (nothing is awaited in between), so the restart never lands mid-turn.
      if (this.sessions && this.sessions.needsFreshSession(inst.id)) {
        const previous = this.sessions.getActiveSessionId(inst.id);
        this.sessions.retireSession(inst.id, 'new_task');
        logger.info('SESSION:FRESH_FOR_TASK', `Restarting ${inst.id} with fresh session before task ${head.correlationId}`, {
          terminalId: inst.id,
          taskId: head.correlationId,
          previous
        });
        if (peer) {
          this.intercom.disconnectAgent({ agentId: inst.id, sessionId: peer.sessionId, tasks: 'fail' });
        }
        try {
          await this.terminals.restartTerminal(inst.id, {});
        } catch (err) {
          // The task is still queued; the next pass wakes whatever is running then.
          logger.error('SESSION:FRESH_RESTART_FAILED', `Could not restart ${inst.id} for a fresh session: ${err.message}`, {
            terminalId: inst.id, taskId: head.correlationId, error: err.message
          });
        }
        continue;
      }

      if (head.lastWakeAt && now - head.lastWakeAt < this.opts.wakeRetryMs) continue;
      if ((head.wakeCount || 0) >= this.opts.maxWakeAttempts) continue;
      if (head.lastWakeAt) {
        // Re-announce only if the agent never reacted (no output since the last wake-up).
        // If it did react, it saw the message; typing it again would land in the middle
        // of whatever it is now doing or asking the user.
        const act = this.terminals.getActivity(inst.id);
        if (act && act.lastOutputAt > head.lastWakeAt + 2000) continue;
      }

      head.lastWakeAt = now;
      head.wakeCount = (head.wakeCount || 0) + 1;
      this.intercom._persist();
      await this._inject(inst.id, this.buildWakeMessage(head, claimable.length - 1));
      this.intercom._emitEvent({
        eventType: 'WORKER_WOKEN',
        correlationId: head.correlationId,
        agentId: 'dispatcher',
        summary: `Asked ${inst.id} to pick up ${head.correlationId} (attempt ${head.wakeCount})`,
        details: { task: head }
      });
      if (this.broadcast) this.broadcast('task_state_changed', { task: head });
    }
  }

  async _inject(terminalId, message) {
    this.busy.add(terminalId);
    try {
      await this.terminals.injectInput(terminalId, message);
      logger.info('DISPATCH:TYPED', `Typed ${message.length} chars into ${terminalId}`, { terminalId });
    } finally {
      this.busy.delete(terminalId);
    }
  }

  /** Let the UI show why queued work has not been handed over yet (refreshed as it changes). */
  _broadcastBlockersIfChanged() {
    if (!this.broadcast) return;
    const snapshot = {};
    for (const inst of this.terminals.listAgentInstances()) {
      if (this.intercom.getInbox(inst.id).length === 0) continue;
      snapshot[inst.id] = this.idleBlocker(inst.id);
    }
    const key = JSON.stringify(snapshot);
    if (key === this._lastBlockerKey) return;
    this._lastBlockerKey = key;
    this.broadcast('dispatch_status', this.getStatus());
  }

  getStatus() {
    const workers = {};
    for (const inst of this.terminals.listAgentInstances()) {
      const q = this.intercom.getQueue(inst.id);
      workers[inst.id] = {
        autoPickup: inst.autoPickup !== false,
        active: q.active ? q.active.correlationId : null,
        waiting: q.waiting.map(t => t.correlationId),
        idle: this.idleBlocker(inst.id) === null,
        blocker: inst.autoPickup === false ? 'auto-run is off for this terminal' : this.idleBlocker(inst.id),
        canWork: inst.role !== 'delegator'
      };
    }
    let pending = [];
    try {
      pending = this.store.pendingDeliveries().map(d => ({ id: d.id, terminalId: d.terminalId, kind: d.kind, correlationId: d.correlationId }));
    } catch (e) {}
    return { workers, pendingDeliveries: pending };
  }
}
