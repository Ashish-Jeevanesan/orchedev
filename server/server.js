// D:\Ashish_P\AI-Tools\custom-OCT\server\server.js
// Secure Local HTTP & WebSocket Server for Agent Workbench

import { GlobalSkills } from './global_skills.js';
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { WebSocketServer, WebSocket } from 'ws';
import { TerminalManager, TerminalInstanceError } from './terminal_manager.js';
import { ProfileValidationError, slugify } from './terminal_profiles.js';
import { WorkStore } from './work_store.js';
import { WorkDispatcher } from './work_dispatcher.js';
import { AgentActivity } from './agent_activity.js';
import { UsageTracker, parseGeminiFooterQuota } from './usage_tracker.js';
import { CliSessionRegistry } from './cli_session_registry.js';
import { SessionPairings } from './session_pairings.js';
import { TaskCoordinatorService } from './task_coordinator_service.js';
import { IntercomService, TaskSecurityError, capturePartialWorkSinceBaseline } from './intercom_service.js';
import { WorkspaceAuthorizationService } from './workspace_authorization.js';
import { logger } from './logger.js';
import { UI_PREF_KEYS, UI_PREF_MAX_BODY, validateUiPref, readUiPrefs, uiPrefsScriptTag, platformHtmlClass } from './ui_prefs_store.js';
import { OsNotifier } from './os_notifier.js';
import { ResourceGuard } from './resource_guard.js';
import { KeepAwakeService } from './keep_awake.js';
import { evaluate as evaluateGeminiApprovalPrompt } from './gemini_approval_policy.js';
import { TranscriptMirror } from './transcript_mirror.js';
import { findGeminiProjectDir, resolveGeminiSwitch, readGeminiContext } from './gemini_active_session.js';
import { WorkerSessions } from './worker_sessions.js';
import { buildTurnNudgeMessage } from './work_dispatcher.js';
import { fileURLToPath as __toPath } from 'url';
import { formatHandoffPrompt } from './handoff_text.js';
import { isValidSemver, compareSemver } from './semver.js';
import { parseChangelogRange } from './changelog_parser.js';
import { DirectPromptService } from './direct_prompts.js';

// The desktop shell passes its own version; npm start falls back to package.json.
const APP_VERSION = process.env.ORCHEDEV_VERSION || (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch (e) { return null; }
})();
const __serverDir = path.dirname(__toPath(import.meta.url));

let _cachedChangelog = null;
function getChangelogContent() {
  if (_cachedChangelog !== null) return _cachedChangelog;
  try {
    const changelogPath = path.join(__serverDir, '..', 'CHANGELOG.md');
    if (fs.existsSync(changelogPath)) {
      _cachedChangelog = fs.readFileSync(changelogPath, 'utf8');
      return _cachedChangelog;
    }
  } catch {}
  _cachedChangelog = '';
  return _cachedChangelog;
}

function openFolderPicker() {
  return new Promise((resolve, reject) => {
    if (process.platform === 'darwin') {
      const osaCmd = 'POSIX path of (choose folder with prompt "Select Working Project Directory")';
      const child = spawn('osascript', ['-e', osaCmd]);

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', d => stdout += d.toString());
      child.stderr.on('data', d => stderr += d.toString());

      child.on('close', (code) => {
        if (code === 0) {
          const selected = stdout.trim();
          resolve(selected || null);
        } else if (stderr.includes('User canceled') || stderr.includes('(-128)')) {
          // User clicked cancel in AppleScript dialog
          resolve(null);
        } else {
          reject(new Error(stderr || `osascript exited with code ${code}`));
        }
      });

      child.on('error', reject);
    } else {
      const psCmd = `Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = 'Select Working Project Directory'; $dialog.ShowNewFolderButton = $true; if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }`;
      const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psCmd], {
        windowsHide: false
      });

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', d => stdout += d.toString());
      child.stderr.on('data', d => stderr += d.toString());

      child.on('close', (code) => {
        if (code === 0) {
          const selected = stdout.trim();
          resolve(selected || null);
        } else {
          reject(new Error(stderr || `PowerShell exited with code ${code}`));
        }
      });

      child.on('error', reject);
    }
  });
}

// BUG-028: the only pages POST /api/open-link opens.
export const PRIVACY_LINKS = Object.freeze({
  privacy: 'https://orchedev.com/privacy.html',
  codeSigning: 'https://orchedev.com/code-signing-policy.html',
  license: 'https://github.com/Ashish-Jeevanesan/orchedev/blob/main/LICENSE',
  notice: 'https://github.com/Ashish-Jeevanesan/orchedev/blob/main/NOTICE'
});

