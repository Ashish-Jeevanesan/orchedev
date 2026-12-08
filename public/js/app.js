// D:\Ashish_P\AI-Tools\custom-OCT\public\js\app.js
// Main Workbench Application Bootstrap
// Phase 3 Workstream G: Workspace Switcher, One-Click Path Copy, Global Event Routing & Reconnection

import { TerminalViewController } from './terminal_view.js';
import { TaskViewController } from './task_view.js';
import { ActivityViewController } from './activity_view.js';
import { dialogService } from './dialog_service.js';
import { getIcon, initIcons } from './icons.js';
import { LayoutController } from './ui_motion.js';
import { SessionsViewController } from './sessions_view.js';
import { UsageView } from './usage_view.js';
import { WorkspacesViewController } from './workspaces_view.js';
import { NotificationService } from './notification_service.js';
import { ThemeService } from './theme_service.js';
import { uiPrefs } from './ui_prefs.js';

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
    this._maybeShowFirstRunNotice();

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
        }
      ]
    });
    if (!values) return;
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
      this._maybeShowFirstRunNotice({ force: true });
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
          ...(values.hibernateMinutes !== undefined ? { hibernateMinutes: Number(values.hibernateMinutes) } : {})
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

  async _maybeShowFirstRunNotice({ force = false } = {}) {
    // BUG-028: desktop app only, once. Stored on the server, not in localStorage: the desktop
    // server listens on a new port each launch, so the page's origin (and its storage) changes.
    if (!force && !this.notificationService?.desktop) return;
    let current = null;
    try {
      const r = await fetch('/api/settings', { headers: { 'X-Session-Token': this.token } });
      if (r.ok) current = await r.json();
    } catch {}
    if (!current) return;
    if (!force && current.privacyNoticeAcknowledged === true) return;

    const values = await dialogService.form({
      title: 'Welcome to OrcheDev — Privacy & System Changes',
      icon: 'shield',
      confirmText: 'Get Started',
      cancelText: 'Later',
      message: 'OrcheDev has no telemetry, analytics or accounts. The only network request it makes by itself is the update check to github.com, which you can turn off below or in Settings.\n\n'
        + 'On this computer it adds a small Gemini extension (~/.gemini/extensions/orchedev-workbench) while Gemini terminals run, keeps copies of agent conversations in a .workbench_cli_sessions folder in each project, and asks the system not to sleep while agents work (switchable in Settings).\n\n'
        + 'Privacy policy: https://orchedev.com/privacy.html',
      fields: [
        {
          name: 'autoCheckUpdates',
          label: 'Check for updates automatically',
          type: 'select',
          value: current.autoCheckUpdates === false ? 'off' : 'on',
          options: [
            { value: 'on', label: 'On (checks hourly and on focus, recommended)' },
            { value: 'off', label: 'Off (manual checks only)' }
          ],
          help: 'You can change this at any time in Settings.'
        }
      ]
    });

    if (values) {
      try {
        await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
          body: JSON.stringify({
            privacyNoticeAcknowledged: true,
            autoCheckUpdates: values.autoCheckUpdates !== 'off'
          })
        });
      } catch {}
    }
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

window.addEventListener('DOMContentLoaded', () => {
  const app = new WorkbenchApp();
  window.workbenchApp = app;
  app.start();
});
