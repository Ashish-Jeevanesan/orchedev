// public/js/sessions_view.js
// Browse and resume past CLI work sessions with pre-flight OneDrive hydration checks.

import { dialogService } from './dialog_service.js';
import { openLayer, closeLayer, isLayerOpen } from './ui_motion.js';

function timeAgo(iso) {
  if (!iso) return '';
  const diffMs = Date.now() - new Date(iso).getTime();
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

export class SessionsViewController {
  constructor({ token, onToast, onResumed }) {
    this.token = token;
    this.onToast = onToast || (() => {});
    this.onResumed = onResumed || (() => {});
    this.modalEl = document.getElementById('modal-sessions');
    this.listEl = document.getElementById('sessions-list-container');
    this.filterTabsEl = document.getElementById('sessions-filter-tabs');
    this.currentFilter = 'all';
    this.sessions = [];
    this.terminals = [];
    this.isLoading = false;
    this.preflightCache = new Map(); // sessionId -> { status, unhydratedFiles, message }
  }

  init() {
    const openBtn = document.getElementById('btn-open-sessions');
    if (openBtn) {
      openBtn.addEventListener('click', () => this.open());
    }

    const closeBtn = document.getElementById('btn-close-sessions');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => this.close());
    }

    if (this.modalEl) {
      this.modalEl.addEventListener('click', (e) => {
        if (e.target === this.modalEl) this.close();
      });
    }

    if (this.filterTabsEl) {
      this.filterTabsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('.filter-btn');
        if (!btn) return;
        this.currentFilter = btn.dataset.agent;
        this.filterTabsEl.querySelectorAll('.filter-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        this._render();
      });
    }

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isLayerOpen(this.modalEl)) {
        this.close();
      }
    });
  }

  async open() {
    if (!this.modalEl) return;
    openLayer(this.modalEl);
    await this._loadSessions();
  }

  close() {
    if (this.modalEl) closeLayer(this.modalEl);
  }

  async _loadSessions() {
    this.isLoading = true;
    this.listEl.innerHTML = '<div class="empty-state">Loading sessions...</div>';
    try {
      const res = await fetch('/api/sessions', {
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json();
      this.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      this.terminals = Array.isArray(data.terminals) ? data.terminals : [];

      // Check if Codex has any sessions; show/hide Codex filter tab
      const hasCodex = this.sessions.some((s) => s.agent === 'codex');
      const codexBtn = document.getElementById('btn-sessions-filter-codex');
      if (codexBtn) codexBtn.style.display = hasCodex ? '' : 'none';

      this._render();
      // Run pre-flight hydration checks in background
      this._runBackgroundPreflights();
    } catch (err) {
      this.sessions = [];
      this.terminals = [];
      this.listEl.innerHTML = `<div class="empty-state">Failed to load sessions: ${this._escape(err.message)}</div>`;
    } finally {
      this.isLoading = false;
    }
  }

  async _runBackgroundPreflights() {
    for (const s of this.sessions) {
      const targetId = s.id;
      const targetAgent = s.agent;
      if (!targetId || targetAgent === 'codex' || this.preflightCache.has(targetId)) continue;

      try {
        const res = await fetch('/api/sessions/preflight', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-Token': this.token
          },
          body: JSON.stringify({ sessionId: targetId, agent: targetAgent })
        });
        if (res.ok) {
          const preflight = await res.json();
          this.preflightCache.set(targetId, preflight);
          this._updateRowPreflightState(targetId, preflight);
        }
      } catch (e) {}
    }
  }

  _updateRowPreflightState(sessionId, preflight) {
    const btn = this.listEl?.querySelector(`button[data-session-id="${sessionId}"]`);
    if (!btn) return;
    btn.dataset.status = preflight.status;
    if (preflight.status === 'DEHYDRATED') {
      btn.className = 'btn btn-xs btn-warning btn-session-resume';
      btn.innerHTML = '☁️ Download & Resume';
      btn.title = preflight.message || 'Needs hydration from OneDrive';
    } else if (preflight.status === 'MISSING') {
      btn.className = 'btn btn-xs btn-outline btn-session-resume';
      btn.title = preflight.message;
    }
  }

  _matchesFilter(s) {
    if (this.currentFilter === 'all') return true;
    return s.agent === this.currentFilter;
  }

  _render() {
    if (this.isLoading) {
      this.listEl.innerHTML = '<div class="empty-state">Loading sessions...</div>';
      return;
    }

    const filtered = this.sessions.filter((s) => this._matchesFilter(s));

    if (filtered.length === 0) {
      this.listEl.innerHTML = '<div class="empty-state">No past sessions recorded yet.</div>';
      return;
    }

    this.listEl.innerHTML = filtered.map((s) => {
      const badgeCls = s.agent === 'gemini' ? 'badge-success' : s.agent === 'codex' ? 'badge-warning' : 'badge-primary';
      const agentLabel = s.agent ? (s.agent.charAt(0).toUpperCase() + s.agent.slice(1)) : 'CLI';
      const badgeHtml = `<span class="session-agent-badge badge badge-sm ${badgeCls}">${this._escape(agentLabel)}</span>`;

      const cached = this.preflightCache.get(s.id);
      const isDehydrated = cached?.status === 'DEHYDRATED';

      const btnClass = isDehydrated ? 'btn btn-xs btn-warning btn-session-resume' : 'btn btn-xs btn-primary btn-session-resume';
      const btnLabel = isDehydrated ? '☁️ Download & Resume' : 'Resume';
      const turnsHtml = typeof s.messageCount === 'number' && s.messageCount > 0
        ? `<span class="badge badge-xs badge-outline">${s.messageCount} turns</span>`
        : '';

      const actionHtml = s.current
        ? `<span class="badge badge-sm badge-info badge-outline session-current-badge" title="Session is currently running in a terminal">Current</span>`
        : `<button class="${btnClass}"
          data-session-id="${this._escape(s.id)}"
          data-agent="${this._escape(s.agent)}"
          data-status="${this._escape(cached?.status || '')}">${btnLabel}</button>`;

      return `
      <div class="session-row">
        ${badgeHtml}
        <div class="session-row-main">
          <div class="session-title">${this._escape(s.title)}</div>
          <div class="session-meta">${timeAgo(s.lastActiveAt)} ${turnsHtml}</div>
        </div>
        ${actionHtml}
      </div>
    `;
    }).join('');

    this.listEl.querySelectorAll('.btn-session-resume').forEach((btn) => {
      btn.addEventListener('click', () => this._handleResumeClick(btn));
    });
  }

  async _handleResumeClick(btn) {
    const sessionId = btn.dataset.sessionId;
    const agent = btn.dataset.agent;
    if (!sessionId || !agent) return;

    // Check available terminals with this integration that are not currently running this session
    const matching = this.terminals.filter((t) => t.integration === agent && t.currentSessionId !== sessionId);
    if (matching.length === 0) {
      if (this.terminals.some((t) => t.integration === agent && t.currentSessionId === sessionId)) {
        this.onToast(`This session is already running in ${agent} terminal`, 'info');
      } else {
        this.onToast(`Open a ${agent} terminal first to resume this session`, 'warning');
      }
      return;
    }

    let targetTerminal = matching[0];
    if (matching.length > 1) {
      const freeTerminal = matching.find((t) => !t.busy);
      const chosenId = await dialogService.select({
        title: 'Choose Destination Terminal',
        message: `Select which ${agent} terminal should resume this session:`,
        confirmText: 'Resume',
        cancelText: 'Cancel',
        defaultValue: (freeTerminal || matching[0]).id,
        options: matching.map((t) => ({
          value: t.id,
          label: `${t.name}${t.busy ? ' (busy)' : ''}`
        }))
      });
      if (!chosenId) return;
      targetTerminal = matching.find((t) => t.id === chosenId) || matching[0];
    }

    let force = false;
    if (targetTerminal.busy) {
      const confirmRestart = await dialogService.confirm({
        title: 'Terminal Busy',
        message: `${targetTerminal.name} is currently working on a task. Resuming this session will restart the terminal. Proceed?`,
        confirmText: 'Restart & Resume',
        cancelText: 'Cancel',
        icon: 'alert-triangle'
      });
      if (!confirmRestart) return;
      force = true;
    }

    // Preflight hydration check for Claude / Gemini
    if (agent === 'claude' || agent === 'gemini') {
      const cached = this.preflightCache.get(sessionId);
      let status = cached?.status;

      // If preflight check hasn't run yet, perform it before resuming
      if (!status) {
        btn.disabled = true;
        btn.textContent = 'Checking...';
        try {
          const res = await fetch('/api/sessions/preflight', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Session-Token': this.token
            },
            body: JSON.stringify({ sessionId, agent })
          });
          const data = await res.json();
          status = data.status;
          this.preflightCache.set(sessionId, data);
        } catch (err) {
          status = 'READY';
        } finally {
          btn.disabled = false;
        }
      }

      if (status === 'MISSING') {
        await dialogService.confirm({
          title: 'Session History Not Available',
          message: 'This session cannot be opened yet because its conversation history has not synced to this device from OneDrive. Please check your OneDrive connection and try again.',
          confirmText: 'Dismiss',
          cancelText: 'Close',
          icon: 'alert-triangle'
        });
        return;
      }

      if (status === 'DEHYDRATED') {
        btn.disabled = true;
        btn.innerHTML = 'Downloading...';
        this.onToast('Downloading conversation history from OneDrive...', 'info');

        try {
          const res = await fetch('/api/sessions/preflight', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Session-Token': this.token
            },
            body: JSON.stringify({ sessionId, agent, hydrate: true })
          });
          const data = await res.json();
          if (data.status === 'READY') {
            this.preflightCache.set(sessionId, data);
          } else {
            throw new Error(data.message || 'Download timed out');
          }
        } catch (err) {
          btn.disabled = false;
          btn.innerHTML = '☁️ Download & Resume';
          await dialogService.confirm({
            title: 'Sync Incomplete',
            message: 'This session cannot be opened yet because its conversation history has not synced to this device from OneDrive. Please check your OneDrive connection and try again.',
            confirmText: 'Retry Download',
            cancelText: 'Close',
            icon: 'cloud'
          });
          return;
        }
      }
    }

    await this._resume({ agent, sessionId, terminalId: targetTerminal.id, force });
  }

  async _resume({ agent, sessionId, terminalId, force = false }) {
    try {
      const res = await fetch('/api/sessions/resume', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        },
        body: JSON.stringify({ agent, sessionId, terminalId, force })
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === 'ERR_NO_TERMINAL') {
          this.onToast(data.error || `Open a ${agent} terminal first`, 'warning');
          return;
        }
        throw new Error(data.error || 'Resume failed');
      }

      const agentName = agent ? (agent.charAt(0).toUpperCase() + agent.slice(1)) : 'CLI';
      this.onToast(`Resumed ${agentName} session in ${data.terminalId || terminalId}`, 'info');
      this.close();
      this.onResumed(data.terminalId || terminalId);
    } catch (err) {
      this.onToast(`Resume failed: ${err.message}`, 'error');
    }
  }

  _escape(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }
}
