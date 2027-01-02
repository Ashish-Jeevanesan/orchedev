// D:\Ashish_P\AI-Tools\custom-OCT\public\js\task_view.js
// Delegated Task Panel View: Task Composer, Filterable List, Live Detail Inspector & Approval Carousel
// Phase 3 Workstream G: UI Ergonomics, Search/Filter, Progress Bars, Late Completion, & Keyboard Accessibility

import { dialogService } from './dialog_service.js';
import { getIcon } from './icons.js';
import { openLayer, closeLayer, isLayerOpen } from './ui_motion.js';
import { computeElapsed, getTaskTimelineDurations, formatDuration } from './task_time.js';

export class TaskViewController {
  constructor({ token, onToast, createTerminal }) {
    this.createTerminal = createTerminal;
    this.token = token;
    this.onToast = onToast;
    this.tasks = new Map(); // correlationId -> task
    this.selectedTaskId = null;
    this.timerInterval = null;
    this.projectCwd = null;
    this.activeWorkspaceId = null;

    // Filter & Search State
    this.currentFilter = 'all'; // 'all' | 'active' | 'approvals' | 'completed' | 'failed'
    this.searchQuery = '';

    // Prompt History
    this.promptHistory = this._loadPromptHistory();
    this.historyIndex = -1;

    // Elements: Composer
    this.promptInput = document.getElementById('task-prompt-input');
    this.agentSelector = document.getElementById('agent-selector');
    this.dispatchBtn = document.getElementById('btn-dispatch-task');
    this.validationMsgEl = document.getElementById('composer-validation-msg');

    // Elements: List & Search
    this.listContainer = document.getElementById('task-list-container');
    this.detailContainer = document.getElementById('task-detail-container');
    this.taskSearchInput = document.getElementById('task-search-input');
    this.filterTabsContainer = document.getElementById('task-filter-tabs');

    // Elements: Header Approvals Pill
    this.pillApprovals = document.getElementById('pill-approvals');
    this.valApprovals = document.getElementById('val-approvals');

    // Elements: Approval Modal & Carousel
    this.modalApproval = document.getElementById('modal-approval');
    this.modalCarouselNav = document.getElementById('modal-carousel-nav');
    this.carouselCounter = document.getElementById('appr-carousel-counter');
    this.btnApprPrev = document.getElementById('btn-appr-prev');
    this.btnApprNext = document.getElementById('btn-appr-next');
    this.apprCorrId = document.getElementById('appr-corr-id');
    this.apprSourceAgent = document.getElementById('appr-source-agent');
    this.apprTargetAgent = document.getElementById('appr-target-agent');
    this.apprCwd = document.getElementById('appr-cwd');
    this.apprExpectedFiles = document.getElementById('appr-expected-files');
    this.apprCreatedTime = document.getElementById('appr-created-time');
    this.apprPlanText = document.getElementById('appr-plan-text');
    this.apprInstructionsInput = document.getElementById('appr-instructions-input');
    this.badgeInstructionsEdited = document.getElementById('badge-instructions-edited');
    this.btnApprApprove = document.getElementById('btn-appr-approve');
    this.btnApprReject = document.getElementById('btn-appr-reject');
    this.btnApprCancel = document.getElementById('btn-appr-cancel');
    this.btnCloseApproval = document.getElementById('btn-close-approval');

    this.currentModalTask = null;
    this.pendingApprovalQueue = [];
    this.carouselIndex = 0;
    this.lastFocusedElement = null;

    this._bindEvents();
    this._startElapsedTimer();
  }

  setProjectCwd(cwd) {
    this.projectCwd = cwd;
  }