export class WorkbenchServer {
  constructor({
    cwd,
    port = 0,
    allowHeadless = null,
    profileStorePath = null,
    dbPath = null,
    agentApproval = null,
    queueMode = true,
    resumeInterrupted = true,
    dispatch = true,
    usageScan = true,
    blankStart = false,
    homeDir = null,
    tempDir = null,
    prePrepare = true,
    serverInstanceId = null,
    cliOverrides = null,
    sleepSwitchMaxWaitMinutes = null
  }) {
    this.serverInstanceId = serverInstanceId || crypto.randomUUID();
    this.cwd = cwd;
    this.homeDir = homeDir || os.homedir();
    const isIsolated = path.resolve(this.homeDir) !== path.resolve(os.homedir());
    this.tempDir = tempDir || (isIsolated ? path.join(this.homeDir, 'tmp') : os.tmpdir());
    this.cliOverrides = cliOverrides || null;
    this._sleepSwitchMaxWaitMinutesOverride = sleepSwitchMaxWaitMinutes;
    this._now = () => Date.now();
    this.prePrepare = prePrepare !== false;
    this.usageScanning = usageScan; // scan ~/.codex and ~/.gemini for plan usage
    this.port = port;
    this.blankStart = !!blankStart;
    this.activeWorkspaceId = null;
    this._workspaceAutoSaveTimer = null;
    this._workspaceAutoSaveTargetId = null;
    // Legacy direct (headless) single-agent execution is disabled by default: it spawns hidden
    // background model clients, which violates the visible-session architecture. Only the
    // legacy live-model acceptance suites opt in explicitly.
    this.allowHeadless = allowHeadless !== null
      ? !!allowHeadless
      : process.env.WORKBENCH_ALLOW_LEGACY_HEADLESS === '1';
    this.server = null;
    this.wssTerminals = null;
    this.wssEvents = null;
    this.sessionToken = crypto.randomBytes(24).toString('hex');
    this.publicDir = path.join(__serverDir, '..', 'public');

    // Durable local work store. The launcher passes data/orchedev.db; without a path it is in-memory
    // (tests and throwaway instances never touch the real queue).
    this.store = new WorkStore({ dbPath: dbPath || process.env.WORKBENCH_DB_PATH || ':memory:' });
    this.agentApprovalOverride = agentApproval; // 'auto' | 'required' | null (use stored setting)
    this.queueMode = !!queueMode;
    this.resumeInterrupted = !!resumeInterrupted;
    this.dispatchOptions = dispatch;
    this.dispatcher = null;

    this.terminalManager = new TerminalManager({
      cwd,
      profileStorePath,
      store: this.store,
      homeDir: this.homeDir,
      tempDir: this.tempDir,
      serverInstanceId: this.serverInstanceId,
      cliOverrides: this.cliOverrides
    });
    this.globalSkills = new GlobalSkills(this);
    this.terminalManager.globalSkills = this.globalSkills;
    this.cliSessionRegistry = new CliSessionRegistry({ cwd, homeDir: this.homeDir });
    this.sessionPairings = new SessionPairings({ cwd });
    this.transcriptMirror = new TranscriptMirror({ cwd, homeDir: this.homeDir });
    this.terminalManager.onGlobalExit((id, exitCode) => {
      this._mirrorTerminal(id);
      const termRec = this.terminalManager.terminals.get(id);
      // If the terminal has already restarted into a new RUNNING process, ignore the old process's exit
      if (termRec && termRec.status === 'RUNNING') {
        return;
      }
      // 'turn_error' belongs to the turn-stall path (Part B); a process exit is 'exited'
      this.workerSessions?.onTerminalExited(id, 'exited');
      const inst = this.terminalManager.getInstance(id);
      const isGemini = inst?.integration === 'gemini' || id.startsWith('gemini');
      const isRelaunch = exitCode === 199 && isGemini && termRec?.noRelaunch;
      if (isRelaunch) {
        this._releaseAgentPeer(id, 'Gemini relaunching (exit 199)', { tasks: 'grace' });
      } else {
        const codeStr = exitCode !== null && exitCode !== undefined ? `code ${exitCode}` : 'unknown code';
        const exitErr = `Agent '${id}' exited (${codeStr}) during execution`;
        this._releaseAgentPeer(id, exitErr, { tasks: 'fail', error: exitErr });
        if (!this.intercomService?.isReconnectExpected?.(id)) {
          this.intercomService?.abandonReconnect(id, exitErr);
        }
      }
      this._recordSessionPairing();
    });
    this.terminalManager.onResumeFailure(({ id, resumeSessionId, exitCode }) => {
      this.broadcastEvent('toast', {
        message: `Resuming ${id} session failed (exit ${exitCode}). Started fresh session.`,
        type: 'warning'
      });
      this.broadcastEvent('workbench_event', {
        level: 'WARN',
        eventType: 'TERMINAL_RESUME_FAILED',
        summary: `Resuming ${id} session ${resumeSessionId ? resumeSessionId.slice(0, 8) : ''} failed (exit ${exitCode}); started fresh session`,
        timestamp: Date.now()
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    });
    this.terminalManager.onMemoryCrossing(({ id, name, memoryMb, processCount, summary }) => {
      this.broadcastEvent('workbench_event', {
        level: 'WARN',
        eventType: 'TERMINAL_MEMORY_HIGH',
        terminalId: id,
        memoryMb,
        processCount,
        summary,
        timestamp: Date.now()
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    });
    this.terminalManager.onOutOfMemory(({ id, name, capMb }) => {
      const message = capMb
        ? `${name} ran out of memory (limit ${capMb} MB). Raise it in Settings → Memory per Node-based agent terminal.`
        : `${name} ran out of memory. Set a limit in Settings → Memory per Node-based agent terminal.`;
      this.broadcastEvent('toast', {
        message,
        type: 'error'
      });
      this.broadcastEvent('workbench_event', {
        level: 'ERROR',
        eventType: 'TERMINAL_OUT_OF_MEMORY',
        terminalId: id,
        capMb,
        summary: message,
        timestamp: Date.now()
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    });
    this.terminalManager.onHibernate(({ id, name, freedMb, minutes }) => {
      this.broadcastEvent('workbench_event', {
        level: 'INFO',
        eventType: 'TERMINAL_HIBERNATED',
        terminalId: id,
        summary: `${name} hibernated after ${minutes} min idle (freed ${freedMb} MB)`,
        timestamp: Date.now()
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    });
    this.terminalManager.onWake(({ id, name, reason }) => {
      this.broadcastEvent('workbench_event', {
        level: 'INFO',
        eventType: 'TERMINAL_WAKENED',
        terminalId: id,
        summary: `${name} waking up from hibernation (${reason})`,
        timestamp: Date.now()
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    });
    this.terminalManager.onPolicyRejected(({ id, name, patterns, version }) => {
      const summary = `Some OrcheDev safety rules were rejected by Gemini ${version || ''}`.trim();
      this.broadcastEvent('toast', {
        message: summary,
        type: 'warning'
      });
      this.broadcastEvent('workbench_event', {
        level: 'WARN',
        eventType: 'GEMINI_POLICY_REJECTED',
        terminalId: id,
        patterns,
        version,
        summary,
        timestamp: Date.now()
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    });
    this.coordinatorService = null;
    this.workspaceAuth = new WorkspaceAuthorizationService({ baseCwd: cwd });
    this.intercomService = null;
    this.currentProjectCwd = cwd;
    this.eventSockets = new Set();
    this.allocatedPort = null;
    this._geminiMcpHealthInterval = null;
    this._lastApprovalSnapshot = null;
    // Per-terminal state for Gemini permission prompts: terminalId -> block
    this._geminiApprovalBlocks = new Map();
    this._geminiCooldowns = new Map(); // terminalId -> { command, at }
    this._watchedGeminiTerminals = new Set();
    this._watchedClaudeTerminals = new Set();
    this._debounceMirrorTimers = new Map();
    // "Sleep Mode": a human-operated toggle (header button, /api/gemini/sleep-mode) for
    // unattended stretches (e.g. overnight). Since BUG-019 it runs every Gemini terminal with
    // --approval-mode yolo, so Gemini approves its own tool calls (edits and shell) and never
    // waits for anyone; only the deny rules of OrcheDev's guard policy (gemini_guard_policy.js,
    // passed with --policy) still refuse calls. Off: --approval-mode default and OrcheDev's
    // prompt rules (gemini_approval_policy.js). Off on every process start; never persisted.
    this._geminiSleepMode = false;
    // BUG-019 / BUG-035: Gemini terminals waiting to switch --approval-mode until their turn ends (or forced at safe point).
    // Map of terminalId -> { since: number, mode: string, overdue: boolean, forced: boolean }
    this._geminiModePending = new Map();
    this._geminiModeSwitching = new Set();
    this._geminiModeTimer = null;
    // BUG-040: Gemini stall tracking: terminalId -> { task, at, error, nudged }
    this._geminiStalls = new Map();
    this._geminiTurnCheckTimer = null;

    this.osNotifier = new OsNotifier({ desktop: process.env.ORCHEDEV_DESKTOP === '1' });
    this.resourceGuard = null;
    this.keepAwakeService = null;
    this.availableUpdate = null;
  }

  get _geminiApprovalBlock() {
    return this._geminiApprovalBlocks.get('gemini') || null;
  }

  set _geminiApprovalBlock(val) {
    if (val) this._geminiApprovalBlocks.set('gemini', val);
    else this._geminiApprovalBlocks.delete('gemini');
  }

  async start() {
    this.coordinatorService = new TaskCoordinatorService({
      cwd: this.cwd,
      eventBroadcaster: (type, payload) => this.broadcastEvent(type, payload)
    });

    this.intercomService = new IntercomService({
      cwd: this.cwd,
      eventBroadcaster: (type, payload) => this.broadcastEvent(type, payload),
      workspaceAuth: this.workspaceAuth,
      store: this.store,
      queueMode: this.queueMode,
      resumeInterrupted: this.resumeInterrupted,
      approvalPolicy: () => this.getAgentApproval(),
      activeWorkspaceId: this.activeWorkspaceId
    });

    this.resourceGuard = new ResourceGuard({
      serverPid: process.pid,
      terminalManager: this.terminalManager,
      intercom: this.intercomService,
      store: this.store,
      broadcast: (type, payload) => this.broadcastEvent(type, payload)
    });
    this.resourceGuard.start();

    this.workerSessions = new WorkerSessions({
      store: this.store,
      terminals: this.terminalManager,
      intercom: this.intercomService,
      transcriptMirror: this.transcriptMirror,
      broadcast: (type, payload) => this.broadcastEvent(type, payload),
      homeDir: this.homeDir,
      cwd: this.cwd,
      onThreshold: (terminalId, ctx) => this._onWorkerSessionThreshold(terminalId, ctx)
    });

    this.terminalManager.onTerminalStarted((id, cliSessionId, resumed) => {
      this.workerSessions?.onTerminalStarted(id, cliSessionId, resumed);
    });

    this.intercomService.events.on('task:transition', ({ task, to }) => {
      if (to === 'RUNNING' && task?.toAgent) {
        this.workerSessions?.onTaskClaimed(task.toAgent, task.correlationId);
      }
    });

    if (this.dispatchOptions) {
      this.dispatcher = new WorkDispatcher({
        intercom: this.intercomService,
        terminalManager: this.terminalManager,
        store: this.store,
        resourceGuard: this.resourceGuard,
        sessions: this.workerSessions,
        broadcast: (type, payload) => this.broadcastEvent(type, payload),
        options: typeof this.dispatchOptions === 'object' ? this.dispatchOptions : {}
      });
      this.dispatcher.start();
    }

    this.directPrompts = new DirectPromptService({
      store: this.store,
      intercom: this.intercomService,
      terminals: this.terminalManager,
      transcriptMirror: this.transcriptMirror,
      broadcast: (type, payload) => this.broadcastEvent(type, payload),
      getProjectCwd: () => this.currentProjectCwd || this.cwd,
      // The agent's turn state. "On a task (quiet)" is AgentActivity's fallback for a running
      // task with no output and no hook: the turn is over, so it counts as idle here.
      getAgentState: (id) => {
        const snap = this.activity?.last.get(id);
        if (!snap) return null;
        return snap.source === 'task' ? 'idle' : snap.state;
      }
    });
    this.intercomService.pauseClockWhileSteering = this.store
      ? (this.store.getSetting('tasks.pauseClockWhileSteering', true) !== false)
      : true;
    this.terminalManager.onInjected((id, text, at) => this.directPrompts?.noteInjected(id, text, at));

    this.activity = new AgentActivity({
      terminalManager: this.terminalManager,
      intercom: this.intercomService,
      broadcast: (type, payload) => this.broadcastEvent(type, payload),
      directPrompts: this.directPrompts,
      onStateChange: (id) => this.directPrompts?.onAgentState(id, this.directPrompts.getAgentState(id)),
      extraWaiting: (id) => {
        const blk = this._geminiApprovalBlocks.get(id);
        if (blk) return `Waiting for you to answer a permission prompt${blk.command ? `: ${blk.command}` : ''}`;
        const stall = this._geminiStalls?.get(id);
        if (stall) return `Gemini stopped (${stall.error}) while on task ${stall.task.correlationId}. Type "continue" in its terminal`;
        return null;
      }
    });
    this.activity.start();
    if (this.dispatcher) this.dispatcher.activity = this.activity;
    this.terminalManager.intercom = this.intercomService;
    this.terminalManager.activity = this.activity;
    this.terminalManager.store = this.store;
    this.terminalManager.startHibernateCheck(30000);
    // Execution time limits pause while the worker is waiting for you (prompt or question)
    this.intercomService.waitingOnHuman = (task) => {
      try { return this.activity.compute(task.toAgent).state === 'waiting'; } catch (e) { return false; }
    };
    // ...and while it only waits for work it delegated. "Busy" means the agent is really doing
    // something (hooks or screen), not merely "on a task" while its terminal sits quiet.
    this.intercomService.agentBusy = (id) => {
      try {
        const a = this.activity.compute(id);
        return a.state === 'working' && a.source !== 'task';
      } catch (e) { return false; }
    };

    this.usage = new UsageTracker({
      broadcast: (type, payload) => this.broadcastEvent(type, payload),
      getSetting: (key) => this.store.getSetting(key, undefined),
      homeDir: this.homeDir
    });
    if (this.usageScanning !== false) this.usage.start();

    this.keepAwakeService = new KeepAwakeService({
      store: this.store,
      intercom: this.intercomService,
      terminalManager: this.terminalManager,
      activity: this.activity,
      broadcast: (type, payload) => this.broadcastEvent(type, payload)
    });
    this.keepAwakeService.start();

    this.server = http.createServer((req, res) => this._handleHttp(req, res));

    // Create distinct WebSocket servers for terminals and events
    this.wssTerminals = new WebSocketServer({ noServer: true });
    this.wssEvents = new WebSocketServer({ noServer: true });

    this._setupWebSocketHandlers();

    this.server.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));

    return new Promise((resolve, reject) => {
      // Bind strictly to 127.0.0.1 (loopback only)
      this.server.listen(this.port, '127.0.0.1', () => {
        (async () => {
          this.allocatedPort = this.server.address().port;
          this.terminalManager.setWorkbenchConnection({
            port: this.allocatedPort,
            sessionToken: this.sessionToken
          });
          try {
            await this.terminalManager.probeAndCleanStaleGeminiExtension();
          } catch (e) {}
          if (this.prePrepare) {
            for (const id of ['claude', 'gemini']) {
              try {
                this.terminalManager.getTerminalConfig(id);
              } catch (err) {
                logger.warn('TERMINAL:PREPARE_SKIPPED', `Could not pre-prepare ${id} MCP configuration: ${err.message}`);
              }
            }
          }
        console.log(`[WorkbenchServer] Listening strictly on 127.0.0.1:${this.allocatedPort}`);
        this._mirrorUpdateSettings();

        // Scoped, logged auto-approval for Gemini's own permission prompts across all gemini instances,
        // and transcript mirroring for both Claude and Gemini terminals.
        for (const inst of this.terminalManager.instances.values()) {
          if (inst.integration === 'gemini') {
            this._watchGeminiTerminal(inst.id);
          }
          if (inst.integration === 'claude') {
            this._watchClaudeTerminal(inst.id);
          }
        }
        this.terminalManager.onInstanceCreated((inst) => {
          if (inst.integration === 'gemini') {
            this._watchGeminiTerminal(inst.id);
          }
          if (inst.integration === 'claude') {
            this._watchClaudeTerminal(inst.id);
          }
        });

        // BUG-040: Periodic turn-end stall check for Gemini terminals
        if (!this._geminiTurnCheckTimer) {
          this._geminiTurnCheckTimer = setInterval(() => {
            this._reconcileGeminiApprovalModes('turn check tick');
            for (const inst of this.terminalManager.instances.values()) {
              if (inst.integration === 'gemini') {
                this._checkGeminiTurnEnd(inst.id);
              }
            }
          }, 2000);
          this._geminiTurnCheckTimer.unref?.();
        }

        // 10s debounced mirror trigger on any terminal output (ensures mid-turn and chunked output are mirrored)
        this.terminalManager.onAnyOutput((id) => this._scheduleDebouncedMirror(id));

        // Immediate mirror when a task completes
        if (this.intercomService?.events) {
          this.intercomService.events.on('task_completed', ({ task }) => {
            if (task?.fromAgent) this._mirrorTerminal(task.fromAgent);
            if (task?.toAgent) this._mirrorTerminal(task.toAgent);
          });
        }

        // Per-terminal memory (BUG-021): the ResourceGuard's process listing feeds
        // terminalManager.sampleMemory every 30 s, so there is one process scan, not two.

        this.directPrompts?.start();

        resolve({
          port: this.allocatedPort,
          sessionToken: this.sessionToken
        });
        })().catch(reject);
      });

      this.server.on('error', reject);
    });
  }

  broadcastEvent(type, payload) {
    const msg = JSON.stringify({ type, payload, timestamp: Date.now() });
    for (const ws of this.eventSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(msg);
      }
    }

    if (this.osNotifier) {
      try {
        if (type === 'approval_requested' && payload?.task) {
          const task = payload.task;
          const targetInst = this.terminalManager?.getInstance(task.toAgent);
          const toName = targetInst ? (targetInst.name || targetInst.label || task.toAgent) : task.toAgent;
          const firstLine = String(task.instructions || '').trim().split(/\r?\n/)[0] || 'Approval required';
          this.osNotifier.notify({
            tag: task.correlationId,
            title: `Approval needed: task for ${toName}`,
            body: firstLine
          });
        } else if (type === 'gemini_approval' && payload?.decision === 'ESCALATED') {
          const termId = payload.terminalId || 'gemini';
          const termInst = this.terminalManager?.getInstance(termId);
          const termName = termInst ? (termInst.name || termInst.label || termId) : termId;
          const desc = payload.command || payload.reason || 'Permission prompt needs review';
          this.osNotifier.notify({
            tag: `gemini-approval:${termId}:${payload.command || payload.reason || ''}`,
            title: `${termName} is waiting for approval`,
            body: desc
          });
        }
      } catch (e) {}
    }
  }

  // Note: queued-task wake-ups for every worker terminal (Gemini included) are handled by
  // WorkDispatcher (work_dispatcher.js), which also guards against typing into a busy
  // terminal or over an open permission prompt.

  // Records whichever Claude/Gemini CLI session ids are currently active as a pair, so
  // resuming the Claude side later can automatically bring its Gemini side back too.
  _recordSessionPairing() {
    try {
      const claudeId = this.terminalManager.getStatus('claude').cliSessionId;
      const geminiId = this.terminalManager.getStatus('gemini').cliSessionId;
      this.sessionPairings.recordActive({ claudeSessionId: claudeId, geminiSessionId: geminiId });
    } catch (err) {
      logger.warn('SESSION_PAIRINGS:RECORD_ERROR', `Failed to record session pairing: ${err.message}`);
    }
  }

  // Merges persisted pairing metadata with each CLI's own live, authoritative session
  // store (CliSessionRegistry), so the list only ever offers sessions that genuinely
  // exist and are genuinely resumable -- a pairing entry referencing an id neither CLI
  // actually persisted (e.g. a terminal opened and closed with no real exchange) is
  // dropped rather than shown as a dead "ghost" entry.
  async _buildMergedSessionList() {
    const [realSessions, pairs] = await Promise.all([
      this.cliSessionRegistry.list(),
      Promise.resolve(this.sessionPairings.list())
    ]);

    const realClaudeById = new Map(realSessions.filter((s) => s.agent === 'claude').map((s) => [s.id, s]));
    const realGeminiById = new Map(realSessions.filter((s) => s.agent === 'gemini').map((s) => [s.id, s]));

    const merged = [];
    const usedClaudeIds = new Set();
    const usedGeminiIds = new Set();

    for (const pair of pairs) {
      const claudeReal = pair.claudeSessionId ? realClaudeById.get(pair.claudeSessionId) : null;
      const geminiReal = pair.geminiSessionId ? realGeminiById.get(pair.geminiSessionId) : null;
      if (!claudeReal && !geminiReal) continue; // neither side ever actually persisted -- drop

      const cId = claudeReal ? claudeReal.id : null;
      const gId = geminiReal ? geminiReal.id : null;

      // Prevent duplicate merged entries across multiple pairing references
      const alreadyMerged = merged.some((m) => m.claudeSessionId === cId && m.geminiSessionId === gId);
      if (alreadyMerged) continue;

      if (claudeReal) usedClaudeIds.add(claudeReal.id);
      if (geminiReal) usedGeminiIds.add(geminiReal.id);

      merged.push({
        claudeSessionId: cId,
        geminiSessionId: gId,
        title: claudeReal ? claudeReal.title : geminiReal.title,
        lastActiveAt: [claudeReal?.lastActiveAt, geminiReal?.lastActiveAt].filter(Boolean).sort().pop()
      });
    }

    // Any real Claude session not referenced by any pair gets its own entry so it is
    // never dropped on restart, termination, or buffer clearing.
    for (const [id, s] of realClaudeById) {
      if (!usedClaudeIds.has(id)) {
        merged.push({ claudeSessionId: id, geminiSessionId: null, title: s.title, lastActiveAt: s.lastActiveAt });
      }
    }

    // Any real Gemini session not referenced by any pair is one that was never paired
    // with a Claude session at all -- i.e. genuinely used standalone -- and gets its
    // own entry per the user's own framing of this feature.
    for (const [id, s] of realGeminiById) {
      if (!usedGeminiIds.has(id)) {
        merged.push({ claudeSessionId: null, geminiSessionId: id, title: s.title, lastActiveAt: s.lastActiveAt });
      }
    }

    merged.sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
    return merged;
  }

  _watchGeminiTerminal(id) {
    if (this._watchedGeminiTerminals.has(id)) return;
    this._watchedGeminiTerminals.add(id);
    this.terminalManager.onQuietOutput(id, (snapshot) => this._handleGeminiApprovalPrompt(id, snapshot));
    this.terminalManager.onQuietOutput(id, (snapshot) => {
      const q = parseGeminiFooterQuota(snapshot);
      if (q) this.usage?.recordGeminiQuota(id, q);
    });
    // Transcripts can be many MB: mirror through the per-terminal debounce, not on every quiet event.
    this.terminalManager.onQuietOutput(id, () => this._scheduleDebouncedMirror(id));
    this.terminalManager.onQuietOutput(id, () => this._checkGeminiTurnEnd(id));
  }

  _watchClaudeTerminal(id) {
    if (this._watchedClaudeTerminals.has(id)) return;
    this._watchedClaudeTerminals.add(id);
    this.terminalManager.onQuietOutput(id, () => this._scheduleDebouncedMirror(id));
  }

  _scheduleDebouncedMirror(id) {
    if (!id || this._debounceMirrorTimers.has(id)) return;
    const timer = setTimeout(() => {
      this._debounceMirrorTimers.delete(id);
      this._mirrorTerminal(id);
    }, 10000);
    timer.unref?.();
    this._debounceMirrorTimers.set(id, timer);
  }

  _mirrorTerminal(id) {
    if (!id) return;
    const inst = this.terminalManager.getInstance(id);
    const integration = inst?.integration || (id.startsWith('claude') ? 'claude' : id.startsWith('gemini') ? 'gemini' : null);
    if (integration === 'gemini') {
      this._refreshGeminiSession(id);
    }
    const status = this.terminalManager.getStatus(id);
    if (!status?.cliSessionId) return;
    if (integration === 'claude') {
      this.transcriptMirror.mirrorClaude(status.cliSessionId, this.currentProjectCwd);
    } else if (integration === 'gemini') {
      this.transcriptMirror.mirrorGemini(status.cliSessionId, this.currentProjectCwd);
      const chatPath = this.transcriptMirror.getGeminiChatPath(status.cliSessionId, this.currentProjectCwd);
      if (chatPath && this.workerSessions) {
        const ctx = readGeminiContext(chatPath);
        if (ctx) {
          this.workerSessions.updateContext(id, ctx);
        }
      }
    }
    this._recordSessionPairing();
  }

  _handleGeminiApprovalPrompt(terminalIdOrSnapshot, maybeSnapshot) {
    const terminalId = typeof maybeSnapshot === 'string' ? terminalIdOrSnapshot : 'gemini';
    const snapshot = typeof maybeSnapshot === 'string' ? maybeSnapshot : terminalIdOrSnapshot;

    try {
      const claimedDelegatedTasks = this.intercomService
        ? this.intercomService.getAllDelegations().filter(
            (t) => t.toAgent === terminalId &&
                   (t.state === 'CLAIMED' || t.state === 'RUNNING')
          )
        : [];

      const recentlyTimedOutTasks = this.intercomService
        ? this.intercomService.getRecentlyTimedOutTasks(terminalId)
        : [];

      const result = evaluateGeminiApprovalPrompt(snapshot, {
        trustedSkill: (name, source) => this.globalSkills.trusted(terminalId, name, source),
        claimedDelegatedTasks,
        claimedClaudeDelegatedTasks: claimedDelegatedTasks,
        recentlyTimedOutTasks,
        sleepMode: this._geminiSleepMode
      });

      if (!result.isPrompt) {
        // Gemini's output has moved past any recognized prompt -- if we had it marked
        // as blocked, the human must have answered it directly in the terminal.
        if (this._geminiApprovalBlocks.has(terminalId)) {
          const blk = this._geminiApprovalBlocks.get(terminalId);
          logger.info('GEMINI_APPROVAL:RESOLVED', `Gemini approval prompt for ${terminalId} no longer present; clearing block`, {
            terminalId,
            correlationId: blk?.correlationId
          });
          this._geminiApprovalBlocks.delete(terminalId);
        }
        return;
      }

      if (result.decision === 'AUTO_APPROVE') {
        const now = Date.now();
        const activeTask = claimedDelegatedTasks[0] || null;
        if (activeTask) activeTask.lastApprovalAt = now;
        const cd = this._geminiCooldowns.get(terminalId);
        if (cd && cd.command === result.command && (now - cd.at) < 1500) {
          return;
        }
        this._geminiCooldowns.set(terminalId, { command: result.command, at: now });
        this._geminiApprovalBlocks.delete(terminalId);
        this.terminalManager.write(terminalId, '1\r');
        this.terminalManager.resetOutputWatch(terminalId);
        logger.info('GEMINI_APPROVAL:AUTO_APPROVED', `Auto-approved Gemini permission prompt for ${terminalId} (category: ${result.reason})`, {
          terminalId,
          command: result.command,
          reason: result.reason,
          sleepMode: this._geminiSleepMode
        });
        if (this._geminiSleepMode) {
          logger.info('GEMINI_APPROVAL:SLEEP_APPROVED', `Auto-approved in Sleep Mode (${result.reason})`, {
            terminalId,
            command: result.command,
            reason: result.reason
          });
        }
        this.broadcastEvent('gemini_approval', {
          terminalId,
          decision: 'AUTO_APPROVED',
          command: result.command,
          reason: result.reason,
          sleepMode: this._geminiSleepMode,
          timestamp: now
        });
      } else {
        // Escalated: the human decides, never Claude. Record it against whichever task
        // is currently claimed/running so Claude's status polls can see it and wait for
        // the user, instead of the delegate_to_gemini call just timing out silently.
        const activeTask = claimedDelegatedTasks[0] || null;
        const currentBlock = this._geminiApprovalBlocks.get(terminalId);
        const alreadyBlockedOnSame = currentBlock &&
          currentBlock.command === result.command &&
          currentBlock.reason === result.reason;

        const block = {
          correlationId: activeTask ? activeTask.correlationId : null,
          command: result.command || null,
          reason: result.reason,
          since: alreadyBlockedOnSame ? currentBlock.since : Date.now()
        };
        this._geminiApprovalBlocks.set(terminalId, block);

        logger.info('GEMINI_APPROVAL:ESCALATED', `Left Gemini permission prompt for ${terminalId} for human review (${result.reason})`, {
          terminalId,
          command: result.command || null,
          reason: result.reason,
          correlationId: block.correlationId
        });
        if (this._geminiSleepMode) {
          logger.info('GEMINI_APPROVAL:SLEEP_BLOCKED', `Blocked in Sleep Mode (${result.reason})`, {
            terminalId,
            command: result.command || null,
            reason: result.reason
          });
        }

        if (!alreadyBlockedOnSame) {
          this.broadcastEvent('gemini_approval', {
            terminalId,
            decision: 'ESCALATED',
            command: result.command || null,
            reason: result.reason,
            correlationId: block.correlationId,
            sleepMode: this._geminiSleepMode,
            timestamp: Date.now()
          });
        }
      }
    } catch (err) {
      logger.warn('GEMINI_APPROVAL:HANDLER_ERROR', `Approval prompt handler error for ${terminalId}: ${err.message}`);
    }
  }

  // ── Sleep Mode → Gemini --approval-mode (BUG-019) ─────────────────────────────────────
  // Sleep Mode on: every Gemini terminal runs with --approval-mode yolo; off: default.
  // A running Gemini cannot change its launch flag, so a terminal in the wrong mode is
  // restarted with --resume <its own session>, but only while it is idle. A terminal that is
  // working, waiting or on a task is switched when that ends (checked every 2 s).

  _desiredGeminiApprovalMode() {
    return this._geminiSleepMode ? 'yolo' : 'default';
  }

  _logGeminiApprovalMode(terminalId, mode, reason, extra = {}) {
    const summary = `${terminalId}: Gemini approval mode ${mode} (${reason})`;
    logger.info('GEMINI_APPROVAL_MODE', summary, { terminalId, mode, reason, ...extra });
    this.broadcastEvent('workbench_event', {
      level: 'INFO',
      eventType: 'GEMINI_APPROVAL_MODE',
      terminalId,
      mode,
      reason,
      summary,
      ...extra,
      timestamp: Date.now()
    });
  }

  /** Gemini terminals that are running in a different approval mode from the one wanted. */
  _geminiTerminalsInWrongMode() {
    const desired = this._desiredGeminiApprovalMode();
    const out = [];
    for (const inst of this.terminalManager.instances.values()) {
      if (inst.integration !== 'gemini') continue;
      const st = this.terminalManager.getStatus(inst.id);
      if (st?.status === 'RUNNING' && st.approvalMode && st.approvalMode !== desired) out.push(inst.id);
    }
    return out;
  }

  _geminiTerminalIsIdle(id) {
    if (this.intercomService?.getActiveTask?.(id)) return false;
    if (this._geminiApprovalBlocks.has(id)) return false;
    try {
      const state = this.activity ? this.activity.compute(id).state : 'idle';
      return state === 'idle';
    } catch (e) {
      return false;
    }
  }

  /**
   * BUG-035: Safe point check for forced approval mode switch.
   * Safe point requires:
   * 1. activity.titleState is 'ready' (between turns) or 'action' (waiting for approval, tool not run);
   * 2. no output for >= 1.5s;
   * 3. not 'working'.
   */
  _geminiAtSafePoint(id) {
    const act = this.terminalManager.getActivity(id);
    if (!act) return false;
    const titleState = act.titleState;
    if (titleState === 'working') return false;
    if (titleState !== 'ready' && titleState !== 'action') return false;
    // (Apollo) lastOutputAt is real time (the PTY stamps it), so compare with real time. The
    // _now hook only fakes the pending bound; with it here, a test's jump past the bound
    // made every check "quiet".
    const lastOutput = act.lastOutputAt || 0;
    if (Date.now() - lastOutput < 1500) return false;
    return true;
  }

  _reconcileGeminiApprovalModes(reason) {
    const desired = this._desiredGeminiApprovalMode();
    const wrong = this._geminiTerminalsInWrongMode();
    const boundMs = (this.getSleepSwitchMaxWaitMinutes() || 5) * 60 * 1000;
    const now = this._now();

    for (const id of wrong) {
      if (this._geminiModeSwitching.has(id)) continue;
      if (this._geminiTerminalIsIdle(id)) {
        if (this._geminiModePending.has(id)) {
          this._geminiModePending.delete(id);
          this.broadcastEvent('gemini_mode_pending', { terminalId: id, mode: null });
        }
        this._switchGeminiApprovalMode(id, desired, reason).catch((err) => {
          logger.error('GEMINI_APPROVAL_MODE:SWITCH_FAILED', `Could not switch ${id} to ${desired}: ${err.message}`, { terminalId: id });
        });
      } else if (!this._geminiModePending.has(id)) {
        this._geminiModePending.set(id, { since: now, mode: desired, overdue: false, forced: false });
        this._logGeminiApprovalMode(id, desired, `${reason}; waiting for the current turn or task to finish`, { pending: true });
        this.broadcastEvent('gemini_mode_pending', { terminalId: id, mode: desired, since: now, overdue: false });
      } else {
        const info = this._geminiModePending.get(id);
        const elapsed = now - info.since;
        if (elapsed >= boundMs) {
          if (!info.overdue) {
            info.overdue = true;
            logger.info('GEMINI_APPROVAL_MODE:SWITCH_OVERDUE', `Gemini terminal '${id}' pending switch to ${desired} is overdue (${Math.round(elapsed / 1000)}s >= ${Math.round(boundMs / 1000)}s bound)`, {
              terminalId: id,
              mode: desired,
              elapsedMs: elapsed,
              boundMs
            });
            this.broadcastEvent('gemini_mode_pending', { terminalId: id, mode: desired, since: info.since, overdue: true });
          }
          if (this._geminiAtSafePoint(id)) {
            info.forced = true;
            this._geminiModePending.delete(id);
            this.broadcastEvent('gemini_mode_pending', { terminalId: id, mode: null });
            this._geminiApprovalBlocks.delete(id);
            const waitedM = Math.round(elapsed / 60000);
            const act = this.terminalManager.getActivity(id);
            const task = this.intercomService?.getActiveTask(id);
            logger.info('GEMINI_APPROVAL_MODE:FORCED_AFTER_WAIT', `Forcing Gemini approval mode switch for '${id}' to ${desired} after ${Math.round(elapsed / 1000)}s wait`, {
              terminalId: id,
              waitedMs: elapsed,
              titleState: act?.titleState || null,
              task: task?.correlationId || null
            });
            this._switchGeminiApprovalMode(id, desired, `Sleep Mode: forced after ${waitedM}m`).catch((err) => {
              logger.error('GEMINI_APPROVAL_MODE:SWITCH_FAILED', `Could not force switch ${id} to ${desired}: ${err.message}`, { terminalId: id });
            });
          }
        }
      }
    }
    for (const id of [...this._geminiModePending.keys()]) {
      if (!wrong.includes(id)) {
        this._geminiModePending.delete(id);
        this.broadcastEvent('gemini_mode_pending', { terminalId: id, mode: null });
      }
    }
    if (this._geminiModePending.size > 0 && !this._geminiModeTimer) {
      this._geminiModeTimer = setInterval(() => this._reconcileGeminiApprovalModes('turn finished'), 2000);
      this._geminiModeTimer.unref?.();
    } else if (this._geminiModePending.size === 0 && this._geminiModeTimer) {
      clearInterval(this._geminiModeTimer);
      this._geminiModeTimer = null;
    }

    return this._runGeminiHandoffs();
  }

  /** BUG-041 (Apollo): one handoff pass at a time. The pass awaits (the partial-work
   *  capture, the restart), and the 2 s tick must not start a second pass that writes a
   *  second fallback handoff or restarts the terminal twice. Returns the pass, for tests. */
  _runGeminiHandoffs() {
    if (this._geminiHandoffPass) return this._geminiHandoffPass;
    this._geminiHandoffPass = this._reconcileGeminiHandoffs()
      .catch((err) => {
        logger.error('SESSION:HANDOFF_PASS_FAILED', `Handoff check failed: ${err.message}`, { error: err.message });
      })
      .finally(() => { this._geminiHandoffPass = null; });
    return this._geminiHandoffPass;
  }

  _onWorkerSessionThreshold(terminalId, ctx) {
    const task = this.intercomService?.getActiveTask?.(terminalId);
    if (!task || task.state !== 'RUNNING') return;
    if (task.phase === 'working' || task.phase === 'resumed') {
      task.phase = 'handoff_requested';
      task.handoffRequestedAt = this._now();
      task._handoffPromptTyped = false;
      this.store?.addEvent(
        task.correlationId,
        'HANDOFF_REQUESTED',
        'server',
        `Context threshold reached (${ctx.inputTokens || 0} tokens, ${ctx.pct || 0}%); handoff requested`
      );
      this.intercomService?._persist?.();
      this.broadcastEvent?.('task_updated', { task });
    }
  }

  async _reconcileGeminiHandoffs() {
    for (const inst of this.terminalManager.instances.values()) {
      if (inst.integration !== 'gemini') continue;
      const id = inst.id;
      const task = this.intercomService?.getActiveTask?.(id);
      if (!task || task.state !== 'RUNNING') continue;

      const now = this._now();

      // Fallback (3.5): phase 'handoff_requested' and (now - task.handoffRequestedAt >= 10 min OR ctx.pct >= 90)
      if (task.phase === 'handoff_requested') {
        const sess = this.workerSessions?.getActiveSession(id);
        const windows = this.workerSessions?.getContextWindows?.() || {};
        const windowTokens = (sess?.model && windows[sess.model]) || windows.default || 1_000_000;
        const pct = (windowTokens > 0 && sess?.lastInputTokens != null)
          ? Math.round((sess.lastInputTokens / windowTokens) * 100)
          : 0;

        const reqAt = task.handoffRequestedAt || 0;
        const is10m = (now - reqAt >= 10 * 60 * 1000);
        if (is10m || pct >= 90) {
          let partialWork = null;
          try {
            const baseline = this.intercomService?.claimBaselines?.get(task.correlationId) || null;
            partialWork = await capturePartialWorkSinceBaseline(task.cwd, baseline);
          } catch (e) {}

          const lastProgress = (task.progressHistory && task.progressHistory.length > 0)
            ? task.progressHistory[task.progressHistory.length - 1]
            : null;
          const lastMessage = lastProgress
            ? `${lastProgress.step}${lastProgress.message ? ': ' + lastProgress.message : ''}`
            : 'No progress reported yet.';

          const parts = [
            `[Auto-generated handoff]`,
            `Original instructions:\n${task.instructions || ''}`,
            `Last progress report:\n${lastMessage}`
          ];
          if (partialWork?.summary) {
            parts.push(`Work detected since claim:\n${partialWork.summary}`);
          } else if (partialWork?.files && partialWork.files.length > 0) {
            parts.push(`Files modified:\n${partialWork.files.map((f) => f.path || f).join('\n')}`);
          } else {
            parts.push(`Work detected since claim:\nNo modified files detected.`);
          }
          const autoContent = parts.join('\n\n');

          const fromSessionId = sess?.cliSessionId || this.terminalManager?.getStatus?.(id)?.cliSessionId || null;
          const contextTokens = sess?.lastInputTokens || null;

          this.store?.addHandoff?.({
            taskId: task.correlationId,
            fromSessionId,
            toSessionId: null,
            source: 'auto_generated',
            content: autoContent,
            contextTokens
          });

          task.handoffCount = (task.handoffCount || 0) + 1;
          task.phase = 'handoff_written';
          this.store?.addEvent?.(
            task.correlationId,
            'HANDOFF_AUTO_GENERATED',
            'server',
            `Auto-generated handoff created (reason: ${pct >= 90 ? 'pct >= 90%' : '10 min elapsed'})`
          );
          if (!task.humanWaitSince) {
            task.humanWaitSince = now;
            task.pauseReason = 'handoff';
          }
          this.intercomService?._persist?.();
          this.broadcastEvent?.('task_updated', { task });
        }
      }

      // Restart (3.4): phase 'handoff_written' and safe point reached
      if (task.phase === 'handoff_written') {
        if (!this._geminiAtSafePoint(id)) continue;
        if (this._geminiModeSwitching.has(id)) continue;

        // 30 s retry limit
        if (!this._lastHandoffRestartAttempt) this._lastHandoffRestartAttempt = new Map();
        const lastAttempt = this._lastHandoffRestartAttempt.get(id) || 0;
        if (now - lastAttempt < 30000) continue;
        this._lastHandoffRestartAttempt.set(id, now);

        task.phase = 'restarting';
        this.intercomService?._persist?.();
        this.intercomService?.expectReconnect?.(id, 'context handoff');
        this.workerSessions?.retireSession?.(id, 'context_threshold');
        this._releaseAgentPeer(id, 'context handoff', { tasks: 'grace' });

        try {
          await this.terminalManager.restartTerminal(id, {});
        } catch (err) {
          logger.error('SESSION:HANDOFF_RESTART_FAILED', `Failed to restart terminal '${id}' for handoff: ${err.message}`, {
            terminalId: id,
            correlationId: task.correlationId,
            error: err.message
          });
          task.phase = 'handoff_written';
          this.intercomService?._persist?.();
        }
      }
    }
  }

  async _switchGeminiApprovalMode(id, mode, reason) {
    this._geminiModeSwitching.add(id);
    try {
      this._refreshGeminiSession(id);
      if (mode) this.terminalManager.setGeminiApprovalMode(mode);
      const st = this.terminalManager.getStatus(id);
      const sessionId = st?.cliSessionId || null;
      // BUG-018: resume only the terminal's own session, and only if its file still exists
      // with a real user message. Check BEFORE stopping the process. A session nobody typed
      // into is deleted by Gemini when it exits, so that one gets a fresh start instead.
      let resumeSessionId = null;
      if (sessionId && this.cliSessionRegistry.isSessionResumable('gemini', sessionId)) {
        const restored = this.transcriptMirror.restoreGemini(sessionId, this.currentProjectCwd);
        if (restored?.exists !== false) resumeSessionId = sessionId;
      }
      this.intercomService?.expectReconnect(id, 'approval mode switch');
      this._releaseAgentPeer(id, `Switching Gemini approval mode to ${mode}`);
      await this.terminalManager.restartTerminal(id, resumeSessionId ? { resumeSessionId } : {});
      this._recordSessionPairing();
      this._logGeminiApprovalMode(id, mode, reason, {
        resumed: !!resumeSessionId,
        sessionId: resumeSessionId,
        note: resumeSessionId ? `resumed session ${resumeSessionId.slice(0, 8)}` : 'fresh session (nothing to resume)'
      });
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    } finally {
      this._geminiModeSwitching.delete(id);
    }
  }

  /**
   * BUG-037: Refreshes a Gemini terminal's active cliSessionId if it switched sessions via /resume.
   * @param {string} id
   */
  _refreshGeminiSession(id) {
    if (!id) return;
    const inst = this.terminalManager.getInstance(id);
    if (inst?.integration !== 'gemini') return;
    const st = this.terminalManager.getStatus(id);
    if (!st || st.status !== 'RUNNING') return;

    const projectDir = findGeminiProjectDir(this.homeDir, this.currentProjectCwd);
    if (!projectDir) return;

    const others = [];
    for (const otherInst of this.terminalManager.instances.values()) {
      if (otherInst.id === id || otherInst.integration !== 'gemini') continue;
      const otherSt = this.terminalManager.getStatus(otherInst.id);
      if (otherSt && otherSt.status === 'RUNNING') {
        const otherTerm = this.terminalManager.terminals.get(otherInst.id);
        others.push({
          id: otherInst.id,
          logSessionId: otherSt.logSessionId,
          currentSessionId: otherSt.cliSessionId,
          startTime: otherSt.startTime,
          lastResumeHandledAt: otherTerm?.lastResumeHandledAt || 0
        });
      }
    }

    const term = this.terminalManager.terminals.get(id);
    const terminalInfo = {
      id,
      logSessionId: st.logSessionId,
      currentSessionId: st.cliSessionId,
      startTime: st.startTime,
      lastResumeHandledAt: term?.lastResumeHandledAt || 0
    };

    const res = resolveGeminiSwitch({
      projectDir,
      terminal: terminalInfo,
      others,
      now: Date.now()
    });

    if (res.action === 'switch') {
      const oldId = this.terminalManager.switchCliSession(id, res.sessionId, res.resumeAt);
      let bytes = 0;
      try {
        bytes = fs.statSync(res.filePath).size;
      } catch (e) {}
      logger.info('MIRROR:GEMINI_SESSION_SWITCHED', `Gemini terminal '${id}' switched session from ${oldId ? oldId.slice(0, 8) : 'none'} to ${res.sessionId.slice(0, 8)} (${path.basename(res.filePath)})`, {
        terminalId: id,
        from: oldId,
        to: res.sessionId,
        file: res.filePath,
        bytes
      });
      this.workerSessions?.onSessionSwitched(id, oldId, res.sessionId);
      this._recordSessionPairing();
      this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    } else if (res.action === 'ambiguous') {
      // (Apollo) Mark handled only once settled: the next message may still disambiguate it.
      if (res.settled) this.terminalManager.markResumeHandled(id, res.resumeAt);
      if (!this._geminiAmbiguousLogged) this._geminiAmbiguousLogged = new Map();
      if (this._geminiAmbiguousLogged.get(id) === res.resumeAt) return;
      this._geminiAmbiguousLogged.set(id, res.resumeAt);
      logger.warn('MIRROR:GEMINI_SESSION_SWITCH_AMBIGUOUS', `Gemini /resume in terminal '${id}' is ambiguous; refusing to switch session`, {
        terminalId: id,
        candidateIds: res.candidateIds || []
      });
    } else if (res.action === 'refused') {
      this.terminalManager.markResumeHandled(id, res.resumeAt);
      logger.warn('MIRROR:GEMINI_SESSION_SWITCH_REFUSED', `Gemini /resume in terminal '${id}' targeted session owned by running terminal '${res.otherId}'; refusing to switch`, {
        terminalId: id,
        otherId: res.otherId,
        sessionId: res.sessionId
      });
    } else if (res.action === 'none' && res.resumeAt) {
      this.terminalManager.markResumeHandled(id, res.resumeAt);
    }
  }

  /**
   * BUG-040: Detects when a Gemini terminal enters title state 'ready' mid-task without reporting.
   * @param {string} id
   */
  _checkGeminiTurnEnd(id) {
    if (!id) return;
    const inst = this.terminalManager.getInstance(id);
    if (inst?.integration !== 'gemini') return;

    const task = this.intercomService?.getActiveTask?.(id);
    const stall = this._geminiStalls.get(id);
    const act = this.terminalManager.getActivity(id);
    const titleState = act?.titleState || null;
    const titleAt = act?.titleAt || 0;
    const peer = this.intercomService?.activePeers?.get(id);
    const lastToolCallAt = peer?.lastToolCallAt || 0;

    // Clear stall if titleState became working, a tool was called, or task left RUNNING
    if (stall) {
      const taskEnded = !task || task.state !== 'RUNNING';
      const resumedWorking = titleState === 'working' && titleAt > stall.at;
      const toolCalled = lastToolCallAt > stall.at;
      if (taskEnded || resumedWorking || toolCalled) {
        this._geminiStalls.delete(id);
        logger.info('GEMINI:TURN_RESUMED', `Gemini terminal '${id}' resumed activity on task ${stall.task.correlationId}`, {
          terminalId: id,
          task: stall.task.correlationId
        });
        this.broadcastEvent('gemini_turn_resumed', { terminalId: id, task: stall.task.correlationId });
      }
    }

    if (!task || task.state !== 'RUNNING') return;
    // (Apollo) A worker that ended its turn to WAIT is not stalled: it delegated a sub-task
    // (delegate_task returns at once; the report is typed in later, BUG-004) or asked its
    // parent a question. Neither call updates lastToolCallAt, so check them here.
    if (task.adviceStatus === 'PENDING') return;
    if ((this.intercomService.getOpenSubtasks?.(task) || []).length > 0) return;

    // Check stall conditions:
    // (1) task in RUNNING (checked above)
    // (2) titleState === 'ready' for >= 5 s (Date.now() - titleAt >= 5000)
    // (3) titleAt > task.startedAt
    // (4) peer.lastToolCallAt is older than titleAt (!peer?.lastToolCallAt || peer.lastToolCallAt < titleAt)
    const taskStart = task.startedAt || task.claimTime || 0;
    const isReadyStall = (titleState === 'ready') &&
      (Date.now() - titleAt >= 5000) &&
      (titleAt > taskStart) &&
      (!lastToolCallAt || lastToolCallAt < titleAt);

    if (!isReadyStall) return;

    if (task.phase === 'handoff_requested') {
      if (!task._handoffPromptTyped) {
        task._handoffPromptTyped = true;
        const msg = formatHandoffPrompt(task.correlationId);
        this.dispatcher?._enqueue({
          terminalId: id,
          correlationId: task.correlationId,
          kind: 'handoff_prompt',
          message: msg
        });
      }
      return;
    }

    // Extract error text from terminal screen tail (last 2500 chars with ANSI stripped)
    const tail = this.terminalManager.getScreenTail(id, 2500);
    const m = [...tail.matchAll(/✕ \[API Error: ([^\]\n]{1,300})/g)];
    const apiError = m.length > 0 ? m[m.length - 1][1].trim() : null;
    const errorText = apiError ? `API Error: ${apiError}` : 'ended its turn without reporting';

    const currentStall = this._geminiStalls.get(id);
    if (currentStall && currentStall.task.correlationId === task.correlationId) {
      return;
    }

    const wasNudged = !!task._turnNudged;
    const meta = this.terminalManager.getInstance(id);
    const name = meta?.name || meta?.label || id;

    if (wasNudged) {
      // Second stall after nudge: no second nudge; log, notify, and stay waiting
      logger.warn('GEMINI:TURN_STALLED_AGAIN', `Gemini terminal '${id}' stalled again on task ${task.correlationId}: ${errorText}`, {
        terminalId: id,
        task: task.correlationId,
        error: errorText
      });
      this.broadcastEvent('gemini_turn_stalled', { terminalId: id, task: task.correlationId, error: errorText });
      this.osNotifier?.notify({
        title: `${name} stopped while working on a task`,
        body: errorText
      });
      this._geminiStalls.set(id, { task, at: Date.now(), error: errorText, nudged: true });
      return;
    }

    // New stall
    if (apiError) {
      logger.info('GEMINI:TURN_ABORTED', `Gemini terminal '${id}' turn aborted on task ${task.correlationId}: ${errorText}`, {
        terminalId: id,
        task: task.correlationId,
        error: errorText
      });
    } else {
      logger.info('GEMINI:TURN_ENDED_WITHOUT_REPORT', `Gemini terminal '${id}' ended turn without reporting task ${task.correlationId}`, {
        terminalId: id,
        task: task.correlationId,
        error: errorText
      });
    }

    this.broadcastEvent('gemini_turn_stalled', { terminalId: id, task: task.correlationId, error: errorText });
    this.osNotifier?.notify({
      title: `${name} stopped while working on a task`,
      body: errorText
    });

    if (this._geminiSleepMode) {
      const msg = buildTurnNudgeMessage(task, errorText);
      this.dispatcher?._enqueue({
        terminalId: id,
        correlationId: task.correlationId,
        kind: 'turn_nudge',
        message: msg
      });
      task._turnNudged = true;
      this._geminiStalls.set(id, { task, at: Date.now(), error: errorText, nudged: true });
    } else {
      this._geminiStalls.set(id, { task, at: Date.now(), error: errorText, nudged: false });
    }
  }

  /** Called when Sleep Mode changes. */
  _onGeminiSleepModeChanged() {
    const mode = this._desiredGeminiApprovalMode();
    this.terminalManager.setGeminiApprovalMode(mode);
    const reason = this._geminiSleepMode ? 'Sleep Mode turned on' : 'Sleep Mode turned off';
    // A permission prompt already on screen would keep that terminal "waiting" for ever, so it
    // is approved once now (Sleep Mode means: do not wait for the human).
    if (this._geminiSleepMode) {
      for (const [id, blk] of [...this._geminiApprovalBlocks.entries()]) {
        this._geminiApprovalBlocks.delete(id);
        this.terminalManager.write(id, '1\r');
        this.terminalManager.resetOutputWatch(id);
        logger.info('GEMINI_APPROVAL:AUTO_APPROVED', `Approved the prompt already waiting in ${id} because Sleep Mode was turned on`, {
          terminalId: id, command: blk?.command || null, reason: 'sleep-mode-turned-on'
        });
        this.broadcastEvent('gemini_approval', {
          terminalId: id, decision: 'AUTO_APPROVED', command: blk?.command || null,
          reason: 'sleep-mode-turned-on', sleepMode: true, timestamp: Date.now()
        });
      }
    }
    this._reconcileGeminiApprovalModes(reason);
  }

  /**
   * When the workbench itself kills a terminal, its MCP bridge is force-killed too and cannot
   * send a clean disconnect. Mark the peer offline right away so a replacement session can
   * register immediately (instead of hitting ERR_SESSION_CONFLICT for ~15s).
   */
  _releaseAgentPeer(agentId, reason, { tasks = 'fail', error = null } = {}) {
    if (!this.intercomService) return;
    const peer = this.intercomService.activePeers.get(agentId);
    if (!peer || peer.status === 'OFFLINE') return;
    try {
      this.intercomService.disconnectAgent({ agentId, sessionId: peer.sessionId, tasks, error });
      logger.info('INTERCOM:PEER_RELEASED', `Released MCP peer '${agentId}' (${reason})`, { agentId, reason, tasks });
    } catch (e) {
      logger.warn('INTERCOM:PEER_RELEASE_WARN', `Could not release MCP peer '${agentId}': ${e.message}`);
    }
  }

  /** The desktop shell found a new release (ORCHEDEV_UPDATE_AVAILABLE on our stdin). */
  setAvailableUpdate(info) {
    if (!info || typeof info.version !== 'string') return;
    this.availableUpdate = {
      version: info.version.slice(0, 40),
      currentVersion: typeof info.currentVersion === 'string' ? info.currentVersion.slice(0, 40) : APP_VERSION,
      notes: typeof info.notes === 'string' ? info.notes.slice(0, 2000) : ''
    };
    logger.info('UPDATE:AVAILABLE', `OrcheDev ${this.availableUpdate.version} is available`);
    this.broadcastEvent('update_status', this.availableUpdate);
  }

  getAgentApproval() {
    if (this.agentApprovalOverride === 'auto' || this.agentApprovalOverride === 'required') return this.agentApprovalOverride;
    const v = this.store.getSetting('agentApproval', 'auto');
    return v === 'required' ? 'required' : 'auto';
  }

  getAutoCheckUpdates() {
    return this.store ? (this.store.getSetting('updates.autoCheck', true) !== false) : true;
  }

  setAutoCheckUpdates(val) {
    const enabled = !!val;
    if (this.store) {
      this.store.setSetting('updates.autoCheck', enabled);
    }
    this._mirrorUpdateSettings();
  }

  // BUG-028: the Rust shell (src-tauri/src/updates.rs) can't read the database, so the setting is
  // mirrored to <dataDir>/state/update_settings.json. Desktop app only: a dev checkout's cwd is
  // the repo root.
  _mirrorUpdateSettings() {
    if (process.env.ORCHEDEV_DESKTOP !== '1') return;
    const enabled = this.getAutoCheckUpdates();
    try {
      const stateDir = path.join(this.cwd, 'state');
      if (!fs.existsSync(stateDir)) {
        fs.mkdirSync(stateDir, { recursive: true });
      }
      const statePath = path.join(stateDir, 'update_settings.json');
      fs.writeFileSync(statePath, JSON.stringify({
        autoCheck: enabled,
        updatedAt: new Date().toISOString()
      }, null, 2), 'utf8');
    } catch {}
  }

  /** Every agent terminal with its name, CLI, role, process/MCP status, activity and queue. */
  _agentDirectory(selfId = null) {
    const statuses = this.terminalManager.getAllStatuses();
    const peers = new Map(this.intercomService.getPeers().map(p => [p.agentId, p]));
    const activity = this.activity ? this.activity.tick() : {};
    return this.terminalManager.listAgentInstances().map((inst) => {
      const profile = this.terminalManager.profileStore.get(inst.profileId);
      const q = this.intercomService.getQueue(inst.id);
      const peer = peers.get(inst.id);
      return {
        name: inst.name || inst.label,
        id: inst.id,
        cli: profile ? profile.name : inst.profileId,
        role: inst.role,
        canTakeTasks: inst.role !== 'delegator',
        canDelegate: inst.role !== 'worker',
        process: statuses[inst.id] ? statuses[inst.id].status : 'NOT_STARTED',
        mcp: peer ? peer.status : 'OFFLINE',
        folder: peer ? peer.cwd : (statuses[inst.id] ? statuses[inst.id].cwd : null),
        activity: activity[inst.id] ? activity[inst.id].state : null,
        workingOn: q.active ? q.active.correlationId : null,
        queued: q.waiting.length,
        autoRun: inst.autoPickup !== false,
        you: selfId ? inst.id === selfId : undefined
      };
    });
  }

  getSettings() {
    return {
      agentApproval: this.getAgentApproval(),
      agentApprovalLocked: !!this.agentApprovalOverride,
      dbPath: this.store.dbPath,
      persistent: !this.store.isMemory,
      geminiDailyLimit: Number(this.store.getSetting('usage.geminiDailyLimit', 1000)) || 1000,
      maxRamPct: this.resourceGuard ? this.resourceGuard.getCapPct() : 70,
      nodeHeapMb: this.terminalManager ? this.terminalManager.getNodeHeapMb() : 4096,
      strictMcp: this.terminalManager ? this.terminalManager.getStrictMcp() : (this.store ? this.store.getSetting('agents.strictMcp', false) === true : false),
      hibernateMinutes: this.terminalManager ? this.terminalManager.getHibernateMinutes() : (this.store ? Number(this.store.getSetting('agents.hibernateMinutes', 0)) : 0),
      sleepSwitchMaxWaitMinutes: this.getSleepSwitchMaxWaitMinutes(),
      keepAwake: this.keepAwakeService ? this.keepAwakeService.getStatus() : {
        enabled: this.store.getSetting('power.keepAwake', true) !== false,
        held: false,
        reason: null,
        agents: []
      },
      autoCheckUpdates: this.getAutoCheckUpdates(),
      privacyNoticeAcknowledged: this.store ? (this.store.getSetting('notice.privacyAcknowledged', false) === true) : false,
      sessionPolicyGemini: this.store ? this.store.getSetting('agents.sessionPolicy.gemini', 'per_task') : 'per_task',
      sessionPolicyCodex: this.store ? this.store.getSetting('agents.sessionPolicy.codex', 'per_task') : 'per_task',
      sessionPolicyClaude: this.store ? this.store.getSetting('agents.sessionPolicy.claude', 'continue') : 'continue',
      sessionEveryN: this.store ? Number(this.store.getSetting('agents.sessionEveryN', 5)) : 5,
      keepRetiredSessionDays: this.store ? Number(this.store.getSetting('agents.keepRetiredSessionDays', 7)) : 7,
      handoffThresholdPct: this.store ? Number(this.store.getSetting('agents.handoffThresholdPct', 60)) : 60,
      handoffMaxTokens: this.store ? Number(this.store.getSetting('agents.handoffMaxTokens', 400000)) : 400000,
      pauseClockWhileSteering: this.store ? (this.store.getSetting('tasks.pauseClockWhileSteering', true) !== false) : true,
      directPromptRetentionDays: this.store ? (Number.isFinite(Number(this.store.getSetting('privacy.directPromptRetentionDays', 30))) ? Number(this.store.getSetting('privacy.directPromptRetentionDays', 30)) : 30) : 30
    };
  }

  getSleepSwitchMaxWaitMinutes() {
    if (this._sleepSwitchMaxWaitMinutesOverride !== null && this._sleepSwitchMaxWaitMinutesOverride !== undefined) {
      const n = Number(this._sleepSwitchMaxWaitMinutesOverride);
      if (Number.isFinite(n) && n >= 1 && n <= 60) return Math.round(n);
    }
    const raw = this.store ? this.store.getSetting('agents.sleepSwitchMaxWaitMinutes', 5) : 5;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1 && n <= 60 ? Math.round(n) : 5;
  }

  _json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  _isTokenValid(token) {
    if (!token || typeof token !== 'string' || typeof this.sessionToken !== 'string') return false;
    const candBuf = Buffer.from(token.trim());
    const sessBuf = Buffer.from(this.sessionToken);
    if (candBuf.length !== sessBuf.length) return false;
    return crypto.timingSafeEqual(candBuf, sessBuf);
  }

  _isOriginValid(origin, isWebSocket = false) {
    if (!origin) {
      // Browser WebSockets MUST supply an Origin header; reject missing Origin on WebSockets
      return !isWebSocket;
    }
    try {
      const u = new URL(origin);
      const isLoopbackHost = (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
      const isMatchingPort = Number(u.port) === this.allocatedPort;
      return isLoopbackHost && isMatchingPort;
    } catch (e) {
      return false;
    }
  }

  _isAuthenticated(req) {
    const headerToken = req.headers['x-session-token'];
    if (this._isTokenValid(headerToken)) return true;

    const auth = req.headers['authorization'];
    if (auth && typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return this._isTokenValid(auth.slice(7));
    }

    return false;
  }

  _handleUpgrade(req, socket, head) {
    const origin = req.headers['origin'];
    if (!this._isOriginValid(origin, true)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.allocatedPort}`);
    const pathname = parsedUrl.pathname;

    // Check Sec-WebSocket-Protocol for token or allow initial auth message
    let protocolToken = null;
    const protocols = req.headers['sec-websocket-protocol'];
    if (protocols) {
      const parts = protocols.split(',').map(s => s.trim());
      for (const p of parts) {
        if (p.startsWith('token.')) {
          protocolToken = p.slice(6);
        }
      }
    }

    const isProtoAuthed = this._isTokenValid(protocolToken);

    if (pathname === '/ws/terminals' || pathname === '/ws/terminal') {
      this.wssTerminals.handleUpgrade(req, socket, head, (ws) => {
        ws.authenticated = isProtoAuthed;
        ws.terminalId = (parsedUrl.searchParams.get('id') || 'claude').toLowerCase();
        this.wssTerminals.emit('connection', ws, req);
      });
    } else if (pathname === '/ws/events') {
      this.wssEvents.handleUpgrade(req, socket, head, (ws) => {
        ws.authenticated = isProtoAuthed;
        this.wssEvents.emit('connection', ws, req);
      });
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  }

  _setupWebSocketHandlers() {
    // 1. Events WebSocket
    this.wssEvents.on('connection', (ws) => {
      let authTimer = null;

      if (!ws.authenticated) {
        // Allow 3 seconds for initial auth packet
        authTimer = setTimeout(() => {
          if (!ws.authenticated) {
            ws.close(4001, 'Authentication timeout');
          }
        }, 3000);
      } else {
        this.eventSockets.add(ws);
      }

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'auth') {
            if (msg.token === this.sessionToken) {
              ws.authenticated = true;
              if (authTimer) clearTimeout(authTimer);
              this.eventSockets.add(ws);
              ws.send(JSON.stringify({ type: 'auth_success', persistence: 'SESSION_ONLY' }));
              if (this.usage) {
                ws.send(JSON.stringify({ type: 'usage_status', payload: this.usage.snapshot() }));
              }
            } else {
              ws.close(4003, 'Invalid token');
            }
          }
        } catch (e) {}
      });

      ws.on('close', () => {
        if (authTimer) clearTimeout(authTimer);
        this.eventSockets.delete(ws);
      });
    });

    // 2. Terminals WebSocket
    this.wssTerminals.on('connection', (ws) => {
      const terminalId = ws.terminalId;
      let authTimer = null;
      let currentDataHandler = null;
      let currentExitHandler = null;
      let isAttached = false;

      const setupPtyForwarding = () => {
        if (isAttached) return;
        if (this.blankStart && !this.activeWorkspaceId) {
          logger.warn('TERMINAL:BLANK_START_REJECT', `Terminal connection '${terminalId}' rejected: no workspace is open`);
          const sendErr = () => {
            try {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: 'error',
                  message: 'No workspace open',
                  code: 'ERR_NO_WORKSPACE'
                }));
                ws.close(4009, 'No workspace open');
              }
            } catch (e) {}
          };
          if (ws.readyState === WebSocket.OPEN) {
            setTimeout(sendErr, 25);
          } else {
            ws.once('open', () => setTimeout(sendErr, 25));
          }
          return;
        }
        isAttached = true;

        currentDataHandler = (output) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'output', data: output }));
          }
        };

        currentExitHandler = (exitCode, signal) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'exit', exitCode, signal }));
          }
          this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        };

        // Start or attach to existing terminal with scrollback replay
        try {
          this.terminalManager.startTerminal(terminalId, {}, currentDataHandler, currentExitHandler);
          this._recordSessionPairing();
          this._scheduleWorkspaceAutoSave();
        } catch (err) {
          isAttached = false;
          logger.error('TERMINAL:START_FAILED', `Failed to start terminal '${terminalId}': ${err.message}`, {
            terminalId,
            error: err.message
          });
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'error', message: err.message, code: err.code || 'ERR_TERMINAL_START' }));
            ws.close(4004, 'Terminal unavailable');
          }
          currentDataHandler = null;
          currentExitHandler = null;
        }
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
      };

      if (!ws.authenticated) {
        authTimer = setTimeout(() => {
          if (!ws.authenticated) {
            ws.close(4001, 'Authentication timeout');
          }
        }, 3000);
      } else {
        setupPtyForwarding();
      }

      ws.on('message', (msgData) => {
        try {
          const msg = JSON.parse(msgData.toString());
          if (msg.type === 'auth') {
            if (msg.token === this.sessionToken) {
              ws.authenticated = true;
              if (authTimer) clearTimeout(authTimer);
              if (!isAttached) {
                setupPtyForwarding();
              }
            } else {
              ws.close(4003, 'Invalid token');
            }
            return;
          }

          if (!ws.authenticated) return;

          if (msg.type === 'input' && typeof msg.data === 'string') {
            if (!isAttached) return;
            this.directPrompts?.noteUserKeystrokes(terminalId, msg.data);
            this.terminalManager.write(terminalId, msg.data);
          } else if (msg.type === 'resize' && msg.cols && msg.rows) {
            this.terminalManager.resize(terminalId, msg.cols, msg.rows);
          }
        } catch (e) {}
      });

      ws.on('close', () => {
        if (authTimer) clearTimeout(authTimer);
        this._recordSessionPairing();
        if (currentDataHandler || currentExitHandler) {
          this.terminalManager.detachListener(terminalId, currentDataHandler, currentExitHandler);
        }
      });
    });
  }

  async _handleHttp(req, res) {
    const rawUrl = req.url || '';
    if (rawUrl.includes('..') || /%2e%2e/i.test(rawUrl)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden: Path Traversal Denied');
    }

    const origin = req.headers['origin'];
    if (origin && !this._isOriginValid(origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden: Invalid Origin');
    }

    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.allocatedPort}`);
    const pathname = parsedUrl.pathname;

    // REST API handling
    if (pathname.startsWith('/api/')) {
      return this._handleRestApi(req, res, pathname, parsedUrl);
    }

    // Static Assets serving
    return this._serveStatic(req, res, pathname);
  }

  async _handleRestApi(req, res, pathname, parsedUrl) {
    // Health endpoint is public for loopback probe
    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
    }

    // All other /api/ endpoints require valid session token
    if (!this._isAuthenticated(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized: Invalid or missing X-Session-Token' }));
    }

    if (pathname === '/api/skills' || pathname.startsWith('/api/skills/')) {
      return this.globalSkills.handle(req, res, pathname.slice('/api/skills'.length));
    }

    // 1. Session verification
    if (pathname === '/api/session/verify' && req.method === 'GET') {
      const activeWorkspace = this.activeWorkspaceId ? this.store.getWorkspace(this.activeWorkspaceId) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        authenticated: true,
        persistence: 'SESSION_ONLY',
        projectCwd: this.currentProjectCwd,
        appDir: this.cwd,
        allowedRoots: this.workspaceAuth ? this.workspaceAuth.getAllowedRoots() : [this.cwd],
        activeWorkspaceId: this.activeWorkspaceId,
        activeWorkspace,
        blankStart: this.blankStart,
        terminals: this.terminalManager.getAllStatuses(),
        settings: this.getSettings(),
        geminiSleepMode: this._geminiSleepMode,
        activity: this.activity ? this.activity.tick() : {},
        usage: this.usage ? this.usage.snapshot() : null,
        desktop: process.env.ORCHEDEV_DESKTOP === '1',
        version: APP_VERSION,
        availableUpdate: this.availableUpdate
      }));
    }

    // Gemini Sleep Mode: human-operated toggle that switches Gemini terminals to
    // --approval-mode yolo (on) or default (off). See the _geminiSleepMode field comment in
    // the constructor and _onGeminiSleepModeChanged().
    if (pathname === '/api/gemini/sleep-mode' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ enabled: this._geminiSleepMode }));
    }

    if (pathname === '/api/gemini/sleep-mode' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        if (typeof data.enabled !== 'boolean') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: '"enabled" boolean is required' }));
        }

        const previous = this._geminiSleepMode;
        this._geminiSleepMode = data.enabled;

        if (previous !== this._geminiSleepMode) {
          logger.info(
            this._geminiSleepMode ? 'GEMINI_SLEEP_MODE:ENABLED' : 'GEMINI_SLEEP_MODE:DISABLED',
            `Gemini sleep mode ${this._geminiSleepMode ? 'enabled' : 'disabled'} by human operator`,
            { enabled: this._geminiSleepMode }
          );
          this.broadcastEvent('gemini_sleep_mode_changed', {
            enabled: this._geminiSleepMode,
            timestamp: Date.now()
          });
          this._onGeminiSleepModeChanged();
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ enabled: this._geminiSleepMode }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
    }

