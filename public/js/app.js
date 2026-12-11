// D:\Ashish_P\AI-Tools\custom-OCT\public\js\app.js
// Main Workbench Application Bootstrap
// Phase 3 Workstream G: Workspace Switcher, One-Click Path Copy, Global Event Routing & Reconnection

import { TerminalViewController } from './terminal_view.js';
import { TaskViewController } from './task_view.js';
import { ActivityViewController } from './activity_view.js';
import { dialogService } from './dialog_service.js';
import { getIcon, initIcons } from './icons.js';
import { LayoutController, openLayer, closeLayer } from './ui_motion.js';
import { SessionsViewController } from './sessions_view.js';
import { UsageView } from './usage_view.js';
import { WorkspacesViewController } from './workspaces_view.js';
import { NotificationService } from './notification_service.js';
import { ThemeService } from './theme_service.js';
import { uiPrefs } from './ui_prefs.js';
import { GuidedTour } from './guided_tour.js';

function extractAndClearToken() {
  const hash = window.location.hash;
  let token = null;

  if (hash && hash.includes('token=')) {
    const match = hash.match(/token=([a-f0-9]+)/i);
    if (match) {
      token = match[1];
    }
  }

  // Clear hash immediately for security
  if (window.location.hash) {
    history.replaceState(null, document.title, window.location.pathname + window.location.search);
  }

  // Fallback to localStorage or prompt if running in manual dev mode
  if (!token) {
    token = sessionStorage.getItem('workbench_token');
  }

  if (token) {
    sessionStorage.setItem('workbench_token', token);
  }

  return token;
}

class WorkbenchApp {
  constructor() {
    this.token = extractAndClearToken();
    this.wsEvents = null;
    this.terminalView = null;
    this.taskView = null;
    this.activityView = null;
    this.workspacesView = null;
    this.activeWorkspaceId = null;
    this.blankStart = false;
    this.projectCwd = null;
    this.allowedRoots = [];
    this.statusEl = document.getElementById('ws-status');
  }

