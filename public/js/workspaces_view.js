// public/js/workspaces_view.js
// Saved Workspaces Manager: blank-state welcome panel, workspace switcher, CRUD, and state synchronization.

import { dialogService } from './dialog_service.js';
import { getIcon } from './icons.js';
import { openLayer, closeLayer, isLayerOpen } from './ui_motion.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function timeAgo(ts) {
  if (!ts) return 'Never';
  const diffMs = Date.now() - Number(ts);
  if (diffMs < 0) return 'just now';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

export function confirmWorkspaceSwitch(target) {
  return dialogService.confirm({
    title: 'Switch Workspace',
    message: 'Switch to "' + target + '" and restart all terminals? Running tasks may be interrupted.',
    confirmText: 'Yes',
    cancelText: 'No',
    destructive: true
  });
}

export class WorkspacesViewController {
  constructor({ token, onToast = () => {}, onWorkspaceOpened = () => {}, onWorkspaceClosed = () => {}, onActiveRootChanged = () => {} } = {}) {
    this.token = token;
    this.onActiveRootChanged = onActiveRootChanged;
    this.onToast = onToast;
    this.onWorkspaceOpened = onWorkspaceOpened;
    this.onWorkspaceClosed = onWorkspaceClosed;

    this.workspaces = [];
    this.activeWorkspaceId = null;
    this.activeWorkspace = null;
    this.lastOpenedId = null;

    // Elements: Header Switcher
    this.homeButton = document.getElementById('btn-ws-home');
    this.quickSwitch = document.getElementById('ws-quick-switch');
    this.showHome = false;
    this.activeNameEl = document.getElementById('ws-active-name-display');
    this.btnSave = document.getElementById('btn-ws-save');
    this.btnSaveAs = document.getElementById('btn-ws-save-as');
    this.btnSwitch = document.getElementById('btn-ws-switch');
    this.btnClose = document.getElementById('btn-ws-close');

    // Elements: Welcome Panel
    this.welcomePanel = document.getElementById('workspace-welcome-panel');
    this.workspacesListContainer = document.getElementById('workspaces-list-container');
    this.btnNewWorkspace = document.getElementById('btn-welcome-new-workspace');

    // Elements: Terminal Pane Elements (hidden when blank state)
    this.terminalHeader = document.querySelector('.terminal-header');
    this.terminalMetaBar = document.querySelector('.terminal-meta-bar');
    this.terminalWrapper = document.getElementById('terminal-wrapper');

    // Modal: Workspace Editor
    this.modalEl = document.getElementById('modal-workspace-editor');
    this.modalTitleEl = document.getElementById('modal-workspace-editor-title');
    this.inputName = document.getElementById('ws-input-name');
    this.inputRootDir = document.getElementById('ws-input-root');
    this.btnBrowse = document.getElementById('btn-ws-input-browse');
    this.btnModalSave = document.getElementById('btn-modal-ws-save');
    this.btnModalCancel = document.getElementById('btn-modal-ws-cancel');
    this.modalCloseBtn = document.getElementById('btn-close-modal-ws');

    this._pendingSaveAs = false;
  }

  init() {
    this._bindEvents();
  }

