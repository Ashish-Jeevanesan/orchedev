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

    this._connectEventsWs();
    await this._verifySession();
    this._bindGlobalActions();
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
        } else if (msg.type === 'peer_status') {
          if (this.terminalView && typeof this.terminalView.updatePeerStatuses === 'function') {
            this.terminalView.updatePeerStatuses(msg.payload);
          }
        } else if (msg.type === 'agent_activity') {
          this.terminalView.updateActivity(msg.payload);
        } else if (msg.type === 'usage_status') {
          this._applyUsage(msg.payload);
        } else if (msg.type === 'dispatch_status') {
          this._applyQueueStatus(msg.payload);
        } else if (msg.type === 'settings_changed') {
          this.settings = msg.payload;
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
      if (data.settings) this.settings = data.settings;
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
          name: 'geminiDailyLimit',
          label: 'Gemini requests per day (for the usage estimate)',
          type: 'text',
          value: String(s.geminiDailyLimit || 1000),
          help: 'Gemini CLI does not report your remaining quota, so OrcheDev estimates it from the requests made since midnight Pacific time against this limit.'
        }
      ]
    });
    if (!values) return;
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({
          agentApproval: values.agentApproval,
          ...(String(values.geminiDailyLimit || '').trim() ? { geminiDailyLimit: Number(String(values.geminiDailyLimit).trim()) } : {})
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save settings');
      this.settings = data;
      this.activityView.toast('Settings saved', 'success');
    } catch (err) {
      this.activityView.toast(`Settings not saved: ${err.message}`, 'error');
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
                <p style="color:#8392a5;">All terminal sessions, managed processes, and server listeners were cleanly terminated.</p>
                <p style="color:#546274;">You may close this window.</p>
              </div>
            `;
          } catch (e) {
            window.close();
          }
        }
      });
    }

    // 6. Gemini Sleep Mode toggle (auto-approve all of Gemini's own shell prompts while
    // unattended; file edits and dangerous/untrusted commands still always escalate).
    const sleepModeBtn = document.getElementById('btn-gemini-sleep-mode');
    if (sleepModeBtn) {
      sleepModeBtn.addEventListener('click', async () => {
        const turningOn = !sleepModeBtn.classList.contains('active');
        if (turningOn) {
          const confirmed = await dialogService.confirm({
            title: 'Enable Gemini Sleep Mode?',
            message: 'Gemini will auto-approve its own shell-execution prompts without waiting for you — for unattended use (e.g. overnight). File edits, and any command flagged dangerous or carrying untrusted input, will still stop and wait for you. Every approval is logged to the Activity Feed and logs/workbench.log.',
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
  }

  _applyUsage(snapshot) {
    if (!this.usageView) return;
    this.usageView.update(snapshot);
    this.terminalView.setContextUsage(snapshot && snapshot.context);
  }

  _setSleepModeUi(enabled) {
    const btn = document.getElementById('btn-gemini-sleep-mode');
    if (!btn) return;
    btn.classList.toggle('active', !!enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    const label = document.getElementById('sleep-mode-label');
    if (label) label.textContent = `Sleep Mode: ${enabled ? 'ON' : 'OFF'}`;
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const app = new WorkbenchApp();
  app.start();
});