  async start() {
    if (!this.token) {
      dialogService.alert({
        title: 'Authentication Required',
        message: 'Missing authentication session token. Please launch via npm start / launcher.js.',
        type: 'error'
      });
      return;
    }

    // Expose app reference globally for component cross-navigation
    window.workbenchApp = this;

    // Render consistent SVG icons across header, tabs, controls, and tags
    initIcons();

    this.activityView = new ActivityViewController();
    this.activityView.loadDirectPrompts(this.token);

    this.taskView = new TaskViewController({
      token: this.token,
      onToast: (msg, type) => this.activityView.toast(msg, type)
    });

    this.terminalView = new TerminalViewController({
      token: this.token,
      onStatusChange: (statuses) => this.terminalView.updateProcessStatuses(statuses),
      onToast: (msg, type) => this.activityView.toast(msg, type),
      onAgentsChanged: (agents) => this.taskView.setAgentTargets(agents)
    });

    // Resizable / collapsible side panes (spring-driven, interruptible)
    this.layout = new LayoutController();
    this.layout.init();

    // Selecting a task brings the inspector into view
    const originalSelect = this.taskView.selectTask.bind(this.taskView);
    this.taskView.selectTask = (id) => {
      originalSelect(id);
      if (this.layout && !this.layout.isOpen('inspector')) this.layout.show('inspector');
    };

    this.sessionsView = new SessionsViewController({
      token: this.token,
      onToast: (msg, type) => this.activityView.toast(msg, type),
      onResumed: (agent) => {
        if (this.terminalView) {
          this.terminalView.clearBuffer(agent);
          this.terminalView.switchTab(agent);
        }
      }
    });
    this.sessionsView.init();

    this.usageView = new UsageView();
    this.usageView.init();

    this.workspacesView = new WorkspacesViewController({
      token: this.token,
      onToast: (msg, type) => this.activityView.toast(msg, type),
      onWorkspaceOpened: async (ws, warnings) => {
        this.activeWorkspaceId = ws.id;
        this.setWorkingFolderDisplay(ws.rootDir);
        await this.taskView.loadTasksForWorkspace(ws.id);
        if (this.terminalView) {
          const tabToOpen = Array.isArray(ws.terminals) && ws.terminals[0]?.id ? ws.terminals[0].id : 'claude';
          this.terminalView.switchTab(tabToOpen);
        }
      },
      onWorkspaceClosed: () => {
        this.activeWorkspaceId = null;
        this.taskView.loadTasksForWorkspace(null);
      }
    });
    this.workspacesView.init();

    this.terminalView.init();

    this.themeService = new ThemeService({
      storage: uiPrefs,
      onChange: (mode, effective) => this._updateThemeButton(mode, effective)
    });
    this.themeService.apply();

    this.notificationService = new NotificationService({
      storage: uiPrefs,
      onOpenApproval: (task) => {
        if (task) {
          this.taskView?.upsertTask(task);
          this.taskView?.openApprovalModal(task);
        }
      },
      onFocusTerminal: (terminalId) => {
        if (terminalId && this.terminalView) {
          this.terminalView.switchTab?.(terminalId);
        }
      }
    });

    this._connectEventsWs();
    await this._verifySession();
    uiPrefs.setToken(this.token);
    this._bindGlobalActions();
    this._checkOnboarding();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.refreshUsage();
      }
    });
    setInterval(() => this.refreshUsage(), 60000);
  }

  _connectEventsWs() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/events`;

    const ws = new WebSocket(wsUrl, [`token.${this.token}`]);
    this.wsEvents = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token: this.token }));
      if (this.statusEl) {
        this.statusEl.className = 'connection-status connected';
        this.statusEl.querySelector('.status-text').textContent = 'Connected';
      }
      if (this._wsEverConnected) {
        this.refreshUsage();
      }
      this._wsEverConnected = true;
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'workbench_event') {
          // Canonical event stream for Activity Feed (single source of truth)
          this.activityView.logWorkbenchEvent(msg.payload);
        } else if (msg.type === 'approval_requested') {
          const payload = msg.payload;
          if (payload.task) {
            this.taskView.upsertTask(payload.task);
            this.taskView.openApprovalModal(payload.task);
            const targetProfile = this.terminalView?.profiles?.find?.(p => p.id === payload.task.toAgent);
            const toName = targetProfile?.name || payload.task.toAgent;
            this.notificationService.notifyApprovalRequest({
              correlationId: payload.correlationId || payload.task.correlationId,
              task: payload.task,
              toAgentName: toName
            });
          }
        } else if (msg.type === 'approval_decision') {
          const payload = msg.payload;
          if (payload.task) this.taskView.upsertTask(payload.task);
        } else if (msg.type === 'task_state_changed') {
          const payload = msg.payload;
          if (payload.task) this.taskView.upsertTask(payload.task);
        } else if (msg.type === 'task_event') {
          const payload = msg.payload;
          this.taskView.upsertTask(payload);
        } else if (msg.type === 'intercom_event') {
          if (msg.payload && msg.payload.task) this.taskView.upsertTask(msg.payload.task);
        } else if (msg.type === 'task_chunk') {
          const payload = msg.payload;
          this.taskView.appendChunk(payload.correlationId, payload.chunk);
        } else if (msg.type === 'terminal_status') {
          this.terminalView.updateProcessStatuses(msg.payload);
          this._setSleepModeUi(this._sleepModeEnabled);
        } else if (msg.type === 'worker_context') {
          this.terminalView?.handleWorkerContext?.(msg.payload);
        } else if (msg.type === 'gemini_mode_pending') {
          if (this.terminalView && typeof this.terminalView.updateModePending === 'function') {
            this.terminalView.updateModePending(msg.payload);
          }
        } else if (msg.type === 'peer_status') {
          if (this.terminalView && typeof this.terminalView.updatePeerStatuses === 'function') {
            this.terminalView.updatePeerStatuses(msg.payload);
          }
        } else if (msg.type === 'agent_activity') {
          this.terminalView.updateActivity(msg.payload);
        } else if (msg.type === 'usage_status') {
          this._applyUsage(msg.payload);
        } else if (msg.type === 'toast') {
          if (msg.payload && msg.payload.message) {
            this.activityView.toast(msg.payload.message, msg.payload.type || 'info');
          }
        } else if (msg.type === 'dispatch_status') {
          this._applyQueueStatus(msg.payload);
        } else if (msg.type === 'settings_changed') {
          this.settings = msg.payload;
          if (msg.payload?.keepAwake) this._updateKeepAwakeIndicator(msg.payload.keepAwake);
        } else if (msg.type === 'keep_awake_changed') {
          this._updateKeepAwakeIndicator(msg.payload);
        } else if (msg.type === 'resource_status') {
          this._applyResourceStatus(msg.payload);
        } else if (msg.type === 'update_status') {
          this._applyUpdateStatus(msg.payload);
        } else if (msg.type === 'terminal_profiles') {
          if (msg.payload && Array.isArray(msg.payload.profiles)) {
            this.terminalView.setProfiles(msg.payload.profiles);
          }
        } else if (msg.type === 'workspace_opened') {
          const ws = msg.payload?.workspace;
          if (ws?.rootDir) this.setWorkingFolderDisplay(ws.rootDir);
          this.activeWorkspaceId = ws?.id || null;
          this.workspacesView?.refresh();
          if (ws?.id) this.taskView?.loadTasksForWorkspace(ws.id);
          this.terminalView?.reconnectAll();
        } else if (msg.type === 'workspace_closed') {
          this.activeWorkspaceId = null;
          this.workspacesView?.refresh();
          this.taskView?.loadTasksForWorkspace(null);
        } else if (msg.type === 'workspace_changed') {
          const newCwd = msg.payload.projectCwd;
          this.setWorkingFolderDisplay(newCwd);
          if (msg.payload.activeWorkspace) {
            this.activeWorkspaceId = msg.payload.activeWorkspace.id;
            this.workspacesView?.refresh();
            this.taskView?.loadTasksForWorkspace(this.activeWorkspaceId);
          }
        } else if (msg.type === 'gemini_approval') {
          const payload = msg.payload || {};
          const sleepTag = payload.sleepMode ? ' [Sleep Mode]' : '';
          this.activityView.logWorkbenchEvent({
            eventId: `GEMINI_APPROVAL_${payload.timestamp || Date.now()}`,
            eventType: payload.decision === 'AUTO_APPROVED' ? 'GEMINI_AUTO_APPROVED' : 'GEMINI_APPROVAL_ESCALATED',
            level: payload.decision === 'AUTO_APPROVED' ? 'INFO' : 'WARN',
            timestamp: payload.timestamp || Date.now(),
            summary: payload.decision === 'AUTO_APPROVED'
              ? `Auto-approved Gemini prompt (${payload.reason})${sleepTag}: ${payload.command || ''}`
              : `Gemini permission prompt needs your review (${payload.reason}): ${payload.command || ''}`
          });
          if (payload.decision === 'ESCALATED') {
            this.notificationService.notifyEscalatedPrompt({
              terminalId: payload.terminalId || 'gemini',
              command: payload.command,
              reason: payload.reason
            });
          }
        } else if (msg.type === 'gemini_sleep_mode_changed') {
          const enabled = !!(msg.payload && msg.payload.enabled);
          this._setSleepModeUi(enabled);
          this.activityView.toast(`Gemini Sleep Mode turned ${enabled ? 'ON' : 'OFF'}`, enabled ? 'warning' : 'info');
        }
      } catch (e) {
        console.error('Error handling WebSocket event:', e);
      }
    };

    ws.onclose = () => {
      if (this.statusEl) {
        this.statusEl.className = 'connection-status';
        this.statusEl.querySelector('.status-text').textContent = 'Disconnected';
      }
      setTimeout(() => this._connectEventsWs(), 2000);
    };
  }

  _applyQueueStatus(status) {
    if (!status) return;
    this.terminalView?.updateQueue(status);
    this.taskView?.setQueueStatus(status);
  }

  async refreshQueue() {
    try {
      const res = await fetch('/api/queue', { headers: { 'X-Session-Token': this.token } });
      const data = await res.json();
      if (data.settings) {
        this.settings = data.settings;
        if (data.settings.keepAwake) this._updateKeepAwakeIndicator(data.settings.keepAwake);
      }
      this._applyQueueStatus(data);
    } catch (e) {}
  }

  async openSettings() {
    await this.refreshQueue();
    const s = this.settings || { agentApproval: 'auto' };
    const values = await dialogService.form({
      title: 'Workbench Settings',
      icon: 'settings',
      confirmText: 'Save',
      message: s.persistent
        ? `Tasks, events and notifications are stored on this computer in ${s.dbPath}.`
        : 'This instance keeps its work queue in memory only (no database path was configured).',
      fields: [
        {
          name: 'agentApproval',
          label: 'Tasks one terminal sends to another',
          type: 'select',
          value: s.agentApproval,
          options: [
            { value: 'auto', label: 'Queue automatically (no approval)' },
            { value: 'required', label: 'Ask me to approve each one first' }
          ],
          help: s.agentApprovalLocked
            ? 'This setting is fixed by how the workbench was started.'
            : 'Tasks you create in the New Task box always show the approval sheet.'
        },
        {
          name: 'pauseClockWhileSteering',
          label: "Pause a task's time limit while you're steering it",
          type: 'select',
          value: s.pauseClockWhileSteering !== false ? 'on' : 'off',
          options: [
            { value: 'on', label: 'On (recommended)' },
            { value: 'off', label: 'Off' }
          ],
          help: "Pauses the execution timeout while you are typing or giving direct commands to the agent."
        },
        {
          name: 'keepAwake',
          label: 'Keep the computer awake while agents are working',
          type: 'select',
          value: s.keepAwake?.enabled !== false && s.keepAwake !== false ? 'on' : 'off',
          options: [
            { value: 'on', label: 'On (recommended)' },
            { value: 'off', label: 'Off' }
          ],
          help: 'Prevents idle sleep only. The screen can still turn off or lock; closing the lid or choosing Sleep still works. Uses more battery on laptops.'
        },
        {
          name: 'geminiDailyLimit',
          label: 'Gemini requests per day (for the usage estimate)',
          type: 'text',
          value: String(s.geminiDailyLimit || 1000),
          help: 'Gemini CLI does not report your remaining quota, so OrcheDev estimates it from the requests made since midnight Pacific time against this limit.'
        },
        {
          name: 'maxRamPct',
          label: 'Memory limit (% of RAM)',
          type: 'select',
          value: String(s.maxRamPct || 70),
          options: [50, 60, 70, 80, 90].map(n => ({ value: String(n), label: `${n}%${n === 70 ? ' (default)' : ''}` })),
          help: 'Above this, OrcheDev pauses new terminals and queued tasks until memory frees up. Running agents are never stopped.'
        },
        {
          name: 'nodeHeapMb',
          label: 'Node heap limit (Gemini & Node CLIs)',
          type: 'select',
          value: String(s.nodeHeapMb !== undefined ? s.nodeHeapMb : 4096),
          options: [
            { value: '4096', label: '4 GB (4096 MB, default)' },
            { value: '2048', label: '2 GB (2048 MB)' },
            { value: '6144', label: '6 GB (6144 MB)' },
            { value: '8192', label: '8 GB (8192 MB)' },
            { value: '0', label: 'Off' }
          ],
          help: 'Heap limit for Gemini and other Node-based agent terminals. Applies to terminals started after you change it. Off lets the CLI decide (Gemini then uses half your RAM).'
        },
        {
          name: 'strictMcp',
          label: "Load only OrcheDev's tools in agent terminals",
          type: 'select',
          value: s.strictMcp ? 'on' : 'off',
          options: [
            { value: 'off', label: 'Off (load your own MCP servers too, default)' },
            { value: 'on', label: "On (load only OrcheDev's tools)" }
          ],
          help: "Claude terminals load only OrcheDev's tools, not the MCP servers from your own Claude settings. Saves about 7 MB per Claude terminal (more if you have local MCP servers). Applies to terminals started after you change it."
        },
        {
          name: 'hibernateMinutes',
          label: 'Hibernate idle agents after',
          type: 'select',
          value: String(s.hibernateMinutes || 0),
          options: [
            { value: '0', label: 'Off (default)' },
            { value: '15', label: '15 minutes' },
            { value: '30', label: '30 minutes' },
            { value: '60', label: '1 hour (60 minutes)' }
          ],
          help: 'Stops an idle agent terminal to free its memory and wakes it with its conversation when work arrives or you click its tab. Applies from now on.'
        },
        {
          name: 'sleepSwitchMaxWaitMinutes',
          label: 'Sleep Mode: force YOLO switch after',
          type: 'number',
          value: String(s.sleepSwitchMaxWaitMinutes || 5),
          min: 1,
          max: 60,
          help: 'When Sleep Mode is turned on while an agent is busy, OrcheDev waits for the current turn to finish. If the turn takes longer than this bound, it restarts into YOLO at the next safe point (1 to 60 minutes, default 5).'
        },
        {
          name: 'sessionPolicyGemini',
          label: 'Gemini session policy',
          type: 'select',
          value: s.sessionPolicyGemini || 'per_task',
          options: [
            { value: 'per_task', label: 'Fresh session per task (default)' },
            { value: 'continue', label: 'Continue same conversation' },
            { value: 'every_n', label: 'Fresh session every N tasks' }
          ],
          help: 'A fresh session keeps Gemini fast and frees memory. Claude keeps its context across tasks.'
        },
        {
          name: 'sessionPolicyCodex',
          label: 'Codex session policy',
          type: 'select',
          value: s.sessionPolicyCodex || 'per_task',
          options: [
            { value: 'per_task', label: 'Fresh session per task (default)' },
            { value: 'continue', label: 'Continue same conversation' },
            { value: 'every_n', label: 'Fresh session every N tasks' }
          ]
        },
        {
          name: 'sessionPolicyClaude',
          label: 'Claude session policy',
          type: 'select',
          value: s.sessionPolicyClaude || 'continue',
          options: [
            { value: 'continue', label: 'Continue same conversation (default)' },
            { value: 'per_task', label: 'Fresh session per task' },
            { value: 'every_n', label: 'Fresh session every N tasks' }
          ]
        },
        {
          name: 'sessionEveryN',
          label: 'New session every N tasks',
          type: 'number',
          value: String(s.sessionEveryN || 5),
          min: 2,
          max: 20,
          help: 'When session policy is set to every_n, restarts after this many completed tasks (2 to 20, default 5).'
        },
        {
          name: 'keepRetiredSessionDays',
          label: 'Keep retired session mirrors (days)',
          type: 'number',
          value: String(s.keepRetiredSessionDays ?? 7),
          min: 0,
          max: 90,
          help: 'Days to keep mirrored transcripts of retired sessions before deleting (0 to 90, 0 = delete at once, default 7).'
        },
        {
          name: 'handoffThresholdPct',
          label: 'Handoff context threshold (%)',
          type: 'number',
          value: String(s.handoffThresholdPct || 60),
          min: 30,
          max: 90,
          help: 'Prompt agent to write a handoff when context usage crosses this percentage (30 to 90, default 60).'
        },
        {
          name: 'handoffMaxTokens',
          label: 'Handoff max tokens cap',
          type: 'number',
          value: String(s.handoffMaxTokens || 400000),
          min: 50000,
          max: 2000000,
          help: 'Hard token limit to trigger handoff regardless of model window size (50k to 2M, default 400,000).'
        },
        // The desktop app always shows approvals as system notifications (server/os_notifier.js);
        // in a browser they need the browser's permission, so the choice is offered there only.
        // The dialog has no checkbox type, hence a select.
        ...(this.notificationService.desktop ? [] : [{
          name: 'notifyApprovals',
          label: 'System notifications for approvals',
          type: 'select',
          value: this.notificationService.isEnabled() ? 'on' : 'off',
          options: [
            { value: 'on', label: 'Show when OrcheDev is in the background' },
            { value: 'off', label: 'Off' }
          ],
          help: 'Your browser asks for permission the first time.'
        }]),
        ...(this.notificationService.desktop ? [
          {
            name: 'autoCheckUpdates',
            label: 'Check for updates automatically',
            type: 'select',
            value: s.autoCheckUpdates !== false ? 'on' : 'off',
            options: [
              { value: 'on', label: 'On (checks hourly and on focus, default)' },
              { value: 'off', label: 'Off (manual checks only)' }
            ],
            help: 'When off, OrcheDev makes no network requests to GitHub on its own. You can still check manually.'
          },
          {
            name: 'desktopUpdates',
            label: `Updates (OrcheDev v${this.appVersion || '?'})`,
            type: 'select',
            value: 'idle',
            options: [
              { value: 'idle', label: `Installed: v${this.appVersion || '?'}` },
              { value: 'check', label: 'Check for updates now' }
            ],
            help: 'OrcheDev also checks every hour and when you come back to it, and always asks before installing.'
          }
        ] : []),
        {
          name: 'externalIntegrations',
          label: 'External system integrations (Gemini extension, temp files)',
          type: 'select',
          value: 'keep',
          options: [
            { value: 'keep', label: 'Installed (active)' },
            { value: 'remove', label: 'Remove external integrations now' }
          ],
          help: 'Cleans the Gemini extension (~/.gemini/extensions/orchedev-workbench) and temporary session files. Re-created automatically when terminals start.'
        },
        {
          name: 'directPromptRetentionDays',
          label: 'Direct prompt retention',
          type: 'number',
          value: String(s.directPromptRetentionDays ?? 30),
          min: 0,
          max: 365,
          help: "days (0 = don't store prompt text)"
        },
        {
          name: 'privacy',
          label: 'Privacy',
          type: 'select',
          value: 'none',
          options: [
            { value: 'none', label: 'No telemetry. Only the update check talks to GitHub.' },
            { value: 'showNotice', label: 'Show the privacy notice again' },
            { value: 'privacy', label: 'Open the privacy policy' },
            { value: 'codeSigning', label: 'Open the code signing policy' },
            { value: 'license', label: 'Open the license' },
            { value: 'notice', label: 'Open the NOTICE file' }
          ],
          help: 'Pages open in your browser after you save.'
        },
        {
          name: 'onboardingHelp',
          label: 'Welcome Tour & Release Notes',
          type: 'select',
          value: 'none',
          options: [
            { value: 'none', label: 'Choose an option…' },
            { value: 'demo', label: 'Start the guided demo (tour of the window)' },
            { value: 'welcomeTour', label: 'Show the welcome steps, then the demo' },
            { value: 'whatsNew', label: "What's new in OrcheDev" }
          ],
          help: 'Runs after you save. The demo only shows you around; it changes nothing.'
        }
      ]
    });
    if (!values) return;
    // Run after the Settings dialog has closed: the welcome steps reuse the same dialog element.
    this._runAfterModalsClose(() => {
      if (values.onboardingHelp === 'demo') this.startGuidedTour();
      else if (values.onboardingHelp === 'welcomeTour') this.startWelcomeFlow({ force: true, startTour: true });
      else if (values.onboardingHelp === 'whatsNew') this.showWhatsNew({ force: true });
    });
    if (values.desktopUpdates === 'check') {
      try {
        const checkRes = await fetch('/api/desktop/check-updates', {
          method: 'POST',
          headers: { 'X-Session-Token': this.token }
        });
        const checkData = await checkRes.json();
        if (checkData.ok) {
          this.activityView.toast('Checking for updates...', 'info');
        } else {
          this.activityView.toast(checkData.error || 'Update check failed', 'warning');
        }
      } catch (err) {
        this.activityView.toast(`Update check error: ${err.message}`, 'error');
      }
    }
    if (values.externalIntegrations === 'remove'
      && await dialogService.confirm({
        title: 'Remove OrcheDev integrations?',
        message: 'This removes the OrcheDev Gemini extension (~/.gemini/extensions/orchedev-workbench) and OrcheDev temp files. Files a running OrcheDev still uses are kept. OrcheDev adds them again the next time it starts a terminal.',
        confirmText: 'Remove'
      })) {
      try {
        const remRes = await fetch('/api/integrations/remove', {
          method: 'POST',
          headers: { 'X-Session-Token': this.token }
        });
        const remData = await remRes.json();
        if (remData.ok) {
          this.activityView.toast(`Removed ${remData.removed?.length || 0} external integration item(s)`, 'info');
        } else {
          this.activityView.toast(`Cleanup failed: ${remData.error}`, 'error');
        }
      } catch (err) {
        this.activityView.toast(`Cleanup error: ${err.message}`, 'error');
      }
    }
    if (values.privacy === 'showNotice') {
      this.startWelcomeFlow({ force: true, startTour: false });
    } else if (values.privacy && values.privacy !== 'none') {
      try {
        await fetch('/api/open-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
          body: JSON.stringify({ id: values.privacy })
        });
      } catch {}
    }
    if (values.notifyApprovals !== undefined) {
      this.notificationService.setEnabled(values.notifyApprovals === 'on');
    }
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({
          agentApproval: values.agentApproval,
          ...(values.autoCheckUpdates !== undefined ? { autoCheckUpdates: values.autoCheckUpdates === 'on' } : {}),
          ...(values.keepAwake !== undefined ? { keepAwake: values.keepAwake === 'on' } : {}),
          ...(String(values.geminiDailyLimit || '').trim() ? { geminiDailyLimit: Number(String(values.geminiDailyLimit).trim()) } : {}),
          ...(String(values.maxRamPct || '').trim() ? { maxRamPct: Number(String(values.maxRamPct).trim()) } : {}),
          ...(values.nodeHeapMb !== undefined ? { nodeHeapMb: Number(values.nodeHeapMb) } : {}),
          ...(values.strictMcp !== undefined ? { strictMcp: values.strictMcp === 'on' } : {}),
          ...(values.hibernateMinutes !== undefined ? { hibernateMinutes: Number(values.hibernateMinutes) } : {}),
          ...(values.sleepSwitchMaxWaitMinutes !== undefined ? { sleepSwitchMaxWaitMinutes: Number(values.sleepSwitchMaxWaitMinutes) } : {}),
          ...(values.sessionPolicyGemini !== undefined ? { sessionPolicyGemini: values.sessionPolicyGemini } : {}),
          ...(values.sessionPolicyCodex !== undefined ? { sessionPolicyCodex: values.sessionPolicyCodex } : {}),
          ...(values.sessionPolicyClaude !== undefined ? { sessionPolicyClaude: values.sessionPolicyClaude } : {}),
          ...(values.sessionEveryN !== undefined ? { sessionEveryN: Number(values.sessionEveryN) } : {}),
          ...(values.keepRetiredSessionDays !== undefined ? { keepRetiredSessionDays: Number(values.keepRetiredSessionDays) } : {}),
          ...(values.handoffThresholdPct !== undefined ? { handoffThresholdPct: Number(values.handoffThresholdPct) } : {}),
          ...(values.handoffMaxTokens !== undefined ? { handoffMaxTokens: Number(values.handoffMaxTokens) } : {}),
          ...(values.pauseClockWhileSteering !== undefined ? { pauseClockWhileSteering: values.pauseClockWhileSteering === 'on' } : {}),
          ...(values.directPromptRetentionDays !== undefined ? { directPromptRetentionDays: Number(values.directPromptRetentionDays) } : {})
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save settings');
      this.settings = data;
      if (data.keepAwake) this._updateKeepAwakeIndicator(data.keepAwake);
      this.activityView.toast('Settings saved', 'success');
    } catch (err) {
      this.activityView.toast(`Settings not saved: ${err.message}`, 'error');
    }
  }

  async _runAfterModalsClose(fn, timeoutMs = 5000) {
    const until = Date.now() + timeoutMs;
    await new Promise(r => setTimeout(r, 50));
    while (isAnyModalOpen() && Date.now() < until) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (!isAnyModalOpen()) fn();
  }

  async _checkOnboarding() {
    // Section 8 point 12: If another modal is already open, poll up to 30s. If still blocked, skip.
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      if (!isAnyModalOpen()) break;
      await new Promise(r => setTimeout(r, 400));
    }
    if (isAnyModalOpen()) return;

    let status = null;
    try {
      const r = await fetch('/api/onboarding/status', { headers: { 'X-Session-Token': this.token } });
      if (r.ok) status = await r.json();
    } catch {}
    if (!status) return;

    if (status.needsWelcome) {
      await this.startWelcomeFlow({ status });
    } else if (status.needsWhatsNew && Array.isArray(status.changelog) && status.changelog.length > 0) {
      await this.showWhatsNew({ changelog: status.changelog, currentVersion: status.currentVersion });
    }
  }

  async startWelcomeFlow({ status = null, force = false, startTour = true } = {}) {
    const isDesktop = !!this.notificationService?.desktop;
    const autoCheckDefault = status?.autoCheckUpdates !== false ? 'on' : 'off';

    const steps = [
      {
        title: 'Human-Directed Multi-Agent Orchestration',
        icon: 'bot',
        body: 'Welcome to OrcheDev! Coordinate Claude Code, Gemini CLI, and specialized agent terminals side by side. You direct the architecture, review decisions, and guide workflows while agents handle focused implementation.'
      },
      {
        title: 'Terminal Canvas & Durable Work Queue',
        icon: 'terminal',
        body: 'Every agent runs in its own native ConPTY terminal session. Hand tasks between terminals using the queue or @terminal mentions. Tasks and conversation histories survive restarts and network reconnects.'
      },
      {
        title: 'Interactive Approvals & Sleep Mode',
        icon: 'sparkles',
        body: 'Tool executions wait for your review by default. For unattended or overnight tasks, toggle Sleep Mode: Gemini runs in autonomous YOLO mode while OrcheDev enforces hard policy deny-rules against touching secrets or destructive commands.'
      },
      {
        title: 'Zero Telemetry, Complete Local Privacy',
        icon: 'shield',
        body: 'OrcheDev has no telemetry, analytics or accounts. The only network request it makes by itself is the update check to github.com, which you can turn off below or in Settings.\n\n'
          + 'On this computer it adds a small Gemini extension (~/.gemini/extensions/orchedev-workbench) while Gemini terminals run, keeps copies of agent conversations in a .workbench_cli_sessions folder in each project, and asks the system not to sleep while agents work (switchable in Settings).\n\n'
          + 'Privacy policy: https://orchedev.com/privacy.html',
        ...(isDesktop ? {
          fields: [
            {
              name: 'autoCheckUpdates',
              label: 'Check for updates automatically',
              type: 'select',
              value: autoCheckDefault,
              options: [
                { value: 'on', label: 'On (checks hourly and on focus, recommended)' },
                { value: 'off', label: 'Off (manual checks only)' }
              ],
              help: 'You can change this at any time in Settings.'
            }
          ]
        } : {})
      }
    ];

    const res = await dialogService.steps({
      steps,
      finishText: 'Get Started',
      skipText: 'Skip',
      icon: 'sparkles',
      skipStepIndex: steps.length - 1
    });

    const autoCheck = res.values?.autoCheckUpdates !== undefined
      ? (res.values.autoCheckUpdates === 'on' || res.values.autoCheckUpdates === true)
      : (status?.autoCheckUpdates !== false);

    // Section 8 point 13: Skip or Finish sets completedWelcome: true and acknowledges privacy
    try {
      await fetch('/api/onboarding/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({
          completedWelcome: true,
          autoCheckUpdates: autoCheck,
          acknowledgedVersion: status?.currentVersion || undefined
        })
      });
    } catch {}

    if (startTour && res.finished) {
      this.startGuidedTour();
    }
  }

  async showWhatsNew({ changelog = null, currentVersion = null, force = false } = {}) {
    let list = changelog;
    let ver = currentVersion;

    if (force || !list) {
      try {
        const r = await fetch('/api/onboarding/changelog?limit=3', { headers: { 'X-Session-Token': this.token } });
        if (r.ok) {
          const s = await r.json();
          list = s.changelog;
          ver = s.currentVersion || ver;
        }
      } catch {}
    }

    if (!Array.isArray(list) || list.length === 0) {
      this.activityView.toast('No release notes available for this version', 'info');
      return;
    }

    let modal = document.getElementById('modal-whats-new');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'modal-whats-new';
      modal.className = 'modal-backdrop';
      modal.style.display = 'none';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'whats-new-title');
      document.body.appendChild(modal);
    }

    modal.innerHTML = `
      <div class="modal-dialog modal-dialog-md" role="document">
        <div class="modal-header">
          <div class="modal-title" id="whats-new-title">
            <span class="modal-icon">${getIcon('sparkles', 18, 'dialog-icon')}</span>
            <span>What's New in OrcheDev${ver ? ` v${ver}` : ''}</span>
          </div>
          <button class="btn-close" id="btn-whats-new-close" title="Close (Esc)" aria-label="Close">&times;</button>
        </div>
        <div class="modal-body">
          <div class="changelog-content" id="changelog-modal-body"></div>
        </div>
        <div class="modal-footer" style="display:flex;justify-content:space-between;">
          <button class="btn btn-sm btn-secondary" id="btn-whats-new-tour">Take the tour</button>
          <button class="btn btn-sm btn-primary" id="btn-whats-new-gotit">Got it</button>
        </div>
      </div>
    `;

    const container = modal.querySelector('#changelog-modal-body');
    renderChangelogToDom(list, container);

    const dismissServer = async () => {
      if (ver) {
        try {
          await fetch('/api/onboarding/dismiss', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
            body: JSON.stringify({ acknowledgedVersion: ver })
          });
        } catch {}
      }
    };

    return new Promise((resolve) => {
      let closed = false;
      const close = async (startTour = false) => {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKey, true);
        closeLayer(modal, () => {
          modal.remove();
        });
        await dismissServer();
        if (startTour) this.startGuidedTour();
        resolve();
      };

      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          close(false);
          return;
        }
        if (e.key === 'Tab') {
          const focusable = Array.from(modal.querySelectorAll('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'));
          if (focusable.length > 0) {
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (e.shiftKey) {
              if (document.activeElement === first || !modal.contains(document.activeElement)) {
                e.preventDefault();
                last.focus();
              }
            } else {
              if (document.activeElement === last || !modal.contains(document.activeElement)) {
                e.preventDefault();
                first.focus();
              }
            }
          }
        }
      };
      document.addEventListener('keydown', onKey, true);

      modal.querySelector('#btn-whats-new-close')?.addEventListener('click', () => close(false));
      modal.querySelector('#btn-whats-new-gotit')?.addEventListener('click', () => close(false));
      modal.querySelector('#btn-whats-new-tour')?.addEventListener('click', () => close(true));

      openLayer(modal);

      requestAnimationFrame(() => {
        modal.querySelector('#btn-whats-new-gotit')?.focus();
      });
    });
  }

  startGuidedTour() {
    const tour = new GuidedTour();
    tour.start();
  }

  setWorkingFolderDisplay(cwd, allowedRoots = null) {
    this.projectCwd = cwd;
    if (Array.isArray(allowedRoots)) {
      this.allowedRoots = allowedRoots;
    }

    const pathEl = document.getElementById('ws-path-display');
    if (pathEl) {
      pathEl.textContent = cwd;
      pathEl.title = `Current Project Working Directory: ${cwd}`;
    }

    if (this.taskView) {
      this.taskView.setProjectCwd(cwd);
    }

    // Populate quick-switch dropdown if multiple authorized roots are available
    const switchEl = document.getElementById('ws-quick-switch');
    if (switchEl && this.allowedRoots && this.allowedRoots.length > 1) {
      switchEl.innerHTML = this.allowedRoots.map(root => {
        const isSelected = root.toLowerCase() === cwd.toLowerCase() ? 'selected' : '';
        const shortName = root.split(/[\\/]/).filter(Boolean).pop() || root;
        return `<option value="${root}" ${isSelected}>${shortName} (${root})</option>`;
      }).join('');
      switchEl.style.display = 'inline-block';
    } else if (switchEl) {
      switchEl.style.display = 'none';
    }
  }

  async _verifySession() {
    try {
      const res = await fetch('/api/session/verify', {
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json();
      if (data.allowedRoots) {
        this.allowedRoots = data.allowedRoots;
      }
      this.activeWorkspaceId = data.activeWorkspaceId || null;
      this.blankStart = !!data.blankStart;
      if (data.projectCwd) {
        this.setWorkingFolderDisplay(data.projectCwd, data.allowedRoots);
      }
      if (this.workspacesView) {
        await this.workspacesView.refresh();
      }
      if (this.activeWorkspaceId) {
        await this.taskView.loadTasksForWorkspace(this.activeWorkspaceId);
      } else if (this.blankStart) {
        this.taskView.setActiveWorkspaceId(null);
      } else {
        await this.taskView.loadInitialTasks();
      }
      if (data.terminals) {
        this.terminalView.updateProcessStatuses(data.terminals);
      }
      if (data.settings) this.settings = data.settings;
      if (data.activity) this.terminalView.updateActivity(data.activity);
      if (data.usage) this._applyUsage(data.usage);
      await this.refreshQueue();
      if (typeof data.geminiSleepMode === 'boolean') {
        this._setSleepModeUi(data.geminiSleepMode);
      }
      if (typeof data.desktop === 'boolean') {
        this.notificationService.desktop = data.desktop;
      }
      this.notificationService.bindFirstClickPermission();

      this.appVersion = data.version || null;
      if (data.availableUpdate) {
        this._applyUpdateStatus(data.availableUpdate);
      }

      // Query active peers for initial MCP bridge health indicators
      try {
        const peersRes = await fetch('/api/intercom/peers', {
          headers: { 'X-Session-Token': this.token }
        });
        const peers = await peersRes.json();
        if (Array.isArray(peers) && this.terminalView && typeof this.terminalView.updatePeerStatuses === 'function') {
          this.terminalView.updatePeerStatuses(peers);
        }
      } catch (err) {}
    } catch (e) {
      console.error('Session verify failed:', e);
    }
  }

  _bindGlobalActions() {
    // 1. One-Click Copy Working Folder Path
    const copyPathBtn = document.getElementById('btn-copy-ws-path');
    if (copyPathBtn) {
      copyPathBtn.addEventListener('click', () => {
        if (!this.projectCwd) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(this.projectCwd).then(() => {
            copyPathBtn.classList.add('btn-copied');
            copyPathBtn.innerHTML = getIcon('check', 13);
            setTimeout(() => {
              copyPathBtn.classList.remove('btn-copied');
              copyPathBtn.innerHTML = getIcon('copy', 13);
            }, 1500);
          }).catch(err => {
            this.activityView.toast(`Copy failed: ${err.message}`, 'error');
          });
        }
      });
    }

    // 2. Quick Switch Dropdown for Authorized Roots
    const switchEl = document.getElementById('ws-quick-switch');
    if (switchEl) {
      switchEl.addEventListener('change', async (e) => {
        const targetPath = e.target.value;
        if (!targetPath || targetPath === this.projectCwd) return;

        try {
          const res = await fetch('/api/workspace/select', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Session-Token': this.token
            },
            body: JSON.stringify({ path: targetPath })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to switch workspace');

          this.setWorkingFolderDisplay(data.projectCwd);
          this.activityView.toast(`Switched working folder to: ${data.projectCwd}`, 'info');
        } catch (err) {
          this.activityView.toast(`Workspace switch failed: ${err.message}`, 'error');
          // Revert selection
          switchEl.value = this.projectCwd;
        }
      });
    }

    // 3. Browse Folder Dialog (Windows native PowerShell dialog)
    const browseBtn = document.getElementById('btn-browse-folder');
    if (browseBtn) {
      browseBtn.addEventListener('click', async () => {
        browseBtn.disabled = true;
        browseBtn.textContent = 'Selecting...';
        try {
          const res = await fetch('/api/workspace/browse', {
            method: 'POST',
            headers: { 'X-Session-Token': this.token }
          });
          const data = await res.json();
          if (data.projectCwd && !data.cancelled) {
            this.setWorkingFolderDisplay(data.projectCwd);
            this.activityView.toast(`Working folder updated: ${data.projectCwd}`, 'info');
          }
        } catch (err) {
          this.activityView.toast(`Folder browse error: ${err.message}`, 'error');
        } finally {
          browseBtn.disabled = false;
          browseBtn.textContent = 'Browse...';
        }
      });
    }

    // 4. Clickable path display for manual prompt entry
    const pathEl = document.getElementById('ws-path-display');
    if (pathEl) {
      pathEl.style.cursor = 'pointer';
      pathEl.addEventListener('click', async () => {
        const manual = await dialogService.prompt({
          title: 'Set Working Project Directory',
          message: 'Enter absolute path to an accessible project workspace:',
          placeholder: 'D:\\Projects\\MyApp',
          defaultValue: this.projectCwd || '',
          icon: 'folder'
        });
        if (manual && manual.trim()) {
          try {
            const res = await fetch('/api/workspace/select', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Session-Token': this.token
              },
              body: JSON.stringify({ path: manual.trim() })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to set directory');
            this.setWorkingFolderDisplay(data.projectCwd);
            this.activityView.toast(`Working folder set to: ${data.projectCwd}`, 'info');
          } catch (e) {
            this.activityView.toast(e.message, 'error');
          }
        }
      });
    }

    // 5. Settings
    document.getElementById('btn-settings')?.addEventListener('click', () => this.openSettings());
    document.getElementById('btn-keep-awake')?.addEventListener('click', () => this.openSettings());

    // Theme toggle button
    const themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) {
      this._updateThemeButton(this.themeService.get(), this.themeService.effective());
      themeBtn.addEventListener('click', () => {
        this.themeService.cycle();
      });
    }

    // 6. Shutdown Button
    const shutdownBtn = document.getElementById('btn-shutdown');
    if (shutdownBtn) {
      shutdownBtn.addEventListener('click', async () => {
        const confirmed = await dialogService.confirm({
          title: 'Shutdown Workbench',
          message: 'Terminate all interactive terminals, close background bridges, and shutdown the workbench server listener?',
          confirmText: 'Shutdown',
          destructive: true,
          icon: 'power'
        });

        if (confirmed) {
          try {
            await fetch('/api/shutdown', {
              method: 'POST',
              headers: { 'X-Session-Token': this.token }
            });
            document.body.innerHTML = `
              <div style="display:flex; height:100vh; align-items:center; justify-content:center; flex-direction:column; gap:16px;">
                <h2>Workbench Shutdown Complete</h2>
                <p style="color:var(--text-muted);">All terminal sessions, managed processes, and server listeners were cleanly terminated.</p>
                <p style="color:var(--text-dim);">You may close this window.</p>
              </div>
            `;
          } catch (e) {
            window.close();
          }
        }
      });
    }

    // 6. Gemini Sleep Mode toggle (BUG-019): on runs every Gemini terminal with
    // --approval-mode yolo, off with default. Idle Gemini terminals restart with their
    // session resumed; busy ones switch when their turn ends.
    const sleepModeBtn = document.getElementById('btn-gemini-sleep-mode');
    if (sleepModeBtn) {
      sleepModeBtn.addEventListener('click', async () => {
        const turningOn = !sleepModeBtn.classList.contains('active');
        if (turningOn) {
          const confirmed = await dialogService.confirm({
            title: 'Enable Gemini Sleep Mode?',
            message: 'Gemini approves everything (YOLO) while Sleep Mode is on: file edits and shell commands run without asking you, for unattended use (e.g. overnight). OrcheDev still blocks edits to .env, *.key, *.pem, SSH keys and the .git folder, edits outside the workspace, and destructive commands such as rm -rf, del /s, format and git push --force. Anything else Gemini decides to do will run. Idle Gemini terminals restart now with their conversation resumed; busy ones switch when their current turn ends. Mode changes are logged to the Activity Feed.',
            confirmText: 'Enable Sleep Mode',
            icon: 'alert-triangle'
          });
          if (!confirmed) return;
        }

        sleepModeBtn.disabled = true;
        try {
          const res = await fetch('/api/gemini/sleep-mode', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Session-Token': this.token
            },
            body: JSON.stringify({ enabled: turningOn })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to update sleep mode');
          this._setSleepModeUi(data.enabled);
        } catch (err) {
          this.activityView.toast(`Sleep Mode change failed: ${err.message}`, 'error');
        } finally {
          sleepModeBtn.disabled = false;
        }
      });
    }

    // 7. Update Available Pill
    const updatePill = document.getElementById('pill-update-available');
    if (updatePill) {
      updatePill.addEventListener('click', async () => {
        if (!this.availableUpdate) return;
        const confirmed = await dialogService.confirm({
          title: 'Install Update',
          message: `Install OrcheDev v${this.availableUpdate.version} and restart? Your terminals will close. Queued work is kept.`,
          confirmText: 'Install & Restart',
          cancelText: 'Later',
          icon: 'download'
        });
        if (confirmed) {
          try {
            const post = (force) => fetch('/api/desktop/install-update', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
              body: JSON.stringify({ force })
            });
            let res = await post(false);
            if (res.status === 409) {
              // Agents are mid-task: installing restarts their terminals.
              const info = await res.json().catch(() => ({}));
              const n = info.runningTasks || 1;
              const really = await dialogService.confirm({
                title: 'Agents are working',
                message: `${n} task${n === 1 ? ' is' : 's are'} running. Installing now stops ${n === 1 ? 'it' : 'them'}; the queue is kept. Install anyway?`,
                confirmText: 'Install anyway',
                cancelText: 'Wait',
                icon: 'download'
              });
              if (!really) return;
              res = await post(true);
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            this.activityView.toast('Downloading the update; OrcheDev restarts when it is installed...', 'info');
          } catch (e) {
            this.activityView.toast(`Failed to install update: ${e.message}`, 'error');
          }
        }
      });
    }
  }

  _updateThemeButton(mode, effective) {
    const btn = document.getElementById('btn-theme-toggle');
    if (!btn) return;
    const iconName = mode === 'light' ? 'sun' : mode === 'dark' ? 'moon' : 'monitor';
    const label = `Appearance: ${mode.charAt(0).toUpperCase() + mode.slice(1)} (click to cycle)`;
    btn.innerHTML = getIcon(iconName, 16);
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  _updateKeepAwakeIndicator(status) {
    const btn = document.getElementById('btn-keep-awake');
    if (!btn) return;
    const isHeld = !!(status && status.held);
    if (isHeld) {
      btn.style.display = 'inline-flex';
      const reason = status.reason || 'Agents working';
      btn.title = `Keeping your computer awake (${reason})`;
      const label = document.getElementById('label-keep-awake');
      if (label) label.textContent = 'Awake';
    } else {
      btn.style.display = 'none';
    }
  }

  _applyUpdateStatus(payload) {
    this.availableUpdate = payload && payload.version ? payload : null;
    const pill = document.getElementById('pill-update-available');
    if (!pill) return;
    if (this.availableUpdate) {
      pill.style.display = 'inline-flex';
      const valEl = document.getElementById('val-update-version');
      if (valEl) valEl.textContent = `v${this.availableUpdate.version}`;
      pill.title = `Update available: v${this.availableUpdate.version} (click to install)`;
    } else {
      pill.style.display = 'none';
    }
  }

  _applyResourceStatus(payload) {
    const banner = document.getElementById('ram-cap-banner');
    if (!banner) return;
    this.resourceStatus = payload || null;
    const state = payload && (payload.state || (payload.isCapped ? 'over' : 'ok'));
    if (!payload || state === 'ok') {
      banner.style.display = 'none';
      return;
    }
    const gb = (b) => (Number(b || 0) / 1024 ** 3).toFixed(1);
    banner.style.display = 'flex';
    banner.classList.toggle('banner-danger', state === 'over');
    const textEl = document.getElementById('ram-cap-banner-text');
    if (textEl) {
      textEl.textContent = `Memory: ${gb(payload.usedBytes)} GB of the ${gb(payload.limitBytes)} GB limit (${payload.capPct}% of RAM).`
        + (state === 'over' ? ' New terminals and queued tasks are paused.' : ' Close to the limit.')
        + (payload.top ? ` Largest: ${payload.top.name} (${gb(payload.top.bytes)} GB).` : '');
    }
    const iconEl = document.getElementById('icon-ram-cap-banner');
    if (iconEl && !iconEl.hasChildNodes()) {
      iconEl.innerHTML = getIcon('alert-triangle', 16);
    }
    // Restart the biggest terminal: the user's call, never automatic, and not while it works.
    let btn = document.getElementById('btn-ram-restart');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'btn-ram-restart';
      btn.className = 'btn btn-sm btn-secondary banner-action';
      btn.addEventListener('click', () => this._restartLargestTerminal());
      banner.appendChild(btn);
    }
    const top = payload.top;
    btn.hidden = !top;
    if (top) {
      btn.textContent = `Restart ${top.name}`;
      btn.disabled = !!top.busy;
      btn.title = top.busy ? `${top.name} is working on a task` : `Restart ${top.name} to free its memory`;
    }
  }

  async _restartLargestTerminal() {
    const top = this.resourceStatus && this.resourceStatus.top;
    if (!top || top.busy) return;
    const ok = await dialogService.confirm({
      title: `Restart ${top.name}?`,
      message: `This closes ${top.name}'s current session and starts it again to free memory. Its queued work is kept.`,
      confirmText: 'Restart',
      cancelText: 'Cancel'
    });
    if (!ok) return;
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(top.id)}/restart`, {
        method: 'POST',
        headers: { 'X-Session-Token': this.token }
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      this.activityView.toast(`Restarted ${top.name}`, 'success');
    } catch (e) {
      this.activityView.toast(`Could not restart ${top.name}: ${e.message}`, 'error');
    }
  }

  async refreshUsage() {
    try {
      const res = await fetch('/api/usage', {
        headers: { 'X-Session-Token': this.token }
      });
      if (!res.ok) return;
      const data = await res.json();
      this._applyUsage(data);
    } catch (e) {}
  }

  _applyUsage(snapshot) {
    if (!this.usageView) return;
    this.usageView.update(snapshot);
    this.terminalView.setContextUsage(snapshot && snapshot.context);
  }

  _setSleepModeUi(enabled) {
    if (typeof enabled === 'boolean') {
      this._sleepModeEnabled = enabled;
    }
    const isEnabled = !!this._sleepModeEnabled;
    const btn = document.getElementById('btn-gemini-sleep-mode');
    if (!btn) return;
    btn.classList.toggle('active', isEnabled);
    btn.setAttribute('aria-pressed', isEnabled ? 'true' : 'false');
    const label = document.getElementById('sleep-mode-label');
    const hasRejectedGuards = Object.values(this.terminalView?.statuses || {}).some(
      (s) => s && s.integration === 'gemini' && s.policyRejected
    );
    btn.classList.toggle('guards-degraded', isEnabled && hasRejectedGuards);
    if (label) {
      if (isEnabled && hasRejectedGuards) {
        label.textContent = 'Sleep Mode: ON (guards degraded)';
      } else {
        label.textContent = `Sleep Mode: ${isEnabled ? 'ON' : 'OFF'}`;
      }
    }
    btn.title = isEnabled
      ? (hasRejectedGuards
          ? 'Sleep Mode is ON, but some safety rules were rejected by Gemini. Guards are degraded! Click to turn off.'
          : 'Sleep Mode is ON. Gemini approves everything (YOLO) while Sleep Mode is on. OrcheDev still blocks .env/key/pem files, SSH keys, the .git folder, edits outside the workspace and destructive commands (rm -rf, del /s, format, git push --force, curl | sh). Click to turn off.')
      : 'Sleep Mode is OFF. Turn it on for unattended work: Gemini approves everything (YOLO) while Sleep Mode is on.';
  }
}

export function isAnyModalOpen() {
  const backdrops = document.querySelectorAll('.modal-backdrop');
  for (const el of backdrops) {
    if (el.style.display && el.style.display !== 'none') return true;
    try {
      const style = window.getComputedStyle(el);
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') return true;
    } catch {}
  }
  const tour = document.getElementById('orchedev-tour-root');
  if (tour && tour.style.display !== 'none') {
    try {
      const style = window.getComputedStyle(tour);
      if (style.display !== 'none' && style.visibility !== 'hidden') return true;
    } catch {}
  }
  const whatsNew = document.getElementById('modal-whats-new');
  if (whatsNew && whatsNew.style.display !== 'none') {
    try {
      const style = window.getComputedStyle(whatsNew);
      if (style.display !== 'none' && style.visibility !== 'hidden') return true;
    } catch {}
  }
  return false;
}

// Section 8 point 4: Safe client-side changelog rendering using pure DOM nodes.
// Markdown links render as text only. innerHTML is never used for changelog text.
export function renderChangelogToDom(versions, container) {
  if (!container) return;
  container.innerHTML = '';
  for (const v of versions) {
    const block = document.createElement('div');
    block.className = 'changelog-version-block';

    const h = document.createElement('h4');
    h.className = 'changelog-version-header';
    h.textContent = `v${v.version}${v.date ? ` — ${v.date}` : ''}`;
    block.appendChild(h);

    for (const sec of v.sections) {
      const secTitle = document.createElement('div');
      secTitle.className = 'changelog-section-title';
      secTitle.textContent = sec.title;
      block.appendChild(secTitle);

      const ul = document.createElement('ul');
      ul.className = 'changelog-items-list';

      for (const item of sec.items) {
        const li = document.createElement('li');
        appendFormattedText(li, item.text);

        if (Array.isArray(item.children) && item.children.length > 0) {
          const subUl = document.createElement('ul');
          subUl.className = 'changelog-sub-items';
          for (const sub of item.children) {
            const subLi = document.createElement('li');
            appendFormattedText(subLi, sub);
            subUl.appendChild(subLi);
          }
          li.appendChild(subUl);
        }
        ul.appendChild(li);
      }
      block.appendChild(ul);
    }
    container.appendChild(block);
  }
}

function appendFormattedText(parentEl, rawText) {
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let lastIdx = 0;
  let match;

  while ((match = tokenRegex.exec(rawText)) !== null) {
    if (match.index > lastIdx) {
      parentEl.appendChild(document.createTextNode(rawText.slice(lastIdx, match.index)));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parentEl.appendChild(strong);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      parentEl.appendChild(code);
    } else if (token.startsWith('[') && token.includes('](')) {
      const linkText = token.slice(1, token.indexOf(']('));
      parentEl.appendChild(document.createTextNode(linkText));
    }
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < rawText.length) {
    parentEl.appendChild(document.createTextNode(rawText.slice(lastIdx)));
  }
}

window.isAnyModalOpen = isAnyModalOpen;
window.renderChangelogToDom = renderChangelogToDom;

window.addEventListener('DOMContentLoaded', () => {
  const app = new WorkbenchApp();
  window.workbenchApp = app;
  app.start();
});
