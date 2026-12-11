// public/js/skills_view.js
// Global Skills: import, review, approve, switch, update, roll back, delete and sync skills
// that OrcheDev installs for Claude Code, Gemini CLI and Codex across every workspace.
// Talks only to /api/skills (contract: docs/global-skills-api.md). The server owns state;
// this view renders the snapshot it returns and never guesses at server state.

import { dialogService } from './dialog_service.js';
import { openLayer, closeLayer, isLayerOpen } from './ui_motion.js';

export const SKILL_CLIS = ['claude', 'gemini', 'codex'];
const CLI_LABELS = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };

// Limits from the contract. Checked here so a user hears about them before a long upload.
export const MAX_FILES = 200;
export const MAX_DECODED_BYTES = 5 * 1024 * 1024;
export const MAX_JSON_BYTES = 8 * 1024 * 1024;
const JSON_OVERHEAD_BYTES = 64 * 1024;

// OS and VCS clutter skipped when importing a folder. Everything else is sent and reviewed.
const JUNK_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const JUNK_DIRS = new Set(['.git', '__macosx']);

const SYNC_BADGE = {
  synced: 'badge-success',
  disabled: 'badge-secondary',
  pending: 'badge-info',
  conflict: 'badge-warning',
  error: 'badge-danger'
};

/** Base64 of an ArrayBuffer, chunked so large files don't blow the call stack. */
export function bufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** True for files a folder import leaves out (OS clutter, .git and __MACOSX folders). */
export function isJunkPath(relPath) {
  const parts = String(relPath || '').split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return true;
  if (JUNK_NAMES.has(parts[parts.length - 1].toLowerCase())) return true;
  return parts.slice(0, -1).some(p => JUNK_DIRS.has(p.toLowerCase()));
}

/** Client-side size check matching the contract; returns an error message or ''. */
export function checkUploadLimits({ fileCount, decodedBytes }) {
  if (fileCount === 0) return 'No files to import.';
  if (fileCount > MAX_FILES) return `A skill can have at most ${MAX_FILES} files; this one has ${fileCount}.`;
  if (decodedBytes > MAX_DECODED_BYTES) {
    return `A skill can be at most 5 MiB in total; this one is ${formatBytes(decodedBytes)}.`;
  }
  const jsonBytes = Math.ceil(decodedBytes / 3) * 4 + JSON_OVERHEAD_BYTES;
  if (jsonBytes > MAX_JSON_BYTES) return 'The upload is too large to send (8 MiB limit).';
  return '';
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ms) {
  if (!ms) return '';
  try { return new Date(ms).toLocaleString(); } catch { return ''; }
}

function shortHash(h) {
  return String(h || '').slice(0, 12);
}

export class SkillsViewController {
  constructor({ token, onToast, getTerminalName } = {}) {
    this.token = token;
    this.onToast = onToast || (() => {});
    this.getTerminalName = getTerminalName || ((id) => id);
    this.state = { skills: [], sessions: [], conflicts: [] };
    this.available = null; // null = unknown, false = server has no /api/skills
    this.loadError = '';
    this.reviewing = null; // name of the skill whose pending version is open for review
    this.reviewNotice = '';
    this.busy = false;
    this.selectedSessions = new Set();
    this._fetchSeq = 0;
    this._appliedSeq = 0;
  }

