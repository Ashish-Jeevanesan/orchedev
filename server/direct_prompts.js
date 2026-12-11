// server/direct_prompts.js
// BUG-044: Direct prompt recording, echo filtering, steering and retention.
// Records prompts and commands typed directly into agent terminals (Claude hook,
// Gemini chat file tail, or user keystrokes) and attaches them to active tasks.

import fs from 'fs';
import crypto from 'crypto';
import { logger } from './logger.js';

const ECHO_WINDOW_MS = 10_000;
const COMMAND_DEDUPE_MS = 5_000;
const STEERING_CAP_MS = 30 * 60 * 1000;
const STEERING_IDLE_TIMEOUT_MS = 60_000;

/**
 * Claude Code's UserPromptSubmit hook hands a long paste over wrapped as
 * `<pasted_content id="9b26">\n...\n</pasted_content id="9b26">` (seen live, Claude Code 2.1).
 * OrcheDev types everything as a bracketed paste, so without unwrapping, its own long messages
 * (reports, task text) would miss the echo filter and show up as the user's prompts.
 */
export function unwrapPastedContent(s) {
  return String(s || '').replace(/<\/?pasted_content(?:\s+id="[^"]*")?>/g, '');
}

export function normalizePrompt(s) {
  return String(s || '')
    .replace(/\x1b\[20[01]~/g, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

export class DirectPromptService {
  /**
   * @param {object} opts
   * @param {import('./work_store.js').WorkStore} opts.store
   * @param {import('./intercom_service.js').IntercomService} opts.intercom
   * @param {import('./terminal_manager.js').TerminalManager} opts.terminals
   * @param {import('./transcript_mirror.js').TranscriptMirror} [opts.transcriptMirror]
   * @param {Function} [opts.broadcast]
   * @param {Function} [opts.getProjectCwd]
   * @param {Function} [opts.now]
   */
  constructor({
    store,
    intercom,
    terminals,
    transcriptMirror = null,
    broadcast = null,
    getProjectCwd = () => process.cwd(),
    getAgentState = null,
    now = () => Date.now()
  } = {}) {
    this.store = store;
    this.intercom = intercom;
    this.terminals = terminals;
    this.transcriptMirror = transcriptMirror;
    this.broadcast = broadcast;
    this.getProjectCwd = getProjectCwd;
    this.getAgentState = getAgentState; // (terminalId) => 'working' | 'idle' | 'waiting' | 'stopped' | null
    this.now = now;

    // terminalId -> Array<{ norm: string, at: number }>
    this._fingerprints = new Map();
    // terminalId -> number (time of last injection)
    this._lastInjectedAt = new Map();
    // terminalId -> { line: string, uncertain: boolean }
    this._keyBuffers = new Map();
    // terminalId -> { text: string, at: number }
    this._lastCommands = new Map();
    // terminalId -> { at: number, kind: string }
    this._lastDirect = new Map();
    // correlationId -> { sawWorking: boolean, startedAt: number }
    this._steeringState = new Map();
    // terminalId -> { sid, path, offset, partial, seenIds: Set, since, dropFirstLine }
    this._geminiCaches = new Map();

    this._serviceStartedAt = this.now();
    this._pruneTimer = null;
    this._geminiTimer = null;
  }

  start() {
    this._serviceStartedAt = this.now();
    this.prune();

    this._pruneTimer = setInterval(() => {
      this.prune();
    }, 24 * 60 * 60 * 1000);
    if (this._pruneTimer.unref) this._pruneTimer.unref();

    this._geminiTimer = setInterval(() => {
      this._pollGeminiChats();
      this._checkSteeringCaps();
    }, 2000);
    if (this._geminiTimer.unref) this._geminiTimer.unref();
  }

  stop() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    if (this._geminiTimer) {
      clearInterval(this._geminiTimer);
      this._geminiTimer = null;
    }
  }

  /**
   * Stashes fingerprint of text injected by OrcheDev on the user's behalf.
   * Called by TerminalManager.injectInput right after the \r is written.
   */
  noteInjected(terminalId, text, at = this.now()) {
    if (!terminalId || !text) return;
    this._lastInjectedAt.set(terminalId, at);

    let fps = this._fingerprints.get(terminalId);
    if (!fps) {
      fps = [];
      this._fingerprints.set(terminalId, fps);
    }
    const norm = normalizePrompt(text);
    fps.push({ norm, at });

    // Drop entries older than ECHO_WINDOW_MS and keep at most 20
    const cutoff = at - ECHO_WINDOW_MS;
    fps = fps.filter(fp => fp.at >= cutoff);
    if (fps.length > 20) {
      fps = fps.slice(-20);
    }
    this._fingerprints.set(terminalId, fps);
  }

  _isEcho(terminalId, promptNorm, promptTime) {
    const fps = this._fingerprints.get(terminalId);
    if (!fps || fps.length === 0) return false;

    for (let i = 0; i < fps.length; i++) {
      const fp = fps[i];
      const diff = promptTime - fp.at;
      // Allow slight clock skew (-1000ms) up to ECHO_WINDOW_MS
      if (diff >= -1000 && diff <= ECHO_WINDOW_MS) {
        let match = false;
        if (promptNorm === fp.norm) {
          match = true;
        } else {
          const p200 = promptNorm.slice(0, 200);
          const f200 = fp.norm.slice(0, 200);
          if ((promptNorm.length >= 200 && fp.norm.startsWith(p200)) ||
              (fp.norm.length >= 200 && promptNorm.startsWith(f200))) {
            match = true;
          }
        }
        if (match) {
          fps.splice(i, 1);
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Tracks user keystrokes from WebSocket input to catch slash commands.
   * Only called on direct user keystrokes in server.js ws handler.
   */
  noteUserKeystrokes(terminalId, data) {
    if (!terminalId || typeof data !== 'string') return;
    let buf = this._keyBuffers.get(terminalId);
    if (!buf) {
      buf = { line: '', uncertain: false };
      this._keyBuffers.set(terminalId, buf);
    }

    let i = 0;
    while (i < data.length) {
      if (data.startsWith('\x1b[200~', i)) {
        i += 6;
        const end = data.indexOf('\x1b[201~', i);
        if (end !== -1) {
          buf.line += data.slice(i, end);
          i = end + 6;
        } else {
          buf.line += data.slice(i);
          i = data.length;
        }
        continue;
      }

      const ch = data[i];
      if (ch === '\x1b') {
        buf.uncertain = true;
        i++;
        if (i < data.length && (data[i] === '[' || data[i] === 'O')) {
          i++;
          while (i < data.length && !/[a-zA-Z~]/.test(data[i])) i++;
          if (i < data.length) i++;
        }
        continue;
      }

      if (ch === '\x03' || ch === '\x15') {
        buf.line = '';
        buf.uncertain = false;
        i++;
        continue;
      }

      if (ch === '\x7f' || ch === '\b') {
        buf.line = buf.line.slice(0, -1);
        i++;
        continue;
      }

      if (ch === '\r') {
        if (!buf.uncertain) {
          const m = buf.line.match(/^\/([A-Za-z][\w:-]*)/);
          if (m) {
            const cmd = ('/' + m[1]).slice(0, 40);
            this.recordPrompt(terminalId, { text: cmd, at: this.now(), source: 'keystrokes' });
          }
        }
        buf.line = '';
        buf.uncertain = false;
        i++;
        continue;
      }

      if (ch === '\n') {
        i++;
        continue;
      }

      if (ch >= ' ' || ch === '\t') {
        buf.line += ch;
      }
      i++;
    }
  }

  /**
   * Main entry point for recording direct prompts or slash commands.
   * @param {string} terminalId
   * @param {object} opts
   * @param {string} opts.text
   * @param {number} [opts.at]
   * @param {string} opts.source 'claude_hook' | 'gemini_chat' | 'keystrokes'
   * @param {boolean} [opts.truncated]
   */
  recordPrompt(terminalId, { text, at = this.now(), source, truncated = false }) {
    if (!terminalId || typeof text !== 'string') return null;
    // Store and compare what was typed or pasted, not Claude's paste wrapper
    text = unwrapPastedContent(text).trim();

    const trimmed = text;
    if (!trimmed) return null;

    let kind = 'prompt';
    let processedText = text;

    if (trimmed.startsWith('/')) {
      const m = trimmed.match(/^\/([A-Za-z][\w:-]*)/);
      if (!m) return null;
      kind = 'command';
      // Only the command name, never its arguments (they can hold anything), from every source.
      processedText = ('/' + m[1]).slice(0, 40);

      // Dedupe: same command for same terminal within 5s
      const lastCmd = this._lastCommands.get(terminalId);
      if (lastCmd && lastCmd.text === processedText && Math.abs(at - lastCmd.at) < COMMAND_DEDUPE_MS) {
        return null;
      }
      this._lastCommands.set(terminalId, { text: processedText, at });
    }

    // Step 2: Echo filter
    const promptNorm = normalizePrompt(processedText);
    if (this._isEcho(terminalId, promptNorm, at)) {
      logger.debug('DIRECT:ECHO_SKIPPED', `Echo filtered for ${terminalId}`, { terminalId, chars: processedText.length });
      return null;
    }

    // Step 3: Active task lookup
    const task = this.intercom?.getActiveTask ? this.intercom.getActiveTask(terminalId) : null;

    // Step 4: Storage calculation
    const retentionDays = this.getRetentionDays();
    let textToStore = null;
    let chars = processedText.length;
    let isTruncated = 0;

    if (retentionDays === 0) {
      textToStore = null;
      chars = processedText.length;
      isTruncated = 0;
    } else {
      if (processedText.length > 16384) {
        textToStore = processedText.slice(0, 16384);
        chars = processedText.length;
        isTruncated = 1;
      } else {
        textToStore = processedText;
        chars = processedText.length;
        isTruncated = truncated ? 1 : 0;
      }
    }

    const inst = this.terminals?.getInstance?.(terminalId);
    const row = {
      terminal_id: terminalId,
      agent: inst?.integration || 'claude',
      cli_session_id: this.terminals?.getStatus?.(terminalId)?.cliSessionId || null,
      ts: at,
      kind,
      text: textToStore,
      chars,
      truncated: isTruncated,
      source,
      task_id: task ? task.correlationId : null,
      tracked_task_id: null
    };

    row.id = this.store.addDirectPrompt(row);
    this._lastDirect.set(terminalId, { at, kind });

    // Step 5: Logging (NEVER log the prompt text!)
    logger.info('DIRECT:PROMPT', `Direct prompt to ${terminalId} (${chars} chars)`, {
      terminalId,
      chars,
      kind,
      taskId: task ? task.correlationId : null
    });

    // Step 6: Broadcast workbench_event
    const termName = inst ? (inst.name || inst.label || terminalId) : terminalId;
    const summary = kind === 'command'
      ? `You ran ${processedText}`
      : `You → ${termName} (direct)`;

    if (this.intercom?._emitEvent) {
      this.intercom._emitEvent({
        eventId: 'DP_' + row.id,
        eventType: 'USER_DIRECT_PROMPT',
        agentId: 'user',
        summary,
        details: { directPrompt: row }
      });
    }

    // Step 7: Task event and steering
    if (task && kind === 'prompt') {
      this.store.addEvent({
        correlationId: task.correlationId,
        type: 'USER_DIRECT_PROMPT',
        actor: 'user',
        summary: textToStore ?? '(text not kept)'
      });

      task.stateHistory = task.stateHistory || [];
      task.stateHistory.push({
        from: task.state,
        to: task.state,
        state: 'USER_DIRECT_PROMPT',
        timestamp: at,
        actor: 'user',
        reason: textToStore ?? '(text not kept)'
      });

      this._startSteering(task, row.id, at);
    }

    return row;
  }

  _startSteering(task, rowId, at) {
    if (!task.steeringSince) {
      task.steeringSince = at;
    }
    task.steeringPromptId = rowId;
    // A prompt typed while the agent is already busy (Claude and Gemini queue it) brings no
    // idle -> working change, so start from the current state.
    const current = this.getAgentState ? this.getAgentState(task.toAgent) : null;
    this._steeringState.set(task.correlationId, { sawWorking: current === 'working', startedAt: at });
    this.intercom?.beginSteeringPause?.(task, at);
    this.intercom?._persist?.();
    this.intercom?.broadcastEvent?.('task_state_changed', { task });
  }

  _endSteering(task) {
    if (!task) return;
    delete task.steeringSince;
    delete task.steeringPromptId;
    this._steeringState.delete(task.correlationId);
    this.intercom?.endSteeringPause?.(task, this.now());
    this.intercom?._persist?.();
    this.intercom?.broadcastEvent?.('task_state_changed', { task });
  }

  /**
   * Called by AgentActivity.tick() when a terminal changes activity state.
   */
  onAgentState(terminalId, state) {
    const task = this.intercom?.getActiveTask ? this.intercom.getActiveTask(terminalId) : null;
    if (!task || !task.steeringSince) return;

    const info = this._steeringState.get(task.correlationId) || { sawWorking: false, startedAt: task.steeringSince };
    if (state === 'working') {
      info.sawWorking = true;
      this._steeringState.set(task.correlationId, info);
    } else if (state === 'idle') {
      const now = this.now();
      if (info.sawWorking) {
        this._endSteering(task);
      } else if (now - task.steeringSince >= STEERING_IDLE_TIMEOUT_MS) {
        this._endSteering(task);
      }
    }
  }

  _checkSteeringCaps() {
    const now = this.now();
    // Tasks loaded from the store after a restart keep steeringSince but have no in-memory state
    for (const t of this.intercom?.delegations?.values?.() || []) {
      if (t.steeringSince && !this._steeringState.has(t.correlationId)) {
        const current = this.getAgentState ? this.getAgentState(t.toAgent) : null;
        this._steeringState.set(t.correlationId, { sawWorking: current === 'working', startedAt: t.steeringSince });
      }
    }
    for (const [corrId, info] of [...this._steeringState.entries()]) {
      const task = this.intercom?.getDelegation ? this.intercom.getDelegation(corrId) : null;
      if (!task || (task.state !== 'CLAIMED' && task.state !== 'RUNNING')) {
        if (task) this._endSteering(task);
        else this._steeringState.delete(corrId);
        continue;
      }
      if (now - (task.steeringSince || info.startedAt) >= STEERING_CAP_MS) {
        logger.warn('DIRECT:STEERING_CAPPED', `Steering capped after 30 min on task ${corrId}`, { correlationId: corrId });
        this._endSteering(task);
      } else if (this.getAgentState) {
        // Turn-end detection does not rely on AgentActivity's change events alone: during a task
        // a quiet Gemini shows "working (on task, quiet)" and never changes to idle, so poll the
        // turn state (server.js maps "quiet on a task" to idle).
        this.onAgentState(task.toAgent, this.getAgentState(task.toAgent));
      } else if (!info.sawWorking && now - task.steeringSince >= STEERING_IDLE_TIMEOUT_MS) {
        this._endSteering(task);
      }
    }
  }

  _pollGeminiChats() {
    if (!this.terminals || !this.transcriptMirror) return;
    const instances = this.terminals.listInstances ? this.terminals.listInstances() : [];
    for (const inst of instances) {
      if (inst.integration !== 'gemini') continue;
      const status = this.terminals.getStatus ? this.terminals.getStatus(inst.id) : null;
      if (!status || status.status !== 'RUNNING') continue;
      const sid = status.cliSessionId;
      if (!sid) continue;

      let cache = this._geminiCaches.get(inst.id);
      if (!cache || cache.sid !== sid) {
        const cwd = this.getProjectCwd ? this.getProjectCwd() : process.cwd();
        const chatPath = this.transcriptMirror.getGeminiChatPath ? this.transcriptMirror.getGeminiChatPath(sid, cwd) : null;
        if (!chatPath || !fs.existsSync(chatPath)) continue;

        let size = 0;
        try {
          size = fs.statSync(chatPath).size;
        } catch (e) {
          continue;
        }

        const offset = Math.max(0, size - 1024 * 1024);
        const startTime = this.terminals.getActivity?.(inst.id)?.startTime || 0;
        const since = Math.max(this._serviceStartedAt, startTime);
        cache = {
          sid,
          path: chatPath,
          offset,
          partial: '',
          seenIds: new Set(),
          since,
          dropFirstLine: offset > 0
        };
        this._geminiCaches.set(inst.id, cache);
      }

      let fd = null;
      try {
        fd = fs.openSync(cache.path, 'r');
        const stat = fs.fstatSync(fd);
        if (stat.size < cache.offset) {
          cache.offset = 0;
          cache.dropFirstLine = false;
          cache.partial = '';
        }
        if (stat.size > cache.offset) {
          const toRead = Math.min(stat.size - cache.offset, 1024 * 1024);
          const buf = Buffer.alloc(toRead);
          const bytesRead = fs.readSync(fd, buf, 0, toRead, cache.offset);
          cache.offset += bytesRead;
          const chunk = cache.partial + buf.toString('utf8', 0, bytesRead);
          const lines = chunk.split('\n');
          cache.partial = lines.pop() || '';
          if (cache.dropFirstLine) {
            lines.shift();
            cache.dropFirstLine = false;
          }
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const rec = JSON.parse(trimmed);
              if (rec.type === 'user' && rec.id && !cache.seenIds.has(rec.id)) {
                cache.seenIds.add(rec.id);
                if (cache.seenIds.size > 500) {
                  const first = cache.seenIds.values().next().value;
                  cache.seenIds.delete(first);
                }
                const ts = Date.parse(rec.timestamp);
                if (Number.isFinite(ts) && ts >= cache.since) {
                  const textParts = Array.isArray(rec.content)
                    ? rec.content.filter(p => p && typeof p.text === 'string').map(p => p.text)
                    : [];
                  if (textParts.length > 0) {
                    const text = textParts.join('\n');
                    if (!text.startsWith('<session_context>')) {
                      this.recordPrompt(inst.id, { text, at: ts, source: 'gemini_chat' });
                    }
                  }
                }
              }
            } catch (e) {}
          }
        }
      } catch (e) {
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch (e) {}
        }
      }
    }
  }

  async track(directPromptId) {
    const row = this.store.getDirectPrompt(directPromptId);
    if (!row) {
      return { status: 404, error: 'Direct prompt not found' };
    }
    if (row.kind === 'command') {
      return { status: 400, error: 'Cannot track command as task' };
    }
    if (row.tracked_task_id) {
      const task = this.intercom.getDelegation(row.tracked_task_id);
      return { status: 200, data: { task, alreadyTracked: true } };
    }
    if (row.task_id) {
      return { status: 400, error: 'ERR_ALREADY_IN_TASK' };
    }
    const activeTask = this.intercom?.getActiveTask ? this.intercom.getActiveTask(row.terminal_id) : null;
    if (activeTask) {
      return { status: 409, error: 'ERR_WORKER_BUSY' };
    }

    const corrId = `CORR_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const claimed = this.store.setDirectPromptTracked(row.id, corrId);
    if (!claimed) {
      const updated = this.store.getDirectPrompt(row.id);
      const task = updated?.tracked_task_id ? this.intercom.getDelegation(updated.tracked_task_id) : null;
      return { status: 200, data: { task, alreadyTracked: true } };
    }

    const cwd = this.getProjectCwd ? this.getProjectCwd() : null;
    let task;
    try {
      task = this.intercom.createTrackedTask({
        agentId: row.terminal_id,
        text: row.text,
        directPromptId: row.id,
        correlationId: corrId,
        cwd
      });
    } catch (err) {
      // Give the prompt back, so a later click can try again
      this.store.clearDirectPromptTracked(row.id, corrId);
      return { status: 400, error: err.code || err.message };
    }

    const message = `[OrcheDev] The work you just did (or are doing) for the user's direct prompt is now tracked as task ${task.correlationId}. When it is finished, call report_task_completion with correlationId "${task.correlationId}" and a short report.`;
    this.store.enqueueDelivery({
      terminalId: row.terminal_id,
      correlationId: task.correlationId,
      kind: 'tracked_task_notice',
      message
    });
    this.store.addEvent({
      correlationId: task.correlationId,
      type: 'NOTIFICATION_QUEUED',
      actor: 'dispatcher',
      summary: `tracked_task_notice queued for ${row.terminal_id}`
    });

    return { status: 200, data: { task } };
  }

  getRetentionDays() {
    const val = this.store?.getSetting ? this.store.getSetting('privacy.directPromptRetentionDays', 30) : 30;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : 30;
  }

  prune() {
    const days = this.getRetentionDays();
    if (days === 0) {
      // "Don't keep the text" also covers prompts recorded before the setting changed:
      // the rows, the task events and the task timelines (stateHistory in the task JSON).
      this.store.clearDirectPromptText();
      this.store.redactDirectPromptEvents(Number.MAX_SAFE_INTEGER, '(text not kept)');
      this.intercom?.redactDirectPromptHistory?.(Number.MAX_SAFE_INTEGER, '(text not kept)');
      return;
    }
    const beforeTs = this.now() - (days * 86400000);
    const summary = `(text removed after ${days} days)`;
    this.store.pruneDirectPrompts(beforeTs);
    this.store.redactDirectPromptEvents(beforeTs, summary);
    this.intercom?.redactDirectPromptHistory?.(beforeTs, summary);
  }

  list({ limit = 200, sinceTs = 0 } = {}) {
    return this.store.listDirectPrompts({ limit, sinceTs });
  }

  lastDirect(terminalId) {
    return this._lastDirect.get(terminalId) || null;
  }

  lastInjectedAt(terminalId) {
    return this._lastInjectedAt.get(terminalId) || 0;
  }
}