  _loadPromptHistory() {
    try {
      const raw = sessionStorage.getItem('workbench_prompt_history');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.slice(0, 30);
      }
    } catch (e) {}
    return [];
  }

  _savePromptHistory(prompt) {
    if (!prompt || typeof prompt !== 'string') return;
    const clean = prompt.trim();
    if (!clean) return;

    // Filter out duplicates and prepend
    this.promptHistory = [clean, ...this.promptHistory.filter(p => p !== clean)].slice(0, 30);
    try {
      sessionStorage.setItem('workbench_prompt_history', JSON.stringify(this.promptHistory));
    } catch (e) {}
    this.historyIndex = -1;
  }

  loadInitialTasks() {
    return this._loadTasks('/api/tasks');
  }

  setActiveWorkspaceId(id) {
    this.pendingTasks = null;
    this.activeWorkspaceId = id || null;
    this.setAgentTargets(this.agentTargets || []);
    this.renderList();
    this.updateApprovalPill();
  }

  async loadTasksForWorkspace(workspaceId) {
    if (this.activeWorkspaceId !== workspaceId) {
      this.requireTarget = false;
    }
    if (!workspaceId || this.activeWorkspaceId !== workspaceId) this.tasks.clear();
    this.setActiveWorkspaceId(workspaceId);
    if (workspaceId) {
      await this._loadTasks('/api/workspaces/' + encodeURIComponent(workspaceId) + '/tasks');
    }
  }

  async _loadTasks(url) {
    // Only the latest request may commit. Replay live updates over its snapshot.
    const updates = new Map();
    this.pendingTasks = updates;
    try {
      const res = await fetch(url, { headers: { 'X-Session-Token': this.token } });
      if (!res.ok) return;
      const data = await res.json();
      if (this.pendingTasks !== updates || !Array.isArray(data.tasks)) return;
      const snapshot = new Map(data.tasks.map(task => [task.correlationId, task]));
      for (const [id, task] of updates) {
        snapshot.set(id, { ...snapshot.get(id), ...task });
      }
      this.tasks = snapshot;
      this.renderList();
      this.updateApprovalPill();
    } catch (e) {
      console.error('Failed to load tasks:', e);
    } finally {
      if (this.pendingTasks === updates) this.pendingTasks = null;
    }
  }

  _updateDispatchState() {
    if (this.dispatchBtn) {
      this.dispatchBtn.disabled = !!this.submitting || !!this.agentSelector?.disabled ||
        !this.agentTargets?.some(agent => agent.id === this.agentSelector?.value);
    }
  }

  _bindEvents() {
    this.agentSelector?.addEventListener('change', async () => {
      const select = this.agentSelector;
      if (select.disabled) return;
      if (!select.value.startsWith('add:')) {
        this.requireTarget = false;
        this._updateDispatchState();
        return;
      }
      const profile = select.value.slice(4);
      const workspace = this.activeWorkspaceId;
      select.disabled = true;
      this._updateDispatchState();
      let terminal;
      try {
        terminal = await this.createTerminal(profile);
      } finally {
        if (workspace === this.activeWorkspaceId) {
          this.requireTarget = !terminal || !this.agentTargets.some(agent => agent.id === terminal.id);
          select.value = this.requireTarget ? '' : terminal.id;
        }
        select.disabled = false;
        this._updateDispatchState();
      }
    });
    // 1. Dispatch Button
    if (this.dispatchBtn) {
      this.dispatchBtn.addEventListener('click', () => this.submitTask());
    }

    // 2. Composer Keyboard & History Navigation
    if (this.promptInput) {
      this.promptInput.addEventListener('input', () => {
        this._adjustTextareaHeight();
        this._clearValidation();
      });

      this.promptInput.addEventListener('keydown', (e) => {
        // Ctrl+Enter / Cmd+Enter to dispatch
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          this.submitTask();
          return;
        }

        // ArrowUp history recall: only if at start or textarea is empty
        if (e.key === 'ArrowUp') {
          const atStart = this.promptInput.selectionStart === 0 && this.promptInput.selectionEnd === 0;
          if (atStart && this.promptHistory.length > 0) {
            e.preventDefault();
            if (this.historyIndex < this.promptHistory.length - 1) {
              this.historyIndex++;
              this.promptInput.value = this.promptHistory[this.historyIndex];
              this._adjustTextareaHeight();
            }
          }
        } else if (e.key === 'ArrowDown') {
          const atEnd = this.promptInput.selectionStart === this.promptInput.value.length;
          if (atEnd && this.historyIndex >= 0) {
            e.preventDefault();
            this.historyIndex--;
            if (this.historyIndex >= 0) {
              this.promptInput.value = this.promptHistory[this.historyIndex];
            } else {
              this.promptInput.value = '';
            }
            this._adjustTextareaHeight();
          }
        }
      });
    }

    // 3. Search Input
    if (this.taskSearchInput) {
      this.taskSearchInput.addEventListener('input', (e) => {
        this.searchQuery = (e.target.value || '').trim().toLowerCase();
        this.renderList();
      });
    }

    // 4. Filter Tabs
    if (this.filterTabsContainer) {
      this.filterTabsContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('.filter-btn');
        if (!btn) return;
        const filter = btn.dataset.filter;
        if (filter) {
          this.currentFilter = filter;
          this.filterTabsContainer.querySelectorAll('.filter-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.filter === filter);
          });
          this.renderList();
        }
      });
    }

    // 5. Approval Pill Click
    if (this.pillApprovals) {
      this.pillApprovals.addEventListener('click', () => {
        this._refreshPendingQueue();
        if (this.pendingApprovalQueue.length > 0) {
          this.carouselIndex = 0;
          this.openApprovalModal(this.pendingApprovalQueue[0]);
        }
      });
    }

    // 6. Modal Close / Cancel
    if (this.btnCloseApproval) {
      this.btnCloseApproval.addEventListener('click', () => this.closeApprovalModal());
    }
    if (this.btnApprCancel) {
      this.btnApprCancel.addEventListener('click', () => this.closeApprovalModal());
    }

    // 7. Modal Approve & Reject
    if (this.btnApprApprove) {
      this.btnApprApprove.addEventListener('click', () => this.approveCurrentModal());
    }
    if (this.btnApprReject) {
      this.btnApprReject.addEventListener('click', () => this.rejectCurrentModal());
    }

    // 8. Modal Carousel Navigation
    if (this.btnApprPrev) {
      this.btnApprPrev.addEventListener('click', () => {
        if (this.pendingApprovalQueue.length > 1 && this.carouselIndex > 0) {
          this.carouselIndex--;
          this.openApprovalModal(this.pendingApprovalQueue[this.carouselIndex]);
        }
      });
    }
    if (this.btnApprNext) {
      this.btnApprNext.addEventListener('click', () => {
        if (this.pendingApprovalQueue.length > 1 && this.carouselIndex < this.pendingApprovalQueue.length - 1) {
          this.carouselIndex++;
          this.openApprovalModal(this.pendingApprovalQueue[this.carouselIndex]);
        }
      });
    }

    // 9. Modal Global Keyboard Shortcuts (Esc & Ctrl+Enter)
    window.addEventListener('keydown', (e) => {
      if (!isLayerOpen(this.modalApproval)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        this.closeApprovalModal();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        this.approveCurrentModal();
      }
    });

    // 10. Modal Instructions Edit Listener
    if (this.apprInstructionsInput) {
      this.apprInstructionsInput.addEventListener('input', () => {
        if (!this.currentModalTask) return;
        const original = this.currentModalTask.originalInstructions || this.currentModalTask.instructions;
        const current = this.apprInstructionsInput.value;
        const isEdited = current.trim() !== original.trim();

        if (this.badgeInstructionsEdited) {
          this.badgeInstructionsEdited.style.display = isEdited ? 'inline-block' : 'none';
        }
        if (this.btnApprApprove) {
          this.btnApprApprove.innerHTML = isEdited
            ? `<span class="btn-icon">${getIcon('check', 13)}</span> Approve Edited`
            : `<span class="btn-icon">${getIcon('check', 13)}</span> Approve Plan`;
        }
      });
    }
  }

  _adjustTextareaHeight() {
    if (!this.promptInput) return;
    this.promptInput.style.height = 'auto';
    const newHeight = Math.min(Math.max(this.promptInput.scrollHeight, 64), 160);
    this.promptInput.style.height = `${newHeight}px`;
  }

  _showValidation(message) {
    if (this.validationMsgEl) {
      this.validationMsgEl.textContent = message;
      this.validationMsgEl.style.display = 'inline-block';
    }
    if (this.promptInput) {
      this.promptInput.classList.add('validation-error');
    }
  }

  _clearValidation() {
    if (this.validationMsgEl) {
      this.validationMsgEl.style.display = 'none';
      this.validationMsgEl.textContent = '';
    }
    if (this.promptInput) {
      this.promptInput.classList.remove('validation-error');
    }
  }

  _refreshPendingQueue() {
    this.pendingApprovalQueue = Array.from(this.tasks.values())
      .filter(t => t.state === 'APPROVAL_REQUESTED')
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  openApprovalModal(task) {
    this.lastFocusedElement = document.activeElement;
    this._refreshPendingQueue();

    // Determine carousel position
    const foundIdx = this.pendingApprovalQueue.findIndex(t => t.correlationId === task.correlationId);
    if (foundIdx >= 0) {
      this.carouselIndex = foundIdx;
    } else {
      this.pendingApprovalQueue.unshift(task);
      this.carouselIndex = 0;
    }

    this.currentModalTask = task;
    if (!this.modalApproval) return;

    // Update carousel navigation UI
    if (this.modalCarouselNav && this.carouselCounter) {
      if (this.pendingApprovalQueue.length > 1) {
        this.modalCarouselNav.style.display = 'flex';
        this.carouselCounter.textContent = `${this.carouselIndex + 1} of ${this.pendingApprovalQueue.length}`;
        if (this.btnApprPrev) this.btnApprPrev.disabled = (this.carouselIndex === 0);
        if (this.btnApprNext) this.btnApprNext.disabled = (this.carouselIndex === this.pendingApprovalQueue.length - 1);
      } else {
        this.modalCarouselNav.style.display = 'none';
      }
    }

    if (this.apprCorrId) this.apprCorrId.textContent = task.correlationId;
    if (this.apprSourceAgent) this.apprSourceAgent.textContent = this._agentLabel(task.fromAgent) || 'Claude Code';
    if (this.apprTargetAgent) this.apprTargetAgent.textContent = this._agentLabel(task.toAgent) || 'Gemini CLI';
    const targetLabel = this._agentLabel(task.toAgent) || 'Gemini CLI';
    const sourceLabel = this._agentLabel(task.fromAgent) || 'Claude Code';
    const instrTargetEl = document.getElementById('appr-instructions-target');
    if (instrTargetEl) instrTargetEl.textContent = targetLabel;
    const planSourceEl = document.getElementById('appr-plan-source');
    if (planSourceEl) planSourceEl.textContent = sourceLabel;
    const impactEl = document.getElementById('appr-impact-text');
    if (impactEl) {
      impactEl.textContent = `Target: ${targetLabel} interactive session. Approving makes this task claimable in ${targetLabel}'s inbox. Native file and command permissions will still be enforced by the target CLI.`;
    }
    if (this.apprCwd) this.apprCwd.textContent = task.cwd || this.projectCwd || '-';
    if (this.apprExpectedFiles) {
      this.apprExpectedFiles.textContent = (task.expectedFiles && task.expectedFiles.length > 0)
        ? task.expectedFiles.join(', ')
        : 'None specified';
    }
    if (this.apprCreatedTime) {
      this.apprCreatedTime.textContent = new Date(task.createdAt || Date.now()).toLocaleTimeString();
    }
    if (this.apprPlanText) {
      this.apprPlanText.textContent = task.plan || task.instructions || '-';
    }
    if (this.apprInstructionsInput) {
      this.apprInstructionsInput.value = task.instructions || '';
    }
    if (this.badgeInstructionsEdited) {
      this.badgeInstructionsEdited.style.display = 'none';
    }
    if (this.btnApprApprove) {
      this.btnApprApprove.innerHTML = `<span class="btn-icon">${getIcon('check', 13)}</span> Approve Plan`;
      this.btnApprApprove.disabled = false;
    }
    if (this.btnApprReject) {
      this.btnApprReject.disabled = false;
    }

    openLayer(this.modalApproval);

    // Auto-focus instructions input for rapid keyboard review
    requestAnimationFrame(() => {
      if (this.apprInstructionsInput) this.apprInstructionsInput.focus();
    });
  }

  closeApprovalModal() {
    this.currentModalTask = null;
    if (this.modalApproval) {
      closeLayer(this.modalApproval);
    }
    // Restore focus
    if (this.lastFocusedElement && typeof this.lastFocusedElement.focus === 'function') {
      try { this.lastFocusedElement.focus(); } catch (e) {}
    }
  }

  async approveCurrentModal() {
    if (!this.currentModalTask) return;
    const task = this.currentModalTask;
    const corrId = task.correlationId;
    const edited = this.apprInstructionsInput ? this.apprInstructionsInput.value.trim() : null;

    try {
      this.btnApprApprove.disabled = true;
      if (this.btnApprReject) this.btnApprReject.disabled = true;

      const res = await fetch(`/api/intercom/approvals/${corrId}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        },
        body: JSON.stringify({
          editedInstructions: edited !== (task.originalInstructions || task.instructions) ? edited : null,
          approver: 'human-ui'
        })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to approve task');

      const approvedTarget = data.task ? this._agentLabel(data.task.toAgent) : 'the target agent';
      this.onToast(`Delegation ${corrId} approved! Ready in ${approvedTarget} inbox.`, 'success');
      if (data.task) this.upsertTask(data.task);

      // Check if there are other pending approvals in the queue
      this._refreshPendingQueue();
      if (this.pendingApprovalQueue.length > 0) {
        this.carouselIndex = Math.min(this.carouselIndex, this.pendingApprovalQueue.length - 1);
        this.openApprovalModal(this.pendingApprovalQueue[this.carouselIndex]);
      } else {
        this.closeApprovalModal();
      }
    } catch (err) {
      this.onToast(`Approval failed: ${err.message}`, 'error');
      this.btnApprApprove.disabled = false;
      if (this.btnApprReject) this.btnApprReject.disabled = false;
    }
  }

  async rejectCurrentModal() {
    if (!this.currentModalTask) return;
    const task = this.currentModalTask;
    const corrId = task.correlationId;
    const reason = await dialogService.prompt({
      title: 'Reject Proposed Plan',
      message: 'Explain why this plan is being rejected so Claude Code can revise the delegation:',
      placeholder: 'e.g., Please add unit test coverage',
      defaultValue: 'Plan requires revision',
      confirmText: 'Reject Plan',
      icon: 'x-circle'
    });
    if (reason === null) return; // User cancelled prompt

    try {
      this.btnApprReject.disabled = true;
      if (this.btnApprApprove) this.btnApprApprove.disabled = true;

      const res = await fetch(`/api/intercom/approvals/${corrId}/reject`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        },
        body: JSON.stringify({
          reason: reason.trim() || 'Rejected by user',
          rejecter: 'human-ui'
        })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to reject task');

      this.onToast(`Delegation ${corrId} rejected.`, 'info');
      if (data.task) this.upsertTask(data.task);

      this._refreshPendingQueue();
      if (this.pendingApprovalQueue.length > 0) {
        this.carouselIndex = Math.min(this.carouselIndex, this.pendingApprovalQueue.length - 1);
        this.openApprovalModal(this.pendingApprovalQueue[this.carouselIndex]);
      } else {
        this.closeApprovalModal();
      }
    } catch (err) {
      this.onToast(`Rejection failed: ${err.message}`, 'error');
      this.btnApprReject.disabled = false;
      if (this.btnApprApprove) this.btnApprApprove.disabled = false;
    }
  }

  updateApprovalPill() {
    let pendingCount = 0;
    for (const task of this.tasks.values()) {
      if (this.activeWorkspaceId && task.workspaceId && task.workspaceId !== this.activeWorkspaceId) {
        continue;
      }
      if (task.state === 'APPROVAL_REQUESTED') {
        pendingCount++;
      }
    }

    if (this.pillApprovals && this.valApprovals) {
      if (pendingCount > 0) {
        this.pillApprovals.style.display = 'flex';
        this.valApprovals.textContent = `${pendingCount} PENDING`;
      } else {
        this.pillApprovals.style.display = 'none';
      }
    }
  }

  /**
   * "@Orion do X" / "@Atlas do Y" lines become one task per named terminal. Text before the
   * first mention is shared context and goes to every one of them.
   * Returns [] when the text has no line starting with a known @name.
   */
  splitByMentions(text) {
    const names = (this.agentTargets || [])
      .map(a => ({ id: a.id, name: String(a.label || a.id) }))
      .sort((a, b) => b.name.length - a.name.length);
    const matchLine = (line) => {
      const m = line.match(/^\s*@(.+)$/);
      if (!m) return null;
      const rest = m[1];
      for (const a of names) {
        for (const candidate of [a.name, a.id]) {
          if (rest.toLowerCase().startsWith(candidate.toLowerCase())) {
            const after = rest.slice(candidate.length);
            if (after === '' || /^[\s:,.-]/.test(after)) {
              return { agent: a, body: after.replace(/^[\s:,-]+/, '') };
            }
          }
        }
      }
      return null;
    };
    const segments = [];
    const preamble = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const hit = matchLine(line);
      if (hit) {
        segments.push({ agentId: hit.agent.id, name: hit.agent.name, lines: hit.body ? [hit.body] : [] });
      } else if (segments.length) {
        segments[segments.length - 1].lines.push(line);
      } else {
        preamble.push(line);
      }
    }
    const shared = preamble.join('\n').trim();
    return segments
      .map(s => ({ agentId: s.agentId, name: s.name, prompt: [shared, s.lines.join('\n').trim()].filter(Boolean).join('\n\n') }))
      .filter(s => s.prompt);
  }

  async submitTask() {
    if (this.agentSelector?.disabled || this.dispatchBtn.disabled) return;
    const rawPrompt = this.promptInput.value || '';
    const cleanPrompt = rawPrompt.trim();
    const mentionTasks = this.splitByMentions(cleanPrompt);
    if (mentionTasks.length > 0) {
      return this._submitMentionTasks(cleanPrompt, mentionTasks);
    }

    if (!cleanPrompt) {
      this._showValidation('Please enter a task prompt before dispatching.');
      this.promptInput.focus();
      return;
    }

    const targetAgent = this.agentSelector?.value;
    if (!this.agentTargets?.some(agent => agent.id === targetAgent)) {
      this._showValidation('Choose an agent terminal before dispatching.');
      this.agentSelector?.focus();
      return;
    }
    this._clearValidation();
    this.submitting = true;
    this._updateDispatchState();
    this.dispatchBtn.textContent = 'Submitting...';

    const correlationId = `CORR_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        },
        body: JSON.stringify({
          correlationId,
          targetAgent,
          prompt: cleanPrompt,
          cwd: this.projectCwd,
          requiresApproval: true
        })
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Failed to dispatch task');
      }

      this._savePromptHistory(cleanPrompt);
      this.promptInput.value = '';
      this._adjustTextareaHeight();
      this.onToast(`Task ${correlationId} created — awaiting approval!`, 'info');

      if (data.task) {
        this.upsertTask(data.task);
        this.selectTask(data.task.correlationId);
        this.openApprovalModal(data.task);
      }
    } catch (err) {
      this.onToast(`Dispatch failed: ${err.message}`, 'error');
    } finally {
      this.submitting = false;
      this._updateDispatchState();
      this.dispatchBtn.innerHTML = `<span class="btn-icon">${getIcon('send', 12)}</span> Dispatch Task`;
    }
  }

  async _submitMentionTasks(rawPrompt, items) {
    this._clearValidation();
    this.submitting = true;
    this._updateDispatchState();
    this.dispatchBtn.textContent = 'Submitting...';
    const created = [];
    try {
      for (const item of items) {
        const correlationId = `CORR_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
        const res = await fetch('/api/tasks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
          body: JSON.stringify({ correlationId, targetAgent: item.agentId, prompt: item.prompt, cwd: this.projectCwd, requiresApproval: true })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(`${item.name}: ${data.error || 'Failed to dispatch task'}`);
        if (data.task) {
          this.upsertTask(data.task);
          created.push(data.task);
        }
      }
      this._savePromptHistory(rawPrompt);
      this.promptInput.value = '';
      this._adjustTextareaHeight();
      this.onToast(`${created.length} tasks created for ${items.map(i => i.name).join(', ')} — awaiting approval`, 'info');
      if (created.length) {
        this.selectTask(created[0].correlationId);
        this.openApprovalModal(created[0]);
      }
    } catch (err) {
      this.onToast(`Dispatch failed: ${err.message}${created.length ? ` (${created.length} task(s) were created)` : ''}`, 'error');
    } finally {
      this.submitting = false;
      this._updateDispatchState();
      this.dispatchBtn.innerHTML = `<span class="btn-icon">${getIcon('send', 12)}</span> Dispatch Task`;
    }
  }

  /** Friendly label for an agent id (uses open terminal labels when known). */
  _agentLabel(agentId) {
    if (!agentId) return '';
    const known = (this.agentTargets || []).find(a => a.id === agentId);
    if (known) return known.label;
    if (agentId === 'gemini') return 'Gemini';
    if (agentId === 'claude') return 'Claude';
    if (agentId === 'user') return 'User';
    if (agentId === 'opencode' || String(agentId).startsWith('opencode-')) return 'OpenCode';
    return agentId;
  }

  _escapeHtml(str) {
    return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * Populate the Target Agent selector from open agent terminals.
   * agents: [{ id, label, status, mcpStatus }]
   */
  setAgentTargets(agents) {
    if (!Array.isArray(agents)) return;
    this.agentTargets = agents;
    if (!this.agentSelector || typeof document === 'undefined') return;

    const previous = this.agentSelector.value;
    const signature = JSON.stringify([this.activeWorkspaceId, agents.map(a => [a.id, a.label, a.integration, a.mcpStatus])]);
    if (signature === this._agentSignature) return;
    const namesChanged = this._agentSignature !== undefined;
    this._agentSignature = signature;
    // Terminal names appear on task cards and in the inspector; refresh them after a rename
    if (namesChanged && this.listContainer) {
      this.renderList();
      if (this.selectedTaskId && !this._isEditingDetail()) this.renderDetail();
    }

    this.agentSelector.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = this.activeWorkspaceId || agents.length ? 'Choose a terminal' : 'Open a workspace first';
    placeholder.disabled = true;
    this.agentSelector.appendChild(placeholder);
    for (const a of agents) {
      const opt = document.createElement('option');
      opt.value = a.id;
      const mcp = a.mcpStatus && a.mcpStatus !== 'ONLINE' ? ` — MCP ${a.mcpStatus}` : '';
      opt.textContent = `${a.label} (${a.id})${mcp}`;
      this.agentSelector.appendChild(opt);
    }
    if (this.activeWorkspaceId && this.createTerminal) {
      for (const [profile, label] of [['codex', 'Codex'], ['claude', 'Claude Code'], ['gemini', 'Gemini CLI']]) {
        if (agents.some(a => a.integration === profile)) continue;
        const opt = document.createElement('option');
        opt.value = 'add:' + profile;
        opt.textContent = 'Add ' + label + ' terminal';
        this.agentSelector.appendChild(opt);
      }
    }
    const ids = agents.map(a => a.id);
    const fallback = ids.includes('gemini') ? 'gemini' : ids[0];
    this.agentSelector.value = this.requireTarget ? '' : (ids.includes(previous) ? previous : fallback || '');
    this._updateDispatchState();
  }

  upsertTask(task) {
    const existing = this.tasks.get(task.correlationId);
    const merged = existing ? { ...existing, ...task } : task;
    this.tasks.set(task.correlationId, merged);
    this.pendingTasks?.set(task.correlationId, merged);
    this.renderList();
    this.updateApprovalPill();

    if (this.selectedTaskId === task.correlationId && !this._isEditingDetail()) {
      this.renderDetail();
    }
  }

  appendChunk(correlationId, chunk) {
    const task = this.tasks.get(correlationId);
    if (!task) return;

    if (!task.liveChunks) task.liveChunks = '';
    task.liveChunks += chunk;
    this.pendingTasks?.set(correlationId, task);

    if (this.selectedTaskId === correlationId) {
      const outputEl = document.getElementById('detail-output-stream');
      if (outputEl) {
        outputEl.textContent = task.liveChunks;
        outputEl.scrollTop = outputEl.scrollHeight;
      }
    }
  }

  selectTask(correlationId) {
    this.selectedTaskId = correlationId;
    this.renderList();
    this.renderDetail();

    // Scroll selected task into view smoothly
    requestAnimationFrame(() => {
      const card = this.listContainer.querySelector(`.task-card[data-id="${correlationId}"]`);
      if (card && typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  _matchesFilter(task, filter) {
    switch (filter) {
      case 'active':
        return ['APPROVAL_REQUESTED', 'APPROVED', 'QUEUED_FOR_CLAIM', 'CLAIMED', 'RUNNING'].includes(task.state);
      case 'approvals':
        return task.state === 'APPROVAL_REQUESTED';
      case 'completed':
        return task.state === 'COMPLETED';
      case 'failed':
        return ['FAILED', 'TIMED_OUT', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(task.state);
      case 'all':
      default:
        return true;
    }
  }

  _matchesSearch(task, query) {
    if (!query) return true;
    const q = query.toLowerCase();
    const corr = (task.correlationId || '').toLowerCase();
    const prompt = (task.prompt || task.instructions || task.plan || '').toLowerCase();
    const agent = (task.targetAgent || `${task.fromAgent || ''} ${task.toAgent || ''}`).toLowerCase();
    return corr.includes(q) || prompt.includes(q) || agent.includes(q);
  }

  _copyToClipboard(text, btnEl, originalHtml) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      // Fallback
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        this._showCopiedState(btnEl, originalHtml);
        return;
      } catch (e) {
        this.onToast('Could not copy to clipboard', 'error');
        return;
      }
    }

    navigator.clipboard.writeText(text).then(() => {
      this._showCopiedState(btnEl, originalHtml);
    }).catch(err => {
      this.onToast(`Copy failed: ${err.message}`, 'error');
    });
  }

  _showCopiedState(btnEl, originalHtml) {
    if (!btnEl) return;
    btnEl.classList.add('btn-copied');
    btnEl.innerHTML = '<span style="font-size:10px;">&#x2714;</span> Copied!';
    setTimeout(() => {
      btnEl.classList.remove('btn-copied');
      btnEl.innerHTML = originalHtml;
    }, 1500);
  }

  renderList() {
    let allTasks = Array.from(this.tasks.values()).reverse();
    if (this.activeWorkspaceId) {
      allTasks = allTasks.filter(t => !t.workspaceId || t.workspaceId === this.activeWorkspaceId);
    }

    // Calculate category counts
    let countActive = 0;
    let countApprovals = 0;
    let countCompleted = 0;
    let countFailed = 0;

    for (const t of allTasks) {
      if (this._matchesFilter(t, 'active')) countActive++;
      if (this._matchesFilter(t, 'approvals')) countApprovals++;
      if (this._matchesFilter(t, 'completed')) countCompleted++;
      if (this._matchesFilter(t, 'failed')) countFailed++;
    }

    // Update filter badge counts
    const elAll = document.getElementById('count-all');
    const elActive = document.getElementById('count-active');
    const elAppr = document.getElementById('count-approvals');
    const elDone = document.getElementById('count-completed');
    const elFail = document.getElementById('count-failed');

    if (elAll) elAll.textContent = allTasks.length;
    if (elActive) elActive.textContent = countActive;
    if (elAppr) elAppr.textContent = countApprovals;
    if (elDone) elDone.textContent = countCompleted;
    if (elFail) elFail.textContent = countFailed;

    // Filter and search
    const filteredTasks = allTasks.filter(task => {
      return this._matchesFilter(task, this.currentFilter) && this._matchesSearch(task, this.searchQuery);
    });

    if (filteredTasks.length === 0) {
      const emptyMsg = this.searchQuery
        ? `No tasks matching "${this._escape(this.searchQuery)}".`
        : (allTasks.length === 0 ? 'No delegated tasks in this workspace yet.' : 'No tasks match current filter.');
      this.listContainer.innerHTML = `<div class="empty-state">${emptyMsg}</div>`;
      return;
    }

    this.listContainer.innerHTML = filteredTasks.map(task => {
      const isSelected = task.correlationId === this.selectedTaskId ? 'selected' : '';
      const badgeClass = this._getBadgeClass(task.state);
      const elapsed = this._computeElapsed(task);
      const promptText = task.prompt || task.instructions || task.plan || 'No instructions provided';

      return `
        <div class="task-card ${isSelected}" data-id="${this._escapeHtml(task.correlationId)}" role="button" tabindex="0" aria-label="Task ${this._escapeHtml(task.correlationId)}">
          <div class="task-card-header">
            <span class="task-route">${this._routeHtml(task)}</span>
            ${this._cardBadge(task, badgeClass)}
          </div>
          <div class="task-card-prompt">${this._escape(promptText)}</div>
          <div class="task-card-footer">
            <span class="task-corr-id">${this._escape(task.correlationId)}</span>
            <span class="task-elapsed">${elapsed}</span>
          </div>
        </div>
      `;
    }).join('');

    this.listContainer.querySelectorAll('.task-card').forEach(card => {
      card.addEventListener('click', () => {
        this.selectTask(card.dataset.id);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.selectTask(card.dataset.id);
        }
      });
    });
  }

  renderDetail() {
    const task = this.tasks.get(this.selectedTaskId);
    if (!task) {
      this.detailContainer.innerHTML = '<div class="empty-state">Select a task on the left to inspect parameters, execution timeline, and output.</div>';
      return;
    }

    const badgeClass = this._getBadgeClass(task.state);
    const elapsed = this._computeElapsed(task);
    const isTerminal = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(task.state);
    const promptContent = task.prompt || task.instructions || task.plan || '-';
    const outputContent = task.result || task.liveChunks || (isTerminal ? '(No output received)' : 'Waiting for agent stream chunks...');
    const agentLabel = task.targetAgent || (task.fromAgent ? `${task.fromAgent} → ${task.toAgent}` : 'intercom');

    // Progress data check
    const hasProgress = (task.state === 'RUNNING' || task.state === 'CLAIMED') && (
      (task.progressHistory && task.progressHistory.length > 0) || task.lastProgress
    );
    const latestProgress = task.lastProgress || (task.progressHistory ? task.progressHistory[task.progressHistory.length - 1] : null);
    const hasPercent = latestProgress && typeof latestProgress.percent === 'number' && !isNaN(latestProgress.percent);

    const steeringNote = (task.state === 'RUNNING' || task.state === 'CLAIMED') && task.steeringSince && (window.workbenchApp?.settings?.pauseClockWhileSteering !== false)
      ? ' &middot; <span class="text-warning">Time limit paused while you steer</span>'
      : '';

    const stateHistoryHtml = this._renderStateHistoryTimeline(task);

    this.detailContainer.innerHTML = `
      <div class="detail-hero">
        <div class="detail-hero-top">
          <div class="detail-route">${this._routeHtml(task)}</div>
          ${this._cardBadge(task, badgeClass, false)}
        </div>
        <div class="detail-id-row">
          <span class="detail-id" title="${this._escapeHtml(task.correlationId)}">${this._escape(task.correlationId)}</span>
          <button class="btn btn-xs btn-ghost" id="btn-copy-corr-id" title="Copy correlation ID">Copy</button>
        </div>
        ${(task.state === 'APPROVAL_REQUESTED' || (!isTerminal && task.state !== 'APPROVAL_REQUESTED')) ? `
          <div class="detail-actions">
            ${task.state === 'APPROVAL_REQUESTED' ? `<button class="btn btn-sm btn-primary" id="btn-detail-approve">Review &amp; Approve</button>` : ''}
            ${task.state === 'QUEUED_FOR_CLAIM' ? `<button class="btn btn-sm btn-primary" id="btn-detail-pickup" aria-label="Hand to ${this._escape(this._agentLabel(task.toAgent))} now" title="Type this task into ${this._escape(this._agentLabel(task.toAgent))} now">Hand to ${this._escape(this._agentLabel(task.toAgent))} now</button>` : ''}
            ${!isTerminal && task.state !== 'APPROVAL_REQUESTED' ? `<button class="btn btn-sm btn-danger-soft" id="btn-cancel-task">Cancel Task</button>` : ''}
          </div>
        ` : ''}
        <dl class="kv-grid">
          <dt>Duration</dt><dd>${elapsed}${steeringNote}</dd>
          <dt>Folder</dt><dd class="mono">${this._escape(task.cwd || '-')}</dd>
          <dt>Sessions</dt><dd>${task.sessionCount !== undefined ? task.sessionCount : (['RUNNING', 'CLAIMED', 'COMPLETED', 'FAILED', 'TIMED_OUT'].includes(task.state) ? 1 : 0)} &middot; Handoffs: ${task.handoffCount || 0}${task.handoffCount > 0 ? ` <button class="btn btn-xs btn-ghost btn-view-handoffs" data-task-id="${this._escape(task.correlationId)}" title="View handoffs">View</button>` : ''}</dd>
          <dt>Storage</dt><dd>Durable (work queue database)</dd>
        </dl>
      </div>

      ${this._renderAdviceSection(task)}

      ${this._renderDeliveryNote(task)}

      ${hasProgress ? `
        <div class="task-progress-box" id="task-progress-box">
          <div class="progress-bar-label">
            <span class="progress-stage">${latestProgress.step ? this._escape(latestProgress.step) : 'Progress'}${latestProgress.message ? ` &mdash; ${this._escape(latestProgress.message)}` : ''}</span>
            <span>${hasPercent ? `${latestProgress.percent}%` : 'Working'}</span>
          </div>
          <div class="progress-bar-wrap">
            <div class="progress-bar-fill ${hasPercent ? '' : 'indeterminate'}" style="${hasPercent ? `width: ${latestProgress.percent}%;` : ''}"></div>
          </div>
        </div>
      ` : ''}

      ${task.state === 'QUEUED_FOR_CLAIM' ? `
        <div class="callout callout-info">
          <span class="impact-icon">${getIcon('hourglass', 15)}</span>
          <span>${this._queuedHint(task)}</span>
        </div>
      ` : ''}

      ${task.state === 'RUNNING' || task.state === 'CLAIMED' ? `
        <div class="callout callout-accent">
          <span class="impact-icon">${getIcon('terminal', 15)}</span>
          <span><strong>${this._escapeHtml(this._agentLabel(task.toAgent) || 'The worker agent')}</strong> is working on this in its visible terminal. Native file permission prompts stay active.</span>
        </div>
      ` : ''}

      ${task.lateCompletion ? `
        <div class="late-completion-banner" id="task-late-completion-box">
          <div class="late-completion-title">Late completion recorded</div>
          <div class="late-completion-meta">
            Finished at ${new Date(task.lateCompletion.completedAt).toLocaleTimeString()} after the task expired or was cancelled (${formatDuration(task.lateCompletion.executionDurationMs || 0)}).
          </div>
          <div class="late-completion-output">${this._escape(task.lateCompletion.result || '(No output)')}</div>
        </div>
      ` : ''}

      ${task.plan ? `
        <div class="detail-section">
          <div class="detail-title">Plan</div>
          <div class="code-block is-compact">${this._escape(task.plan)}</div>
        </div>
      ` : ''}

      <div class="detail-section">
        <div class="section-head">
          <div class="detail-title">Instructions</div>
          <button class="btn btn-xs btn-ghost" id="btn-copy-instructions" title="Copy instructions">Copy</button>
        </div>
        <div class="code-block is-compact">${this._escape(promptContent)}</div>
      </div>

      ${task.modifiedFiles && task.modifiedFiles.length > 0 ? `
        <div class="detail-section">
          <div class="detail-title">Modified Files</div>
          <div class="code-block tone-success">${this._escape(task.modifiedFiles.join('\n'))}</div>
        </div>
      ` : ''}

      ${task.testResults ? `
        <div class="detail-section">
          <div class="detail-title">Verification &amp; Tests</div>
          <div class="code-block">${this._escape(typeof task.testResults === 'object' ? JSON.stringify(task.testResults, null, 2) : String(task.testResults))}</div>
        </div>
      ` : ''}

      <div class="detail-section">
        <div class="section-head">
          <div class="detail-title">Agent Output</div>
          <button class="btn btn-xs btn-ghost" id="btn-copy-output" title="Copy output">Copy</button>
        </div>
        <div class="code-block" id="detail-output-stream">${this._escape(outputContent)}</div>
      </div>

      ${task.error ? `
        <div class="detail-section">
          <div class="detail-title">Error</div>
          <div class="code-block tone-danger">${this._escape(task.error)}</div>
        </div>
      ` : ''}

      <div class="detail-section">
        <div class="detail-title">Timeline</div>
        ${stateHistoryHtml}
      </div>

      ${task.progressHistory && task.progressHistory.length > 0 ? `
        <div class="detail-section">
          <div class="detail-title">Progress Log</div>
          <ul class="progress-log">
            ${task.progressHistory.map(p => `<li><time>${new Date(p.timestamp).toLocaleTimeString()}</time><strong>${this._escape(p.step || 'Progress')}</strong>${p.percent !== undefined ? ` (${p.percent}%)` : ''}${p.message ? ` &mdash; ${this._escape(p.message)}` : ''}</li>`).join('')}
          </ul>
        </div>
      ` : ''}
    `;

    // Bind Copy Buttons
    const btnCopyCorr = document.getElementById('btn-copy-corr-id');
    if (btnCopyCorr) {
      btnCopyCorr.addEventListener('click', () => {
        this._copyToClipboard(task.correlationId, btnCopyCorr, 'Copy');
      });
    }

    const btnCopyInst = document.getElementById('btn-copy-instructions');
    if (btnCopyInst) {
      btnCopyInst.addEventListener('click', () => {
        this._copyToClipboard(promptContent, btnCopyInst, 'Copy');
      });
    }

    const btnCopyOut = document.getElementById('btn-copy-output');
    if (btnCopyOut) {
      btnCopyOut.addEventListener('click', () => {
        this._copyToClipboard(outputContent, btnCopyOut, 'Copy');
      });
    }

    const detailApproveBtn = document.getElementById('btn-detail-approve');
    if (detailApproveBtn) {
      detailApproveBtn.addEventListener('click', () => {
        this.openApprovalModal(task);
      });
    }

    const detailPickupBtn = document.getElementById('btn-detail-pickup');
    if (detailPickupBtn) {
      detailPickupBtn.addEventListener('click', async () => {
        detailPickupBtn.disabled = true;
        try {
          const res = await fetch(`/api/terminals/${encodeURIComponent(task.toAgent)}/pickup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.sessionToken },
            body: JSON.stringify({ correlationId: task.correlationId })
          });
          const data = await res.json();
          if (!res.ok) {
            this._toast(data.reason || data.error || `Could not hand task to agent (HTTP ${res.status})`, 'warning');
          } else {
            this._toast(`Task ${data.correlationId} handed to ${this._agentLabel(task.toAgent)}`, 'success');
          }
        } catch (err) {
          this._toast(`Could not hand task: ${err.message}`, 'error');
        } finally {
          detailPickupBtn.disabled = false;
        }
      });
    }

    const adviceInput = document.getElementById('advice-answer-input');
    if (adviceInput) {
      this.adviceDrafts = this.adviceDrafts || {};
      adviceInput.value = this.adviceDrafts[task.correlationId] || '';
      adviceInput.addEventListener('input', () => {
        this.adviceDrafts[task.correlationId] = adviceInput.value;
      });
      adviceInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          document.getElementById('btn-advice-answer')?.click();
        }
      });
    }
    const adviceBtn = document.getElementById('btn-advice-answer');
    if (adviceBtn) {
      adviceBtn.addEventListener('click', () => this.answerAdvice(task.correlationId));
    }

    const cancelBtn = document.getElementById('btn-cancel-task');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', async () => {
        const confirmed = await dialogService.confirm({
          title: 'Cancel Active Task',
          message: `Are you sure you want to cancel delegation task ${task.correlationId}? In-flight execution will be notified to abort cleanly.`,
          confirmText: 'Cancel Task',
          destructive: true,
          icon: 'alert-triangle'
        });
        if (confirmed) {
          await this.cancelTask(task.correlationId);
        }
      });
    }

    // BUG-044: "Show all" on a long direct prompt in the timeline
    this.detailContainer.querySelectorAll('.btn-timeline-show-all').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const p = btn.previousElementSibling;
        const exp = btn.dataset.exp === '1';
        if (p) p.textContent = exp ? btn.dataset.full.slice(0, 200) : btn.dataset.full;
        btn.textContent = exp ? 'Show all' : 'Show less';
        btn.dataset.exp = exp ? '0' : '1';
      });
    });

    const btnViewHandoffs = this.detailContainer.querySelector('.btn-view-handoffs');
    if (btnViewHandoffs) {
      btnViewHandoffs.addEventListener('click', (e) => {
        e.preventDefault();
        this.viewHandoffs(btnViewHandoffs.dataset.taskId);
      });
    }
  }

  async viewHandoffs(taskId) {
    if (!taskId) return;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/handoffs`, {
        headers: this.token ? { 'X-Session-Token': this.token } : {}
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const handoffs = await res.json();
      if (!Array.isArray(handoffs) || handoffs.length === 0) {
        await dialogService.alert({
          title: 'Task Handoffs',
          message: 'No handoffs recorded for this task.'
        });
        return;
      }
      const text = handoffs.map((h, i) => {
        const time = new Date(h.createdAt).toLocaleTimeString();
        const src = h.source === 'auto_generated' ? 'Auto-generated' : 'Agent';
        const hdr = `--- Handoff #${i + 1} (${src}, ${time}) ---`;
        return `${hdr}\n${h.content}`;
      }).join('\n\n');

      await dialogService.alert({
        title: `Handoffs for Task ${taskId}`,
        message: text
      });
    } catch (err) {
      if (typeof this.onToast === 'function') {
        this.onToast(`Could not load handoffs: ${err.message}`, 'error');
      }
    }
  }

  async answerAdvice(correlationId) {
    const input = document.getElementById('advice-answer-input');
    const answer = input ? input.value.trim() : '';
    if (!answer) {
      if (input) {
        input.classList.add('validation-error');
        setTimeout(() => input.classList.remove('validation-error'), 600);
        input.focus();
      }
      return;
    }
    try {
      const res = await fetch('/api/intercom/advice/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': this.token },
        body: JSON.stringify({ correlationId, answer })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to send answer');
      if (this.adviceDrafts) delete this.adviceDrafts[correlationId];
      if (data.task) this.upsertTask(data.task);
      this.onToast(`Answer sent to ${this._agentLabel(data.task?.toAgent)}`, 'success');
    } catch (err) {
      this.onToast(`Could not send answer: ${err.message}`, 'error');
    }
  }

  _cardBadge(task, badgeClass, compact = true) {
    const size = compact ? 'badge-xs' : '';
    if ((task.state === 'RUNNING' || task.state === 'CLAIMED') && task.adviceStatus === 'PENDING') {
      return `<span class="badge ${size} badge-warning" title="The worker is waiting for an answer">Needs advice</span>`;
    }
    if ((task.state === 'RUNNING' || task.state === 'CLAIMED') && task.steeringSince) {
      const pauseOn = window.workbenchApp?.settings?.pauseClockWhileSteering !== false;
      const title = pauseOn ? 'Time limit paused while you steer' : "You're steering";
      return `<span class="badge ${size} badge-warning" title="${title}">You're steering</span>`;
    }
    if (task.state === 'QUEUED_FOR_CLAIM') {
      const pos = this.queuePositions ? this.queuePositions[task.correlationId] : null;
      return `<span class="badge ${size} ${badgeClass}">${pos ? `Queued #${pos}` : 'Queued'}</span>`;
    }
    return `<span class="badge ${size} ${badgeClass}">${this._stateLabel(task.state)}</span>`;
  }

  /** Queue snapshot from /api/queue or dispatch_status events. */
  setQueueStatus(status) {
    const positions = {};
    for (const w of Object.values((status && status.workers) || {})) {
      (w.waiting || []).forEach((id, idx) => { positions[id] = idx + 1; });
    }
    const workers = (status && status.workers) || {};
    const changed = JSON.stringify(positions) !== JSON.stringify(this.queuePositions || {})
      || JSON.stringify(workers) !== JSON.stringify(this.queueWorkers || {});
    this.queuePositions = positions;
    this.queueWorkers = workers;
    if (changed && typeof document !== 'undefined' && this.listContainer) {
      this.renderList();
      if (this.selectedTaskId && !this._isEditingDetail()) this.renderDetail();
    }
  }

  /** Explains why a queued task has not been handed to its worker yet. */
  _queuedHint(task) {
    const who = `<strong>${this._escapeHtml(this._agentLabel(task.toAgent) || 'the worker')}</strong>`;
    const w = (this.queueWorkers || {})[task.toAgent];
    const pos = (this.queuePositions || {})[task.correlationId];
    if (task.lastWakeAt) {
      return `Handed to ${who} at ${new Date(task.lastWakeAt).toLocaleTimeString()}. Waiting for it to claim the task.`;
    }
    if (!w) {
      return `Queued for ${who}. Open its terminal; OrcheDev hands the task over when it is running and idle.`;
    }
    if (pos && pos > 1) {
      return `Queued #${pos} for ${who}. It gets this task after the ${pos - 1} ahead of it.`;
    }
    if (w.active) {
      return `Queued for ${who}, which is busy with ${this._escapeHtml(w.active)}. It is next.`;
    }
    if (w.blocker) {
      return `Queued for ${who}. Not handed over yet: ${this._escapeHtml(w.blocker)}. OrcheDev retries automatically.`;
    }
    return `Queued for ${who}. Handing it over now…`;
  }

  _isEditingDetail() {
    if (typeof document === 'undefined' || !this.detailContainer) return false;
    const el = document.activeElement;
    return !!(el && this.detailContainer.contains(el) && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'));
  }

  _renderAdviceSection(task) {
    const requests = task.adviceRequests || [];
    if (requests.length === 0) return '';
    const items = requests.map((r) => {
      const pending = !r.answeredAt;
      return `
        <div class="advice-item ${pending ? 'is-pending' : ''}">
          <div class="advice-meta">${this._escapeHtml(this._agentLabel(r.askedBy))} asked at ${new Date(r.askedAt).toLocaleTimeString()}</div>
          <div class="advice-q">${this._escape(r.question)}</div>
          ${pending ? '' : `<div class="advice-a">${this._escape(r.answer)}</div><div class="advice-meta">Answered by ${this._escapeHtml(this._agentLabel(r.answeredBy === 'human-ui' ? 'user' : r.answeredBy))} at ${new Date(r.answeredAt).toLocaleTimeString()}</div>`}
        </div>`;
    }).join('');
    const open = requests.some(r => !r.answeredAt) && (task.state === 'RUNNING' || task.state === 'CLAIMED');
    const parentIsAgent = task.fromAgent && task.fromAgent !== 'user';
    return `
      <div class="detail-section">
        <div class="detail-title">Questions from the worker</div>
        <div class="advice-list">${items}</div>
        ${open ? `
          <div class="advice-form">
            <div class="help-text">${parentIsAgent ? `${this._escapeHtml(this._agentLabel(task.fromAgent))} has been asked in its terminal. You can also answer here.` : 'Answer here to unblock the worker.'}</div>
            <textarea id="advice-answer-input" class="textarea-input" placeholder="Type your answer for ${this._escapeHtml(this._agentLabel(task.toAgent))}"></textarea>
            <button class="btn btn-sm btn-primary" id="btn-advice-answer">Send Answer</button>
          </div>
        ` : ''}
      </div>`;
  }

  _renderDeliveryNote(task) {
    const notes = [];
    if (task.state === 'QUEUED_FOR_CLAIM' && task.lastWakeAt) {
      notes.push(`${this._escapeHtml(this._agentLabel(task.toAgent))} was asked to pick this up at ${new Date(task.lastWakeAt).toLocaleTimeString()}${task.wakeCount > 1 ? ` (attempt ${task.wakeCount})` : ''}.`);
    }
    if (task.resumeCount) {
      notes.push(`Resumed after ${task.resumeCount} restart${task.resumeCount > 1 ? 's' : ''}.`);
    }
    if (task.parentNotifiedAt) {
      notes.push(`Report typed into ${this._escapeHtml(this._agentLabel(task.fromAgent))} at ${new Date(task.parentNotifiedAt).toLocaleTimeString()}.`);
    }
    if (notes.length === 0) return '';
    return `<div class="delivery-note">${notes.join(' ')}</div>`;
  }

  async cancelTask(correlationId) {
    try {
      const res = await fetch(`/api/intercom/tasks/${correlationId}/cancel`, {
        method: 'POST',
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json();
      if (data.status === 'cancelled' || data.cancelled) {
        this.onToast(`Task ${correlationId} cancelled`, 'info');
        if (data.task) this.upsertTask(data.task);
      }
    } catch (e) {
      try {
        const res2 = await fetch(`/api/tasks/${correlationId}/cancel`, {
          method: 'POST',
          headers: { 'X-Session-Token': this.token }
        });
        const d2 = await res2.json();
        if (d2.cancelled) this.onToast(`Task ${correlationId} cancelled`, 'info');
      } catch (err) {
        console.error('Cancel failed:', err);
      }
    }
  }

  _renderStateHistoryTimeline(task) {
    const toneFor = (state) => {
      if (state === 'COMPLETED') return 'is-success';
      if (['FAILED', 'TIMED_OUT', 'REJECTED', 'EXPIRED'].includes(state)) return 'is-danger';
      if (state === 'USER_DIRECT_PROMPT' || state === 'TASK_CLOCK_PAUSED') return 'is-warning';
      if (state === 'TASK_CLOCK_RESUMED') return 'is-info';
      return '';
    };

    if (!task.stateHistory || task.stateHistory.length === 0) {
      const t = new Date(task.createdAt || Date.now()).toLocaleTimeString();
      return `<ol class="timeline"><li class="timeline-item ${toneFor(task.state)}"><span class="timeline-dot"></span><div class="timeline-body"><span class="timeline-state">${this._escape(task.state)}</span><span class="timeline-meta">${t}</span></div></li></ol>`;
    }

    const now = Date.now();
    const stepDurations = getTaskTimelineDurations(task, now);

    const items = task.stateHistory.map((h, idx) => {
      const step = stepDurations[idx] || {};
      const entryTime = step.entryTime || (typeof h.timestamp === 'number' && !isNaN(h.timestamp) ? h.timestamp : task.createdAt || now);
      const isLive = step.isLive || false;
      const durStr = step.durStr || '0ms';

      const timeStr = new Date(entryTime).toLocaleTimeString();
      const rawState = h.to || h.state || 'UNKNOWN';
      let stateName = this._escape(rawState);
      let reasonStr = h.reason ? ` &middot; ${this._escape(h.reason)}` : '';

      if (rawState === 'USER_DIRECT_PROMPT') {
        stateName = "You stepped in";
        const full = String(h.reason || '(text not kept)');
        if (full.length > 200) {
          reasonStr = ` &middot; <span class="timeline-prompt-snippet">${this._escape(full.slice(0, 200))}</span><button class="btn btn-xs btn-ghost btn-timeline-show-all" data-full="${this._escapeHtml(full)}" data-exp="0">Show all</button>`;
        } else {
          reasonStr = ` &middot; <span>${this._escape(full)}</span>`;
        }
      } else if (rawState === 'TASK_CLOCK_PAUSED') {
        stateName = "Clock paused";
      } else if (rawState === 'TASK_CLOCK_RESUMED') {
        stateName = "Clock resumed";
      } else if (rawState === 'TASK_TRACKED_FROM_DIRECT') {
        stateName = "Tracked from direct prompt";
      }

      const actorStr = this._escape(h.actor || 'system');
      const cls = isLive ? 'is-live' : toneFor(rawState);

      return `<li class="timeline-item ${cls}"><span class="timeline-dot"></span><div class="timeline-body"><div class="timeline-row"><span class="timeline-state">${stateName}</span><span class="badge badge-xs ${isLive ? 'badge-primary' : 'badge-outline'}">${durStr}</span></div><span class="timeline-meta">${timeStr} &middot; ${actorStr}${reasonStr}</span></div></li>`;
    });
    return `<ol class="timeline">${items.join('')}</ol>`;
  }

  /** Human readable state label (keeps the canonical state for screen readers via title). */
  _stateLabel(state) {
    const map = {
      APPROVAL_REQUESTED: 'Needs approval',
      QUEUED_FOR_CLAIM: 'Queued',
      CLAIMED: 'Claimed',
      RUNNING: 'Running',
      COMPLETED: 'Completed',
      FAILED: 'Failed',
      TIMED_OUT: 'Timed out',
      CANCELLED: 'Cancelled',
      REJECTED: 'Rejected',
      EXPIRED: 'Expired',
      APPROVED: 'Approved',
      SENT: 'Sent'
    };
    return map[state] || this._escape(String(state || 'Unknown'));
  }

  _routeHtml(task) {
    if (task.targetAgent && !task.fromAgent) {
      return `<span>${this._escapeHtml(this._agentLabel(task.targetAgent))}</span>`;
    }
    if (task.fromAgent) {
      return `<span>${this._escapeHtml(this._agentLabel(task.fromAgent))}</span><span class="route-sep">&rarr;</span><span>${this._escapeHtml(this._agentLabel(task.toAgent))}</span>`;
    }
    return '<span>Intercom</span>';
  }

  _computeElapsed(task) {
    return computeElapsed(task);
  }

  _startElapsedTimer() {
    this.timerInterval = setInterval(() => {
      let hasRunning = false;
      for (const task of this.tasks.values()) {
        if (['RUNNING', 'CLAIMED', 'SENT'].includes(task.state)) {
          hasRunning = true;
          break;
        }
      }
      if (hasRunning) {
        this.renderList();
        if (this.selectedTaskId) {
          const selected = this.tasks.get(this.selectedTaskId);
          if (selected && ['RUNNING', 'CLAIMED', 'SENT'].includes(selected.state) && !this._isEditingDetail()) {
            this.renderDetail();
          }
        }
      }
    }, 500);
  }

  _getBadgeClass(state) {
    switch (state) {
      case 'COMPLETED': return 'badge-success';
      case 'RUNNING': return 'badge-warning';
      case 'CLAIMED': return 'badge-warning';
      case 'APPROVED': return 'badge-primary';
      case 'QUEUED_FOR_CLAIM': return 'badge-primary';
      case 'APPROVAL_REQUESTED': return 'badge-warning';
      case 'REJECTED': return 'badge-danger';
      case 'FAILED': return 'badge-danger';
      case 'TIMED_OUT': return 'badge-danger';
      case 'EXPIRED': return 'badge-danger';
      case 'CANCELLED': return 'badge-outline';
      default: return 'badge-outline';
    }
  }

  _escape(str) {
    if (typeof str !== 'string') return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}
