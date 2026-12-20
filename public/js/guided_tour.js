// public/js/guided_tour.js
// Guided Coach-Mark UI Tour (Section 8 point 2, 11).
// Spotlights real DOM elements, handles keyboard navigation, preserves layout,
// and respects prefers-reduced-motion.

import { prefersReducedMotion } from './ui_motion.js';
import { getIcon } from './icons.js';

export const TERMINAL_STEPS = [
  {
    selector: '#btn-term-new',
    title: 'Create a new terminal',
    body: 'Choose New, pick a terminal type, give it a name, then choose Open Terminal. This tour only previews the controls.'
  },
  {
    selector: '#btn-term-start',
    title: 'Play',
    body: 'New terminals start when you open them. To run a stopped terminal again, select its tab and press Play.'
  },
  {
    selector: '#btn-term-restart',
    title: 'Restart',
    body: 'Save your work first. Choose Restart and confirm to stop the selected process and launch a fresh session.'
  },
  {
    selector: '#btn-term-stop',
    title: 'Stop',
    body: 'Choose Stop and confirm Terminate Process to end the command and its child processes. The tab stays open.'
  },
  {
    selector: '#btn-term-clear',
    title: 'Clear',
    body: 'Clear removes the visible output. The process keeps running and receives no input.'
  }
];

export const TOUR_STEPS = [
  {
    id: 'workspace-bar',
    selector: '#workspace-switcher-bar',
    title: 'Workspace Switcher',
    body: 'Open this menu to switch workspaces or return Home. New workspaces start empty. Choose New to add a terminal.'
  },
  {
    id: 'terminal-tabs',
    selector: '#terminal-tabs',
    title: 'Agent Terminals',
    body: 'Dedicated full-screen ConPTY sessions for Claude Code, Gemini CLI, or custom agents. Keystrokes go straight to the process.'
  },
  {
    id: 'task-queue',
    selector: '#task-list-container',
    title: 'Durable Work Queue',
    body: 'Track delegated tasks across agent terminals. Tasks, advice questions, and reports are persisted to SQLite and survive restarts.'
  },
  {
    id: 'inspector',
    selector: '#inspector-pane',
    fallbackSelector: '#btn-toggle-inspector',
    title: 'Task Inspector',
    body: 'Review detailed prompts, live tool executions, file diffs, and task reports. Press Ctrl+I to toggle.'
  },
  {
    id: 'sleep-mode',
    selector: '#btn-gemini-sleep-mode',
    title: 'Sleep Mode',
    body: 'Toggle unattended autonomous execution for overnight runs. Runs Gemini in YOLO mode while OrcheDev enforces hard policy deny-rules.'
  },
  {
    id: 'sessions',
    selector: '#btn-open-sessions',
    title: 'Sessions',
    body: 'Filter past sessions by agent, then select a session to resume where you left off.'
  },
  {
    id: 'skills',
    selector: '#btn-open-skills',
    title: 'Skills',
    body: 'Select a skill to review before approving it. Approved skills are available to Claude Code, Gemini CLI, and Codex across all workspaces.'
  },
  {
    id: 'theme',
    selector: '#btn-theme-toggle',
    title: 'Appearance',
    body: 'Cycle between System, Dark, and Light themes. Stored on the server so your theme is ready before first paint.'
  },
  {
    id: 'settings',
    selector: '#btn-settings',
    title: 'Settings',
    body: 'Configure automatic update checks, agent memory limits, idle hibernation, and external tool integrations.'
  }
];