  init() {
    this.modalEl = document.getElementById('modal-skills');
    this.bodyEl = document.getElementById('skills-body');
    this.openBtn = document.getElementById('btn-open-skills');
    this.openBtn?.addEventListener('click', () => this.open());
    document.getElementById('btn-close-skills')?.addEventListener('click', () => this.close());
    this.modalEl?.addEventListener('click', (e) => { if (e.target === this.modalEl) this.close(); });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isLayerOpen(this.modalEl) && !this._dialogOpen()) this.close();
    });

    this.folderInput = document.getElementById('skills-input-folder');
    this.mdInput = document.getElementById('skills-input-md');
    this.archiveInput = document.getElementById('skills-input-archive');
    document.getElementById('btn-skills-import-folder')?.addEventListener('click', () => this.folderInput?.click());
    document.getElementById('btn-skills-import-md')?.addEventListener('click', () => this.mdInput?.click());
    document.getElementById('btn-skills-import-archive')?.addEventListener('click', () => this.archiveInput?.click());
    this.folderInput?.addEventListener('change', () => this._takeInput(this.folderInput, (f) => this.importFolder(f)));
    this.mdInput?.addEventListener('change', () => this._takeInput(this.mdInput, (f) => this.importSkillMd(f[0])));
    this.archiveInput?.addEventListener('change', () => this._takeInput(this.archiveInput, (f) => this.importArchive(f[0])));
    document.getElementById('btn-skills-refresh')?.addEventListener('click', () => this.refresh({ announce: true }));
    document.getElementById('btn-skills-reconcile')?.addEventListener('click', () => this.reconcile());

    // One delegated handler for everything rendered into the body.
    this.bodyEl?.addEventListener('click', (e) => this._onBodyClick(e));
    this.bodyEl?.addEventListener('change', (e) => this._onBodyChange(e));

    // No load at start: the snapshot is read when the window opens and on skills_changed,
    // so a server without /api/skills never sees a request until the user asks.
  }

  _dialogOpen() {
    const d = document.getElementById('modal-custom-dialog');
    return !!d && isLayerOpen(d);
  }

  async open() {
    if (!this.modalEl) return;
    openLayer(this.modalEl);
    this._render();
    await this.refresh();
  }

  close() {
    if (this.modalEl) closeLayer(this.modalEl);
  }

  isOpen() {
    return !!this.modalEl && isLayerOpen(this.modalEl);
  }

  /** Called on the skills_changed event (empty payload): re-read the snapshot. */
  onSkillsChanged() {
    return this.refresh();
  }

  /** After an events-socket reconnect: catch up on skills_changed events that were missed. */
  onReconnect() {
    if (this.available) return this.refresh();
    return null;
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  async _request(method, path, body) {
    const headers = { 'X-Session-Token': this.token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(this._errorText(res.status, data));
      err.status = res.status;
      err.code = data?.code || '';
      throw err;
    }
    return data || {};
  }

  _errorText(status, data) {
    const msg = data?.error || '';
    if (status === 401) return 'Not authorized. Reload OrcheDev and try again.';
    if (status === 413) return msg || 'Too large: a skill can have at most 200 files and 5 MiB in total.';
    if (status === 409) return msg || 'This version changed since you opened it. Review it again.';
    if (status === 404) return msg || 'That skill or version no longer exists.';
    return msg || `Request failed (HTTP ${status}).`;
  }

  /** Apply a snapshot only if it is at least as new as the last one shown. */
  _apply(snapshot, seq) {
    if (seq < this._appliedSeq) return;
    this._appliedSeq = seq;
    this.state = {
      skills: Array.isArray(snapshot?.skills) ? snapshot.skills : [],
      sessions: Array.isArray(snapshot?.sessions) ? snapshot.sessions : [],
      conflicts: Array.isArray(snapshot?.conflicts) ? snapshot.conflicts : []
    };
    this.available = true;
    this.loadError = '';
    if (this.reviewing && !this.state.skills.some(s => s.name === this.reviewing && s.pending)) {
      this.reviewing = null;
    }
    const staleIdle = new Set(this.state.sessions.filter(s => s.stale && s.idle).map(s => s.id));
    for (const id of [...this.selectedSessions]) if (!staleIdle.has(id)) this.selectedSessions.delete(id);
    this._render();
  }

  async refresh({ announce = false } = {}) {
    const seq = ++this._fetchSeq;
    try {
      const data = await this._request('GET', '/api/skills');
      this._apply(data, seq);
      if (announce) this.onToast('Skills refreshed', 'info');
    } catch (err) {
      if (seq < this._appliedSeq) return;
      if (err.status === 404) {
        this.available = false;
      } else {
        this.loadError = err.message;
      }
      this._render();
    }
  }

  /** Run one mutation; the server answers with the full snapshot. */
  async _mutate(method, path, body, { success } = {}) {
    if (this.busy) return null;
    this.busy = true;
    this._render();
    const seq = ++this._fetchSeq;
    try {
      const data = await this._request(method, path, body);
      this.busy = false;
      this._apply(data, seq);
      if (success) this.onToast(typeof success === 'function' ? success(data) : success, 'success');
      this._warnSyncProblems(data);
      return data;
    } catch (err) {
      this.busy = false;
      this.onToast(err.message, 'error');
      if (err.status === 409 || err.status === 404) await this.refresh();
      else this._render();
      throw err;
    }
  }

  _warnSyncProblems(data) {
    const bad = [];
    for (const s of data?.skills || []) {
      for (const cli of SKILL_CLIS) {
        const st = s.sync?.[cli]?.status;
        if (st === 'conflict' || st === 'error') bad.push(`${s.name} (${CLI_LABELS[cli]})`);
      }
    }
    if (bad.length) this.onToast(`Saved, but not every copy is in sync: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? '…' : ''}`, 'warning');
  }

  // ── Import ────────────────────────────────────────────────────────────────

  async _takeInput(input, fn) {
    const files = Array.from(input.files || []);
    input.value = '';
    if (!files.length) return;
    try { await fn(files); } catch {}
  }

  async importFolder(fileList) {
    const files = Array.from(fileList || []);
    const kept = files.filter(f => !isJunkPath(f.webkitRelativePath || f.name));
    const skipped = files.length - kept.length;
    const total = kept.reduce((n, f) => n + f.size, 0);
    const limitErr = checkUploadLimits({ fileCount: kept.length, decodedBytes: total });
    if (limitErr) { this.onToast(limitErr, 'error'); return null; }
    if (!kept.some(f => /(^|[\\/])SKILL\.md$/i.test(f.webkitRelativePath || f.name))) {
      this.onToast('That folder has no SKILL.md. Pick the folder that contains the skill\'s SKILL.md.', 'error');
      return null;
    }
    const payload = [];
    for (const f of kept) {
      payload.push({ path: (f.webkitRelativePath || f.name).replace(/\\/g, '/'), data: bufferToBase64(await f.arrayBuffer()) });
    }
    if (skipped) this.onToast(`Left out ${skipped} system file(s) (.DS_Store, .git and similar)`, 'info');
    return this._stage({ files: payload });
  }

  async importSkillMd(file) {
    if (!file) return null;
    if (!/\.md$/i.test(file.name)) { this.onToast('Choose a SKILL.md file.', 'error'); return null; }
    const limitErr = checkUploadLimits({ fileCount: 1, decodedBytes: file.size });
    if (limitErr) { this.onToast(limitErr, 'error'); return null; }
    return this._stage({ files: [{ path: 'SKILL.md', data: bufferToBase64(await file.arrayBuffer()) }] });
  }

  async importArchive(file) {
    if (!file) return null;
    if (!/\.(zip|skill)$/i.test(file.name)) { this.onToast('Choose a .zip or .skill file.', 'error'); return null; }
    const jsonBytes = Math.ceil(file.size / 3) * 4 + JSON_OVERHEAD_BYTES;
    if (jsonBytes > MAX_JSON_BYTES) { this.onToast('The archive is too large to send (8 MiB limit).', 'error'); return null; }
    return this._stage({ archive: { name: file.name, data: bufferToBase64(await file.arrayBuffer()) } });
  }

  async _stage(body) {
    try {
      const data = await this._mutate('POST', '/api/skills', body);
      const name = data?.staged;
      if (name) {
        this.reviewing = name;
        this.reviewNotice = '';
        this.onToast(`Staged "${name}". Review it before you approve it.`, 'info');
        this._render();
        this._scrollToReview();
      }
      return data;
    } catch {
      return null;
    }
  }

  _scrollToReview() {
    requestAnimationFrame(() => {
      this.bodyEl?.querySelector('.skill-review')?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  // ── Actions ───────────────────────────────────────────────────────────────

  _skill(name) {
    return this.state.skills.find(s => s.name === name) || null;
  }

  async approve(name, hash) {
    const skill = this._skill(name);
    if (!skill?.pending || skill.pending.hash !== hash) {
      this.reviewNotice = 'This version changed while you were reviewing it. Review the new version.';
      await this.refresh();
      return null;
    }
    try {
      const firstApproval = !skill.active;
      const data = await this._mutate('POST', `/api/skills/${encodeURIComponent(name)}/approve`, { hash }, {
        success: firstApproval ? `Approved "${name}" for Claude, Gemini and Codex` : `Updated "${name}"`
      });
      this.reviewing = null;
      this.reviewNotice = '';
      this._render();
      return data;
    } catch (err) {
      if (err.status === 409) {
        this.reviewing = name;
        this.reviewNotice = 'The staged version changed (someone uploaded again). Review this version before you approve it.';
        this._render();
      }
      return null;
    }
  }

  async discardPending(name) {
    const ok = await dialogService.confirm({
      title: 'Discard staged version?',
      message: `Discards the version of "${name}" waiting for review. The approved version, if any, keeps running.`,
      confirmText: 'Discard',
      destructive: true
    });
    if (!ok) return null;
    try {
      const data = await this._mutate('DELETE', `/api/skills/${encodeURIComponent(name)}/pending`, undefined, { success: `Discarded the staged version of "${name}"` });
      if (this.reviewing === name) this.reviewing = null;
      this._render();
      return data;
    } catch { return null; }
  }

  async rollback(name) {
    const skill = this._skill(name);
    if (!skill?.previous) return null;
    const ok = await dialogService.confirm({
      title: `Roll back "${name}"?`,
      message: `Switches to the previous approved version (${shortHash(skill.previous.hash)}, approved ${formatTime(skill.previous.approvedAt) || 'earlier'}). The current version becomes the previous one, so you can switch back.`,
      confirmText: 'Roll back'
    });
    if (!ok) return null;
    try {
      return await this._mutate('POST', `/api/skills/${encodeURIComponent(name)}/rollback`, { hash: skill.previous.hash }, { success: `Rolled back "${name}"` });
    } catch { return null; }
  }

  async remove(name) {
    const ok = await dialogService.confirm({
      title: `Delete "${name}"?`,
      message: `Removes every version of "${name}" from OrcheDev, and its copies in the Claude, Gemini and Codex skill folders. Copies you edited by hand are kept and shown as conflicts. This affects every workspace.`,
      confirmText: 'Delete skill',
      destructive: true
    });
    if (!ok) return null;
    try {
      const data = await this._mutate('DELETE', `/api/skills/${encodeURIComponent(name)}`, undefined, { success: `Deleted "${name}"` });
      if (this.reviewing === name) this.reviewing = null;
      return data;
    } catch { return null; }
  }

  async setEnabled(name, enabled) {
    try {
      return await this._mutate('PATCH', `/api/skills/${encodeURIComponent(name)}`, { enabled: !!enabled },
        { success: `${enabled ? 'Turned on' : 'Turned off'} "${name}"` });
    } catch { return null; }
  }

  async setCli(name, cli, on) {
    if (!SKILL_CLIS.includes(cli)) return null;
    try {
      return await this._mutate('PATCH', `/api/skills/${encodeURIComponent(name)}`, { cli: { [cli]: !!on } },
        { success: `"${name}" ${on ? 'on' : 'off'} for ${CLI_LABELS[cli]}` });
    } catch { return null; }
  }

  async reconcile() {
    try {
      return await this._mutate('POST', '/api/skills/reconcile', {}, { success: 'Sync retried' });
    } catch { return null; }
  }

  async restartSelected() {
    const ids = [...this.selectedSessions];
    if (!ids.length) return null;
    const names = ids.map(id => this.getTerminalName(id) || id);
    const ok = await dialogService.confirm({
      title: `Restart ${ids.length} idle terminal${ids.length === 1 ? '' : 's'}?`,
      message: `Starts a fresh session in: ${names.join(', ')}. Their current conversation is not carried over. Only terminals that are still idle when OrcheDev gets this request restart; busy ones are skipped and keep working.`,
      confirmText: 'Restart fresh'
    });
    if (!ok) return null;
    try {
      const data = await this._mutate('POST', '/api/skills/restart-idle', { ids });
      const restarted = Array.isArray(data?.restarted) ? data.restarted : [];
      const skipped = Array.isArray(data?.skipped) ? data.skipped : [];
      this.selectedSessions.clear();
      if (restarted.length) this.onToast(`Restarted ${restarted.map(id => this.getTerminalName(id) || id).join(', ')}`, 'success');
      if (skipped.length) this.onToast(`Skipped (busy or not idle): ${skipped.map(id => this.getTerminalName(id) || id).join(', ')}`, 'warning');
      this._render();
      return data;
    } catch { return null; }
  }

  // ── Events ────────────────────────────────────────────────────────────────

  _onBodyClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled || btn.tagName === 'INPUT') return;
    const name = btn.dataset.skill;
    switch (btn.dataset.action) {
      case 'review':
        this.reviewing = this.reviewing === name ? null : name;
        this.reviewNotice = '';
        this._render();
        if (this.reviewing) this._scrollToReview();
        break;
      case 'approve': this.approve(name, btn.dataset.hash); break;
      case 'discard': this.discardPending(name); break;
      case 'rollback': this.rollback(name); break;
      case 'delete': this.remove(name); break;
      case 'restart-idle': this.restartSelected(); break;
      default: break;
    }
  }

  _onBodyChange(e) {
    const el = e.target;
    const action = el.dataset?.action;
    if (!action) return;
    if (action === 'toggle-enabled') {
      this.setEnabled(el.dataset.skill, el.checked);
    } else if (action === 'toggle-cli') {
      this.setCli(el.dataset.skill, el.dataset.cli, el.checked);
    } else if (action === 'ack-review') {
      const approveBtn = this.bodyEl.querySelector('.skill-review [data-action="approve"]');
      if (approveBtn) approveBtn.disabled = !el.checked || this.busy;
    } else if (action === 'select-session') {
      if (el.checked) this.selectedSessions.add(el.dataset.id);
      else this.selectedSessions.delete(el.dataset.id);
      const restartBtn = this.bodyEl.querySelector('[data-action="restart-idle"]');
      if (restartBtn) restartBtn.disabled = this.busy || this.selectedSessions.size === 0;
    }
  }

  // ── Rendering ─────────────────────────────────────────────────────────────

  attentionCount() {
    const pending = this.state.skills.filter(s => s.pending).length;
    const stale = this.state.sessions.filter(s => s.stale).length;
    return pending + this.state.conflicts.length + (stale ? 1 : 0);
  }

  _renderBadge() {
    if (!this.openBtn) return;
    const n = this.available ? this.attentionCount() : 0;
    let badge = this.openBtn.querySelector('.skills-attention');
    if (!n) { badge?.remove(); return; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'skills-attention badge badge-xs badge-warning';
      this.openBtn.appendChild(badge);
    }
    badge.textContent = String(n);
    badge.title = 'Skills waiting for review, sync conflicts or terminals to restart';
  }

  _render() {
    this._renderBadge();
    const disabledWhileBusy = ['btn-skills-import-folder', 'btn-skills-import-md', 'btn-skills-import-archive', 'btn-skills-reconcile', 'btn-skills-refresh'];
    for (const id of disabledWhileBusy) {
      const b = document.getElementById(id);
      if (b) b.disabled = this.busy || this.available === false;
    }
    if (!this.bodyEl) return;
    if (this.available === false) {
      this.bodyEl.innerHTML = '<div class="empty-state">This OrcheDev server does not support global skills yet.</div>';
      return;
    }
    const parts = [];
    if (this.loadError) parts.push(`<div class="skills-alert skills-alert-error" role="alert">Could not load skills: ${this._escape(this.loadError)}</div>`);
    parts.push(this._renderConflicts());
    parts.push(this._renderSessions());
    if (this.available === null && !this.state.skills.length) {
      parts.push('<div class="empty-state">Loading skills…</div>');
    } else if (!this.state.skills.length) {
      parts.push('<div class="empty-state">No global skills yet. Import a skill folder, a SKILL.md file, or a .zip / .skill archive.</div>');
    } else {
      parts.push(`<div class="skills-list">${this.state.skills.map(s => this._renderSkill(s)).join('')}</div>`);
    }
    this.bodyEl.innerHTML = parts.join('');
    this.bodyEl.classList.toggle('is-busy', this.busy);
  }

  _renderConflicts() {
    const list = this.state.conflicts;
    if (!list.length) return '';
    const rows = list.map(c => `<li><strong>${this._escape(c.name)}</strong> · ${this._escape(CLI_LABELS[c.cli] || c.cli)}: ${this._escape(c.message)}</li>`).join('');
    return `<div class="skills-alert skills-alert-warning skills-conflicts" role="status">
      <div class="skills-alert-title">Sync conflicts (${list.length})</div>
      <ul>${rows}</ul>
      <div class="skills-alert-help">OrcheDev never overwrites a personal skill or a copy you edited. Move or merge the file yourself, then press <strong>Retry sync</strong>.</div>
    </div>`;
  }

  _renderSessions() {
    const stale = this.state.sessions.filter(s => s.stale);
    if (!stale.length) return '';
    const rows = stale.map(s => {
      const name = this.getTerminalName(s.id) || s.id;
      const checked = this.selectedSessions.has(s.id) ? 'checked' : '';
      const control = s.idle
        ? `<input type="checkbox" data-action="select-session" data-id="${this._escape(s.id)}" ${checked} ${this.busy ? 'disabled' : ''} aria-label="Restart ${this._escape(name)}">`
        : '<input type="checkbox" disabled aria-label="Busy terminal">';
      const state = s.idle
        ? '<span class="badge badge-xs badge-success">idle</span>'
        : '<span class="badge badge-xs badge-warning" title="Busy or unknown. OrcheDev will not restart it; wait until it is idle.">busy · waits</span>';
      return `<label class="skills-session-row">${control}<span class="skills-session-name">${this._escape(name)}</span><span class="badge badge-xs badge-outline">${this._escape(CLI_LABELS[s.cli] || s.cli || '')}</span>${state}</label>`;
    }).join('');
    return `<div class="skills-alert skills-alert-info skills-sessions" role="status">
      <div class="skills-alert-title">Terminals started before the last skill change (${stale.length})</div>
      <div class="skills-alert-help">A restart is recommended so they load the current skills, even if the CLI reloads skills by itself. OrcheDev never restarts them for you. Choose idle terminals to restart now; busy ones wait.</div>
      <div class="skills-session-list">${rows}</div>
      <button class="btn btn-xs btn-primary" data-action="restart-idle" ${this.busy || !this.selectedSessions.size ? 'disabled' : ''}>Restart selected idle terminals</button>
    </div>`;
  }

  _renderSync(skill) {
    return SKILL_CLIS.map(cli => {
      const st = skill.sync?.[cli] || { status: 'pending', message: '' };
      const cls = SYNC_BADGE[st.status] || 'badge-secondary';
      const title = `${CLI_LABELS[cli]}: ${st.status}${st.message ? ` · ${st.message}` : ''}`;
      return `<span class="badge badge-xs ${cls} skill-sync" data-cli="${cli}" data-status="${this._escape(st.status)}" title="${this._escape(title)}">${CLI_LABELS[cli]} · ${this._escape(st.status)}</span>`;
    }).join('');
  }

  _renderSkill(skill) {
    const n = this._escape(skill.name);
    const dis = this.busy ? 'disabled' : '';
    const active = skill.active;
    const activeLine = active
      ? `<div class="skill-meta">Approved version <code title="${this._escape(active.hash)}">${this._escape(shortHash(active.hash))}</code>${active.approvedAt ? ` · ${this._escape(formatTime(active.approvedAt))}` : ''}</div>`
      : '<div class="skill-meta">Not approved yet: it is not installed for any CLI.</div>';
    const description = (active || skill.pending)?.description || '';
    const cliToggles = active ? SKILL_CLIS.map(cli => `
        <label class="skill-cli-toggle" title="Install this skill for ${CLI_LABELS[cli]}">
          <input type="checkbox" class="switch" data-action="toggle-cli" data-skill="${n}" data-cli="${cli}" ${skill.cli?.[cli] ? 'checked' : ''} ${dis}>
          <span>${CLI_LABELS[cli]}</span>
        </label>`).join('') : '';
    const pendingBtn = skill.pending
      ? `<button class="btn btn-xs btn-warning" data-action="review" data-skill="${n}" aria-expanded="${this.reviewing === skill.name}">${active ? 'Review update' : 'Review and approve'}</button>`
      : '';
    const rollbackBtn = skill.previous
      ? `<button class="btn btn-xs btn-secondary" data-action="rollback" data-skill="${n}" title="Previous version ${this._escape(shortHash(skill.previous.hash))}" ${dis}>Roll back</button>`
      : '';
    const warnings = (active?.warnings || []).length
      ? `<div class="skill-warnings">${active.warnings.map(w => `<div>⚠ ${this._escape(w)}</div>`).join('')}</div>` : '';
    return `<div class="skill-card${skill.enabled ? '' : ' is-disabled'}" data-skill="${n}">
      <div class="skill-card-head">
        ${active ? `<input type="checkbox" class="switch" data-action="toggle-enabled" data-skill="${n}" ${skill.enabled ? 'checked' : ''} ${dis} aria-label="Turn ${n} on or off" title="${skill.enabled ? 'On' : 'Off'} in every workspace">` : ''}
        <div class="skill-card-title">${n}</div>
        <div class="skill-card-actions">${pendingBtn}${rollbackBtn}<button class="btn btn-xs btn-danger-soft" data-action="delete" data-skill="${n}" ${dis}>Delete</button></div>
      </div>
      ${description ? `<div class="skill-description">${this._escape(description)}</div>` : ''}
      ${activeLine}
      ${warnings}
      ${active ? `<div class="skill-cli-row">${cliToggles}</div><div class="skill-sync-row">${this._renderSync(skill)}</div>` : ''}
      ${this.reviewing === skill.name && skill.pending ? this._renderReview(skill) : ''}
    </div>`;
  }

  _renderReview(skill) {
    const p = skill.pending;
    const n = this._escape(skill.name);
    const files = (p.files || []).map(f => `<li><code>${this._escape(f.path)}</code> <span class="skill-file-size">${formatBytes(f.size)}</span></li>`).join('');
    const total = (p.files || []).reduce((s, f) => s + (Number(f.size) || 0), 0);
    const scripts = (p.files || []).filter(f => /\.(sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|exe)$/i.test(f.path));
    const warnings = (p.warnings || []).map(w => `<li>${this._escape(w)}</li>`).join('');
    const isUpdate = !!skill.active;
    return `<div class="skill-review" role="region" aria-label="Review ${n}">
      ${this.reviewNotice ? `<div class="skills-alert skills-alert-warning" role="alert">${this._escape(this.reviewNotice)}</div>` : ''}
      <div class="skill-review-head">
        <div><strong>${isUpdate ? 'Staged update' : 'Staged skill'}</strong> · uploaded ${this._escape(formatTime(p.createdAt))}</div>
        <div class="skill-hash">Version hash <code data-role="pending-hash">${this._escape(p.hash)}</code></div>
      </div>
      ${p.description ? `<div class="skill-description">${this._escape(p.description)}</div>` : ''}
      ${warnings ? `<div class="skills-alert skills-alert-warning"><div class="skills-alert-title">Warnings</div><ul>${warnings}</ul></div>` : ''}
      <div class="skill-review-section">
        <div class="skill-review-label">Files (${(p.files || []).length}, ${formatBytes(total)})${scripts.length ? ` · <span class="skill-script-note">${scripts.length} script file${scripts.length === 1 ? '' : 's'}</span>` : ''}</div>
        <ul class="skill-file-list">${files}</ul>
      </div>
      <div class="skill-review-section">
        <div class="skill-review-label">SKILL.md</div>
        <pre class="skill-markdown">${this._escape(p.markdown || '')}</pre>
      </div>
      <div class="skill-review-scope">
        Approving installs this exact version (hash above) for ${isUpdate ? 'the CLIs it is already on' : 'Claude, Gemini and Codex'} in <strong>every workspace</strong>.
        Its instructions guide the agents, and any scripts it includes can run with your user privileges.
        Copies in the CLIs' own skill folders can also be used outside OrcheDev.
      </div>
      <label class="skill-review-ack"><input type="checkbox" data-action="ack-review" data-skill="${n}"> I have read this skill and its files, and I trust it.</label>
      <div class="skill-review-actions">
        <button class="btn btn-xs btn-secondary" data-action="discard" data-skill="${n}" ${this.busy ? 'disabled' : ''}>Discard</button>
        <button class="btn btn-xs btn-success" data-action="approve" data-skill="${n}" data-hash="${this._escape(p.hash)}" disabled>Approve ${this._escape(shortHash(p.hash))}</button>
      </div>
    </div>`;
  }

  _escape(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
}
