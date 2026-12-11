// D:\Ashish_P\AI-Tools\custom-OCT\public\js\activity_view.js
// Activity & Notification Feed Controller
// Phase 3 Workstream G: Bounded Feed (200 entries FIFO), Correlation Navigation, Severity Filtering, and Safe Rendering

import { getIcon } from './icons.js';

export class ActivityViewController {
  constructor() {
    this.drawer = document.getElementById('activity-drawer');
    this.feed = document.getElementById('activity-feed');
    this.countEl = document.getElementById('activity-count');
    this.toggleBtn = document.getElementById('drawer-toggle');
    this.clearBtn = document.getElementById('btn-clear-activity');
    this.toastContainer = document.getElementById('toast-container');
    this.filterChipsContainer = document.getElementById('activity-filters');

    this.count = 0;
    this.MAX_FEED_ENTRIES = 200;
    this.MAX_TOASTS = 5;
    this.seenEventIds = new Set();
    this.currentCategory = 'ALL'; // 'ALL' | 'TASKS' | 'TERMINALS' | 'SECURITY' | 'ERRORS'
    this._drawerGen = 0;
    this._settleCleanup = null;

    this._bindEvents();
  }

  _bindEvents() {
    if (this.toggleBtn) {
      this.toggleBtn.addEventListener('click', (e) => {
        if (e.target.closest('#activity-filters') || e.target.closest('#btn-clear-activity')) {
          return;
        }
        this.toggleDrawer();
      });
      this.toggleBtn.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === this.toggleBtn) {
          e.preventDefault();
          this.toggleDrawer();
        }
      });
    }

    if (this.clearBtn) {
      this.clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.feed.innerHTML = '';
        this.count = 0;
        this.countEl.textContent = '0';
        this.seenEventIds.clear();
      });
    }

    // Severity & Category Filter Chips
    if (this.filterChipsContainer) {
      this.filterChipsContainer.addEventListener('click', (e) => {
        e.stopPropagation();
        const chip = e.target.closest('.filter-chip');
        if (!chip) return;
        const cat = chip.dataset.sev || 'ALL';
        this.currentCategory = cat;

        this.filterChipsContainer.querySelectorAll('.filter-chip').forEach(c => {
          c.classList.toggle('active', c.dataset.sev === cat);
        });

        this._applyFeedFilter();
      });
    }

    // Event delegation for clickable correlation ID chips
    if (this.feed) {
      this.feed.addEventListener('click', (e) => {
        const chip = e.target.closest('.activity-corr-chip');
        if (chip) {
          const corrId = chip.getAttribute('data-corr');
          if (corrId && window.workbenchApp && window.workbenchApp.taskView) {
            window.workbenchApp.taskView.selectTask(corrId);
          }
        }
      });
    }
  }

  toggleDrawer(force = null) {
    if (!this.drawer) return;
    const open = force === null ? !this.drawer.classList.contains('expanded') : !!force;
    if (this.toggleBtn) this.toggleBtn.setAttribute('aria-expanded', String(open));

    const gen = ++this._drawerGen;
    if (open) {
      if (this.drawer.classList.contains('is-docked')) {
        this.drawer.classList.add('no-anim');
        this.drawer.classList.remove('is-docked');
        void this.drawer.offsetHeight;
        this.drawer.classList.remove('no-anim');
      }
      this.drawer.classList.add('is-moving');
      this.drawer.classList.add('expanded');
      this._settleDrawer(gen, true);
    } else {
      this.drawer.classList.add('is-moving');
      this.drawer.classList.remove('expanded');
      this._settleDrawer(gen, false);
    }
  }

  _settleDrawer(gen, open = false) {
    const drawer = this.drawer;
    if (!drawer) return;

    let durationMs = 0;
    try {
      const style = window.getComputedStyle(drawer);
      const props = (style.transitionProperty || '').split(',').map(s => s.trim());
      const durations = (style.transitionDuration || '').split(',').map(s => s.trim());
      const idx = props.indexOf('transform');
      if (idx !== -1 && durations[idx]) {
        const val = durations[idx];
        if (val.endsWith('ms')) durationMs = parseFloat(val);
        else if (val.endsWith('s')) durationMs = parseFloat(val) * 1000;
      } else if (props.includes('all') && durations[0]) {
        const val = durations[0];
        if (val.endsWith('ms')) durationMs = parseFloat(val);
        else if (val.endsWith('s')) durationMs = parseFloat(val) * 1000;
      }
    } catch (e) {}

    let finished = false;
    let timer = null;

    const onTransitionEnd = (e) => {
      if (e.target !== drawer || e.propertyName !== 'transform') return;
      finish();
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      drawer.removeEventListener('transitionend', onTransitionEnd);

      if (gen !== this._drawerGen) return;

      drawer.classList.remove('is-moving');
      if (!open || !drawer.classList.contains('expanded')) {
        drawer.classList.add('is-docked');
      }
    };

    drawer.addEventListener('transitionend', onTransitionEnd);
    timer = setTimeout(finish, (durationMs || 0) + 150);
  }

  _classifyEventCategory(evt) {
    const type = (evt.eventType || '').toUpperCase();
    if (type === 'USER_DIRECT_PROMPT') {
      return 'DIRECT';
    }
    const level = (evt.level || 'INFO').toUpperCase();

    if (level === 'ERROR' || type.includes('FAIL') || type.includes('ERROR')) {
      return 'ERRORS';
    }
    if (type.includes('SECURITY') || type.includes('AUTH') || type.includes('DENIED') || type.includes('ESCAPE')) {
      return 'SECURITY';
    }
    if (type.startsWith('TERMINAL_') || type.startsWith('AGENT_') || type.startsWith('PEER_') || type.includes('PTY')) {
      return 'TERMINALS';
    }
    if (type.startsWith('TASK_') || type.startsWith('APPROVAL_') || type.startsWith('WORKFLOW_') || evt.correlationId) {
      return 'TASKS';
    }
    return 'OTHER';
  }

  _applyFeedFilter() {
    if (!this.feed) return;
    const entries = this.feed.querySelectorAll('.activity-entry');
    for (const entry of entries) {
      const cat = entry.dataset.category;
      const level = entry.dataset.level;

      if (this.currentCategory === 'ALL') {
        entry.style.display = 'flex';
      } else if (this.currentCategory === 'ERRORS' && (level === 'ERROR' || cat === 'ERRORS')) {
        entry.style.display = 'flex';
      } else if (this.currentCategory === cat) {
        entry.style.display = 'flex';
      } else {
        entry.style.display = 'none';
      }
    }
  }

  logWorkbenchEvent(evt) {
    if (!evt || typeof evt !== 'object') return;

    // Suppress duplicate event IDs across WebSocket replays
    if (evt.eventId) {
      if (this.seenEventIds.has(evt.eventId)) {
        return;
      }
      this.seenEventIds.add(evt.eventId);
      if (this.seenEventIds.size > 500) {
        // Prune older event IDs to bound memory
        const it = this.seenEventIds.values();
        for (let i = 0; i < 100; i++) {
          this.seenEventIds.delete(it.next().value);
        }
      }
    }

    this.count++;
    if (this.countEl) this.countEl.textContent = this.count;

    // Enforce FIFO upper bound on feed elements (200 entries max)
    while (this.feed.children.length >= this.MAX_FEED_ENTRIES) {
      this.feed.firstElementChild.remove();
    }

    const time = evt.timestamp ? new Date(evt.timestamp).toLocaleTimeString() : new Date().toLocaleTimeString();
    const level = (evt.level || 'INFO').toUpperCase();
    const eventType = evt.eventType || 'EVENT';
    const summary = evt.summary || eventType;
    const corrId = evt.correlationId || null;
    const category = this._classifyEventCategory(evt);

    let levelClass = 'badge-outline';
    if (level === 'ERROR') levelClass = 'badge-danger';
    else if (level === 'WARN') levelClass = 'badge-warning';
    else if (level === 'INFO') levelClass = 'badge-primary';

    const entry = document.createElement('div');
    entry.className = `activity-entry activity-level-${level.toLowerCase()}`;
    entry.dataset.category = category;
    entry.dataset.level = level;

    let corrHtml = '';
    const dp = evt.details?.directPrompt || null;
    if (corrId) {
      corrHtml = `<button class="activity-corr-chip" data-corr="${this._escape(corrId)}" title="Click to view task details">[${this._escape(corrId)}]</button>`;
    } else if (dp) {
      const activeTaskId = dp.task_id || dp.tracked_task_id;
      if (activeTaskId) {
        corrHtml = `<button class="activity-corr-chip" data-corr="${this._escape(activeTaskId)}" title="Click to view task details">[${this._escape(activeTaskId)}]</button>`;
      } else if (dp.kind === 'prompt') {
        corrHtml = `<button class="btn btn-xs btn-ghost track-task-btn" data-dp-id="${dp.id}">Track as task</button>`;
      }
    }

    entry.innerHTML = `
      <span class="activity-time">${time}</span>
      <span class="badge badge-xs ${levelClass}">${this._escape(level)}</span>
      <span class="activity-tag ${this._escape(eventType)}">${this._escape(eventType)}</span>
      ${corrHtml}
      <span class="activity-summary">${this._escape(summary)}</span>
    `;

    if (dp && dp.kind === 'prompt') {
      const block = document.createElement('div');
      block.className = 'activity-prompt-text';
      if (dp.text === null) {
        block.textContent = '(text not kept)';
      } else {
        const full = String(dp.text || '');
        if (full.length <= 200) {
          block.textContent = full;
        } else {
          const textSpan = document.createElement('span');
          textSpan.className = 'prompt-text-content';
          textSpan.textContent = full.slice(0, 200);
          const toggleBtn = document.createElement('button');
          toggleBtn.className = 'btn btn-xs btn-ghost btn-show-all';
          toggleBtn.textContent = 'Show all';
          let expanded = false;
          toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            expanded = !expanded;
            textSpan.textContent = expanded ? full : full.slice(0, 200);
            toggleBtn.textContent = expanded ? 'Show less' : 'Show all';
          });
          block.appendChild(textSpan);
          block.appendChild(toggleBtn);
        }
      }
      entry.appendChild(block);
    }

    const trackBtn = entry.querySelector('.track-task-btn');
    if (trackBtn && dp) {
      trackBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        trackBtn.disabled = true;
        try {
          const res = await fetch(`/api/direct-prompts/${dp.id}/track`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Session-Token': this.token || (window.workbenchApp?.token || '')
            }
          });
          const data = await res.json();
          if (res.status === 200 && data.task?.correlationId) {
            const taskId = data.task.correlationId;
            dp.tracked_task_id = taskId;
            const chip = document.createElement('button');
            chip.className = 'activity-corr-chip';
            chip.dataset.corr = taskId;
            chip.title = 'Click to view task details';
            chip.textContent = `[${taskId}]`;
            trackBtn.replaceWith(chip);
          } else if (res.status === 409) {
            trackBtn.disabled = false;
            this.toast(data.error || 'ERR_WORKER_BUSY', 'error');
          } else {
            trackBtn.disabled = false;
            this.toast(data.error || 'Failed to track task', 'error');
          }
        } catch (err) {
          trackBtn.disabled = false;
          this.toast(err.message, 'error');
        }
      });
    }

    // Filter visibility check
    if (this.currentCategory !== 'ALL') {
      const matchErrors = this.currentCategory === 'ERRORS' && (level === 'ERROR' || category === 'ERRORS');
      if (this.currentCategory !== category && !matchErrors) {
        entry.style.display = 'none';
      }
    }

    this.feed.appendChild(entry);
    this.feed.scrollTop = this.feed.scrollHeight;

    // Trigger visual toast only on important lifecycle confirmations
    if (eventType === 'TASK_COMPLETED') {
      this.toast(`Task ${corrId || ''} completed successfully!`, 'success');
    } else if (eventType === 'TASK_FAILED') {
      this.toast(`Task ${corrId || ''} failed: ${summary}`, 'error');
    } else if (eventType === 'TASK_TIMED_OUT') {
      this.toast(`Task ${corrId || ''} timed out`, 'error');
    } else if (eventType === 'SESSION_DEGRADED') {
      this.toast(summary, 'error');
    } else if (eventType === 'SESSION_RECOVERED') {
      this.toast(summary, 'info');
    }
  }

  logEvent(eventType, payload) {
    if (!payload || typeof payload !== 'object') return;
    this.logWorkbenchEvent({
      eventId: `LEGACY_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      eventType,
      level: eventType.includes('FAIL') || eventType.includes('ERROR') ? 'ERROR' : eventType.includes('CANCEL') || eventType.includes('REJECT') ? 'WARN' : 'INFO',
      timestamp: Date.now(),
      correlationId: payload.correlationId || null,
      summary: payload.step || payload.error || (payload.result ? 'Completed successfully' : eventType),
      details: payload
    });
  }

  toast(message, type = 'info') {
    if (!this.toastContainer) return;
    while (this.toastContainer.children.length >= this.MAX_TOASTS) {
      this.toastContainer.firstElementChild.remove();
    }

    const iconName = type === 'success' ? 'check-circle' : type === 'error' ? 'x-circle' : type === 'warning' ? 'alert-triangle' : 'info';
    const iconHtml = getIcon(iconName, 16, 'toast-icon');

    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `
      <span class="toast-icon-wrap">${iconHtml}</span>
      <span class="toast-msg">${this._escape(message)}</span>
      <button class="toast-dismiss" title="Dismiss" aria-label="Dismiss">&times;</button>
    `;

    const dismissBtn = el.querySelector('.toast-dismiss');
    // Exit mirrors entry: back up toward where it came from
    const dismiss = () => {
      if (!el.parentNode || el.dataset.leaving) return;
      el.dataset.leaving = '1';
      el.style.opacity = '0';
      el.style.transform = 'translateY(-6px) scale(0.97)';
      setTimeout(() => el.remove(), 260);
    };
    dismissBtn?.addEventListener('click', dismiss);

    this.toastContainer.appendChild(el);

    let timer = setTimeout(dismiss, 4500);
    // Hovering keeps a toast readable; leaving restarts a short timer
    el.addEventListener('mouseenter', () => clearTimeout(timer));
    el.addEventListener('mouseleave', () => {
      clearTimeout(timer);
      timer = setTimeout(dismiss, 2000);
    });
  }

  async loadDirectPrompts(token = null) {
    if (token) this.token = token;
    try {
      const res = await fetch('/api/direct-prompts?limit=200', {
        headers: { 'X-Session-Token': this.token || (window.workbenchApp?.token || '') }
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.items)) {
        for (const dp of data.items) {
          const termName = dp.name || dp.terminal_id;
          const summary = dp.kind === 'command'
            ? `You ran ${dp.text}`
            : `You → ${termName} (direct)`;
          this.logWorkbenchEvent({
            eventId: 'DP_' + dp.id,
            eventType: 'USER_DIRECT_PROMPT',
            agentId: 'user',
            timestamp: dp.ts,
            summary,
            details: { directPrompt: dp }
          });
        }
      }
    } catch (e) {
      console.warn('Failed to load direct prompts on startup:', e);
    }
  }

  _escape(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