function isVisible(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

export class GuidedTour {
  constructor({ onComplete = null, steps = TOUR_STEPS } = {}) {
    this.steps = steps;
    this.onComplete = onComplete;
    this.currentIdx = 0;
    this.rootEl = null;
    this.lastFocused = null;
    this.initialInspectorOpen = null;
    this.initialSidebarOpen = null;
    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onResize = this._handleResize.bind(this);
  }

  start() {
    if (document.getElementById('orchedev-tour-root')) return;
    if (this.steps === TERMINAL_STEPS) {
      this.preview = document.querySelector('.no-terminals .terminal-controls');
      this.preview?.classList.add('tour-preview');
      if (this.preview) this.preview.inert = true;
    }
    this.lastFocused = document.activeElement;
    this.currentIdx = 0;

    // Snapshot layout open states so the tour can restore them upon finish (Section 8 point 11)
    if (window.workbenchApp && window.workbenchApp.layout && window.workbenchApp.layout.panes) {
      this.initialInspectorOpen = !!window.workbenchApp.layout.panes.inspector?.open;
      this.initialSidebarOpen = !!window.workbenchApp.layout.panes.sidebar?.open;
    }

    this._ensureDom();
    document.addEventListener('keydown', this._onKeyDown, true);
    window.addEventListener('resize', this._onResize, { passive: true });

    this._showCurrentStep();
  }

  next() {
    if (this.currentIdx < this.steps.length - 1) {
      this.currentIdx++;
      this._showCurrentStep();
    } else {
      this.finish();
    }
  }

  back() {
    if (this.currentIdx > 0) {
      this.currentIdx--;
      this._showCurrentStep();
    }
  }

  finish() {
    this._teardown();
    if (typeof this.onComplete === 'function') {
      this.onComplete();
    }
  }

  _teardown() {
    if (this.preview) {
      this.preview.classList.remove('tour-preview');
      this.preview.inert = false;
    }
    document.removeEventListener('keydown', this._onKeyDown, true);
    window.removeEventListener('resize', this._onResize);

    if (this.rootEl) {
      this.rootEl.remove();
      this.rootEl = null;
    }

    // Restore initial layout states if changed (Section 8 point 11)
    if (window.workbenchApp && window.workbenchApp.layout) {
      const layout = window.workbenchApp.layout;
      if (this.initialInspectorOpen !== null && layout.panes?.inspector && layout.panes.inspector.open !== this.initialInspectorOpen) {
        layout.toggle('inspector', this.initialInspectorOpen);
      }
      if (this.initialSidebarOpen !== null && layout.panes?.sidebar && layout.panes.sidebar.open !== this.initialSidebarOpen) {
        layout.toggle('sidebar', this.initialSidebarOpen);
      }
    }

    if (this.lastFocused && typeof this.lastFocused.focus === 'function') {
      this.lastFocused.focus();
    }
  }

  _ensureDom() {
    if (document.getElementById('orchedev-tour-root')) {
      this.rootEl = document.getElementById('orchedev-tour-root');
      return;
    }

    const root = document.createElement('div');
    root.id = 'orchedev-tour-root';
    root.className = 'orchedev-tour-root';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Guided Tour');

    root.innerHTML = `
      <div class="tour-backdrop" id="tour-backdrop"></div>
      <div class="tour-spotlight" id="tour-spotlight"></div>
      <div class="tour-card" id="tour-card" role="document">
        <div class="tour-card-header">
          <span class="tour-card-badge" id="tour-card-badge">Step 1</span>
          <button class="tour-btn-close" id="tour-btn-close" title="Skip tour (Esc)">&times;</button>
        </div>
        <h3 class="tour-card-title" id="tour-card-title"></h3>
        <p class="tour-card-body" id="tour-card-body"></p>
        <div class="tour-card-footer">
          <button class="btn btn-sm btn-ghost" id="tour-btn-skip">Skip</button>
          <div class="tour-footer-nav">
            <button class="btn btn-sm btn-secondary" id="tour-btn-back">Back</button>
            <button class="btn btn-sm btn-primary" id="tour-btn-next">Next</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(root);
    this.rootEl = root;

    root.querySelector('#tour-btn-close')?.addEventListener('click', () => this.finish());
    root.querySelector('#tour-btn-skip')?.addEventListener('click', () => this.finish());
    root.querySelector('#tour-btn-back')?.addEventListener('click', () => this.back());
    root.querySelector('#tour-btn-next')?.addEventListener('click', () => this.next());
  }

  async _showCurrentStep() {
    if (!this.rootEl) return;
    const step = this.steps[this.currentIdx];
    if (!step) {
      this.finish();
      return;
    }

    // Auto-open inspector if inspecting it and wait for expansion to settle (Fix 4)
    if (step.id === 'inspector' && window.workbenchApp && window.workbenchApp.layout) {
      window.workbenchApp.layout.toggle?.('inspector', true);
      const inspEl = document.querySelector('#inspector-pane');
      const start = Date.now();
      while (Date.now() - start < 450) {
        if (inspEl && inspEl.getBoundingClientRect().width > 20) break;
        await new Promise(r => setTimeout(r, 30));
      }
    }

    let targetEl = document.querySelector(step.selector);
    if (!isVisible(targetEl) && step.fallbackSelector) {
      targetEl = document.querySelector(step.fallbackSelector);
    }

    // If still missing or hidden, skip to next step (Section 8 point 2)
    if (!isVisible(targetEl)) {
      if (this.currentIdx < this.steps.length - 1) {
        this.currentIdx++;
        await this._showCurrentStep();
      } else {
        this.finish();
      }
      return;
    }

    const rect = targetEl.getBoundingClientRect();
    const spotlight = this.rootEl.querySelector('#tour-spotlight');
    const card = this.rootEl.querySelector('#tour-card');

    // Update spotlight geometry
    const padding = 6;
    spotlight.style.top = `${Math.max(0, rect.top - padding)}px`;
    spotlight.style.left = `${Math.max(0, rect.left - padding)}px`;
    spotlight.style.width = `${rect.width + padding * 2}px`;
    spotlight.style.height = `${rect.height + padding * 2}px`;

    // Update content
    const badge = this.rootEl.querySelector('#tour-card-badge');
    const title = this.rootEl.querySelector('#tour-card-title');
    const body = this.rootEl.querySelector('#tour-card-body');
    const btnBack = this.rootEl.querySelector('#tour-btn-back');
    const btnNext = this.rootEl.querySelector('#tour-btn-next');

    badge.textContent = `Step ${this.currentIdx + 1} of ${this.steps.length}`;
    title.textContent = step.title;
    body.textContent = step.body;

    btnBack.style.display = this.currentIdx > 0 ? '' : 'none';
    btnNext.textContent = this.currentIdx === this.steps.length - 1 ? 'Finish' : 'Next';

    // Position tooltip card safely within viewport
    this._positionCard(card, rect);

    // Focus Next button
    requestAnimationFrame(() => {
      btnNext?.focus();
    });
  }

  _positionCard(card, targetRect) {
    const cardWidth = 320;
    const cardHeight = 160;
    const margin = 12;

    let top = targetRect.bottom + margin;
    let left = targetRect.left;

    // Flip to top if overflow bottom
    if (top + cardHeight > window.innerHeight) {
      top = Math.max(margin, targetRect.top - cardHeight - margin);
    }

    // Adjust left/right boundaries
    if (left + cardWidth > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - cardWidth - margin);
    }

    card.style.top = `${Math.round(top)}px`;
    card.style.left = `${Math.round(left)}px`;
  }

  _handleKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.finish();
      return;
    }
    if (e.key === 'Tab') {
      const card = this.rootEl?.querySelector('.tour-card');
      if (card) {
        const focusable = Array.from(card.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])'));
        if (focusable.length > 0) {
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey) {
            if (document.activeElement === first || !card.contains(document.activeElement)) {
              e.preventDefault();
              last.focus();
            }
          } else {
            if (document.activeElement === last || !card.contains(document.activeElement)) {
              e.preventDefault();
              first.focus();
            }
          }
        }
      }
      return;
    }
    if (e.key === 'ArrowRight' || (e.key === 'Enter' && e.target?.id === 'tour-card')) {
      e.preventDefault();
      this.next();
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.back();
      return;
    }
  }

  _handleResize() {
    this._showCurrentStep();
  }
}
