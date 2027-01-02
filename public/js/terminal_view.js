// D:\Ashish_P\AI-Tools\custom-OCT\public\js\terminal_view.js
// Persistent ConPTY Terminal View using Dedicated DOM Containers & xterm.js
// Plug-and-play: primary Claude/Gemini tabs plus any number of extra terminals opened from profiles.

import { dialogService } from './dialog_service.js';
import { getIcon } from './icons.js';
import { uiPrefs } from './ui_prefs.js';
import { installTabDrag } from './tab_drag.js';
import { formatAgo } from './task_time.js';

const PRIMARY_IDS = ['claude', 'gemini'];
const ORDER_KEY = 'orchedev.terminalOrder.v1';

const PROFILE_ICONS = {
  claude: 'bot',
  gemini: 'sparkles',
  codex: 'code',
  opencode: 'code',
  antigravity: 'sparkles'
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class TerminalViewController {
  constructor({ token, onStatusChange, onToast = null, onAgentsChanged = null }) {
    this.token = token;
    this.onStatusChange = onStatusChange;
    this.onToast = onToast;
    this.onAgentsChanged = onAgentsChanged;
    this.activeTab = null;
    this.peerStatuses = {};
    this.statuses = {};
    this.profiles = [];
    this.queueStatus = { workers: {}, pendingDeliveries: [] };
    this.contextByTerminal = new Map();

    this.sessions = {};

    this.pidEl = document.getElementById('term-pid');
    this.sizeEl = document.getElementById('term-size');
    this.cwdEl = document.getElementById('term-cwd');
    this.queueInfoEl = document.getElementById('queue-info-text');
    this.queueInfoWrap = document.getElementById('queue-info');
    this.autoRunWrap = document.getElementById('auto-run-wrap');
    this.autoRunToggle = document.getElementById('auto-run-toggle');
    this.tabsEl = document.getElementById('terminal-tabs');
    this.wrapperEl = document.getElementById('terminal-wrapper');
    this._shiftHintEl = null;

    this._bindControls();
  }

  _newSession(id, containerId, meta = {}) {
    return {
      id,
      containerId,
      term: null,
      fitAddon: null,
      ws: null,
      isRunning: false,
      pid: null,
      cwd: null,
      reconnectTimer: null,
      closing: false,
      label: meta.label || id,
      profileId: meta.profileId || id,
      integration: meta.integration || null,
      primary: !!meta.primary,
      follow: true,
      pillEl: null
    };
  }

  _isAtBottom(sess) {
    if (!sess || !sess.term || !sess.term.buffer || !sess.term.buffer.active) return true;
    const buf = sess.term.buffer.active;
    return buf.viewportY >= buf.baseY - 1;
  }

  _initPill(sess) {
    const container = document.getElementById(sess.containerId);
    if (!container || sess.pillEl) return;
    container.style.position = 'relative';
    const pill = document.createElement('button');
    pill.className = 'term-new-output-pill';
    pill.type = 'button';
    pill.setAttribute('aria-label', 'New output arrived. Click to jump to bottom');
    pill.innerHTML = '<span class="pill-arrow" aria-hidden="true">↓</span><span>New output</span>';
    pill.style.display = 'none';
    pill.addEventListener('click', () => {
      this._scrollToBottomAndFollow(sess);
    });
    container.appendChild(pill);
    sess.pillEl = pill;
  }

  _showNewOutputPill(sess) {
    if (sess && sess.pillEl && sess.follow === false) {
      sess.pillEl.style.display = 'inline-flex';
    }
  }

  _hideNewOutputPill(sess) {
    if (sess && sess.pillEl) {
      sess.pillEl.style.display = 'none';
    }
  }

  _scrollToBottomAndFollow(sess) {
    if (!sess || !sess.term) return;
    sess.follow = true;
    this._hideNewOutputPill(sess);
    sess.term.scrollToBottom();
    sess.term.focus();
  }

  init() {
    this.tabOrder = [];
    try {
      const saved = JSON.parse(uiPrefs.getItem(ORDER_KEY));
      if (Array.isArray(saved)) this.tabOrder = saved.filter(id => typeof id === 'string');
    } catch { /* Ignore corrupt local preferences. */ }
    installTabDrag(this.tabsEl, () => {
      const ids = this._visibleTabs().map(tab => tab.dataset.term);
      // Keep recent IDs from other workspaces within the 4 KiB preference limit.
      this.tabOrder = [...new Set([...ids, ...this.tabOrder])].slice(0, 80);
      uiPrefs.setItem(ORDER_KEY, JSON.stringify(this.tabOrder));
    });
    for (const id of PRIMARY_IDS) {
      // Keep the legacy tab buttons, but allocate panes and sockets only for
      // terminals reported by the current workspace.
      const btn = document.getElementById(`tab-${id}`);
      if (btn) this._bindTabRename(btn, id);
      if (btn) btn.hidden = true;
    }
    this.switchTab(null);
    this.loadProfiles();
  }

  _visibleTabs() {
    return [...this.tabsEl.querySelectorAll('.tab-btn[data-term]:not([hidden])')];
  }

  _restoreTabOrder() {
    if (!this.tabOrder?.length) return;
    const tabs = this._visibleTabs();
    const rank = tab => {
      const index = this.tabOrder.indexOf(tab.dataset.term);
      return index < 0 ? Infinity : index;
    };
    const ordered = [...tabs].sort((a, b) => rank(a) - rank(b));
    if (ordered.some((tab, i) => tab !== tabs[i])) this.tabsEl.append(...ordered);
  }

  _toast(msg, type = 'info') {
    if (typeof this.onToast === 'function') this.onToast(msg, type);
  }

  _writeClipboard(text) {
    if (!text) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).catch(() => {
        this._fallbackCopyText(text);
      });
      return;
    }
    this._fallbackCopyText(text);
  }

  _fallbackCopyText(text) {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    } catch (e) {}
  }

  _maybeShowShiftSelectHint() {
    if (uiPrefs.getItem('orchedev.hint.shiftSelect')) return;
    if (this._shiftHintEl) return;

    const isMac = typeof navigator !== 'undefined'
      && /Mac|iPhone|iPod|iPad/i.test(navigator.platform || navigator.userAgent);
    const modName = isMac ? 'Option' : 'Shift';
    const copyKey = isMac ? 'Cmd+C' : 'Ctrl+C';

    const el = document.createElement('div');
    el.id = 'term-shift-select-hint';
    el.className = 'term-shift-select-hint';
    el.setAttribute('role', 'status');
    el.innerHTML = `<span>Hold <strong>${modName}</strong> and drag to select text; <strong>${copyKey}</strong> copies</span><button class="hint-close" title="Dismiss" aria-label="Dismiss">✕</button>`;

    el.querySelector('.hint-close').addEventListener('click', () => {
      this._dismissShiftSelectHint();
    });

    if (this.wrapperEl) {
      this.wrapperEl.appendChild(el);
      this._shiftHintEl = el;
    }
  }

  _dismissShiftSelectHint() {
    try { uiPrefs.setItem('orchedev.hint.shiftSelect', 'true'); } catch (e) {}
    if (this._shiftHintEl) {
      this._shiftHintEl.remove();
      this._shiftHintEl = null;
    }
  }

  _initTerminal(id) {
    const sess = this.sessions[id];
    const container = document.getElementById(sess.containerId);
    if (!container || sess.term) return;

    const term = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.12,
      fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, "JetBrains Mono", monospace',
      scrollOnUserInput: true,
      macOptionClickForcesSelection: true,
      theme: {
        background: '#0d0f14',
        foreground: '#e5e5ea',
        cursor: '#0a84ff',
        cursorAccent: '#0d0f14',
        selectionBackground: 'rgba(10, 132, 255, 0.32)',
        black: '#1c1c1e',
        red: '#ff453a',
        green: '#30d158',
        yellow: '#ffd60a',
        blue: '#0a84ff',
        magenta: '#bf5af2',
        cyan: '#64d2ff',
        white: '#e5e5ea',
        brightBlack: '#636366',
        brightRed: '#ff6961',
        brightGreen: '#4cd964',
        brightYellow: '#ffe066',
        brightBlue: '#409cff',
        brightMagenta: '#da8fff',
        brightCyan: '#8ae0ff',
        brightWhite: '#ffffff'
      }
    });

    const fitAddon = new window.FitAddon.FitAddon();
    term.loadAddon(fitAddon);

    // Open terminal into its persistent dedicated container ONCE
    term.open(container);

    sess.term = term;
    sess.fitAddon = fitAddon;
    this._initPill(sess);

    term.onScroll(() => {
      const atBottom = this._isAtBottom(sess);
      sess.follow = atBottom;
      if (atBottom) {
        this._hideNewOutputPill(sess);
      }
    });

    container.addEventListener('wheel', (e) => {
      if (e.deltaY < 0) {
        sess.follow = false;
      } else if (this._isAtBottom(sess)) {
        sess.follow = true;
        this._hideNewOutputPill(sess);
      }
    }, { passive: true });

    const isMac = typeof navigator !== 'undefined'
      && /Mac|iPhone|iPod|iPad/i.test(navigator.platform || navigator.userAgent);

    // BUG-025: one-time Shift+drag hint. Capture phase so the listener never depends on xterm letting
    // mousedown bubble (it does today, xterm 6.0; test_terminal_clipboard.js (h) uses real mouse input).
    container.addEventListener('mousedown', (e) => {
      const mouseTracking = term.modes && term.modes.mouseTrackingMode !== 'none';
      if (mouseTracking) {
        const forceModifier = isMac ? e.altKey : e.shiftKey;
        if (!forceModifier) {
          this._maybeShowShiftSelectHint();
        } else {
          this._dismissShiftSelectHint();
        }
      }
    }, true);

    term.onSelectionChange(() => {
      if (term.hasSelection()) {
        const mouseTracking = term.modes && term.modes.mouseTrackingMode !== 'none';
        if (mouseTracking) {
          this._dismissShiftSelectHint();
        }
      }
    });

    term.attachCustomKeyEventHandler((e) => {
      // End / Shift+End jump to the latest output only while scrolled up; at the
      // bottom the key goes to the CLI as usual (end-of-line in prompts and shells).
      if (e.type === 'keydown' && e.key === 'End' && !e.ctrlKey && !e.altKey && !e.metaKey
          && (sess.follow === false || !this._isAtBottom(sess))) {
        this._scrollToBottomAndFollow(sess);
        return false;
      }

      // Untouched: anything with altKey (Alt+V is Claude Code image paste; Ctrl+Alt = AltGr on international keyboards)
      if (e.altKey) {
        return true;
      }

      const cmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;
      const isC = e.key === 'c' || e.key === 'C';
      const isV = e.key === 'v' || e.key === 'V';

      // ── COPY ──
      // Ctrl+Shift+C (Win/Linux) or Cmd+Shift+C (macOS)
      if (cmdOrCtrl && e.shiftKey && isC) {
        if (e.type === 'keydown') {
          e.preventDefault();
          if (term.hasSelection()) {
            const text = term.getSelection();
            this._writeClipboard(text);
            term.clearSelection();
          }
        }
        return false;
      }

      // Ctrl+C (Win/Linux) or Cmd+C (macOS)
      if (cmdOrCtrl && !e.shiftKey && isC) {
        if (term.hasSelection()) {
          if (e.type === 'keydown') {
            e.preventDefault();
            const text = term.getSelection();
            this._writeClipboard(text);
            term.clearSelection();
          }
          return false;
        }
        // No selection:
        // On macOS: Cmd+C with no selection should not pass to CLI
        if (isMac) return false;
        // On Windows/Linux: Ctrl+C with no selection returns true so ^C reaches the CLI (SIGINT)
        return true;
      }

      // ── PASTE ──
      // Ctrl+V or Ctrl+Shift+V (Win/Linux), Cmd+V or Cmd+Shift+V (macOS)
      if (cmdOrCtrl && isV) {
        if (e.type === 'keydown') {
          // Paste while scrolled up: jump to bottom and follow
          if (sess.follow === false || !this._isAtBottom(sess)) {
            this._scrollToBottomAndFollow(sess);
          }
        }
        // Returning false stops xterm's key handling without calling preventDefault.
        // The browser fires a native "paste" event which xterm handles exactly once.
        return false;
      }

      return true;
    });

    term.onData((data) => {
      // Intercept Ctrl+L (\x0c) to perform clean client + server buffer reset
      if (data === '\x0c') {
        this.clearActiveBuffer();
        return;
      }
      if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
        sess.ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    term.onResize(({ cols, rows }) => {
      if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
        sess.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
      if (this.activeTab === id && this.sizeEl) {
        this.sizeEl.textContent = `${cols}x${rows}`;
      }
    });

    // Start WebSocket stream
    this.connect(id);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Dynamic terminal tabs
  // ──────────────────────────────────────────────────────────────────────────

  _ensureDynamicSession(status) {
    const id = status.id;
    if (this.sessions[id]) {
      const sess = this.sessions[id];
      sess.label = status.label || sess.label;
      sess.integration = status.integration || sess.integration;
      return sess;
    }

    const containerId = `term-container-${id}`;
    const sess = this._newSession(id, containerId, {
      label: status.label,
      profileId: status.profileId,
      integration: status.integration,
      primary: PRIMARY_IDS.includes(id)
    });
    this.sessions[id] = sess;

    // Terminal container
    if (this.wrapperEl && !document.getElementById(containerId)) {
      const container = document.createElement('div');
      container.id = containerId;
      container.className = 'term-instance-container';
      container.style.display = 'none';
      this.wrapperEl.appendChild(container);
    }

    // Tab button
    if (this.tabsEl && !document.getElementById(`tab-${id}`)) {
      const btn = document.createElement('button');
      btn.className = 'tab-btn tab-btn-dynamic';
      btn.id = `tab-${id}`;
      btn.dataset.term = id;
      btn.title = `${status.label} (${id})`;
      const iconName = PROFILE_ICONS[status.integration] || PROFILE_ICONS[status.profileId] || 'terminal';
      const isAgent = status.integration && status.integration !== 'none';
      btn.innerHTML = `
        <span class="tab-icon">${getIcon(iconName, 14)}</span>
        <span class="tab-label">${escapeHtml(status.label)}</span>
        <span class="status-dot-sm" id="tab-dot-${escapeHtml(id)}" title="PTY: NOT_STARTED"></span>
        ${isAgent ? `<span class="badge badge-sm badge-outline mcp-mini" id="mcp-badge-${escapeHtml(id)}" title="MCP Bridge Session Status">MCP</span>` : ''}
        ${isAgent ? `<span class="badge badge-xs badge-primary queue-badge" id="queue-badge-${escapeHtml(id)}" title="Tasks waiting in this terminal's queue" hidden>0</span>` : ''}
        <span class="tab-close" role="button" tabindex="0" title="Close terminal" aria-label="Close ${escapeHtml(status.label)}">&times;</span>
      `;
      btn.addEventListener('click', (e) => {
        if (e.target.closest('.tab-close')) return;
        this.switchTab(id);
      });
      const closeEl = btn.querySelector('.tab-close');
      const doClose = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.closeTerminal(id);
      };
      closeEl.addEventListener('click', doClose);
      this._bindTabRename(btn, id);
      closeEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') doClose(e);
      });
      this.tabsEl.appendChild(btn);
    }

    this._initTerminal(id);
    this._renderTabActivity(id);
    return sess;
  }

  _destroySession(id, selectNext = true) {
    const sess = this.sessions[id];
    if (!sess) return;
    sess.closing = true;
    if (sess.reconnectTimer) clearTimeout(sess.reconnectTimer);
    if (sess.ws) {
      try { sess.ws.close(); } catch (e) {}
      sess.ws = null;
    }
    if (sess.term) {
      try { sess.term.dispose(); } catch (e) {}
    }
    document.getElementById(sess.containerId)?.remove();
    const tab = document.getElementById(`tab-${id}`);
    if (sess.primary && tab) tab.hidden = true;
    else tab?.remove();
    delete this.sessions[id];
    delete this.statuses[id];

    if (selectNext && this.activeTab === id) {
      this.switchTab(null);
    }
  }

  async closeTerminal(id) {
    const sess = this.sessions[id];
    if (!sess || sess.primary) return;
    const confirmed = await dialogService.confirm({
      title: `Close ${sess.label}`,
      message: `Terminate the "${sess.label}" terminal process tree and remove its tab? Any task it is executing will be marked as failed.`,
      confirmText: 'Close Terminal',
      destructive: true,
      icon: 'x-circle'
    });
    if (!confirmed) return;

    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 404) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      this._destroySession(id);
      this._emitAgentsChanged();
      this._toast(`Closed terminal ${sess.label}`, 'info');
    } catch (err) {
      this._toast(`Could not close terminal: ${err.message}`, 'error');
    }
  }

  async loadProfiles() {
    try {
      const res = await fetch('/api/terminal-profiles', {
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json();
      if (Array.isArray(data.profiles)) this.profiles = data.profiles;
    } catch (e) {
      console.error('Failed to load terminal profiles:', e);
    }
    return this.profiles;
  }

  setProfiles(profiles) {
    if (Array.isArray(profiles)) this.profiles = profiles;
  }

  async openNewTerminalDialog() {
    await this.loadProfiles();
    const CUSTOM = '__custom__';
    const options = this.profiles.map(p => ({
      value: p.id,
      label: `${p.name}${p.custom ? ' (custom)' : ''}${p.available === false ? ' — not installed' : ''}`,
      disabled: p.available === false
    }));
    options.push({ value: CUSTOM, label: '+ Add custom terminal profile…' });
    const firstAvailable = this.profiles.find(p => p.available !== false);
    let suggested = '';
    try {
      const r = await fetch(`/api/terminals/suggest-name?profileId=${encodeURIComponent(firstAvailable ? firstAvailable.id : '')}`, { headers: { 'X-Session-Token': this.token } });
      if (r.ok) suggested = (await r.json()).name || '';
    } catch (e) {}

    const values = await dialogService.form({
      title: 'Open New Terminal',
      icon: 'terminal',
      confirmText: 'Open Terminal',
      fields: [
        {
          name: 'profileId',
          label: 'Terminal type',
          type: 'select',
          options,
          value: firstAvailable ? firstAvailable.id : CUSTOM
        },
        {
          name: 'label',
          label: 'Name',
          value: suggested,
          placeholder: 'e.g. Orion',
          help: 'You and the other agents address this terminal by its name, for example "send the design to Orion".'
        }
      ],
      onChange: (vals, root) => {
        const p = this.profiles.find(x => x.id === vals.profileId);
        const help = root.querySelector('.dialog-profile-help');
        const text = vals.profileId === CUSTOM
          ? 'Define any command-line program (and how it connects to the workbench) as a reusable profile.'
          : p ? `${p.description || p.command}${p.integration && p.integration !== 'none' ? ' • Can send and receive approved tasks.' : ''}` : '';
        if (help) {
          help.textContent = text;
        } else {
          const div = document.createElement('div');
          div.className = 'help-text dialog-profile-help';
          div.textContent = text;
          root.querySelector('.dialog-field')?.appendChild(div);
        }
      }
    });
    if (!values) return;

    if (values.profileId === CUSTOM) {
      const created = await this.openCustomProfileDialog();
      if (created) {
        await this.createTerminal(created.id, values.label);
      }
      return;
    }
    await this.createTerminal(values.profileId, values.label);
  }

  async openCustomProfileDialog() {
    const values = await dialogService.form({
      title: 'Add Custom Terminal Profile',
      icon: 'plus',
      confirmText: 'Save Profile',
      message: 'Profiles are saved locally and appear in the New Terminal menu every time the workbench starts.',
      fields: [
        { name: 'name', label: 'Name', placeholder: 'e.g. Aider, Python REPL, WSL', required: true },
        { name: 'command', label: 'Command or full path', placeholder: 'e.g. aider, python, wsl.exe', required: true },
        { name: 'args', label: 'Arguments (optional)', placeholder: 'e.g. --model sonnet "quoted value"' },
        {
          name: 'integration',
          label: 'Workbench integration',
          type: 'select',
          value: 'none',
          options: [
            { value: 'none', label: 'None — plain terminal' },
            { value: 'claude', label: 'Claude Code compatible (--mcp-config)' },
            { value: 'gemini', label: 'Gemini CLI compatible (.gemini/settings.json)' },
            { value: 'codex', label: 'Codex CLI compatible (-c mcp_servers.*)' },
            { value: 'opencode', label: 'OpenCode CLI compatible (--standalone + per-terminal MCP config)' },
            { value: 'env', label: 'Environment variables (WORKBENCH_* for self-configuring tools)' }
          ],
          help: 'Agents with an integration can send and receive human-approved tasks.'
        }
      ]
    });
    if (!values) return null;

    try {
      const res = await fetch('/api/terminal-profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({
          name: values.name,
          command: values.command,
          args: values.args || '',
          integration: values.integration
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save profile');
      await this.loadProfiles();
      this._toast(`Saved terminal profile "${data.profile.name}"`, 'success');
      return data.profile;
    } catch (err) {
      this._toast(`Profile not saved: ${err.message}`, 'error');
      return null;
    }
  }

  async createTerminal(profileId, label = '') {
    try {
      const res = await fetch('/api/terminals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({ profileId, name: label || undefined })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      this.statuses[data.id] = data;
      this._ensureDynamicSession(data);
      this.switchTab(data.id);
      this._emitAgentsChanged();
      this._toast(`Opened ${data.name || data.label}`, 'success');
      return data;
    } catch (err) {
      this._toast(`Could not open terminal: ${err.message}`, 'error');
      return null;
    }
  }

  /** Agent terminals (with a workbench integration) that can receive tasks. */
  getAgentTargets() {
    return Object.values(this.statuses)
      .filter(s => s && s.integration && s.integration !== 'none')
      .map(s => ({
        id: s.id,
        profileId: s.profileId,
        integration: s.integration,
        label: s.name || s.label || s.id,
        status: s.status,
        mcpStatus: this.peerStatuses[s.id] ? this.peerStatuses[s.id].status : 'OFFLINE'
      }));
  }

  _emitAgentsChanged() {
    if (typeof this.onAgentsChanged === 'function') {
      this.onAgentsChanged(this.getAgentTargets());
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab switching & connections
  // ──────────────────────────────────────────────────────────────────────────

  switchTab(id) {
    if (!this.sessions[id]) id = Object.keys(this.sessions)[0] || null;
    this.activeTab = id;
    this.wrapperEl.closest('.terminal-pane')?.classList.toggle('no-terminals', !id);

    // 1. Update UI tab buttons
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.term === id);
    });

    // 2. Toggle persistent container visibility (NO innerHTML wiping!)
    for (const [termId, sess] of Object.entries(this.sessions)) {
      const container = document.getElementById(sess.containerId);
      if (container) {
        container.style.display = termId === id ? 'block' : 'none';
      }
    }

    const activeSess = this.sessions[id];
    if (!activeSess || !activeSess.term) return;

    // 3. Update status indicators for the newly active terminal
    this.pidEl.textContent = activeSess.pid || '-';
    this.sizeEl.textContent = `${activeSess.term.cols}x${activeSess.term.rows}`;
    if (this.cwdEl) this.cwdEl.textContent = activeSess.cwd || '-';
    this._renderActiveMcpMeta();
    this._renderQueueMeta();

    if (activeSess.hibernating) {
      fetch(`/api/terminals/${encodeURIComponent(id)}/wake`, {
        method: 'POST',
        headers: { 'X-Session-Token': this.token || '' }
      }).catch(() => {});
    }

    document.getElementById(`tab-${id}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });

    // 4. Safe resize calculation: call fitAddon ONLY after layout renders with non-zero dimensions
    requestAnimationFrame(() => {
      if (activeSess.closing || this.activeTab !== id) return;
      const container = document.getElementById(activeSess.containerId);
      if (container && container.clientWidth > 0 && container.clientHeight > 0) {
        try {
          const wasAtBottom = this._isAtBottom(activeSess) && activeSess.follow !== false;
          const prevViewportY = activeSess.term.buffer?.active?.viewportY;
          activeSess.fitAddon.fit();
          this.sizeEl.textContent = `${activeSess.term.cols}x${activeSess.term.rows}`;
          if (wasAtBottom) {
            activeSess.term.scrollToBottom();
          } else if (typeof prevViewportY === 'number') {
            activeSess.term.scrollToLine(prevViewportY);
          }
        } catch (e) {}
      }
      this._sendSessionResize(activeSess);
      activeSess.term.focus();
    });

    // 5. Ensure socket is connected
    if (!activeSess.ws || activeSess.ws.readyState === WebSocket.CLOSED) {
      this.connect(id);
    }
  }

  /** Queue snapshot from the server: { workers: { id: { autoPickup, active, waiting[] } }, pendingDeliveries[] } */
  updateQueue(status) {
    if (!status || typeof status !== 'object') return;
    this.queueStatus = status;
    for (const [id, w] of Object.entries(status.workers || {})) {
      const badge = document.getElementById(`queue-badge-${id}`);
      if (badge) {
        const waiting = (w.waiting || []).length;
        badge.textContent = String(waiting);
        badge.hidden = waiting === 0;
        badge.title = `${waiting} task(s) waiting${w.active ? ` · working on ${w.active}` : ''}`;
      }
    }
    this._renderQueueMeta();
  }

  _renderQueueMeta() {
    const id = this.activeTab;
    const status = this.statuses[id];
    const isAgent = !!(status && status.integration && status.integration !== 'none');
    if (this.autoRunWrap) this.autoRunWrap.hidden = !isAgent;
    if (this.queueInfoWrap) this.queueInfoWrap.hidden = !isAgent;
    if (!isAgent) return;
    if (this.autoRunToggle) this.autoRunToggle.checked = status.autoPickup !== false;
    const w = (this.queueStatus.workers || {})[id];
    if (this.queueInfoEl) {
      if (!w) {
        this.queueInfoEl.textContent = '-';
      } else {
        const waiting = (w.waiting || []).length;
        this.queueInfoEl.textContent = w.active
          ? `working · ${waiting} waiting`
          : `${waiting ? `${waiting} waiting` : 'empty'}${w.autoPickup === false ? ' · paused' : ''}`;
        this.queueInfoEl.title = w.active ? `Working on ${w.active}` : (w.blocker ? `Not picking up: ${w.blocker}` : 'Idle');
      }
    }

    const pickupBtn = document.getElementById('btn-term-pickup');
    if (pickupBtn) {
      const waiting = w ? (w.waiting || []).length : 0;
      const active = w ? w.active : null;
      const canPickup = waiting > 0 && !active && w?.canWork !== false;
      pickupBtn.style.display = canPickup ? 'inline-flex' : 'none';
      pickupBtn.disabled = !canPickup;
    }
  }

  async setAutoRun(id, enabled) {
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(id)}/autopickup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({ enabled })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (this.statuses[id]) this.statuses[id].autoPickup = data.autoPickup;
      this._toast(`Auto-run ${data.autoPickup ? 'on' : 'off'} for ${this.sessions[id]?.label || id}`, 'info');
    } catch (err) {
      this._toast(`Could not change auto-run: ${err.message}`, 'error');
    }
    this._renderQueueMeta();
  }

  _renderActiveMcpMeta() {
    const metaMcp = document.getElementById('term-mcp-status');
    if (!metaMcp) return;
    const sess = this.sessions[this.activeTab];
    if (sess && sess.integration === 'none') {
      metaMcp.textContent = 'N/A';
      return;
    }
    const peer = this.peerStatuses[this.activeTab];
    metaMcp.textContent = peer ? peer.status : 'OFFLINE';
  }

  _sendSessionResize(sess) {
    if (!sess || !sess.term) return;
    const container = sess.containerId ? document.getElementById(sess.containerId) : null;
    if (container && container.clientWidth > 0 && container.clientHeight > 0 && sess.fitAddon) {
      try {
        sess.fitAddon.fit();
      } catch (e) {}
    }
    if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
      sess.ws.send(JSON.stringify({
        type: 'resize',
        cols: sess.term.cols,
        rows: sess.term.rows
      }));
    }
    if (this.activeTab === sess.id && this.sizeEl) {
      this.sizeEl.textContent = `${sess.term.cols}x${sess.term.rows}`;
    }
  }

  connect(id) {
    const sess = this.sessions[id];
    if (!sess || sess.closing) return;
    if (sess.ws && (sess.ws.readyState === WebSocket.OPEN || sess.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (sess.reconnectTimer) {
      clearTimeout(sess.reconnectTimer);
      sess.reconnectTimer = null;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/terminal?id=${encodeURIComponent(id)}`;

    // Pass token via subprotocol
    const ws = new WebSocket(wsUrl, [`token.${this.token}`]);
    sess.ws = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token: this.token }));

      // Safe fit after connection if container is visible
      const container = document.getElementById(sess.containerId);
      if (container && container.clientWidth > 0 && container.clientHeight > 0) {
        try {
          sess.fitAddon.fit();
        } catch (e) {}
      }

      ws.send(JSON.stringify({
        type: 'resize',
        cols: sess.term.cols,
        rows: sess.term.rows
      }));
    };

    const writeOutput = (data) => {
      const wasAtBottom = this._isAtBottom(sess) && sess.follow !== false;
      sess.term.write(data, () => {
        if (wasAtBottom) {
          sess.term.scrollToBottom();
          sess.follow = true;
          this._hideNewOutputPill(sess);
        } else {
          // Scrolled up: leave the viewport to xterm. It already keeps it still, and
          // when the scrollback is full it shifts the viewport so the same lines stay
          // on screen; restoring the old line index here would make the text drift.
          this._showNewOutputPill(sess);
        }
      });
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'output' && msg.data) {
          if (!sess.isRunning) {
            sess.isRunning = true;
            this._sendSessionResize(sess);
          }
          writeOutput(msg.data);
        } else if (msg.type === 'exit') {
          sess.term.writeln(`\r\n\x1b[33m[Process exited with code ${msg.exitCode}]\x1b[0m\r\n`);
          sess.isRunning = false;
        } else if (msg.type === 'error' && msg.code === 'ERR_NO_WORKSPACE') {
          // Blank start: nothing runs until a workspace is opened; reconnectAll() attaches then.
          sess.isRunning = false;
        } else if (msg.type === 'error') {
          sess.term.writeln(`\r\n\x1b[31m[Terminal error] ${msg.message}\x1b[0m\r\n`);
          sess.isRunning = false;
        }
      } catch (e) {
        writeOutput(event.data);
      }
    };

    ws.onclose = () => {
      if (sess.ws !== ws || sess.closing) return;
      sess.isRunning = false;
      if (this.activeTab === id && this.pidEl) {
        this.pidEl.textContent = '-';
      }
    };
  }

  /** Attach every terminal tab again, e.g. after a workspace has been opened. */
  reconnectAll() {
    for (const id of Object.keys(this.sessions)) {
      const sess = this.sessions[id];
      if (!sess || sess.closing) continue;
      // The preceding terminal_status already started connections for new tabs.
      if (sess.ws?.readyState === WebSocket.CONNECTING) continue;
      if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
        try { sess.ws.close(); } catch (e) {}
      }
      sess.ws = null;
      try { sess.term.reset(); } catch (e) {} // the server replays the scrollback on attach
      this.connect(id);
    }
  }

  updateProcessStatuses(statuses) {
    if (!statuses || typeof statuses !== 'object') return;

    // Remove tabs for terminals that no longer exist on the server (closed elsewhere)
    for (const id of Object.keys(this.sessions)) {
      if (!statuses[id]) {
        this._destroySession(id, false);
      }
    }
    for (const id of PRIMARY_IDS) {
      const tab = document.getElementById(`tab-${id}`);
      if (tab) tab.hidden = !statuses[id];
    }

    for (const [id, status] of Object.entries(statuses)) {
      if (!status) continue;
      this.statuses[id] = status;

      const sess = this._ensureDynamicSession(status);
      if (!sess) continue;
      if (status.integration) sess.integration = status.integration;
      const displayName = status.name || status.label;
      if (displayName) {
        sess.label = displayName;
        const labelEl = document.getElementById(`tab-${id}`)?.querySelector?.('.tab-label');
        if (labelEl && labelEl.textContent !== displayName) labelEl.textContent = displayName;
        const pillLabel = document.getElementById(`pill-${id}`)?.querySelector?.('.pill-label');
        if (pillLabel && pillLabel.textContent !== displayName) pillLabel.textContent = displayName;
      }
      const previousPid = sess.pid;
      const wasRunning = sess.isRunning;
      sess.isRunning = (status.status === 'RUNNING');
      sess.pid = status.pid;
      sess.cwd = status.cwd;

      if (sess.isRunning && (status.pid !== previousPid || !wasRunning)) {
        this._sendSessionResize(sess);
      }

      if (this.activeTab === id) {
        this.pidEl.textContent = status.pid || '-';
        if (this.cwdEl) this.cwdEl.textContent = status.cwd || '-';
      }

      // Primary tab badge
      const tabBadge = document.getElementById(`tab-badge-${id}`);
      if (tabBadge) {
        tabBadge.textContent = `PTY: ${status.status}`;
        tabBadge.className = `badge badge-sm ${status.status === 'RUNNING' ? 'badge-success' : 'badge-outline'}`;
      }

      this._renderApprovalModeBadge(id, status);
      this._renderOutOfMemoryBadge(id, status);
      this._renderPolicyRejectedBadge(id, status);
      this._renderHibernateBadge(id, status);
      this._renderTabActivity(id);

      // Dynamic tab status dot
      const dot = document.getElementById(`tab-dot-${id}`);
      if (dot) {
        if (status.hibernating) {
          dot.className = 'status-dot-sm hibernating';
          dot.title = 'PTY: HIBERNATING';
        } else {
          dot.className = `status-dot-sm ${String(status.status || '').toLowerCase()}`;
          dot.title = `PTY: ${status.status}${status.pid ? ` (PID ${status.pid})` : ''}`;
        }
      }

      // Header pill (primary sessions only)
      const pill = document.getElementById(`pill-${id}`);
      const val = document.getElementById(`val-${id}`);
      if (pill && val) {
        val.textContent = status.status;
        pill.className = `pill ${String(status.status || '').toLowerCase()}`;
      }
    }

    // Status updates also arrive while the pointer is previewing a new order.
    const membership = Object.keys(statuses).sort().join(',');
    if (membership !== this.tabMembership) {
      this.tabMembership = membership;
      this._restoreTabOrder();
    }
    if (!this.sessions[this.activeTab] && (this.activeTab || Object.keys(this.sessions).length)) {
      this.switchTab(null);
    }
    this._renderQueueMeta();
    this._emitAgentsChanged();
  }

  /** "YOLO" badge on a Gemini tab while that terminal runs with --approval-mode yolo (BUG-019). */
  _renderApprovalModeBadge(id, status) {
    const tab = document.getElementById(`tab-${id}`);
    if (!tab) return;
    this._renderContextBadge(id, this.contextByTerminal?.get(id));
    const yolo = status && status.status === 'RUNNING' && status.approvalMode === 'yolo';
    let badge = document.getElementById(`yolo-badge-${id}`);
    if (!badge) {
      if (!yolo) return;
      badge = document.createElement('span');
      badge.id = `yolo-badge-${id}`;
      badge.className = 'badge badge-xs badge-warning yolo-badge';
      badge.textContent = 'YOLO';
      badge.title = 'Sleep Mode: Gemini approves everything (YOLO). OrcheDev\'s guard rules still block .env/key files, the .git folder and destructive commands.';
      const close = tab.querySelector('.tab-close');
      if (close) tab.insertBefore(badge, close); else tab.appendChild(badge);
    }
    badge.hidden = !yolo;
    if (yolo) {
      this._renderModePendingBadge(id, null);
    }
  }

  handleWorkerContext({ terminalId, inputTokens, windowTokens, pct, model }) {
    if (!terminalId) return;
    const info = { inputTokens, windowTokens, pct, model };
    this.contextByTerminal.set(terminalId, info);
    this._renderContextBadge(terminalId, info);
  }

  _renderContextBadge(id, ctx) {
    const tab = document.getElementById(`tab-${id}`);
    if (!tab) return;
    let badge = document.getElementById(`ctx-badge-${id}`);
    if (!ctx || ctx.pct === null || ctx.pct === undefined) {
      if (badge) badge.hidden = true;
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.id = `ctx-badge-${id}`;
      badge.className = 'badge badge-xs badge-info ctx-badge';
      const close = tab.querySelector('.tab-close');
      if (close) tab.insertBefore(badge, close); else tab.appendChild(badge);
    }
    badge.hidden = false;
    badge.textContent = `ctx ${ctx.pct}%`;
    const tokensDesc = ctx.inputTokens ? `${Number(ctx.inputTokens).toLocaleString()} tokens` : '';
    const modelDesc = ctx.model ? ` (${ctx.model})` : '';
    const windowDesc = ctx.windowTokens ? ` of ${Math.round(ctx.windowTokens / 1000)}k limit` : '';
    badge.title = `Context: ${ctx.pct}%${tokensDesc ? ` · ${tokensDesc}${windowDesc}` : ''}${modelDesc}`;
  }

  /** "YOLO…" badge on a Gemini tab while approval mode switch is pending (BUG-035). */
  _renderModePendingBadge(id, info) {
    const tab = document.getElementById(`tab-${id}`);
    if (!tab) return;
    let badge = document.getElementById(`yolo-pending-badge-${id}`);
    if (!info || !info.mode) {
      if (badge) badge.remove();
      if (this._modePendingIntervals && this._modePendingIntervals.has(id)) {
        clearInterval(this._modePendingIntervals.get(id));
        this._modePendingIntervals.delete(id);
      }
      return;
    }

    if (!badge) {
      badge = document.createElement('span');
      badge.id = `yolo-pending-badge-${id}`;
      badge.className = 'badge badge-xs badge-ghost yolo-pending-badge';
      badge.textContent = 'YOLO…';
      const close = tab.querySelector('.tab-close');
      if (close) tab.insertBefore(badge, close); else tab.appendChild(badge);
    }

    const updateTitle = () => {
      const elapsedMins = Math.max(1, Math.round((Date.now() - (info.since || Date.now())) / 60000));
      if (info.overdue) {
        badge.title = `Sleep Mode: switching Gemini to YOLO at the next safe point (waiting ${elapsedMins}m)`;
      } else {
        badge.title = `Sleep Mode: switching Gemini to YOLO after the current turn (waiting ${elapsedMins}m)`;
      }
    };
    updateTitle();

    // (Apollo) Restart the timer on every update: an old timer would keep the first `info`
    // and turn an "overdue" title back into "after the current turn" every 30 s.
    if (!this._modePendingIntervals) this._modePendingIntervals = new Map();
    if (this._modePendingIntervals.has(id)) clearInterval(this._modePendingIntervals.get(id));
    this._modePendingIntervals.set(id, setInterval(updateTitle, 30000));
  }

  updateModePending(payload) {
    if (!payload || !payload.terminalId) return;
    this._renderModePendingBadge(payload.terminalId, payload);
  }

  /** "OOM" badge on a tab while that terminal exited due to out-of-memory. */
  _renderOutOfMemoryBadge(id, status) {
    const tab = document.getElementById(`tab-${id}`);
    if (!tab) return;
    const isOom = !!(status && status.outOfMemory);
    let badge = document.getElementById(`oom-badge-${id}`);
    if (!badge) {
      if (!isOom) return;
      badge = document.createElement('span');
      badge.id = `oom-badge-${id}`;
      badge.className = 'badge badge-xs badge-danger oom-badge';
      badge.textContent = 'OOM';
      badge.title = 'Out of memory: process exceeded its memory heap cap. Raise it in Settings.';
      const close = tab.querySelector('.tab-close');
      if (close) tab.insertBefore(badge, close); else tab.appendChild(badge);
    }
    badge.hidden = !isOom;
  }

  /** Warning badge on a Gemini tab when guard rules were rejected by Gemini (BUG-026). */
  _renderPolicyRejectedBadge(id, status) {
    const tab = document.getElementById(`tab-${id}`);
    if (!tab) return;
    const isRejected = !!(status && status.policyRejected);
    let badge = document.getElementById(`policy-rejected-badge-${id}`);
    if (!badge) {
      if (!isRejected) return;
      badge = document.createElement('span');
      badge.id = `policy-rejected-badge-${id}`;
      badge.className = 'badge badge-xs badge-danger policy-rejected-badge';
      badge.textContent = '! GUARDS';
      badge.title = `Some OrcheDev safety rules were rejected by Gemini ${status.geminiVersion || ''}`.trim();
      const close = tab.querySelector('.tab-close');
      if (close) tab.insertBefore(badge, close); else tab.appendChild(badge);
    }
    badge.hidden = !isRejected;
  }

  /** "HIBERNATING" badge on a tab while that terminal is hibernating. */
  _renderHibernateBadge(id, status) {
    const tab = document.getElementById(`tab-${id}`);
    if (!tab) return;
    const isHib = !!(status && status.hibernating);
    let badge = document.getElementById(`hibernate-badge-${id}`);
    if (!badge) {
      if (!isHib) return;
      badge = document.createElement('span');
      badge.id = `hibernate-badge-${id}`;
      badge.className = 'badge badge-xs badge-secondary hibernate-badge';
      badge.textContent = 'HIBERNATING';
      badge.title = 'Hibernating: terminal stopped to free memory. Click tab or send work to wake.';
      const close = tab.querySelector('.tab-close');
      if (close) tab.insertBefore(badge, close); else tab.appendChild(badge);
    }
    badge.hidden = !isHib;
  }

  /** Activity per terminal from the server: { id: { state, reason, since } }. */
  updateActivity(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    this.activity = { ...(this.activity || {}), ...snapshot };
    for (const id of Object.keys(this.sessions)) this._renderTabActivity(id);
  }

  /** Per-terminal context-window use, from the usage meters. */
  setContextUsage(context) {
    this.contextUsage = context || {};
    for (const id of Object.keys(this.sessions)) this._renderTabActivity(id);
  }

  /** Double-click (or right-click) a tab to rename that terminal. */
  _bindTabRename(btn, id) {
    const open = (e) => {
      if (e.target.closest('.tab-close')) return;
      e.preventDefault();
      this.renameTerminal(id);
    };
    btn.addEventListener('dblclick', open);
    btn.addEventListener('contextmenu', open);
  }

  async renameTerminal(id) {
    const current = (this.statuses[id] && (this.statuses[id].name || this.statuses[id].label)) || this.sessions[id]?.label || id;
    const name = await dialogService.prompt({
      title: 'Rename Terminal',
      message: `Agents and you address this terminal by its name, for example "send the analysis to ${current}". Its queue and history stay the same.`,
      placeholder: 'e.g. Orion',
      defaultValue: current,
      confirmText: 'Rename',
      icon: 'edit'
    });
    if (!name || name.trim() === current) return;
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(id)}/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({ name: name.trim() })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      this._toast(`Renamed to ${data.name}`, 'success');
    } catch (err) {
      this._toast(`Could not rename: ${err.message}`, 'error');
    }
  }

  _renderTabActivity(id) {
    const btn = typeof document !== 'undefined' ? document.getElementById(`tab-${id}`) : null;
    if (!btn) return;
    const sess = this.sessions[id];
    if (sess && sess.hibernating) {
      btn.title = 'Hibernating — click to wake';
      btn.setAttribute('aria-description', 'Hibernating — click to wake');
      return;
    }
    const a = (this.activity || {})[id] || { state: 'stopped', reason: 'Not started' };
    const state = ['working', 'waiting', 'idle', 'stopped'].includes(a.state) ? a.state : 'idle';
    for (const s of ['working', 'waiting', 'idle', 'stopped']) btn.classList.toggle(`act-${s}`, s === state);
    btn.dataset.activity = state;
    const name = sess && sess.label ? sess.label : id;
    const headline = state === 'working' ? 'Working' : state === 'waiting' ? 'Waiting for you' : state === 'idle' ? 'Idle' : 'Not running';
    const ctx = (this.contextUsage || {})[id];
    const lines = [`${name}: ${headline}`];
    if (a.reason && a.reason !== headline && a.reason !== 'Idle') lines.push(a.reason);
    if (a.since && state !== 'stopped') lines.push(`Since ${new Date(a.since).toLocaleTimeString()}`);
    if (ctx && ctx.pct !== null && ctx.pct !== undefined) lines.push(`Context window: ${Math.round(ctx.pct)}% used`);
    if (a.direct && a.direct.at && (state === 'working' || state === 'idle')) {
      lines.push(`${a.direct.kind === 'command' ? 'Direct command' : 'Direct prompt'} · ${formatAgo(Date.now() - a.direct.at)}`);
    }
    if (sess?.memory && sess.memory.memoryMb !== undefined) {
      const procCount = sess.memory.processCount || 1;
      lines.push(`Memory: ${sess.memory.memoryMb} MB (${procCount} process${procCount === 1 ? '' : 'es'})`);
    }
    btn.title = lines.join('\n');
    btn.setAttribute('aria-description', lines.join('. '));
  }

  updatePeerStatuses(peers) {
    if (!Array.isArray(peers)) return;

    for (const peer of peers) {
      this.peerStatuses[peer.agentId] = peer;
    }

    for (const id of Object.keys(this.sessions)) {
      const peer = this.peerStatuses[id];
      const mcpBadge = document.getElementById(`mcp-badge-${id}`);
      const mcpStatus = peer ? peer.status : 'OFFLINE';

      if (mcpBadge) {
        const compact = mcpBadge.classList.contains('mcp-mini');
        mcpBadge.textContent = compact ? 'MCP' : `MCP: ${mcpStatus}`;
        let badgeClass = 'badge-outline';
        if (mcpStatus === 'ONLINE') badgeClass = 'badge-success';
        else if (mcpStatus === 'BUSY') badgeClass = 'badge-primary';
        else if (mcpStatus === 'UNREACHABLE') badgeClass = 'badge-warning';
        mcpBadge.className = `badge badge-sm ${badgeClass}${compact ? ' mcp-mini' : ''}`;
        mcpBadge.title = `MCP: ${mcpStatus}`;
        if (peer && peer.lastHeartbeat) {
          const ago = Math.round((Date.now() - peer.lastHeartbeat) / 1000);
          mcpBadge.title = `MCP: ${mcpStatus}\nSession: ${peer.sessionId}\nGen: ${peer.generation || 1}\nLast Heartbeat: ${ago}s ago`;
        }
      }
    }

    this._renderActiveMcpMeta();
    this._emitAgentsChanged();
  }

  clearBuffer(id) {
    const sess = this.sessions[id];
    if (sess && sess.term) {
      sess.term.reset();
      if (sess.isRunning && sess.ws && sess.ws.readyState === WebSocket.OPEN) {
        sess.ws.send(JSON.stringify({ type: 'input', data: '\x0c' }));
      }
      this._scrollToBottomAndFollow(sess);
    }
  }

  _activeLabel() {
    const sess = this.sessions[this.activeTab];
    return sess && !sess.primary ? sess.label : this.activeTab?.toUpperCase() || '';
  }

  clearActiveBuffer() {
    this._callTermAction(this.activeTab, 'clear');
  }

  _bindControls() {
    document.getElementById('tab-claude')?.addEventListener('click', () => this.switchTab('claude'));
    document.getElementById('tab-gemini')?.addEventListener('click', () => this.switchTab('gemini'));

    document.getElementById('btn-term-new')?.addEventListener('click', () => this.openNewTerminalDialog());
    this.autoRunToggle?.addEventListener('change', () => this.setAutoRun(this.activeTab, this.autoRunToggle.checked));

    const clearBtn = document.getElementById('btn-term-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => this.clearActiveBuffer());
    }

    const pickupBtn = document.getElementById('btn-term-pickup');
    if (pickupBtn) {
      pickupBtn.addEventListener('click', async () => {
        pickupBtn.disabled = true;
        try {
          const res = await fetch(`/api/terminals/${encodeURIComponent(this.activeTab)}/pickup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
            body: JSON.stringify({})
          });
          const data = await res.json();
          if (!res.ok) {
            this._toast(data.reason || data.error || `Could not pick up task (HTTP ${res.status})`, 'warning');
          } else {
            this._toast(`Task ${data.correlationId} handed to ${this._activeLabel()}`, 'success');
          }
        } catch (err) {
          this._toast(`Could not pick up task: ${err.message}`, 'error');
        } finally {
          this._renderQueueMeta();
        }
      });
    }

    document.getElementById('btn-term-start').addEventListener('click', () => {
      this._callTermAction(this.activeTab, 'start');
    });

    document.getElementById('btn-term-restart').addEventListener('click', async () => {
      const id = this.activeTab;
      const label = this._activeLabel();
      const confirmed = await dialogService.confirm({
        title: `Restart ${label} Terminal`,
        message: `Terminate the running ${label} terminal process tree and spawn a fresh interactive session?`,
        confirmText: 'Restart Terminal',
        destructive: true,
        icon: 'rotate-cw'
      });
      if (confirmed) {
        const sess = this.sessions[id];
        if (sess?.term) sess.term.reset();
        this._callTermAction(id, 'restart');
      }
    });

    document.getElementById('btn-term-stop').addEventListener('click', async () => {
      const id = this.activeTab;
      const label = this._activeLabel();
      const confirmed = await dialogService.confirm({
        title: `Terminate ${label} Terminal`,
        message: `Forcefully terminate the active ${label} terminal process tree?`,
        confirmText: 'Terminate Process',
        destructive: true,
        icon: 'square'
      });
      if (confirmed) {
        this._callTermAction(id, 'terminate');
      }
    });

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const sess = this.sessions[this.activeTab];
        const container = sess ? document.getElementById(sess.containerId) : null;
        if (sess && sess.fitAddon && container && container.clientWidth > 0 && container.clientHeight > 0) {
          requestAnimationFrame(() => {
            try {
              const wasAtBottom = this._isAtBottom(sess) && sess.follow !== false;
              const prevViewportY = sess.term.buffer?.active?.viewportY;
              sess.fitAddon.fit();
              if (this.sizeEl) {
                this.sizeEl.textContent = `${sess.term.cols}x${sess.term.rows}`;
              }
              if (wasAtBottom) {
                sess.term.scrollToBottom();
              } else if (typeof prevViewportY === 'number') {
                sess.term.scrollToLine(prevViewportY);
              }
              this._sendSessionResize(sess);
            } catch (e) {}
          });
        }
      }, 50);
    });
  }

  async _callTermAction(id, action) {
    if (!this.sessions[id]) return;
    try {
      const sess = this.sessions[id];

      if (action === 'restart') {
        if (sess && sess.term) {
          sess.term.reset();
        }
        if (sess && sess.ws) {
          try { sess.ws.close(); } catch (e) {}
          sess.ws = null;
        }
      } else if (action === 'terminate') {
        if (sess && sess.term) {
          sess.term.writeln(`\r\n\x1b[33m[Terminal terminated by user]\x1b[0m\r\n`);
        }
        if (sess && sess.ws) {
          try { sess.ws.close(); } catch (e) {}
          sess.ws = null;
        }
      } else if (action === 'clear') {
        if (sess && sess.term) {
          sess.term.reset();
          if (sess.isRunning && sess.ws && sess.ws.readyState === WebSocket.OPEN) {
            sess.ws.send(JSON.stringify({ type: 'input', data: '\x0c' }));
          }
          this._scrollToBottomAndFollow(sess);
        }
      }

      const res = await fetch(`/api/terminals/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      if (data && sess) {
        sess.cwd = data.cwd;
        sess.pid = data.pid;
        if (this.activeTab === id) {
          if (this.cwdEl) this.cwdEl.textContent = data.cwd || '-';
          if (this.pidEl) this.pidEl.textContent = data.pid || '-';
        }
      }

      // Do not auto-respawn a terminal the user just terminated; Start reconnects it.
      if (action !== 'terminate') {
        this.connect(id);
      }
    } catch (e) {
      console.error(`Terminal action ${action} failed:`, e);
      this._toast(`Terminal ${action} failed: ${e.message}`, 'error');
    }
  }
}