  _bindEvents() {
    this.homeButton?.addEventListener('click', () => {
      this.showHome = !!this.activeWorkspace && !this.showHome;
      this._updateViewMode();
    });
    this.quickSwitch?.addEventListener('change', () => {
      const id = this.quickSwitch.value;
      this.quickSwitch.value = this.activeWorkspaceId || '';
      document.getElementById('workspace-menu')?.hidePopover?.();
      this.openWorkspace(id);
    });
    this.btnSave?.addEventListener('click', () => this.saveCurrentWorkspace());
    this.btnSaveAs?.addEventListener('click', () => this.openEditorModal({ isSaveAs: true }));
    this.btnSwitch?.addEventListener('click', () => this.openSwitchDialog());
    this.btnClose?.addEventListener('click', () => this.closeWorkspace());
    this.btnNewWorkspace?.addEventListener('click', () => this.openEditorModal({ isSaveAs: false }));

    // Modal events
    this.btnBrowse?.addEventListener('click', () => this._browseRootDir());
    this.btnModalSave?.addEventListener('click', () => this._submitEditorModal());
    this.btnModalCancel?.addEventListener('click', () => this.closeEditorModal());
    this.modalCloseBtn?.addEventListener('click', () => this.closeEditorModal());

    this.inputName?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._submitEditorModal();
      }
    });

    this.inputRootDir?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._submitEditorModal();
      }
    });

    if (this.modalEl) {
      this.modalEl.addEventListener('click', (e) => {
        if (e.target === this.modalEl) this.closeEditorModal();
      });
    }

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isLayerOpen(this.modalEl)) {
        this.closeEditorModal();
      }
    });
  }

  async refresh() {
    try {
      const res = await fetch('/api/workspaces', {
        headers: { 'X-Session-Token': this.token }
      });
      if (!res.ok) return;
      const data = await res.json();
      this.workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
      if (this.activeWorkspaceId !== data.activeId) this.showHome = false;
      this.activeWorkspaceId = data.activeId || null;
      this.lastOpenedId = data.lastOpenedId || null;
      this.activeWorkspace = this.workspaces.find(w => w.id === this.activeWorkspaceId) || null;

      this._updateHeader();
      this._updateViewMode();
      this.renderWorkspacesList();
    } catch (err) {
      console.error('Failed to refresh workspaces:', err);
    }
  }

  _updateHeader() {
    if (this.quickSwitch) {
      const options = this.workspaces.map(w => new Option(w.name, w.id));
      if (!this.activeWorkspace) {
        const placeholder = new Option('Select workspace', '');
        placeholder.disabled = true;
        options.unshift(placeholder);
      }
      this.quickSwitch.replaceChildren(...options);
      this.quickSwitch.value = this.activeWorkspaceId || '';
      this.quickSwitch.style.display = this.workspaces.length ? 'block' : 'none';
    }
    if (this.activeNameEl) {
      this.activeNameEl.textContent = this.activeWorkspace ? this.activeWorkspace.name : 'None';
      this.activeNameEl.title = this.activeWorkspace
        ? `${this.activeWorkspace.name} (${this.activeWorkspace.rootDir})`
        : 'No workspace active';
    }

    const hasActive = !!this.activeWorkspace;
    if (this.btnSave) {
      this.btnSave.disabled = !hasActive;
      this.btnSave.style.opacity = hasActive ? '1' : '0.5';
    }
    if (this.btnClose) {
      this.btnClose.disabled = !hasActive;
      this.btnClose.style.opacity = hasActive ? '1' : '0.5';
    }
  }

  _updateViewMode() {
    const hasActive = !!this.activeWorkspace && !this.showHome;
    if (this.homeButton) {
      this.homeButton.hidden = !this.activeWorkspace;
      this.homeButton.textContent = this.showHome ? 'Back to workspace' : 'Home';
      this.homeButton.title = this.showHome ? 'Resume the active view' : 'Create or open a workspace';
    }

    if (this.welcomePanel) {
      this.welcomePanel.style.display = hasActive ? 'none' : 'flex';
    }

    if (this.terminalHeader) {
      this.terminalHeader.style.display = hasActive ? 'flex' : 'none';
    }
    if (this.terminalMetaBar) {
      this.terminalMetaBar.style.display = hasActive ? 'flex' : 'none';
    }
    if (this.terminalWrapper) {
      this.terminalWrapper.style.display = hasActive ? 'block' : 'none';
    }
  }

  renderWorkspacesList() {
    if (!this.workspacesListContainer) return;

    if (this.workspaces.length === 0) {
      this.workspacesListContainer.innerHTML = `
        <div class="ws-empty-state">
          <div class="ws-empty-icon">${getIcon('folder-plus', 36, 'ws-icon-dim')}</div>
          <h3>No saved workspaces yet</h3>
          <p>Create your first workspace to get started.</p>
        </div>
      `;
      return;
    }

    const html = this.workspaces.map(w => {
      const isLast = w.id === this.lastOpenedId;
      const isActive = w.id === this.activeWorkspaceId;
      const badgeHtml = isActive
        ? `<span class="badge badge-xs badge-success">Active</span>`
        : isLast
          ? `<span class="badge badge-xs badge-info">Last Opened</span>`
          : '';

      const termCount = Number(w.terminalCount ?? (Array.isArray(w.terminals) ? w.terminals.length : 0));
      const taskCount = Number(w.taskCount ?? 0);
      const openedAgo = timeAgo(w.lastOpenedAt);

      return `
        <div class="ws-card ${isActive ? 'ws-card-active' : ''} ${isLast ? 'ws-card-last-opened' : ''}" data-id="${escapeHtml(w.id)}">
          <div class="ws-card-main">
            <div class="ws-card-header">
              <span class="ws-card-name">${escapeHtml(w.name)}</span>
              ${badgeHtml}
            </div>
            <div class="ws-card-path" title="${escapeHtml(w.rootDir)}">${escapeHtml(w.rootDir)}</div>
            <div class="ws-card-meta">
              <span class="ws-meta-tag">${termCount} terminal${termCount === 1 ? '' : 's'}</span>
              <span class="ws-meta-sep">&middot;</span>
              <span class="ws-meta-tag">${taskCount} task${taskCount === 1 ? '' : 's'}</span>
              <span class="ws-meta-sep">&middot;</span>
              <span class="ws-meta-tag">Opened ${openedAgo}</span>
            </div>
          </div>
          <div class="ws-card-actions">
            <button class="btn btn-sm ${isActive ? 'btn-secondary' : 'btn-primary'} btn-open-ws" data-id="${escapeHtml(w.id)}" title="Open workspace">
              ${isActive ? 'Return' : 'Open'}
            </button>
            <button class="btn btn-sm btn-ghost btn-delete-ws" data-id="${escapeHtml(w.id)}" data-name="${escapeHtml(w.name)}" title="Delete workspace">
              Delete
            </button>
          </div>
        </div>
      `;
    }).join('');

    this.workspacesListContainer.innerHTML = html;

    this.workspacesListContainer.querySelectorAll('.btn-open-ws').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.dataset.id;
        if (id) this.openWorkspace(id);
      });
    });

    this.workspacesListContainer.querySelectorAll('.btn-delete-ws').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.dataset.id;
        const name = e.currentTarget.dataset.name;
        if (id) this.deleteWorkspace(id, name);
      });
    });
  }

  async openWorkspace(id, { created = false, confirmed = false } = {}) {
    if (!id || this._openingWorkspace) return;
    if (id === this.activeWorkspaceId) {
      if (this.showHome) {
        this.showHome = false;
        this._updateViewMode();
      }
      return;
    }
    this._openingWorkspace = true;
    try {
      if (this.activeWorkspaceId && !confirmed) {
        const target = this.workspaces.find(w => w.id === id);
        if (!await confirmWorkspaceSwitch(target?.name || id)) return;
      }
      const res = await fetch(`/api/workspaces/${encodeURIComponent(id)}/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        }
      });
      const data = await res.json();
      if (!res.ok) {
        await dialogService.alert({
          title: 'Cannot Open Workspace',
          message: data.error || 'Failed to open workspace directory.',
          icon: 'alert-triangle'
        });
        return;
      }

      if (Array.isArray(data.warnings) && data.warnings.length > 0) {
        this.onToast(data.warnings.join(' | '), 'warning');
      } else {
        this.onToast(`Workspace "${data.workspace?.name || id}" opened`, 'success');
      }

      await this.refresh();
      this.onWorkspaceOpened(data.workspace, data.warnings, { created });
    } catch (err) {
      await dialogService.alert({
        title: 'Workspace Error',
        message: err.message,
        icon: 'alert-triangle'
      });
    } finally {
      this._openingWorkspace = false;
    }
  }

  async closeWorkspace() {
    if (!this.activeWorkspaceId) return;

    const confirmed = await dialogService.confirm({
      title: 'Close Workspace',
      message: `Close workspace "${this.activeWorkspace?.name || 'current'}" and return to the blank welcome state? Active terminal sessions will be terminated.`,
      confirmText: 'Close Workspace',
      destructive: true,
      icon: 'power'
    });

    if (!confirmed) return;

    try {
      const res = await fetch('/api/workspaces/close', {
        method: 'POST',
        headers: { 'X-Session-Token': this.token }
      });
      if (res.ok) {
        this.onToast('Workspace closed', 'info');
        await this.refresh();
        this.onWorkspaceClosed();
      }
    } catch (err) {
      console.error('Failed to close workspace:', err);
    }
  }

  async saveCurrentWorkspace() {
    if (!this.activeWorkspaceId) {
      this.openEditorModal({ isSaveAs: true });
      return;
    }

    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(this.activeWorkspaceId)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        },
        body: JSON.stringify({ snapshot: true })
      });
      const data = await res.json();
      if (res.ok) {
        this.onToast(`Workspace "${data.workspace?.name || ''}" saved`, 'success');
        await this.refresh();
      } else {
        dialogService.alert({
          title: 'Save Failed',
          message: data.error || 'Could not save workspace snapshot',
          icon: 'alert-triangle'
        });
      }
    } catch (err) {
      console.error('Failed to save workspace:', err);
    }
  }

  async deleteWorkspace(id, name) {
    const confirmed = await dialogService.confirm({
      title: 'Delete Workspace',
      message: `Are you sure you want to delete "${name}"? The workspace record will be removed. All completed and past tasks are preserved in history.`,
      confirmText: 'Delete',
      destructive: true,
      icon: 'alert-triangle'
    });

    if (!confirmed) return;

    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': this.token }
      });
      if (res.ok) {
        this.onToast(`Workspace "${name}" deleted`, 'info');
        await this.refresh();
        if (this.activeWorkspaceId === id) {
          this.onWorkspaceClosed();
        }
      }
    } catch (err) {
      console.error('Failed to delete workspace:', err);
    }
  }

  openSwitchDialog() {
    if (this.workspaces.length === 0) {
      this.openEditorModal({ isSaveAs: false });
      return;
    }

    // If only one workspace and it is active, offer new workspace
    const others = this.workspaces.filter(w => w.id !== this.activeWorkspaceId);
    if (others.length === 0) {
      this.openEditorModal({ isSaveAs: false });
      return;
    }

    // Show a modal list to pick a workspace to switch to
    let optionsHtml = others.map(w => `
      <div class="ws-switch-option" data-id="${escapeHtml(w.id)}" style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; margin-bottom:8px; border-radius:8px; background:var(--bg-sunken); cursor:pointer;">
        <div>
          <div style="font-weight:600; font-size:13px; color:var(--text-main);">${escapeHtml(w.name)}</div>
          <div style="font-family:var(--font-mono); font-size:11px; color:var(--text-muted);">${escapeHtml(w.rootDir)}</div>
        </div>
        <button class="btn btn-xs btn-primary">Switch</button>
      </div>
    `).join('');

    const container = document.createElement('div');
    container.innerHTML = `
      <div class="modal-dialog modal-dialog-sm" role="document">
        <div class="modal-header">
          <div class="modal-title"><span>Switch Workspace</span></div>
          <button class="btn-close" id="btn-close-switch-dialog">&times;</button>
        </div>
        <div class="modal-body" style="max-height:360px; overflow-y:auto;">
          ${optionsHtml}
        </div>
        <div class="modal-footer">
          <button class="btn btn-sm btn-secondary" id="btn-cancel-switch-dialog">Cancel</button>
          <button class="btn btn-sm btn-primary" id="btn-new-from-switch">+ New Workspace</button>
        </div>
      </div>
    `;

    const modalBackdrop = document.getElementById('modal-custom-dialog');
    if (!modalBackdrop) return;
    modalBackdrop.innerHTML = '';
    modalBackdrop.appendChild(container.firstElementChild);
    openLayer(modalBackdrop);

    const close = () => closeLayer(modalBackdrop, () => { modalBackdrop.innerHTML = ''; });

    modalBackdrop.querySelector('#btn-close-switch-dialog')?.addEventListener('click', close);
    modalBackdrop.querySelector('#btn-cancel-switch-dialog')?.addEventListener('click', close);
    modalBackdrop.querySelector('#btn-new-from-switch')?.addEventListener('click', () => {
      close();
      this.openEditorModal({ isSaveAs: false });
    });

    modalBackdrop.querySelectorAll('.ws-switch-option').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.dataset.id;
        close();
        if (id) this.openWorkspace(id);
      });
    });
  }

  openEditorModal({ isSaveAs = false, initialRootDir = null } = {}) {
    if (!this.modalEl) return;
    this._pendingSaveAs = isSaveAs;

    if (this.modalTitleEl) {
      this.modalTitleEl.textContent = isSaveAs ? 'Save Workspace As' : 'New Workspace';
    }

    if (this.inputName) {
      this.inputName.value = isSaveAs && this.activeWorkspace ? `${this.activeWorkspace.name} (Copy)` : '';
    }

    if (this.inputRootDir) {
      const currentCwd = window.__workbenchApp?.projectCwd || '';
      this.inputRootDir.value = initialRootDir || (this.activeWorkspace ? this.activeWorkspace.rootDir : currentCwd);
    }

    openLayer(this.modalEl);
    requestAnimationFrame(() => this.inputName?.focus());
  }

  closeEditorModal() {
    if (this.modalEl) {
      closeLayer(this.modalEl);
    }
  }

  async _browseRootDir() {
    try {
      const res = await fetch('/api/workspace/browse', {
        method: 'POST',
        headers: { 'X-Session-Token': this.token }
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Folder selection failed');
      if (data && !data.cancelled && data.projectCwd) {
        if (this.inputRootDir) {
          this.inputRootDir.value = data.projectCwd;
        }
      }
    } catch (err) {
      this.onToast(err.message, 'error');
    }
  }

  async createFromFolder(rootDir) {
    if (!rootDir) return;
    const name = (rootDir.split(/[\\/]/).filter(Boolean).pop() || 'Workspace').slice(0, 64);
    this.openEditorModal({ initialRootDir: rootDir });
    this.inputName.value = name;
    this.inputName.select();
  }

  async _submitEditorModal() {
    const rawName = this.inputName?.value || '';
    const cleanName = rawName.trim();
    if (!cleanName || cleanName.length > 64) {
      await dialogService.alert({
        title: 'Invalid Name',
        message: 'Workspace name must be between 1 and 64 characters.',
        icon: 'alert-triangle'
      });
      return;
    }

    const rootDir = this.inputRootDir?.value?.trim() || '';
    if (!rootDir) {
      await dialogService.alert({
        title: 'Directory Required',
        message: 'Please specify a valid root directory for the workspace.',
        icon: 'alert-triangle'
      });
      return;
    }

    await this._saveAndOpen(cleanName, rootDir);
  }

  async _saveAndOpen(cleanName, rootDir) {
    try {
      const confirmed = !!this.activeWorkspaceId;
      if (confirmed && !await confirmWorkspaceSwitch(cleanName + ' (' + rootDir + ')')) return;

      let res = await fetch('/api/workspaces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this.token
        },
        body: JSON.stringify({ name: cleanName, rootDir, empty: !this._pendingSaveAs })
      });

      const created = res.ok;
      if (res.status === 409) {
        // Updating the open workspace keeps its live tabs, just like Save.
        const keepLayout = this._pendingSaveAs || this.activeWorkspace?.name.toLowerCase() === cleanName.toLowerCase();
        const overwrite = await dialogService.confirm({
          title: 'Workspace Exists',
          message: keepLayout
            ? `Overwrite "${cleanName}" with the current terminal layout?`
            : `Overwrite "${cleanName}"? This replaces its saved terminal layout with an empty one.`,
          confirmText: 'Overwrite',
          destructive: true,
          icon: 'alert-triangle'
        });

        if (!overwrite) return;

        res = await fetch('/api/workspaces', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-Token': this.token
          },
          body: JSON.stringify({ name: cleanName, rootDir, empty: !keepLayout, overwrite: true })
        });
      }

      const data = await res.json();
      if (!res.ok) {
        await dialogService.alert({
          title: 'Error Saving Workspace',
          message: data.error || 'Failed to save workspace',
          icon: 'alert-triangle'
        });
        return;
      }

      this.closeEditorModal();
      this.showHome = false;
      await this.refresh();
      this.onToast(`Workspace "${cleanName}" saved`, 'success');
      // Automatically activate the newly created workspace
      if (data.workspace?.id && data.workspace.id !== this.activeWorkspaceId) {
        await this.openWorkspace(data.workspace.id, { confirmed, created });
      } else {
        if (confirmed && data.workspace?.rootDir) {
          await this.onActiveRootChanged(data.workspace.rootDir);
        }
        await this.refresh();
      }
    } catch (err) {
      await dialogService.alert({
        title: 'Error Saving Workspace',
        message: err.message,
        icon: 'alert-triangle'
      });
    }
  }
}
