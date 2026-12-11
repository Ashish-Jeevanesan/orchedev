// server/agent_activity.js
// What each terminal is doing right now, for the tab glow and tooltips:
//   working  - the agent is busy (thinking, running tools, printing)
//   waiting  - it needs you: a permission prompt, a question, or a decision about a task
//   idle     - ready for input
//   stopped  - the process is not running
//
// Signals, best first:
//   1. Agent hooks (Claude Code: UserPromptSubmit / PreToolUse / PostToolUse / Notification /
//      Stop), sent by server/hooks/agent_hook.mjs to POST /api/agent-events.
//   2. Workbench state: a task waiting on your answer, a Gemini permission prompt OrcheDev escalated.
//   3. The terminal itself: recent output that wasn't just your typing echoed back, and
//      permission-style prompts visible at the bottom of the screen.

import { PROMPT_GUARD } from './work_dispatcher.js';

const OUTPUT_WORKING_MS = 2500; // output this recent means the agent is busy
const ECHO_WINDOW_MS = 1200;    // output this soon after a keystroke is just the echo
const SCREEN_TAIL_CHARS = 700;  // only the bottom of the screen counts for prompts
const HOOK_STALE_MS = 10 * 60 * 1000;
// Claude Code sends no Stop hook when a turn is interrupted (Esc) or a request dies, so a
// "working" hook can outlive the work. A working agent keeps redrawing its spinner and timer,
// so a terminal that has been silent this long is not working, whatever the last hook said.
const HOOK_WORKING_QUIET_MS = 45 * 1000;

export class AgentActivity {
  constructor({ terminalManager, intercom, broadcast = null, extraWaiting = null, directPrompts = null, onStateChange = null, now = () => Date.now() }) {
    this.terminals = terminalManager;
    this.intercom = intercom;
    this.broadcast = broadcast;
    this.extraWaiting = extraWaiting; // (id) => reason string | null
    this.directPrompts = directPrompts;
    this.onStateChange = onStateChange; // (id, prevState, nextState) => void
    this.now = now;
    this.hooks = new Map(); // id -> { state, reason, at }
    this.last = new Map();  // id -> computed snapshot (for change detection)
    this.timer = null;
  }