    // Workspace Project Directory Endpoints
    if (pathname === '/api/workspace' && req.method === 'GET') {
      const activeWorkspace = this.activeWorkspaceId ? this.store.getWorkspace(this.activeWorkspaceId) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        projectCwd: this.currentProjectCwd,
        appDir: this.cwd,
        allowedRoots: this.workspaceAuth ? this.workspaceAuth.getAllowedRoots() : [this.cwd],
        activeWorkspaceId: this.activeWorkspaceId,
        activeWorkspace,
        blankStart: this.blankStart
      }));
    }

    if (pathname === '/api/workspace/select' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const rawPath = data.path;
        if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('%00')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Valid directory path is required without null bytes' }));
        }
        const resolved = path.resolve(rawPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Directory does not exist or is inaccessible: ${resolved}` }));
        }

        const realResolved = fs.realpathSync(resolved);
        const sameFolder = !path.relative(this.currentProjectCwd, realResolved);
        if (data.retryFailed && !sameFolder) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'The working folder has changed. Retry cancelled.' }));
        }
        if (sameFolder && !(data.retryFailed === true && data.restartTerminals === true && this._failedFolderRestarts?.size)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ projectCwd: this.currentProjectCwd }));
        }
        if (!this.workspaceAuth.addAllowedRoot(realResolved)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Directory is not allowed as a workspace root' }));
        }
        // Only the confirmed UI switch opts into interrupting existing sessions.
        const running = data.restartTerminals === true
          ? Object.entries(this.terminalManager.getAllStatuses()).filter(([id, term]) =>
            sameFolder ? this._failedFolderRestarts.has(id) && term.status !== 'RUNNING' : term.status === 'RUNNING')
          : [];
        const failed = new Set();
        this._failedFolderRestarts = failed;
        if (running.length) this._recordSessionPairing();
        if (this.intercomService) {
          this.intercomService.addAllowedRoot(realResolved);
        }
        this.currentProjectCwd = realResolved;
        this.cliSessionRegistry = new CliSessionRegistry({ cwd: realResolved, homeDir: this.homeDir });
        this.terminalManager.setProjectCwd(realResolved);
        this.coordinatorService.setProjectCwd(realResolved);
        const warnings = [];
        for (const [id, { cols, rows }] of running) {
          try {
            this._releaseAgentPeer(id, 'Working folder changed');
            this.activity?.clear(id);
            await this.terminalManager.restartTerminal(id, { cwd: realResolved, cols, rows });
          } catch (err) {
            failed.add(id);
            warnings.push('Failed to restart ' + id + ': ' + err.message);
          }
        }
        if (running.length) {
          this._recordSessionPairing();
          this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        }
        this._scheduleWorkspaceAutoSave();
        this.broadcastEvent('workspace_changed', { projectCwd: realResolved });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ projectCwd: realResolved, warnings }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/workspace/browse' && req.method === 'POST') {
      try {
        const selectedPath = await openFolderPicker();
        if (!selectedPath) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ cancelled: true, projectCwd: this.currentProjectCwd }));
        }

        const resolved = path.resolve(selectedPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Selected directory is invalid: ${resolved}` }));
        }

        const realResolved = fs.realpathSync(resolved);
        // Picking a directory only previews it. Confirmation uses /workspace/select.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ projectCwd: realResolved }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // Workspaces API (Saved Workspaces)
    if (pathname === '/api/workspaces' && req.method === 'GET') {
      const workspaces = this.store.listWorkspaces();
      const lastOpened = [...workspaces].filter(w => w.lastOpenedAt).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
      const lastOpenedId = lastOpened ? lastOpened.id : null;
      const enriched = workspaces.map(w => ({
        ...w,
        isLastOpened: w.id === lastOpenedId,
        isActive: w.id === this.activeWorkspaceId
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        workspaces: enriched,
        activeId: this.activeWorkspaceId,
        lastOpenedId
      }));
    }

    if (pathname === '/api/workspaces' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res, 65536);
        const data = JSON.parse(body || '{}');
        const rawName = data.name;
        if (!rawName || typeof rawName !== 'string' || !rawName.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Workspace name is required and cannot be empty', code: 'ERR_INVALID_NAME' }));
        }
        const cleanName = rawName.trim();
        if (cleanName.length > 64) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Workspace name must be between 1 and 64 characters', code: 'ERR_INVALID_NAME' }));
        }
        if (/[\x00-\x1f\x7f]/.test(cleanName)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Workspace name contains invalid characters', code: 'ERR_INVALID_NAME' }));
        }

        // Validate root directory (defaults to currentProjectCwd)
        const rawRootDir = data.rootDir || this.currentProjectCwd;
        if (!rawRootDir || typeof rawRootDir !== 'string' || rawRootDir.includes('\0') || rawRootDir.includes('%00')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Valid directory path is required without null bytes', code: 'ERR_INVALID_DIRECTORY' }));
        }
        const resolved = path.resolve(rawRootDir);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Directory does not exist or is inaccessible: ${resolved}`, code: 'ERR_DIRECTORY_NOT_FOUND' }));
        }
        const realRootDir = fs.realpathSync(resolved);
        this.workspaceAuth.addAllowedRoot(realRootDir);
        if (this.intercomService) {
          this.intercomService.addAllowedRoot(realRootDir);
        }

        // Check uniqueness by name
        const existing = this.store.getWorkspaceByName(cleanName);
        if (existing && !data.overwrite) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Workspace named '${cleanName}' already exists`, code: 'ERR_WORKSPACE_EXISTS' }));
        }

        const id = existing ? existing.id : `ws_${slugify(cleanName).slice(0, 30) || 'workspace'}_${crypto.randomBytes(3).toString('hex')}`;
        // Only Save As explicitly requests a copy of the live layout.
        const terminals = data.empty === false ? this._snapshotTerminals(realRootDir) : [];
        // A different project root must not inherit the previous project's running directories.
        if (path.relative(this.currentProjectCwd, realRootDir)) {
          for (const terminal of terminals) terminal.cwd = realRootDir;
        }

        const saved = this.store.saveWorkspace({
          id,
          name: cleanName,
          rootDir: realRootDir,
          terminals,
          createdAt: existing ? existing.createdAt : Date.now(),
          updatedAt: Date.now(),
          lastOpenedAt: existing ? existing.lastOpenedAt : null
        });

        const status = existing ? 200 : 201;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ workspace: saved }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: 'ERR_INVALID_BODY' }));
      }
    }

    if (pathname === '/api/workspaces/close' && req.method === 'POST') {
      try {
        await this._closeWorkspace();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message }));
      }
    }

    const wsTasksMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/tasks$/);
    if (wsTasksMatch && req.method === 'GET') {
      const wsId = decodeURIComponent(wsTasksMatch[1]);
      const ws = this.store.getWorkspace(wsId);
      if (!ws) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Workspace '${wsId}' not found`, code: 'ERR_WORKSPACE_NOT_FOUND' }));
      }
      const storedTasks = this.store.listTasksForWorkspace(wsId);
      const fullTasks = storedTasks.map(t => {
        const live = this.intercomService?.delegations.get(t.correlationId);
        return live ? { ...t, ...live } : t;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tasks: fullTasks, workspaceId: wsId }));
    }

    const wsOpenMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/open$/);
    if (wsOpenMatch && req.method === 'POST') {
      const wsId = decodeURIComponent(wsOpenMatch[1]);
      try {
        const result = await this._openWorkspace(wsId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (err) {
        const code = err.statusCode || (err.code === 'ERR_DIRECTORY_NOT_FOUND' || err.code === 'ERR_WORKSPACE_EXISTS' ? 409 : 400);
        res.writeHead(code, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message, code: err.code || 'ERR_OPEN_FAILED' }));
      }
    }

    const wsIdMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
    if (wsIdMatch && req.method === 'GET') {
      const wsId = decodeURIComponent(wsIdMatch[1]);
      const ws = this.store.getWorkspace(wsId);
      if (!ws) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Workspace '${wsId}' not found`, code: 'ERR_WORKSPACE_NOT_FOUND' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ workspace: ws }));
    }

    if (wsIdMatch && req.method === 'PUT') {
      const wsId = decodeURIComponent(wsIdMatch[1]);
      const ws = this.store.getWorkspace(wsId);
      if (!ws) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Workspace '${wsId}' not found`, code: 'ERR_WORKSPACE_NOT_FOUND' }));
      }
      try {
        const body = await this._readBody(req, res, 65536);
        const data = JSON.parse(body || '{}');

        if (data.name !== undefined) {
          const rawName = String(data.name || '').trim();
          if (!rawName || rawName.length > 64) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Workspace name must be between 1 and 64 characters', code: 'ERR_INVALID_NAME' }));
          }
          if (/[\x00-\x1f\x7f]/.test(rawName)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Workspace name contains invalid characters', code: 'ERR_INVALID_NAME' }));
          }
          const conflict = this.store.getWorkspaceByName(rawName);
          if (conflict && conflict.id !== wsId) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Workspace named '${rawName}' already exists`, code: 'ERR_WORKSPACE_EXISTS' }));
          }
          ws.name = rawName;
        }

        if (data.rootDir !== undefined) {
          const rawRootDir = data.rootDir;
          if (!rawRootDir || typeof rawRootDir !== 'string' || rawRootDir.includes('\0') || rawRootDir.includes('%00')) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Valid directory path is required without null bytes', code: 'ERR_INVALID_DIRECTORY' }));
          }
          const resolved = path.resolve(rawRootDir);
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Directory does not exist or is inaccessible: ${resolved}`, code: 'ERR_DIRECTORY_NOT_FOUND' }));
          }
          const realRootDir = fs.realpathSync(resolved);
          this.workspaceAuth.addAllowedRoot(realRootDir);
          if (this.intercomService) {
            this.intercomService.addAllowedRoot(realRootDir);
          }
          ws.rootDir = realRootDir;
        }

        if (data.snapshot === true) {
          ws.terminals = this._snapshotTerminals();
        }

        ws.updatedAt = Date.now();
        const updated = this.store.saveWorkspace(ws);
        if (this.activeWorkspaceId === wsId) {
          this.broadcastEvent('workspace_changed', { projectCwd: ws.rootDir, activeWorkspace: updated });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ workspace: updated }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: 'ERR_INVALID_BODY' }));
      }
    }

    if (wsIdMatch && req.method === 'DELETE') {
      const wsId = decodeURIComponent(wsIdMatch[1]);
      const ws = this.store.getWorkspace(wsId);
      if (!ws) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Workspace '${wsId}' not found`, code: 'ERR_WORKSPACE_NOT_FOUND' }));
      }
      this.store.deleteWorkspace(wsId);
      if (this.activeWorkspaceId === wsId) {
        this.activeWorkspaceId = null;
        this.store.setActiveWorkspace(null);
        if (this.intercomService) this.intercomService.setActiveWorkspaceId(null);
        this.broadcastEvent('workspace_closed', { timestamp: Date.now() });
        this.broadcastEvent('workspace_changed', { projectCwd: this.cwd, activeWorkspace: null });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true }));
    }

    // 2. Terminal profiles (plug-and-play presets + persisted custom profiles)
    if (pathname === '/api/terminal-profiles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ profiles: this.terminalManager.profileStore.list() }));
    }

    if (pathname === '/api/terminal-profiles' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res, 65536);
        const data = JSON.parse(body);
        const profile = this.terminalManager.profileStore.add(data);
        this.broadcastEvent('terminal_profiles', { profiles: this.terminalManager.profileStore.list() });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ profile }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code || 'ERR_INVALID_PROFILE' }));
      }
    }

    const profileDeleteMatch = pathname.match(/^\/api\/terminal-profiles\/([a-z0-9-]+)$/);
    if (profileDeleteMatch && req.method === 'DELETE') {
      try {
        const removed = this.terminalManager.profileStore.remove(profileDeleteMatch[1]);
        if (!removed) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Profile not found' }));
        }
        this.broadcastEvent('terminal_profiles', { profiles: this.terminalManager.profileStore.list() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ removed: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
    }

    // 3. Terminals status
    if (pathname === '/api/terminals' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(this.terminalManager.getAllStatuses()));
    }

    // 3a. Open a new terminal instance from a profile (spawned when its tab connects)
    if (pathname === '/api/terminals' && req.method === 'POST') {
      try {
        if (this.blankStart && !this.activeWorkspaceId) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'No workspace open', code: 'ERR_NO_WORKSPACE' }));
        }
        const body = await this._readBody(req, res, 65536);
        const data = JSON.parse(body || '{}');
        const instance = this.terminalManager.createInstance({
          profileId: typeof data.profileId === 'string' ? data.profileId.trim().toLowerCase() : '',
          name: typeof data.name === 'string' ? data.name : null,
          label: data.label
        });
        this._scheduleWorkspaceAutoSave();
        const status = this.terminalManager.getStatus(instance.id);
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(status));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        const code = e instanceof TerminalInstanceError ? e.status : 400;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code || 'ERR_INVALID_PARAMETERS' }));
      }
    }

    // 3a-2. Suggest a free name for a new terminal
    if (pathname === '/api/terminals/suggest-name' && req.method === 'GET') {
      const profile = this.terminalManager.profileStore.get(String(parsedUrl.searchParams.get('profileId') || ''));
      return this._json(res, 200, { name: this.terminalManager.suggestName(profile ? profile.name : 'Agent') });
    }

    // 3a-3. Rename a terminal (any terminal, including the primary ones)
    const renameMatch = pathname.match(/^\/api\/terminals\/([a-z0-9-]+)\/rename$/);
    if (renameMatch && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res, 4096) || '{}');
        const inst = this.terminalManager.renameInstance(renameMatch[1], data.name);
        this._scheduleWorkspaceAutoSave();
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        this.broadcastEvent('peer_status', this.intercomService.getPeers().map(peer => {
          const i = this.terminalManager.getInstance(peer.agentId);
          return i ? { ...peer, name: i.name, label: i.label, profileId: i.profileId, role: i.role } : peer;
        }));
        return this._json(res, 200, { id: inst.id, name: inst.name });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        const code = e instanceof TerminalInstanceError ? e.status : 400;
        return this._json(res, code, { error: e.message, code: e.code || 'ERR_INVALID_PARAMETERS' });
      }
    }

    // 3b. Close (terminate + remove) a non-primary terminal instance
    const termDeleteMatch = pathname.match(/^\/api\/terminals\/([a-z0-9-]+)$/);
    if (termDeleteMatch && req.method === 'DELETE') {
      const termId = termDeleteMatch[1];
      try {
        await this.terminalManager.removeInstance(termId);
        this._scheduleWorkspaceAutoSave();
        this._releaseAgentPeer(termId, 'Terminal closed by user');
        this.activity?.clear(termId);
        this.usage?.forgetTerminal(termId);
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ removed: true, id: termId }));
      } catch (e) {
        const code = e instanceof TerminalInstanceError ? e.status : 400;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
    }

    // 3c. Terminal lifecycle control
    const termActionMatch = pathname.match(/^\/api\/terminals\/([a-zA-Z0-9_-]+)\/(start|restart|terminate|clear|wake)$/);
    if (termActionMatch && req.method === 'POST') {
      const termId = termActionMatch[1].toLowerCase();
      const action = termActionMatch[2];

      if (!this.terminalManager.hasInstance(termId)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Unknown terminal '${termId}'`, code: 'ERR_UNKNOWN_TERMINAL' }));
      }

      if (this.blankStart && !this.activeWorkspaceId && (action === 'start' || action === 'restart' || action === 'wake')) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'No workspace open', code: 'ERR_NO_WORKSPACE' }));
      }

      // Over the memory limit no NEW terminal starts. A restart of a running terminal frees
      // memory, so it stays allowed (it is the banner's suggested fix).
      if (action === 'start' && this.resourceGuard?.isCapped && this.terminalManager.getStatus(termId)?.status !== 'RUNNING') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: `${this.resourceGuard.describe()} Close or restart a terminal first.`,
          code: 'ERR_RAM_CAP'
        }));
      }

      try {
        logger.info('API:TERMINAL_ACTION_REQUEST', `Terminal ${termId} action requested: ${action}`, {
          terminalId: termId,
          action,
          currentProjectCwd: this.currentProjectCwd
        });

        if (action === 'wake') {
          await this.terminalManager.wakeTerminal(termId, 'user requested wake');
          this._recordSessionPairing();
          this._scheduleWorkspaceAutoSave();
        } else if (action === 'start') {
          if (this.terminalManager.isHibernating(termId)) {
            await this.terminalManager.wakeTerminal(termId, 'user started terminal');
          } else {
            this.terminalManager.startTerminal(termId);
          }
          this._recordSessionPairing();
          this._scheduleWorkspaceAutoSave();
        } else if (action === 'restart') {
          this._releaseAgentPeer(termId, 'Terminal restarted by user');
          this._recordSessionPairing();
          await this.terminalManager.restartTerminal(termId);
          this._recordSessionPairing();
          this._scheduleWorkspaceAutoSave();
        } else if (action === 'terminate') {
          this._recordSessionPairing();
          await this.terminalManager.terminate(termId);
          this._releaseAgentPeer(termId, 'Terminal terminated by user');
        } else if (action === 'clear') {
          this.terminalManager.clearScrollback(termId);
        }

        const status = this.terminalManager.getStatus(termId);
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());

        logger.info('API:TERMINAL_ACTION_SUCCESS', `Terminal ${termId} action '${action}' completed. Status: ${status.status}, PID: ${status.pid}, CWD: ${status.cwd}`, {
          terminalId: termId,
          action,
          status
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(status));
      } catch (err) {
        logger.error('API:TERMINAL_ACTION_ERROR', `Terminal ${termId} action '${action}' failed: ${err.message}`, {
          terminalId: termId,
          action,
          error: err.message
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 3b. CLI session history: Claude sessions are the primary unit; a Gemini session
    // Claude delegated to is merged under its paired Claude session rather than listed
    // Lists all saved CLI conversation sessions for this project, and the available agent terminals
    if (pathname === '/api/sessions' && req.method === 'GET') {
      try {
        const currentSessions = {};
        const terminals = [];
        for (const inst of this.terminalManager.instances.values()) {
          if (inst.integration && inst.integration !== 'none') {
            const st = this.terminalManager.getStatus(inst.id);
            const activeTask = this.intercomService?.getActiveTask?.(inst.id);
            if (st?.status === 'RUNNING' && st?.cliSessionId) {
              currentSessions[st.cliSessionId] = inst.id;
            }
            terminals.push({
              id: inst.id,
              name: inst.name || inst.label || inst.id,
              integration: inst.integration,
              status: st?.status || 'STOPPED',
              busy: !!activeTask,
              currentSessionId: st?.cliSessionId || null
            });
          }
        }
        const sessions = await this.cliSessionRegistry.list(null, { currentSessions });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ sessions, terminals }));
      } catch (err) {
        logger.warn('API:SESSIONS_LIST_ERROR', `Failed to build session list: ${err.message}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ sessions: [], terminals: [] }));
      }
    }

    if (pathname === '/api/sessions/preflight' && req.method === 'POST') {
      try {
        const bodyStr = await this._readBody(req, res);
        const { sessionId, agent, expectedFiles = [], hydrate = false } = JSON.parse(bodyStr || '{}');

        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'sessionId is required' }));
        }

        const preflight = await this.transcriptMirror.checkPreflight({
          sessionId,
          agent,
          expectedFiles,
          hydrate,
          projectCwd: this.currentProjectCwd
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(preflight));
      } catch (err) {
        logger.error('API:SESSION_PREFLIGHT_ERROR', `Preflight check failed: ${err.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    if (pathname === '/api/sessions/resume' && req.method === 'POST') {
      try {
        if (this.blankStart && !this.activeWorkspaceId) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'No workspace open', code: 'ERR_NO_WORKSPACE' }));
        }

        const body = await this._readBody(req, res);
        const data = JSON.parse(body || '{}');

        // New single-session resume format: { agent, sessionId, terminalId?, force? }
        if (data.agent || data.sessionId) {
          const agent = typeof data.agent === 'string' ? data.agent.trim().toLowerCase() : '';
          const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
          const force = data.force === true;

          if (!['claude', 'gemini', 'codex'].includes(agent)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: "agent must be 'claude', 'gemini', or 'codex'" }));
          }

          if (!sessionId || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Valid sessionId is required' }));
          }

          let targetId = data.terminalId ? String(data.terminalId).trim() : null;
          let targetInst = null;

          if (targetId) {
            targetInst = this.terminalManager.getInstance(targetId);
            if (!targetInst || targetInst.integration !== agent) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: `Terminal '${targetId}' does not have integration '${agent}'` }));
            }
          } else {
            // Find terminals with this integration
            const matching = [];
            for (const inst of this.terminalManager.instances.values()) {
              if (inst.integration === agent) matching.push(inst);
            }
            if (matching.length === 0) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: `Open a ${agent} terminal first`, code: 'ERR_NO_TERMINAL' }));
            }
            // Pick first free terminal, else first matching
            const free = matching.find(inst => !this.intercomService?.getActiveTask?.(inst.id));
            targetInst = free || matching[0];
            targetId = targetInst.id;
          }

          const currentStatus = this.terminalManager.getStatus(targetId);
          if (currentStatus?.status === 'RUNNING' && currentStatus?.cliSessionId === sessionId) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: `Terminal '${targetInst?.name || targetId}' is already running this session`,
              code: 'ERR_SESSION_CURRENT',
              terminalId: targetId
            }));
          }

          const activeTask = this.intercomService?.getActiveTask?.(targetId);
          if (activeTask && !force) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: `Terminal '${targetInst.name || targetId}' is busy with a task`,
              code: 'ERR_TERMINAL_BUSY',
              terminalId: targetId
            }));
          }

          // Pre-check the session exists and has >= 1 user message before terminating anything
          const isResumable = this.cliSessionRegistry.isSessionResumable(agent, sessionId);
          if (!isResumable) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: 'That session no longer exists',
              code: 'ERR_SESSION_NOT_FOUND',
              sessionId
            }));
          }

          logger.info('API:SESSION_RESUME_REQUEST', `Resuming ${agent} session ${sessionId} in terminal '${targetId}'`, { agent, sessionId, targetId, force });

          if (agent === 'claude') {
            const resClaude = this.transcriptMirror.restoreClaude(sessionId, this.currentProjectCwd);
            if (!resClaude.exists) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'That session no longer exists', code: 'ERR_SESSION_NOT_FOUND' }));
            }
          } else if (agent === 'gemini') {
            const resGemini = this.transcriptMirror.restoreGemini(sessionId, this.currentProjectCwd);
            if (!resGemini.exists) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'That session no longer exists', code: 'ERR_SESSION_NOT_FOUND' }));
            }
          }

          await this.terminalManager.restartTerminal(targetId, { resumeSessionId: sessionId, cwd: this.currentProjectCwd });
          this._recordSessionPairing();

          this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            ok: true,
            terminalId: targetId,
            agent,
            status: this.terminalManager.getStatus(targetId)
          }));
        }

        // Legacy paired resume: { claudeSessionId, geminiSessionId }
        const { claudeSessionId, geminiSessionId } = data;
        if (!claudeSessionId && !geminiSessionId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'agent/sessionId or claudeSessionId/geminiSessionId is required' }));
        }

        logger.info('API:SESSION_RESUME_REQUEST', 'Resuming session', { claudeSessionId, geminiSessionId });

        // Resume whichever side(s) this session actually has -- one click restores the
        // whole work session, not just the terminal the user happened to click from.
        if (claudeSessionId) {
          const resClaude = this.transcriptMirror.restoreClaude(claudeSessionId, this.currentProjectCwd);
          if (!resClaude.exists) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Claude session ${claudeSessionId} transcript not found locally or in mirrored sessions` }));
          }
          await this.terminalManager.restartTerminal('claude', { resumeSessionId: claudeSessionId });
        }
        if (geminiSessionId) {
          const resGemini = this.transcriptMirror.restoreGemini(geminiSessionId, this.currentProjectCwd);
          if (!resGemini.exists) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Gemini session ${geminiSessionId} chat not found locally or in mirrored sessions` }));
          }
          await this.terminalManager.restartTerminal('gemini', { resumeSessionId: geminiSessionId });
        }
        this._recordSessionPairing();

        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          claude: claudeSessionId ? this.terminalManager.getStatus('claude') : null,
          gemini: geminiSessionId ? this.terminalManager.getStatus('gemini') : null
        }));
      } catch (err) {
        logger.error('API:SESSION_RESUME_ERROR', `Session resume failed: ${err.message}`, { error: err.message });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 4. Tasks API (Unified Intercom Delegation Pipeline with Single-Agent Support)
    if (pathname === '/api/tasks' && req.method === 'GET') {
      const allDelegations = this.intercomService.getAllDelegations();
      const coordTasks = this.coordinatorService ? this.coordinatorService.getAllTasks() : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        persistence: 'DURABLE',
        tasks: [...allDelegations, ...coordTasks]
      }));
    }

    if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/handoffs')) {
      const match = pathname.match(/^\/api\/tasks\/([^/]+)\/handoffs$/);
      if (match) {
        const taskId = decodeURIComponent(match[1]);
        const handoffs = this.store ? this.store.listHandoffs(taskId) : [];
        return this._json(res, 200, handoffs);
      }
    }

    if (pathname === '/api/tasks' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        if (!data.prompt || typeof data.prompt !== 'string' || !data.prompt.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'prompt is required' }));
        }

        // By default, all tasks route through Intercom delegation pipeline with human approval.
        // Direct headless execution is only triggered if requiresApproval is explicitly false or headless: true.
        const isIntercomDelegation = data.requiresApproval !== false && !data.headless;

        if (isIntercomDelegation) {
          let targetAgent = typeof data.targetAgent === 'string' && data.targetAgent.trim()
            ? data.targetAgent.trim().toLowerCase()
            : 'gemini';
          // Legacy alias: the removed headless workflow now routes to the visible Gemini session
          if (targetAgent === 'claude_gemini_workflow') targetAgent = 'gemini';
          const targetInstance = this.terminalManager.resolveAgent(targetAgent) || this.terminalManager.getInstance(targetAgent);
          if (targetInstance) targetAgent = targetInstance.id;
          if (!targetInstance || !targetInstance.integration || targetInstance.integration === 'none') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: 'ERR_UNKNOWN_TARGET_AGENT',
              message: `Target agent '${targetAgent}' is not an open agent terminal with workbench integration`
            }));
          }

          const task = this.intercomService.createDelegation({
            fromAgent: 'user',
            toAgent: targetAgent,
            plan: `User Task: ${data.prompt.trim()}`,
            instructions: data.prompt.trim(),
            cwd: data.cwd || this.currentProjectCwd,
            correlationId: data.correlationId,
            requiresApproval: true,
            approvalTimeoutMs: data.approvalTimeoutMs || data.timeoutMs || null,
            claimTimeoutMs: data.claimTimeoutMs || null,
            executionTimeoutMs: data.executionTimeoutMs || data.timeoutMs || null
          });

          res.writeHead(201, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            message: 'Task accepted into approval pipeline',
            task
          }));
        }

        // Direct single-agent execution (legacy; hidden background clients) — opt-in only
        if (!this.allowHeadless) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            error: 'ERR_HEADLESS_DISABLED',
            message: 'Direct headless execution is disabled. Tasks must go through the human approval pipeline to a visible terminal session.'
          }));
        }

        const task = this.coordinatorService.createTask({
          correlationId: data.correlationId,
          targetAgent: data.targetAgent,
          prompt: data.prompt,
          cwd: data.cwd || this.currentProjectCwd
        });

        const defaultTimeout = 45000;
        this.coordinatorService.dispatchTask(task, data.timeoutMs || defaultTimeout).catch((err) => {
          console.error(`[Task Execution Error ${task.correlationId}]`, err.message);
        });

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          message: 'Task accepted and scheduled',
          task: this.coordinatorService.getTask(task.correlationId)
        }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        const statusCode = (e instanceof TaskSecurityError || e.name === 'TaskSecurityError' || e.code === 'ERR_CWD_NOT_AUTHORIZED' || e.code === 'ERR_SECURITY_VIOLATION') ? 403 : 400;
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.code || 'ERR_INVALID_PARAMETERS', message: e.message }));
      }
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)$/);
    if (taskMatch && req.method === 'GET') {
      const task = this.intercomService.getDelegation(taskMatch[1]) || (this.coordinatorService ? this.coordinatorService.getTask(taskMatch[1]) : null);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Task not found' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(task));
    }

    const cancelMatch = pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      try {
        const result = this.intercomService.cancelDelegation(cancelMatch[1], 'Cancelled by user via UI');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ cancelled: result.status === 'cancelled', ...result }));
      } catch (err) {
        // Fallback to coordinatorService cancel
        try {
          const cancelled = await this.coordinatorService.cancelTask(cancelMatch[1]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ cancelled }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: err.message }));
        }
      }
    }

    // 4b. Work queue, advice and settings
    if (pathname === '/api/direct-prompts' && req.method === 'GET') {
      const limitParam = parsedUrl.searchParams ? parsedUrl.searchParams.get('limit') : parsedUrl.query?.limit;
      const limit = Math.min(500, Math.max(1, parseInt(limitParam, 10) || 200));
      // name: the terminal's display name, so the feed says "You → Atlas" before the tabs load
      const items = (this.directPrompts ? this.directPrompts.list({ limit }) : []).map((r) => {
        const inst = this.terminalManager.getInstance(r.terminal_id);
        return { ...r, name: inst ? (inst.name || inst.label || r.terminal_id) : r.terminal_id };
      });
      return this._json(res, 200, { items });
    }

    const trackPromptMatch = pathname.match(/^\/api\/direct-prompts\/([0-9]+)\/track$/);
    if (trackPromptMatch && req.method === 'POST') {
      const id = parseInt(trackPromptMatch[1], 10);
      if (!this.directPrompts) {
        return this._json(res, 500, { error: 'DirectPromptService not available' });
      }
      const result = await this.directPrompts.track(id);
      if (result.status >= 400) {
        return this._json(res, result.status, { error: result.error });
      }
      return this._json(res, 200, result.data);
    }

    if (pathname === '/api/queue' && req.method === 'GET') {
      const status = this.dispatcher ? this.dispatcher.getStatus() : { workers: {}, pendingDeliveries: [] };
      return this._json(res, 200, { ...status, settings: this.getSettings() });
    }

    // Agent hook relay (server/hooks/agent_hook.mjs): activity events and Claude status line
    if (pathname === '/api/agent-events' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res, 262144) || '{}');
        const agentId = typeof data.agentId === 'string' ? data.agentId.trim().toLowerCase() : '';
        if (!this.terminalManager.hasInstance(agentId)) {
          return this._json(res, 404, { error: `Unknown terminal '${agentId}'` });
        }
        if (data.event === 'StatusLine') {
          this.usage?.recordClaudeStatus(agentId, {
            rateLimits: data.rateLimits,
            contextWindow: data.contextWindow,
            model: typeof data.model === 'string' ? data.model.slice(0, 80) : null
          });
          return this._json(res, 200, { ok: true });
        }
        const known = this.activity?.recordHook(agentId, {
          event: String(data.event || ''),
          message: typeof data.message === 'string' ? data.message.slice(0, 300) : '',
          notificationType: typeof data.notificationType === 'string' ? data.notificationType : '',
          endsWithQuestion: data.endsWithQuestion === true
        });
        if (data.event === 'UserPromptSubmit' && typeof data.prompt === 'string') {
          this.directPrompts?.recordPrompt(agentId, {
            text: data.prompt,
            truncated: data.promptTruncated === true,
            at: Date.now(),
            source: 'claude_hook'
          });
        }
        return this._json(res, 200, { ok: true, recognised: !!known });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message });
      }
    }

    if (pathname === '/api/activity' && req.method === 'GET') {
      return this._json(res, 200, this.activity ? this.activity.tick() : {});
    }

    if (pathname === '/api/usage' && req.method === 'GET') {
      return this._json(res, 200, this.usage ? this.usage.snapshot() : { providers: {}, context: {} });
    }

    if (pathname === '/api/system/resources' && req.method === 'GET') {
      return this._json(res, 200, this.resourceGuard ? this.resourceGuard.getStats() : { totalBytes: 0, usedBytes: 0, pct: 0, capPct: 70, isCapped: false });
    }

    if (pathname === '/api/system/keep-awake' && req.method === 'GET') {
      const st = this.keepAwakeService ? this.keepAwakeService.getStatus() : {
        enabled: this.store.getSetting('power.keepAwake', true) !== false,
        held: false,
        reason: null,
        agents: []
      };
      return this._json(res, 200, st);
    }

    if (pathname === '/api/desktop/check-updates' && req.method === 'POST') {
      const isDesktop = process.env.ORCHEDEV_DESKTOP === '1';
      if (isDesktop) {
        try { process.stdout.write('ORCHEDEV_CHECK_UPDATES\n'); } catch (e) {}
        return this._json(res, 200, { ok: true, desktop: true });
      }
      return this._json(res, 200, { ok: false, desktop: false, error: 'Check for updates is only available in the desktop application' });
    }

    // Install the update the desktop shell found (it reports it on our stdin, see
    // setAvailableUpdate). Installing restarts every terminal, so while agents are on tasks
    // it needs force:true; the UI asks a second time with the task count.
    if (pathname === '/api/desktop/install-update' && req.method === 'POST') {
      if (process.env.ORCHEDEV_DESKTOP !== '1') {
        return this._json(res, 404, { error: 'Update installation is only available in the desktop application' });
      }
      let data = {};
      try { data = JSON.parse(await this._readBody(req, res, 1024) || '{}'); } catch (e) {}
      const busy = this.intercomService
        ? this.intercomService.getAllDelegations().filter(t => t.state === 'CLAIMED' || t.state === 'RUNNING')
        : [];
      if (busy.length > 0 && data.force !== true) {
        return this._json(res, 409, { error: 'ERR_TASKS_RUNNING', runningTasks: busy.length });
      }
      try { process.stdout.write('ORCHEDEV_INSTALL_UPDATE\n'); } catch (e) {}
      return this._json(res, 200, { ok: true });
    }

    if (pathname === '/api/desktop/updates' && req.method === 'GET') {
      return this._json(res, 200, this.availableUpdate || { version: null });
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      return this._json(res, 200, this.getSettings());
    }

    if (pathname === '/api/settings' && (req.method === 'POST' || req.method === 'PATCH')) {
      try {
        const data = JSON.parse(await this._readBody(req, res, 65536) || '{}');
        if (data.agentApproval !== undefined) {
          if (!['auto', 'required'].includes(data.agentApproval)) {
            return this._json(res, 400, { error: "agentApproval must be 'auto' or 'required'" });
          }
          this.store.setSetting('agentApproval', data.agentApproval);
        }
        if (data.autoCheckUpdates !== undefined) {
          const val = data.autoCheckUpdates === 'on' || data.autoCheckUpdates === true;
          this.setAutoCheckUpdates(val);
        }
        if (data.privacyNoticeAcknowledged !== undefined) {
          this.store.setSetting('notice.privacyAcknowledged', !!data.privacyNoticeAcknowledged);
        }
        if (data.geminiDailyLimit !== undefined) {
          const n = Math.round(Number(data.geminiDailyLimit));
          if (!Number.isFinite(n) || n < 1 || n > 1000000) {
            return this._json(res, 400, { error: 'geminiDailyLimit must be a whole number between 1 and 1000000' });
          }
          this.store.setSetting('usage.geminiDailyLimit', n);
          this.usage?.scan();
        }
        if (data.maxRamPct !== undefined) {
          const n = Math.round(Number(data.maxRamPct));
          if (!Number.isFinite(n) || n < 50 || n > 90) {
            return this._json(res, 400, { error: 'maxRamPct must be a whole number between 50 and 90' });
          }
          this.store.setSetting('resources.maxRamPct', n);
          this.resourceGuard?.poll();
        }
        if (data.nodeHeapMb !== undefined) {
          const n = Math.round(Number(data.nodeHeapMb));
          if (![0, 2048, 4096, 6144, 8192].includes(n)) {
            return this._json(res, 400, { error: 'nodeHeapMb must be 0, 2048, 4096, 6144, or 8192' });
          }
          this.store.setSetting('resources.nodeHeapMb', n);
        }
        if (data.strictMcp !== undefined) {
          if (typeof data.strictMcp !== 'boolean') {
            return this._json(res, 400, { error: 'strictMcp must be a boolean' });
          }
          this.store.setSetting('agents.strictMcp', data.strictMcp);
        }
        if (data.hibernateMinutes !== undefined) {
          if (typeof data.hibernateMinutes !== 'number' || !Number.isFinite(data.hibernateMinutes)) {
            return this._json(res, 400, { error: 'hibernateMinutes must be 0, 15, 30, or 60' });
          }
          const n = Math.round(data.hibernateMinutes);
          if (![0, 15, 30, 60].includes(n)) {
            return this._json(res, 400, { error: 'hibernateMinutes must be 0, 15, 30, or 60' });
          }
          this.store.setSetting('agents.hibernateMinutes', n);
        }
        if (data.sleepSwitchMaxWaitMinutes !== undefined) {
          if (typeof data.sleepSwitchMaxWaitMinutes !== 'number' || !Number.isFinite(data.sleepSwitchMaxWaitMinutes)) {
            return this._json(res, 400, { error: 'sleepSwitchMaxWaitMinutes must be an integer between 1 and 60' });
          }
          const n = Math.round(data.sleepSwitchMaxWaitMinutes);
          if (n < 1 || n > 60) {
            return this._json(res, 400, { error: 'sleepSwitchMaxWaitMinutes must be an integer between 1 and 60' });
          }
          this.store.setSetting('agents.sleepSwitchMaxWaitMinutes', n);
          this._sleepSwitchMaxWaitMinutesOverride = n;
        }
        if (data.keepAwake !== undefined) {
          const val = !!data.keepAwake;
          this.store.setSetting('power.keepAwake', val);
          this.keepAwakeService?.setEnabled(val);
        }
        if (data.sessionPolicyGemini !== undefined || data['agents.sessionPolicy.gemini'] !== undefined) {
          const val = data.sessionPolicyGemini ?? data['agents.sessionPolicy.gemini'];
          if (!['continue', 'per_task', 'every_n'].includes(val)) {
            return this._json(res, 400, { error: 'agents.sessionPolicy.gemini must be continue, per_task, or every_n' });
          }
          this.store.setSetting('agents.sessionPolicy.gemini', val);
        }
        if (data.sessionPolicyCodex !== undefined || data['agents.sessionPolicy.codex'] !== undefined) {
          const val = data.sessionPolicyCodex ?? data['agents.sessionPolicy.codex'];
          if (!['continue', 'per_task', 'every_n'].includes(val)) {
            return this._json(res, 400, { error: 'agents.sessionPolicy.codex must be continue, per_task, or every_n' });
          }
          this.store.setSetting('agents.sessionPolicy.codex', val);
        }
        if (data.sessionPolicyClaude !== undefined || data['agents.sessionPolicy.claude'] !== undefined) {
          const val = data.sessionPolicyClaude ?? data['agents.sessionPolicy.claude'];
          if (!['continue', 'per_task', 'every_n'].includes(val)) {
            return this._json(res, 400, { error: 'agents.sessionPolicy.claude must be continue, per_task, or every_n' });
          }
          this.store.setSetting('agents.sessionPolicy.claude', val);
        }
        if (data.sessionEveryN !== undefined || data['agents.sessionEveryN'] !== undefined) {
          const raw = data.sessionEveryN ?? data['agents.sessionEveryN'];
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 2 || n > 20 || !Number.isInteger(n)) {
            return this._json(res, 400, { error: 'agents.sessionEveryN must be an integer between 2 and 20' });
          }
          this.store.setSetting('agents.sessionEveryN', n);
        }
        if (data.keepRetiredSessionDays !== undefined || data['agents.keepRetiredSessionDays'] !== undefined) {
          const raw = data.keepRetiredSessionDays ?? data['agents.keepRetiredSessionDays'];
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0 || n > 90 || !Number.isInteger(n)) {
            return this._json(res, 400, { error: 'agents.keepRetiredSessionDays must be an integer between 0 and 90' });
          }
          this.store.setSetting('agents.keepRetiredSessionDays', n);
        }
        if (data.handoffThresholdPct !== undefined || data['agents.handoffThresholdPct'] !== undefined) {
          const raw = data.handoffThresholdPct ?? data['agents.handoffThresholdPct'];
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 30 || n > 90 || !Number.isInteger(n)) {
            return this._json(res, 400, { error: 'agents.handoffThresholdPct must be an integer between 30 and 90' });
          }
          this.store.setSetting('agents.handoffThresholdPct', n);
        }
        if (data.handoffMaxTokens !== undefined || data['agents.handoffMaxTokens'] !== undefined) {
          const raw = data.handoffMaxTokens ?? data['agents.handoffMaxTokens'];
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 50000 || n > 2000000 || !Number.isInteger(n)) {
            return this._json(res, 400, { error: 'agents.handoffMaxTokens must be an integer between 50000 and 2000000' });
          }
          this.store.setSetting('agents.handoffMaxTokens', n);
        }
        if (data.pauseClockWhileSteering !== undefined || data['tasks.pauseClockWhileSteering'] !== undefined) {
          const val = data.pauseClockWhileSteering ?? data['tasks.pauseClockWhileSteering'];
          if (typeof val !== 'boolean') {
            return this._json(res, 400, { error: 'pauseClockWhileSteering must be a boolean' });
          }
          this.store.setSetting('tasks.pauseClockWhileSteering', val);
          if (this.intercomService) {
            this.intercomService.pauseClockWhileSteering = val;
          }
        }
        if (data.directPromptRetentionDays !== undefined || data['privacy.directPromptRetentionDays'] !== undefined) {
          const raw = data.directPromptRetentionDays ?? data['privacy.directPromptRetentionDays'];
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0 || n > 365 || !Number.isInteger(n)) {
            return this._json(res, 400, { error: 'directPromptRetentionDays must be an integer between 0 and 365' });
          }
          this.store.setSetting('privacy.directPromptRetentionDays', n);
          if (this.directPrompts) {
            this.directPrompts.prune();
          }
        }
        const settings = this.getSettings();
        this.broadcastEvent('settings_changed', settings);
        return this._json(res, 200, settings);
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message });
      }
    }

    // BUG-028: Settings -> Privacy links. Only these fixed pages can be opened (never a URL from
    // the request); the desktop webview can't open external links itself.
    if (pathname === '/api/open-link' && req.method === 'POST') {
      try {
        const { id } = JSON.parse(await this._readBody(req, res, 1024) || '{}');
        const url = PRIVACY_LINKS[id];
        if (!url) return this._json(res, 400, { ok: false, error: 'Unknown link' });
        const [cmd, args] = process.platform === 'win32'
          ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
          : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => {});
        child.unref();
        return this._json(res, 200, { ok: true, url });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { ok: false, error: e.message });
      }
    }

    // BUG-030: UI preferences kept on the server (the desktop page's origin changes each launch).
    if (pathname === '/api/ui-prefs' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res, UI_PREF_MAX_BODY) || '{}');
        const clean = UI_PREF_KEYS.includes(data.key) ? validateUiPref(data.key, data.value) : null;
        if (clean === null) {
          return this._json(res, 400, { ok: false, error: 'Unknown UI preference or invalid value' });
        }
        this.store.setSetting(`ui.${data.key}`, clean);
        return this._json(res, 200, { ok: true, key: data.key, value: clean });
      } catch (err) {
        if (err.message === 'Payload Too Large' || res.headersSent) return;
        return this._json(res, 400, { ok: false, error: err.message });
      }
    }

    // BUG-027: Settings -> "Remove OrcheDev integrations" (macOS has no uninstaller).
    if (pathname === '/api/integrations/remove' && req.method === 'POST') {
      try {
        const statuses = Object.values(this.terminalManager.getAllStatuses());
        const geminiRunning = statuses.some((s) => s && s.integration === 'gemini' && s.status === 'RUNNING');
        if (geminiRunning) {
          return this._json(res, 409, { ok: false, error: 'Stop every Gemini terminal first: they use the OrcheDev Gemini extension.' });
        }
        this.globalSkills.reconcile(true);
        this.broadcastEvent('skills_changed', {});
        const { removeIntegrations } = await import('./integrations_cleanup.js');
        const result = await removeIntegrations({
          homeDir: this.homeDir,
          tempDir: this.tempDir,
          ownPorts: [this.allocatedPort, this.terminalManager.workbenchPort]
        });
        logger.info('INTEGRATIONS:REMOVED', `Removed ${result.removed.length} OrcheDev integration file(s), kept ${result.kept.length} in use`, result);
        return this._json(res, 200, result);
      } catch (err) {
        return this._json(res, 500, { ok: false, error: err.message });
      }
    }

    // Onboarding status endpoint (Section 8 points 3, 6)
    if (pathname === '/api/onboarding/status' && req.method === 'GET') {
      const isSemver = isValidSemver(APP_VERSION);
      const privacyAck = this.store ? (this.store.getSetting('notice.privacyAcknowledged', false) === true) : false;
      const completedWelcome = this.store ? (this.store.getSetting('onboarding.completed', false) === true) : false;

      let rawLastSeen = this.store ? this.store.getSetting('onboarding.lastSeenVersion', null) : null;
      let lastSeen = (rawLastSeen && isValidSemver(rawLastSeen)) ? rawLastSeen : null;

      let needsWelcome = false;
      let needsWhatsNew = false;
      let changelog = [];

      if (!completedWelcome && !privacyAck) {
        needsWelcome = true;
      } else if (isSemver) {
        if (privacyAck && !lastSeen) {
          needsWhatsNew = true;
          const changelogText = getChangelogContent();
          const parsed = parseChangelogRange(changelogText, { maxInclusive: APP_VERSION });
          if (parsed.length > 0) {
            changelog = [parsed[0]];
          }
        } else if (lastSeen) {
          const cmp = compareSemver(APP_VERSION, lastSeen);
          if (cmp === 1) {
            needsWhatsNew = true;
            const changelogText = getChangelogContent();
            changelog = parseChangelogRange(changelogText, { minExclusive: lastSeen, maxInclusive: APP_VERSION });
          }
        }
      }

      return this._json(res, 200, {
        currentVersion: APP_VERSION || null,
        lastSeenVersion: lastSeen,
        needsWelcome,
        needsWhatsNew,
        autoCheckUpdates: this.getAutoCheckUpdates(),
        changelog
      });
    }

    // Onboarding changelog endpoint (Section 8 point 5)
    if (pathname === '/api/onboarding/changelog' && req.method === 'GET') {
      const limitRaw = parsedUrl.searchParams.get('limit');
      let limit = 3;
      if (limitRaw !== null) {
        if (!/^\d+$/.test(limitRaw)) {
          return this._json(res, 400, { error: 'limit must be an integer between 1 and 10' });
        }
        limit = parseInt(limitRaw, 10);
        if (limit < 1 || limit > 10) {
          return this._json(res, 400, { error: 'limit must be an integer between 1 and 10' });
        }
      }

      const changelogText = getChangelogContent();
      const isSemver = isValidSemver(APP_VERSION);
      let list = [];
      if (isSemver) {
        list = parseChangelogRange(changelogText, { maxInclusive: APP_VERSION });
      } else {
        list = parseChangelogRange(changelogText);
      }
      const sliced = list.slice(0, limit);
      return this._json(res, 200, {
        currentVersion: APP_VERSION || null,
        changelog: sliced
      });
    }

    // Onboarding dismiss endpoint (Section 8 point 7)
    if (pathname === '/api/onboarding/dismiss' && req.method === 'POST') {
      try {
        const bodyStr = await this._readBody(req, res, 4096, 400);
        let data;
        try {
          data = JSON.parse(bodyStr || '{}');
        } catch {
          return this._json(res, 400, { error: 'Invalid JSON' });
        }

        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return this._json(res, 400, { error: 'Request body must be a JSON object' });
        }

        const allowedKeys = new Set(['completedWelcome', 'autoCheckUpdates', 'acknowledgedVersion']);
        for (const k of Object.keys(data)) {
          if (!allowedKeys.has(k)) {
            return this._json(res, 400, { error: `Unknown key: ${k}` });
          }
        }

        if (data.completedWelcome !== undefined && typeof data.completedWelcome !== 'boolean') {
          return this._json(res, 400, { error: 'completedWelcome must be a boolean' });
        }

        if (data.autoCheckUpdates !== undefined && typeof data.autoCheckUpdates !== 'boolean') {
          return this._json(res, 400, { error: 'autoCheckUpdates must be a boolean' });
        }

        if (data.acknowledgedVersion !== undefined) {
          if (typeof data.acknowledgedVersion !== 'string' || data.acknowledgedVersion !== APP_VERSION) {
            return this._json(res, 400, { error: `acknowledgedVersion must equal current server version (${APP_VERSION})` });
          }
        }

        // All validations passed — execute writes
        if (data.autoCheckUpdates !== undefined) {
          this.setAutoCheckUpdates(data.autoCheckUpdates);
        }

        if (data.acknowledgedVersion !== undefined) {
          if (this.store && isValidSemver(APP_VERSION)) {
            this.store.setSetting('onboarding.lastSeenVersion', APP_VERSION);
          }
        }

        if (data.completedWelcome && this.store) {
          this.store.setSetting('onboarding.completed', true);
          this.store.setSetting('notice.privacyAcknowledged', true);
          if (isValidSemver(APP_VERSION)) {
            this.store.setSetting('onboarding.lastSeenVersion', APP_VERSION);
          }
        }

        return this._json(res, 200, { ok: true });
      } catch (e) {
        if (e.message === 'Payload Too Large') return; // _readBody already responded with 400
        return this._json(res, 400, { error: e.message });
      }
    }

    const autoPickupMatch = pathname.match(/^\/api\/terminals\/([a-z0-9-]+)\/autopickup$/);
    if (autoPickupMatch && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res, 4096) || '{}');
        const enabled = this.terminalManager.setAutoPickup(autoPickupMatch[1], data.enabled !== false);
        this._scheduleWorkspaceAutoSave();
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        return this._json(res, 200, { id: autoPickupMatch[1], autoPickup: enabled });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, e.status || 400, { error: e.message });
      }
    }

    const pickupMatch = pathname.match(/^\/api\/terminals\/([a-z0-9-]+)\/pickup$/);
    if (pickupMatch && req.method === 'POST') {
      const termId = pickupMatch[1];
      if (!this.terminalManager.hasInstance(termId)) {
        return this._json(res, 404, { ok: false, error: `Terminal '${termId}' not found`, code: 'ERR_NO_TERMINAL' });
      }
      try {
        const bodyStr = await this._readBody(req, res, 4096);
        const data = JSON.parse(bodyStr || '{}');
        let correlationId = null;
        if (data.correlationId !== undefined && data.correlationId !== null) {
          if (typeof data.correlationId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(data.correlationId)) {
            return this._json(res, 400, { ok: false, error: 'Invalid correlationId format', code: 'ERR_INVALID_PARAMETERS' });
          }
          correlationId = data.correlationId;
        }

        if (!this.dispatcher) {
          return this._json(res, 409, { ok: false, reason: 'Work dispatcher is not enabled', code: 'ERR_DISPATCHER_DISABLED' });
        }

        const result = await this.dispatcher.pickUpNow(termId, { correlationId, requestedBy: 'user' });
        if (!result.ok) {
          const status = result.code === 'ERR_NO_TERMINAL' ? 404 : 409;
          return this._json(res, status, { ok: false, code: result.code, reason: result.reason, error: result.reason });
        }
        return this._json(res, 200, { ok: true, correlationId: result.correlationId });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { ok: false, error: e.message, code: 'ERR_INVALID_PARAMETERS' });
      }
    }

    if (pathname === '/api/intercom/advice/request' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res));
        const request = this.intercomService.requestAdvice(data);
        const resObj = { status: 'pending', request };
        const task = this.intercomService.getDelegation(data.correlationId);
        if (task && task.phase === 'handoff_requested') {
          resObj.handoffRequested = { correlationId: data.correlationId };
        }
        return this._json(res, 200, resObj);
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, e.name === 'TaskSecurityError' ? 403 : 400, { error: e.message, code: e.code });
      }
    }

    if (pathname === '/api/intercom/advice/wait' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res));
        let closed = false;
        req.on('close', () => { closed = true; });
        const result = await this.intercomService.waitForAdvice(data.correlationId, Number(data.timeoutMs) || 60000);
        if (closed) return;
        const task = this.intercomService.getDelegation(data.correlationId);
        if (task && task.phase === 'handoff_requested') {
          result.handoffRequested = { correlationId: data.correlationId };
        }
        return this._json(res, 200, result);
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message, code: e.code });
      }
    }

    if (pathname === '/api/intercom/advice/answer' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res));
        const task = this.intercomService.getDelegation(data.correlationId);
        if (!task) return this._json(res, 404, { error: 'Task not found' });
        // An agent may only answer for tasks it delegated; the human (UI) may answer any
        let answeredBy = 'human-ui';
        if (data.agentId) {
          if (data.agentId !== task.fromAgent) {
            return this._json(res, 403, { error: `Only '${task.fromAgent}' (the delegating agent) or the user can answer this question`, code: 'ERR_SECURITY_VIOLATION' });
          }
          answeredBy = data.agentId;
        }
        const request = this.intercomService.answerAdvice({ correlationId: data.correlationId, answer: data.answer, answeredBy });
        return this._json(res, 200, { status: 'answered', request, task: this.intercomService.getDelegation(data.correlationId) });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message, code: e.code });
      }
    }

    const taskEventsMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)\/events$/);
    if (taskEventsMatch && req.method === 'GET') {
      return this._json(res, 200, {
        events: this.store.listEvents(taskEventsMatch[1]).map(e => ({ ...e })),
        deliveries: this.store.deliveriesForTask(taskEventsMatch[1]).map(d => ({ ...d }))
      });
    }

    // 5. Agent Intercom & MCP Bridge API
    if (pathname === '/api/intercom/peers' && req.method === 'GET') {
      const peers = this.intercomService.getPeers().map(peer => {
        const inst = this.terminalManager.getInstance(peer.agentId);
        return inst ? { ...peer, name: inst.name || inst.label, label: inst.label, profileId: inst.profileId, role: inst.role } : peer;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(peers));
    }

    // Directory of agent terminals by name, running or not (used by discover_peers)
    if (pathname === '/api/agents' && req.method === 'GET') {
      return this._json(res, 200, { agents: this._agentDirectory(parsedUrl.searchParams.get('self') || null) });
    }

    if (pathname === '/api/intercom/register' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);

        if (data.instanceId && this.serverInstanceId && data.instanceId !== this.serverInstanceId) {
          logger.warn('INTERCOM:FOREIGN_INSTANCE_REJECTED',
            `Rejected registration from foreign server instance: expected ${this.serverInstanceId}, got ${data.instanceId}`,
            { agentId: data.agentId, foreignInstanceId: data.instanceId }
          );
          return this._json(res, 403, {
            error: 'Registration rejected: foreign server instance',
            code: 'ERR_FOREIGN_INSTANCE'
          });
        }

        if (!data.instanceId) {
          logger.info('INTERCOM:REGISTRATION_NO_INSTANCE_ID',
            `Agent registration for '${data.agentId}' carries no instanceId (backwards compatibility / strict environment mode)`,
            { agentId: data.agentId }
          );
        }

        const peer = this.intercomService.registerAgent(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'registered', peer }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
      return;
    }

    if (pathname === '/api/intercom/heartbeat' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const ok = this.intercomService.recordHeartbeat(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'ok' : 'unrecognized_peer' }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/disconnect' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const ok = this.intercomService.disconnectAgent({ ...data, tasks: 'grace' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'disconnected' : 'not_found' }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/delegate/wait' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body || '{}');
        const correlationId = typeof data.correlationId === 'string' ? data.correlationId : '';
        if (!this.intercomService.touchInlineWait(correlationId)) {
          return this._json(res, 404, { error: `Delegation task '${correlationId}' not found`, code: 'ERR_TASK_NOT_FOUND' });
        }
        const pollMs = Math.min(Math.max(Number(data.timeoutMs) || 50000, 1000), 60000);
        const result = await this.intercomService.waitForCompletion(correlationId, pollMs);
        this.intercomService.touchInlineWait(correlationId);
        return this._json(res, 200, result);
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 500, { error: e.message, code: e.code || 'ERR_DELEGATION_FAILED' });
      }
    }

    if (pathname === '/api/intercom/delegate' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const target = typeof data.toAgent === 'string' ? data.toAgent.trim().toLowerCase() : '';
        // Accept the terminal's name ("Orion", "@orion") as well as its id
        const targetInst = this.terminalManager.resolveAgent(target) || this.terminalManager.getInstance(target);
        const isKnownAgent = (targetInst && targetInst.integration !== 'none') || this.intercomService.activePeers.has(target);
        if (!isKnownAgent) {
          const names = this.terminalManager.listAgentInstances().map(i => i.name || i.id).join(', ');
          return this._json(res, 400, { error: `No terminal named '${data.toAgent}'. Available: ${names}. Use discover_peers for details.`, code: 'ERR_UNKNOWN_TARGET_AGENT' });
        }
        if (targetInst && targetInst.role === 'delegator') {
          return this._json(res, 400, { error: `'${target}' only delegates work and cannot take tasks. Send it to a worker terminal instead.`, code: 'ERR_TARGET_CANNOT_WORK' });
        }
        data.toAgent = targetInst ? targetInst.id : target;
        const task = this.intercomService.createDelegation({ ...data, deliverInline: data.inline === true });

        if (data.inline === true) {
          // Waiting caller (BUG-001): return at once; the caller collects the result through
          // short long-polls on /api/intercom/delegate/wait, so no request outlives undici's
          // 300 s headersTimeout.
          return this._json(res, 200, {
            pending: true,
            correlationId: task.correlationId,
            state: task.state,
            toAgent: task.toAgent,
            requiresApproval: task.state === 'APPROVAL_REQUESTED'
          });
        }

        if (data.wait === false) {
          // Asynchronous delegation: queued now, report typed back into the parent terminal later
          const queue = this.intercomService.getInbox(task.toAgent);
          const position = queue.findIndex(t => t.correlationId === task.correlationId) + 1;
          return this._json(res, 200, {
            queued: true,
            correlationId: task.correlationId,
            state: task.state,
            toAgent: task.toAgent,
            toName: targetInst ? (targetInst.name || targetInst.label) : task.toAgent,
            position: position || null,
            activeTask: this.intercomService.getActiveTask(task.toAgent)?.correlationId || null,
            requiresApproval: task.state === 'APPROVAL_REQUESTED'
          });
        }

        const result = await this.intercomService.waitForCompletion(task.correlationId, data.timeoutMs);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/inbox' && req.method === 'GET') {
      const agentId = parsedUrl.searchParams.get('agentId') || 'gemini';
      const cwd = parsedUrl.searchParams.get('cwd') || null;
      const inbox = this.intercomService.getInbox(agentId, cwd);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(inbox));
    }

    if (pathname === '/api/intercom/approvals/pending' && req.method === 'GET') {
      const pending = this.intercomService.getPendingApprovals();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(pending));
    }

    const approveMatch = pathname.match(/^\/api\/intercom\/approvals\/([a-zA-Z0-9_-]+)\/approve$/);
    if (approveMatch && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = body ? JSON.parse(body) : {};
        const task = this.intercomService.approveDelegation({
          correlationId: approveMatch[1],
          editedInstructions: data.editedInstructions || null,
          approver: data.approver || 'human-ui'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'approved', task }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    const rejectMatch = pathname.match(/^\/api\/intercom\/approvals\/([a-zA-Z0-9_-]+)\/reject$/);
    if (rejectMatch && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = body ? JSON.parse(body) : {};
        const task = this.intercomService.rejectDelegation({
          correlationId: rejectMatch[1],
          reason: data.reason || 'Rejected by user',
          rejecter: data.rejecter || 'human-ui'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'rejected', task }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    const intercomCancelMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)\/cancel$/);
    if (intercomCancelMatch && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = body ? JSON.parse(body) : {};
        const result = this.intercomService.cancelDelegation({
          correlationId: intercomCancelMatch[1],
          reason: data.reason || 'Cancelled by user',
          actor: data.actor || 'human-ui'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/tasks' && req.method === 'GET') {
      const allTasks = this.intercomService.getAllDelegations();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(allTasks));
    }

    const intercomTaskMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)$/);
    if (intercomTaskMatch && req.method === 'GET') {
      const task = this.intercomService.getDelegation(intercomTaskMatch[1]);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Delegation not found' }));
      }
      // Surface a pending Gemini approval prompt on its task's status, so a client
      // polling this (e.g. get_delegation_status) can see *why* Gemini looks stuck
      // instead of just timing out -- and knows the decision is the human's, not
      // Claude's, to make.
      const responseBody = { ...task };
      if (task.phase === 'handoff_requested') {
        responseBody.handoffRequested = { correlationId: task.correlationId };
      }
      if (this._geminiApprovalBlock && this._geminiApprovalBlock.correlationId === task.correlationId) {
        responseBody.geminiApprovalBlock = {
          ...this._geminiApprovalBlock,
          waitingSeconds: Math.round((Date.now() - this._geminiApprovalBlock.since) / 1000),
          note: 'Gemini is holding on its own permission prompt for this command/file. This requires the human to approve or reject it directly in the Gemini terminal -- do not assume approval and do not proceed as if it were granted.'
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(responseBody));
    }

    const waitMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)\/wait$/);
    if (waitMatch && req.method === 'GET') {
      const taskId = waitMatch[1];
      const pollTimeout = parseInt(parsedUrl.query?.pollTimeout, 10) || 30000;

      let cleanedUp = false;
      let waiterRecord = null;

      // Clean up when client disconnects
      req.on('close', () => {
        if (!cleanedUp && waiterRecord) {
          cleanedUp = true;
          this.intercomService._removeWaiter(taskId, waiterRecord);
        }
      });

      try {
        const result = await this.intercomService.waitForCompletion(taskId, pollTimeout, (record) => {
          waiterRecord = record;
        });
        cleanedUp = true;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        cleanedUp = true;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message }));
      }
    }

    if (pathname === '/api/intercom/claim' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const task = this.intercomService.claimTask(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(task));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/progress' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const result = this.intercomService.reportProgress(data);
        const responseBody = { ...result };
        const task = this.intercomService.getDelegation(data.correlationId);
        if (task && task.phase === 'handoff_requested') {
          responseBody.handoffRequested = { correlationId: data.correlationId };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(responseBody));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
      return;
    }

    if (pathname === '/api/intercom/handoff' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const task = this.intercomService.getDelegation(data.correlationId);
        if (!task) {
          return this._json(res, 404, { error: `Task '${data.correlationId}' not found`, code: 'ERR_TASK_NOT_FOUND' });
        }
        if (data.agentId !== task.toAgent) {
          return this._json(res, 403, { error: `Security violation: Agent '${data.agentId}' is not assigned to task '${data.correlationId}'`, code: 'ERR_SECURITY_VIOLATION' });
        }
        if (task.state !== 'CLAIMED' && task.state !== 'RUNNING') {
          return this._json(res, 400, { error: `Task '${data.correlationId}' is in state '${task.state}', must be CLAIMED or RUNNING`, code: 'ERR_INVALID_TASK_STATE' });
        }
        if (typeof data.content !== 'string' || data.content.length < 50 || data.content.length > 8192) {
          return this._json(res, 400, { error: 'Handoff content must be between 50 and 8192 characters', code: 'ERR_INVALID_HANDOFF_LENGTH' });
        }

        const sess = this.workerSessions?.getActiveSession(task.toAgent);
        const fromSessionId = sess?.cliSessionId || this.terminalManager?.getStatus?.(task.toAgent)?.cliSessionId || null;
        const contextTokens = sess?.lastInputTokens || null;

        this.store.addHandoff({
          taskId: task.correlationId,
          fromSessionId,
          toSessionId: null,
          source: 'agent',
          content: data.content,
          contextTokens
        });

        task.handoffCount = (task.handoffCount || 0) + 1;
        task.phase = 'handoff_written';
        this.store.addEvent(task.correlationId, 'HANDOFF_WRITTEN', 'agent', `Handoff written by ${task.toAgent} (${data.content.length} chars)`);

        const now = this._now();
        if (!task.humanWaitSince) {
          task.humanWaitSince = now;
          task.pauseReason = 'handoff';
        }

        this.intercomService._persist();
        this.broadcastEvent('task_updated', { task });
        return this._json(res, 200, { status: 'ok', message: 'Handoff saved. Stop now; OrcheDev will restart you with it.' });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message, code: 'ERR_INVALID_PARAMETERS' });
      }
    }

    if (pathname === '/api/intercom/complete' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const task = this.intercomService.completeTask(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(task));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/fail' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const ok = this.intercomService.failTask(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'reported' : 'failed' }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // 6. Shutdown endpoint
    if (pathname === '/api/shutdown' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'shutting_down' }));
      setTimeout(() => this.shutdown(), 200);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  }

  _readBody(req, res, maxBytes = 1048576, limitStatusCode = 413) {
    return new Promise((resolve, reject) => {
      const contentLength = parseInt(req.headers['content-length'], 10);
      if (!isNaN(contentLength) && contentLength > maxBytes) {
        let responded = false;
        req.on('data', () => {});
        req.on('end', () => {
          if (!responded) {
            responded = true;
            res.writeHead(limitStatusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Payload Too Large: Content-Length exceeds limit` }));
          }
        });
        req.resume();
        return reject(new Error('Payload Too Large'));
      }

      let body = '';
      let receivedBytes = 0;
      let responded = false;

      req.on('data', (chunk) => {
        if (responded) return;
        receivedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        if (receivedBytes > maxBytes) {
          responded = true;
          req.on('data', () => {});
          req.on('end', () => {
            res.writeHead(limitStatusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Payload Too Large: Streamed body exceeds limit` }));
          });
          req.resume();
          return reject(new Error('Payload Too Large'));
        }
        body += chunk;
      });

      req.on('end', () => {
        if (!responded) resolve(body);
      });

      req.on('error', (err) => {
        if (!responded) {
          responded = true;
          reject(err);
        }
      });
    });
  }

  _serveStatic(req, res, pathname) {
    if (pathname.includes('\0') || pathname.includes('%00')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request: Null Byte Detected');
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request: Malformed URI');
    }

    if (decodedPathname.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request: Null Byte Detected');
    }

    let filePath = decodedPathname === '/' ? '/index.html' : decodedPathname;
    const safeTarget = path.resolve(this.publicDir, '.' + filePath);

    // Relative containment check (handles Windows case-insensitivity)
    const rel = path.relative(this.publicDir, safeTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden: Access Denied');
    }

    // Check whether realpath (resolving symlinks) escapes publicDir
    let realTarget;
    try {
      realTarget = fs.realpathSync(safeTarget);
      const realPublic = fs.realpathSync(this.publicDir);
      const realRel = path.relative(realPublic, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden: Symlink Escape Denied');
      }
    } catch (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('File Not Found');
    }

    fs.stat(realTarget, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('File Not Found');
      }

      const ext = path.extname(realTarget).toLowerCase();
      const mimeTypes = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.mjs': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
        '.woff2': 'font/woff2'
      };

      const contentType = mimeTypes[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Content-Type-Options': 'nosniff'
      });

      // BUG-030: seed the page with the stored UI preferences (validated, escaped) before
      // first paint, so the theme and layout survive the desktop app's new port at each launch.
      // BUG-043: add class="os-mac" to <html lang="en"> on macOS for font smoothing.
      if (filePath === '/index.html') {
        try {
          const prefs = readUiPrefs(this.store);
          let html = fs.readFileSync(realTarget, 'utf8');
          const macClass = platformHtmlClass(process.platform);
          if (macClass) {
            html = html.replace('<html lang="en">', `<html lang="en" class="${macClass}">`);
          }
          if (Object.keys(prefs).length > 0) {
            html = html.replace('<head>', `<head>
  ${uiPrefsScriptTag(prefs)}`);
          }
          return res.end(html);
        } catch (e) {
          // fall back to the plain file
        }
      }

      fs.createReadStream(realTarget).pipe(res);
    });
  }

  // fallbackCwd: folder recorded for terminals that are not running (defaults to the project folder).
  _snapshotTerminals(fallbackCwd = null) {
    return this.terminalManager.listInstances().map(inst => ({
      id: inst.id,
      profileId: inst.profileId,
      name: inst.name || inst.label || inst.id,
      cwd: this.terminalManager.terminals.get(inst.id)?.cwd || fallbackCwd || this.currentProjectCwd,
      autoPickup: inst.autoPickup !== false
    }));
  }

  _flushWorkspaceAutoSave() {
    if (this._workspaceAutoSaveTimer) {
      clearTimeout(this._workspaceAutoSaveTimer);
      this._workspaceAutoSaveTimer = null;
    }
    const targetId = this._workspaceAutoSaveTargetId || this.activeWorkspaceId;
    this._workspaceAutoSaveTargetId = null;
    if (!targetId) return;
    try {
      const ws = this.store.getWorkspace(targetId);
      if (ws) {
        const snapshot = this._snapshotTerminals();
        this.store.saveWorkspace({
          ...ws,
          terminals: snapshot,
          updatedAt: Date.now()
        });
        logger.info('WORKSPACE:AUTO_SAVED', `Flushed terminal snapshot for workspace '${ws.name}' (${ws.id})`);
      }
    } catch (err) {
      logger.warn('WORKSPACE:AUTO_SAVE_WARN', `Failed to flush auto-save workspace: ${err.message}`);
    }
  }

  _scheduleWorkspaceAutoSave(workspaceId = null) {
    const targetId = workspaceId || this.activeWorkspaceId;
    if (!targetId) return;
    this._workspaceAutoSaveTargetId = targetId;
    if (this._workspaceAutoSaveTimer) {
      clearTimeout(this._workspaceAutoSaveTimer);
    }
    this._workspaceAutoSaveTimer = setTimeout(() => {
      this._workspaceAutoSaveTimer = null;
      const idToSave = this._workspaceAutoSaveTargetId;
      this._workspaceAutoSaveTargetId = null;
      if (!idToSave) return;
      try {
        const ws = this.store.getWorkspace(idToSave);
        if (ws) {
          const snapshot = this._snapshotTerminals();
          this.store.saveWorkspace({
            ...ws,
            terminals: snapshot,
            updatedAt: Date.now()
          });
          logger.info('WORKSPACE:AUTO_SAVED', `Auto-saved terminal snapshot for active workspace '${ws.name}' (${ws.id})`);
        }
      } catch (err) {
        logger.warn('WORKSPACE:AUTO_SAVE_WARN', `Failed to auto-save workspace: ${err.message}`);
      }
    }, 400);
  }

  async _cleanupAndRemoveInstance(termId, reason = 'Terminal closed by workspace switch') {
    try {
      await this.terminalManager.removeInstance(termId);
    } catch (e) {}
    this._releaseAgentPeer(termId, reason);
    this.activity?.clear(termId);
    this.usage?.forgetTerminal(termId);
  }

  async _openWorkspace(wsId) {
    // 1. Immediately flush any pending auto-save for the current workspace before switching
    this._flushWorkspaceAutoSave();

    const ws = this.store.getWorkspace(wsId);
    if (!ws) {
      const err = new Error(`Workspace '${wsId}' not found`);
      err.statusCode = 404;
      err.code = 'ERR_WORKSPACE_NOT_FOUND';
      throw err;
    }

    // Validate rootDir
    const rawRootDir = ws.rootDir;
    if (!rawRootDir || typeof rawRootDir !== 'string' || rawRootDir.includes('\0') || rawRootDir.includes('%00')) {
      const err = new Error(`Workspace root directory is invalid: ${rawRootDir}`);
      err.statusCode = 409;
      err.code = 'ERR_INVALID_DIRECTORY';
      throw err;
    }
    const resolved = path.resolve(rawRootDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      const err = new Error(`Workspace root directory does not exist or is inaccessible: ${resolved}`);
      err.statusCode = 409;
      err.code = 'ERR_DIRECTORY_NOT_FOUND';
      throw err;
    }
    const realRootDir = fs.realpathSync(resolved);

    // Authorize root
    this.workspaceAuth.addAllowedRoot(realRootDir);
    if (this.intercomService) {
      this.intercomService.addAllowedRoot(realRootDir);
    }

    // Set CWD across services
    this._failedFolderRestarts = null;
    this.currentProjectCwd = realRootDir;
    this.cliSessionRegistry = new CliSessionRegistry({ cwd: realRootDir, homeDir: this.homeDir });
    this.terminalManager.setProjectCwd(realRootDir);
    if (this.coordinatorService) {
      this.coordinatorService.setProjectCwd(realRootDir);
    }

    // Update active workspace
    this.activeWorkspaceId = ws.id;
    this.store.setActiveWorkspace(ws.id);
    if (this.intercomService) {
      this.intercomService.setActiveWorkspaceId(ws.id);
    }
    ws.lastOpenedAt = Date.now();
    this.store.saveWorkspace(ws);

    const warnings = [];
    const savedTerminals = Array.isArray(ws.terminals) ? ws.terminals : [];
    const savedIds = new Set(savedTerminals.map(t => t.id));

    // 1. Stop terminals not in workspace with complete cleanup
    for (const [id] of this.terminalManager.terminals.entries()) {
      if (!savedIds.has(id)) {
        try {
          await this.terminalManager.terminate(id);
        } catch (e) {}
        this._releaseAgentPeer(id, 'Terminal stopped by workspace switch');
        this.activity?.clear(id);
      }
    }
    // Remove extra instances not in workspace with full cleanup
    for (const [id, inst] of Array.from(this.terminalManager.instances.entries())) {
      if (!inst.primary && !savedIds.has(id)) {
        await this._cleanupAndRemoveInstance(id, 'Terminal closed by workspace switch');
      }
    }

    this.terminalManager.syncWorkspacePrimaries(savedIds);

    // 2. Recreate / spawn workspace terminals
    for (const saved of savedTerminals) {
      let targetCwd = realRootDir;
      if (saved.cwd) {
        try {
          if (saved.cwd.includes('\0') || saved.cwd.includes('%00')) {
            warnings.push(`Terminal "${saved.name || saved.id}" working directory contains invalid characters; defaulted to workspace root.`);
          } else {
            const cResolved = path.resolve(saved.cwd);
            if (fs.existsSync(cResolved) && fs.statSync(cResolved).isDirectory()) {
              const realCwd = fs.realpathSync(cResolved);
              const rel = path.relative(realRootDir, realCwd);
              const isUnderRoot = !rel.startsWith('..') && !path.isAbsolute(rel);
              let isAuthorized = false;
              if (!isUnderRoot) {
                try { this.workspaceAuth.authorizeCwd(realCwd); isAuthorized = true; } catch (e) { isAuthorized = false; }
              }
              if (isUnderRoot || isAuthorized) {
                targetCwd = realCwd;
                this.workspaceAuth.addAllowedRoot(realCwd);
                if (this.intercomService) this.intercomService.addAllowedRoot(realCwd);
              } else {
                warnings.push(`Terminal "${saved.name || saved.id}" working directory "${saved.cwd}" is outside the workspace root; defaulted to workspace root.`);
              }
            } else {
              warnings.push(`Terminal "${saved.name || saved.id}" working directory "${saved.cwd}" does not exist; defaulted to workspace root.`);
            }
          }
        } catch (e) {
          warnings.push(`Terminal "${saved.name || saved.id}" working directory could not be resolved; defaulted to workspace root.`);
        }
      }

      const isPrimary = saved.id === 'claude' || saved.id === 'gemini' || !!this.terminalManager.instances.get(saved.id)?.primary;

      if (isPrimary) {
        const inst = this.terminalManager.instances.get(saved.id);
        if (inst && saved.name && saved.name !== inst.name) {
          try {
            this.terminalManager.renameInstance(saved.id, saved.name);
          } catch (e) {
            warnings.push(`Could not rename primary terminal '${saved.id}' to '${saved.name}': ${e.message}`);
          }
        }
        if (typeof saved.autoPickup === 'boolean') {
          this.terminalManager.setAutoPickup(saved.id, saved.autoPickup);
        }
        try {
          await this.terminalManager.restartTerminal(saved.id, { cwd: targetCwd });
        } catch (err) {
          warnings.push(`Failed to start terminal '${saved.id}': ${err.message}`);
        }
      } else {
        const profile = this.terminalManager.profileStore.get(saved.profileId);
        if (!profile) {
          warnings.push(`Profile "${saved.profileId}" for terminal "${saved.name || saved.id}" not found; skipped.`);
          continue;
        }

        let instance = this.terminalManager.instances.get(saved.id);
        if (instance) {
          if (saved.name && saved.name !== instance.name) {
            try {
              this.terminalManager.renameInstance(saved.id, saved.name);
            } catch (e) {
              const suggested = this.terminalManager.suggestName(profile.name);
              warnings.push(`Terminal name "${saved.name}" was taken; renamed to "${suggested}".`);
              try { this.terminalManager.renameInstance(saved.id, suggested); } catch (err) {}
            }
          }
          if (typeof saved.autoPickup === 'boolean') {
            this.terminalManager.setAutoPickup(saved.id, saved.autoPickup);
          }
          try {
            await this.terminalManager.restartTerminal(saved.id, { cwd: targetCwd });
          } catch (err) {
            warnings.push(`Failed to restart terminal '${saved.name || saved.id}': ${err.message}`);
          }
        } else {
          let desiredName = saved.name || null;
          if (desiredName) {
            try {
              this.terminalManager.validateName(desiredName);
            } catch (e) {
              const suggested = this.terminalManager.suggestName(profile.name);
              warnings.push(`Terminal name "${desiredName}" was unavailable; renamed to "${suggested}".`);
              desiredName = suggested;
            }
          }
          try {
            const created = this.terminalManager.createInstance({
              id: saved.id,
              profileId: saved.profileId,
              name: desiredName
            });
            if (typeof saved.autoPickup === 'boolean') {
              this.terminalManager.setAutoPickup(created.id, saved.autoPickup);
            }
            await this.terminalManager.startTerminal(created.id, { cwd: targetCwd });
          } catch (e) {
            warnings.push(`Failed to recreate terminal instance "${saved.name || saved.id}": ${e.message}`);
          }
        }
      }
    }

    const updatedWs = this.store.getWorkspace(ws.id);
    // Reconcile tabs before workspace_opened reconnects them.
    this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    this.broadcastEvent('workspace_opened', { workspace: updatedWs, warnings });
    this.broadcastEvent('workspace_changed', { projectCwd: realRootDir, activeWorkspace: updatedWs });
    if (this.intercomService) {
      this.broadcastEvent('peer_status', this.intercomService.getPeers().map(peer => {
        const i = this.terminalManager.getInstance(peer.agentId);
        return i ? { ...peer, name: i.name, label: i.label, profileId: i.profileId, role: i.role } : peer;
      }));
    }

    return {
      success: true,
      workspace: updatedWs,
      warnings
    };
  }

  async _closeWorkspace() {
    this._failedFolderRestarts = null;
    this._flushWorkspaceAutoSave();

    for (const [id] of this.terminalManager.terminals.entries()) {
      try {
        await this.terminalManager.terminate(id);
      } catch (e) {}
      this._releaseAgentPeer(id, 'Terminal stopped by workspace close');
      this.activity?.clear(id);
    }
    for (const [id, inst] of Array.from(this.terminalManager.instances.entries())) {
      if (!inst.primary) {
        await this._cleanupAndRemoveInstance(id, 'Terminal closed by workspace close');
      }
    }
    this.activeWorkspaceId = null;
    this.store.setActiveWorkspace(null);
    if (this.intercomService) {
      this.intercomService.setActiveWorkspaceId(null);
    }
    this.broadcastEvent('workspace_closed', { timestamp: Date.now() });
    this.broadcastEvent('workspace_changed', { projectCwd: this.cwd, activeWorkspace: null });
    this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
    if (this.intercomService) {
      this.broadcastEvent('peer_status', this.intercomService.getPeers().map(peer => {
        const i = this.terminalManager.getInstance(peer.agentId);
        return i ? { ...peer, name: i.name, label: i.label, profileId: i.profileId, role: i.role } : peer;
      }));
    }
  }

  async shutdown() {
    console.log('[WorkbenchServer] Shutting down server and all child processes...');
    this._recordSessionPairing();
    this._flushWorkspaceAutoSave();


    if (this._geminiMcpHealthInterval) {
      clearInterval(this._geminiMcpHealthInterval);
      this._geminiMcpHealthInterval = null;
    }

    for (const timer of this._debounceMirrorTimers.values()) {
      clearTimeout(timer);
    }
    this._debounceMirrorTimers.clear();

    for (const ws of this.eventSockets) {
      try { ws.close(); } catch (e) {}
    }
    this.eventSockets.clear();

    if (this.dispatcher) this.dispatcher.stop();
    this.resourceGuard?.stop();
    this.keepAwakeService?.dispose();
    this.keepAwakeService = null;
    this.directPrompts?.stop();
    this.activity?.stop();
    if (this._geminiModeTimer) { clearInterval(this._geminiModeTimer); this._geminiModeTimer = null; }
    if (this._geminiTurnCheckTimer) { clearInterval(this._geminiTurnCheckTimer); this._geminiTurnCheckTimer = null; }
    this.usage?.stop();
    await this.terminalManager.shutdownAll();
    if (this.coordinatorService) {
      await this.coordinatorService.shutdown();
    }
    if (this.intercomService) {
      await this.intercomService.shutdown();
    }
    if (this.workerSessions) {
      this.workerSessions.shutdown();
    }
    if (this.store) {
      // Let the last queued persistence settle, then close the database cleanly
      try { this.intercomService?._saveToStore(); } catch (e) {}
      this.store.close();
    }

    // Drop live terminal/event sockets and keep-alive HTTP connections; otherwise
    // server.close() waits for the browser/webview to hang up, which it never does.
    for (const wss of [this.wssTerminals, this.wssEvents]) {
      if (!wss) continue;
      for (const client of wss.clients) {
        try { client.terminate(); } catch (e) {}
      }
      wss.close();
    }

    if (this.server) {
      const closed = new Promise(r => this.server.close(r));
      if (typeof this.server.closeAllConnections === 'function') this.server.closeAllConnections();
      await Promise.race([closed, new Promise(r => setTimeout(r, 3000))]);
    }
    console.log('[WorkbenchServer] Shutdown complete.');
  }
}