  start(intervalMs = 1000) {
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Map an agent hook event to a state. Returns true when it was recognised. */
  recordHook(id, { event, message = '', notificationType = '', endsWithQuestion = false } = {}) {
    const at = this.now();
    let next = null;
    switch (event) {
      case 'UserPromptSubmit':
      case 'PreToolUse':
      case 'PostToolUse':
      case 'SubagentStart':
        next = { state: 'working', reason: 'Working' };
        break;
      case 'Notification': {
        const type = String(notificationType || '').toLowerCase();
        const msg = String(message || '').trim();
        if (type === 'idle_prompt' || /waiting for your input/i.test(msg)) {
          // Claude finished and is idle; keep a pending question if there was one
          const prev = this.hooks.get(id);
          next = prev && prev.state === 'waiting' ? prev : { state: 'idle', reason: 'Ready for your next message' };
        } else if (type === 'elicitation_dialog') {
          next = { state: 'waiting', reason: msg || 'Asked you a question' };
        } else {
          next = { state: 'waiting', reason: msg || 'Needs your permission' };
        }
        break;
      }
      case 'Stop':
        next = endsWithQuestion
          ? { state: 'waiting', reason: 'Asked you a question' }
          : { state: 'idle', reason: 'Finished, ready for your next message' };
        break;
      case 'SessionStart':
        next = { state: 'idle', reason: 'Ready' };
        break;
      default:
        return false;
    }
    this.hooks.set(id, { ...next, at });
    this.tick();
    return true;
  }

  clear(id) {
    this.hooks.delete(id);
    this.last.delete(id);
  }

  compute(id) {
    const now = this.now();
    const act = this.terminals.getActivity(id);
    if (!act || act.status !== 'RUNNING') {
      this.hooks.delete(id);
      return { state: 'stopped', reason: act ? `Process ${String(act.status || '').toLowerCase()}` : 'Not started' };
    }

    const task = this.intercom ? this.intercom.getActiveTask(id) : null;
    const onTask = task ? ` · task ${task.correlationId}` : '';

    // A task this terminal is working on is waiting for *your* answer (asked via ask_parent)
    if (task && task.adviceStatus === 'PENDING' && task.fromAgent === 'user') {
      return { state: 'waiting', reason: `Asked you a question about ${task.correlationId} (answer it in the inspector)`, task: task.correlationId };
    }
    const extra = this.extraWaiting ? this.extraWaiting(id) : null;
    if (extra) return { state: 'waiting', reason: extra, task: task?.correlationId || null };

    const recentOutput = act.lastOutputAt && now - act.lastOutputAt < OUTPUT_WORKING_MS
      && (act.lastOutputAt - (act.lastUserInputAt || 0)) > ECHO_WINDOW_MS;

    let res;
    const hook = this._liveHook(id);
    if (hook) {
      // Hooks are authoritative, except that typing after a question means you answered it
      if (hook.state === 'waiting' && act.lastUserInputAt > hook.at && recentOutput) {
        res = { state: 'working', reason: `Working${onTask}`, task: task?.correlationId || null, source: 'hook' };
      } else {
        res = { state: hook.state, reason: hook.state === 'working' ? `${hook.reason}${onTask}` : hook.reason, task: task?.correlationId || null, source: 'hook' };
      }
    } else if (recentOutput) {
      res = { state: 'working', reason: `Working${onTask}`, task: task?.correlationId || null, source: 'screen' };
    } else {
      const tail = this.terminals.getScreenTail(id, SCREEN_TAIL_CHARS);
      if (PROMPT_GUARD.test(tail)) {
        res = { state: 'waiting', reason: 'Waiting for your answer to a prompt in the terminal', task: task?.correlationId || null, source: 'screen' };
      } else if (task) {
        res = { state: 'working', reason: `On task ${task.correlationId} (quiet)`, task: task.correlationId, source: 'task' };
      } else {
        res = { state: 'idle', reason: 'Idle', source: 'screen' };
      }
    }

    if (this.directPrompts) {
      const ld = this.directPrompts.lastDirect(id);
      const lastInj = this.directPrompts.lastInjectedAt ? this.directPrompts.lastInjectedAt(id) : 0;
      if (ld && ld.at > lastInj && (now - ld.at) < 30 * 60 * 1000) {
        res.direct = { at: ld.at, kind: ld.kind };
      }
    }
    return res;
  }

  snapshot() {
    const out = {};
    for (const inst of this.terminals.listInstances()) {
      out[inst.id] = this.compute(inst.id);
    }
    return out;
  }

  tick() {
    const snap = this.snapshot();
    let changed = false;
    for (const [id, s] of Object.entries(snap)) {
      const prev = this.last.get(id);
      if (!prev || prev.state !== s.state || prev.reason !== s.reason || (prev.direct?.at || 0) !== (s.direct?.at || 0)) {
        changed = true;
        const prevState = prev ? prev.state : null;
        this.last.set(id, { ...s, since: prev && prev.state === s.state ? prev.since : this.now() });
        if (prevState !== s.state && this.onStateChange) {
          try { this.onStateChange(id, prevState, s.state); } catch (e) {}
        }
      }
      snap[id] = this.last.get(id);
    }
    for (const id of [...this.last.keys()]) {
      if (!(id in snap)) {
        this.last.delete(id);
        changed = true;
      }
    }
    if (changed && this.broadcast) this.broadcast('agent_activity', snap);
    return snap;
  }

  /** The last hook for a terminal, or null when it is too old or a "working" hook the screen disproves. */
  _liveHook(id) {
    const hook = this.hooks.get(id);
    if (!hook) return null;
    const now = this.now();
    if (now - hook.at >= HOOK_STALE_MS) return null;
    if (hook.state === 'working' && now - hook.at >= HOOK_WORKING_QUIET_MS) {
      const act = this.terminals.getActivity(id);
      const lastOutput = act?.lastOutputAt || 0;
      if (now - lastOutput >= HOOK_WORKING_QUIET_MS) {
        this.hooks.delete(id); // interrupted turn: fall back to the screen until the next hook
        return null;
      }
    }
    return hook;
  }

  /** Busy/waiting according to hooks; used by the dispatcher to avoid typing into a busy agent. */
  hookBlocker(id) {
    const hook = this._liveHook(id);
    if (!hook) return null;
    if (hook.state === 'working') return 'agent is working';
    if (hook.state === 'waiting') return `agent is waiting for you (${hook.reason})`;
    return null;
  }
}
