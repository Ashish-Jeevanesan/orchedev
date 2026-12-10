// D:\Ashish_P\AI-Tools\custom-OCT\public\js\dialog_service.js
// Centralized Accessible Modal Dialog Service
// Replaces generic browser alert(), confirm(), and prompt() with theme-consistent, accessible dialogs.

import { getIcon } from './icons.js';
import { openLayer, closeLayer, isLayerOpen } from './ui_motion.js';

export class DialogService {
  constructor() {
    this.modalEl = null;
    this.activeResolver = null;
    this.lastFocusedElement = null;
    this._domReady = false;
    // DOM is initialized lazily on first use so this module can be imported
    // in non-browser contexts (e.g. headless Node test suites) without crashing.
  }

  _ensureDom() {
    if (!(this._domReady && this.modalEl && this.modalEl.isConnected !== false)) {
      this._initDom();
    }
    // Only one dialog can be open at a time: resolve any superseded dialog as dismissed
    if (this.activeResolver) {
      this._dismiss(null);
    }
  }

  _initDom() {
    if (typeof document === 'undefined') {
      throw new Error('DialogService requires a browser DOM');
    }
    let el = document.getElementById('modal-custom-dialog');
    if (!el) {
      el = document.createElement('div');
      el.id = 'modal-custom-dialog';
      el.className = 'modal-backdrop';
      el.style.display = 'none';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-labelledby', 'dialog-modal-title');
      document.body.appendChild(el);
    }
    this.modalEl = el;
    if (this._domReady) return;
    this._domReady = true;

    window.addEventListener('keydown', (e) => {
      if (!isLayerOpen(this.modalEl)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        if (typeof this.customEscapeHandler === 'function') {
          this.customEscapeHandler();
          return;
        }
        this._dismiss(null);
      }
    });
  }

  _dismiss(value) {
    this.customEscapeHandler = null;
    if (this._stepKeyHandler) {
      document.removeEventListener('keydown', this._stepKeyHandler, true);
      this._stepKeyHandler = null;
    }
    if (this.activeResolver) {
      const resolve = this.activeResolver;
      this.activeResolver = null;
      resolve(value);
    }
    if (this.modalEl) {
      const el = this.modalEl;
      // Mirror the entry path on the way out, then drop the content
      closeLayer(el, () => {
        if (!isLayerOpen(el)) el.innerHTML = '';
      });
    }
    if (this.lastFocusedElement && typeof this.lastFocusedElement.focus === 'function') {
      try { this.lastFocusedElement.focus(); } catch (e) {}
      this.lastFocusedElement = null;
    }
  }

  confirm({
    title = 'Confirm Action',
    message = 'Are you sure you want to proceed?',
    confirmText = 'Confirm',
    cancelText = 'Cancel',
    destructive = false,
    icon = 'alert-triangle'
  } = {}) {
    this._ensureDom();
    this.lastFocusedElement = document.activeElement;

    return new Promise((resolve) => {
      this.activeResolver = (val) => resolve(val === true);

      const confirmBtnClass = destructive ? 'btn-danger' : 'btn-primary';
      const iconHtml = getIcon(icon, 18, 'dialog-icon');

      this.modalEl.innerHTML = `
        <div class="modal-dialog modal-dialog-sm" role="document">
          <div class="modal-header">
            <div class="modal-title" id="dialog-modal-title">
              <span class="modal-icon">${iconHtml}</span>
              <span>${this._escape(title)}</span>
            </div>
            <button class="btn-close" id="btn-dialog-close" title="Close (Esc)">&times;</button>
          </div>
          <div class="modal-body">
            <p class="dialog-message">${this._escape(message)}</p>
          </div>
          <div class="modal-footer">
            <button class="btn btn-sm btn-secondary" id="btn-dialog-cancel">${this._escape(cancelText)}</button>
            <button class="btn btn-sm ${confirmBtnClass}" id="btn-dialog-confirm">${this._escape(confirmText)}</button>
          </div>
        </div>
      `;

      openLayer(this.modalEl);

      const btnClose = document.getElementById('btn-dialog-close');
      const btnCancel = document.getElementById('btn-dialog-cancel');
      const btnConfirm = document.getElementById('btn-dialog-confirm');

      btnClose?.addEventListener('click', () => this._dismiss(false));
      btnCancel?.addEventListener('click', () => this._dismiss(false));
      btnConfirm?.addEventListener('click', () => {
        btnConfirm.disabled = true;
        if (btnCancel) btnCancel.disabled = true;
        this._dismiss(true);
      });

      requestAnimationFrame(() => {
        if (destructive && btnCancel) {
          btnCancel.focus();
        } else if (btnConfirm) {
          btnConfirm.focus();
        }
      });
    });
  }

  prompt({
    title = 'Input Required',
    message = 'Please enter a value:',
    placeholder = '',
    defaultValue = '',
    confirmText = 'Submit',
    cancelText = 'Cancel',
    icon = 'terminal'
  } = {}) {
    this._ensureDom();
    this.lastFocusedElement = document.activeElement;

    return new Promise((resolve) => {
      this.activeResolver = (val) => resolve(typeof val === 'string' ? val : null);

      const iconHtml = getIcon(icon, 18, 'dialog-icon');

      this.modalEl.innerHTML = `
        <div class="modal-dialog modal-dialog-sm" role="document">
          <div class="modal-header">
            <div class="modal-title" id="dialog-modal-title">
              <span class="modal-icon">${iconHtml}</span>
              <span>${this._escape(title)}</span>
            </div>
            <button class="btn-close" id="btn-dialog-close" title="Close (Esc)">&times;</button>
          </div>
          <div class="modal-body">
            <p class="dialog-message">${this._escape(message)}</p>
            <input type="text" id="dialog-prompt-input" class="search-input" style="margin-top:10px; font-size:12px; height:32px;" placeholder="${this._escape(placeholder)}" value="${this._escape(defaultValue)}" />
          </div>
          <div class="modal-footer">
            <button class="btn btn-sm btn-secondary" id="btn-dialog-cancel">${this._escape(cancelText)}</button>
            <button class="btn btn-sm btn-primary" id="btn-dialog-confirm">${this._escape(confirmText)}</button>
          </div>
        </div>
      `;

      openLayer(this.modalEl);

      const input = document.getElementById('dialog-prompt-input');
      const btnClose = document.getElementById('btn-dialog-close');
      const btnCancel = document.getElementById('btn-dialog-cancel');
      const btnConfirm = document.getElementById('btn-dialog-confirm');

      const submit = () => {
        const val = input ? input.value : '';
        btnConfirm.disabled = true;
        if (btnCancel) btnCancel.disabled = true;
        this._dismiss(val);
      };

      btnClose?.addEventListener('click', () => this._dismiss(null));
      btnCancel?.addEventListener('click', () => this._dismiss(null));
      btnConfirm?.addEventListener('click', submit);

      input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      });

      requestAnimationFrame(() => {
        if (input) {
          input.focus();
          input.select();
        }
      });
    });
  }

  alert({
    title = 'Alert',
    message = '',
    confirmText = 'OK',
    type = 'info',
    icon = 'info'
  } = {}) {
    this._ensureDom();
    this.lastFocusedElement = document.activeElement;

    return new Promise((resolve) => {
      this.activeResolver = () => resolve();

      const iconName = type === 'error' ? 'alert-circle' : icon;
      const iconHtml = getIcon(iconName, 18, 'dialog-icon');

      this.modalEl.innerHTML = `
        <div class="modal-dialog modal-dialog-sm" role="document">
          <div class="modal-header">
            <div class="modal-title" id="dialog-modal-title">
              <span class="modal-icon" style="${type === 'error' ? 'color: var(--color-danger);' : ''}">${iconHtml}</span>
              <span>${this._escape(title)}</span>
            </div>
            <button class="btn-close" id="btn-dialog-close" title="Close (Esc)">&times;</button>
          </div>
          <div class="modal-body">
            <p class="dialog-message" style="${type === 'error' ? 'color: var(--color-danger);' : ''}">${this._escape(message)}</p>
          </div>
          <div class="modal-footer">
            <button class="btn btn-sm btn-primary" id="btn-dialog-confirm">${this._escape(confirmText)}</button>
          </div>
        </div>
      `;

      openLayer(this.modalEl);

      const btnClose = document.getElementById('btn-dialog-close');
      const btnConfirm = document.getElementById('btn-dialog-confirm');

      btnClose?.addEventListener('click', () => this._dismiss());
      btnConfirm?.addEventListener('click', () => this._dismiss());

      requestAnimationFrame(() => {
        btnConfirm?.focus();
      });
    });
  }

  /**
   * Multi-field form dialog. Resolves with { [field.name]: value } or null when dismissed.
   * fields: [{ name, label, type: 'text'|'select'|'textarea', options: [{ value, label, disabled }],
   *            value, placeholder, help, required }]
   * validate(values) may return an error string to keep the dialog open.
   */
  form({
    title = 'Details',
    message = '',
    fields = [],
    confirmText = 'Save',
    cancelText = 'Cancel',
    icon = 'terminal',
    validate = null,
    onChange = null
  } = {}) {
    this._ensureDom();
    this.lastFocusedElement = document.activeElement;

    return new Promise((resolve) => {
      this.activeResolver = (val) => resolve(val && typeof val === 'object' ? val : null);

      const iconHtml = getIcon(icon, 18, 'dialog-icon');
      const fieldHtml = fields.map((f, idx) => {
        const id = `dialog-field-${idx}`;
        const label = `<label class="dialog-field-label" for="${id}">${this._escape(f.label || f.name)}${f.required ? ' <span class="req">*</span>' : ''}</label>`;
        const help = f.help ? `<div class="help-text" data-help-for="${this._escape(f.name)}">${this._escape(f.help)}</div>` : '';
        let control;
        if (f.type === 'select') {
          const opts = (f.options || []).map(o => {
            const sel = String(o.value) === String(f.value ?? '') ? 'selected' : '';
            const dis = o.disabled ? 'disabled' : '';
            return `<option value="${this._escape(String(o.value))}" ${sel} ${dis}>${this._escape(o.label)}</option>`;
          }).join('');
          control = `<select id="${id}" data-name="${this._escape(f.name)}" class="select-input">${opts}</select>`;
        } else if (f.type === 'textarea') {
          control = `<textarea id="${id}" data-name="${this._escape(f.name)}" class="textarea-input" rows="3" placeholder="${this._escape(f.placeholder || '')}">${this._escape(f.value || '')}</textarea>`;
        } else {
          control = `<input type="text" id="${id}" data-name="${this._escape(f.name)}" class="search-input dialog-text-input" placeholder="${this._escape(f.placeholder || '')}" value="${this._escape(f.value || '')}" />`;
        }
        return `<div class="dialog-field">${label}${control}${help}</div>`;
      }).join('');

      this.modalEl.innerHTML = `
        <div class="modal-dialog modal-dialog-sm" role="document">
          <div class="modal-header">
            <div class="modal-title" id="dialog-modal-title">
              <span class="modal-icon">${iconHtml}</span>
              <span>${this._escape(title)}</span>
            </div>
            <button class="btn-close" id="btn-dialog-close" title="Close (Esc)">&times;</button>
          </div>
          <div class="modal-body">
            ${message ? `<p class="dialog-message">${this._escape(message)}</p>` : ''}
            <div class="dialog-form">${fieldHtml}</div>
            <div class="dialog-error" id="dialog-form-error" style="display:none;"></div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-sm btn-secondary" id="btn-dialog-cancel">${this._escape(cancelText)}</button>
            <button class="btn btn-sm btn-primary" id="btn-dialog-confirm">${this._escape(confirmText)}</button>
          </div>
        </div>
      `;

      openLayer(this.modalEl);

      const controls = Array.from(this.modalEl.querySelectorAll('[data-name]'));
      const errorEl = document.getElementById('dialog-form-error');
      const btnClose = document.getElementById('btn-dialog-close');
      const btnCancel = document.getElementById('btn-dialog-cancel');
      const btnConfirm = document.getElementById('btn-dialog-confirm');

      const collect = () => {
        const values = {};
        for (const c of controls) values[c.dataset.name] = c.value;
        return values;
      };

      const showError = (msg) => {
        if (!errorEl) return;
        errorEl.textContent = msg || '';
        errorEl.style.display = msg ? 'block' : 'none';
      };

      const submit = () => {
        const values = collect();
        for (const f of fields) {
          if (f.required && !String(values[f.name] || '').trim()) {
            showError(`${f.label || f.name} is required.`);
            return;
          }
        }
        if (typeof validate === 'function') {
          const err = validate(values);
          if (err) {
            showError(err);
            return;
          }
        }
        btnConfirm.disabled = true;
        if (btnCancel) btnCancel.disabled = true;
        this._dismiss(values);
      };

      if (typeof onChange === 'function') {
        for (const c of controls) {
          c.addEventListener('change', () => onChange(collect(), this.modalEl));
        }
        onChange(collect(), this.modalEl);
      }

      btnClose?.addEventListener('click', () => this._dismiss(null));
      btnCancel?.addEventListener('click', () => this._dismiss(null));
      btnConfirm?.addEventListener('click', submit);
      for (const c of controls) {
        if (c.tagName === 'INPUT') {
          c.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          });
        }
      }

      requestAnimationFrame(() => {
        const first = controls[0];
        if (first) first.focus();
      });
    });
  }

  /**
   * Multi-step wizard dialog (Section 8 point 1).
   * steps: [{ title, body, fields?, icon? }]
   * Resolves with { finished: boolean, values: { [name]: value } }.
   * Esc, close button or Skip button resolves with { finished: false, values }.
   */
  steps({
    steps = [],
    finishText = 'Finish',
    skipText = 'Skip',
    icon = 'sparkles',
    skipStepIndex = null
  } = {}) {
    this._ensureDom();
    this.lastFocusedElement = document.activeElement;

    if (!Array.isArray(steps) || steps.length === 0) {
      return Promise.resolve({ finished: true, values: {} });
    }

    return new Promise((resolve) => {
      let currentIdx = 0;
      const accumulatedValues = {};

      this.activeResolver = (result) => {
        if (result && typeof result === 'object' && 'finished' in result) {
          resolve(result);
        } else {
          resolve({ finished: false, values: accumulatedValues });
        }
      };

      const collectValues = () => {
        for (const c of this.modalEl.querySelectorAll('[data-name]')) {
          accumulatedValues[c.dataset.name] = c.value;
        }
      };

      const handleSkipOrEsc = () => {
        collectValues();
        if (skipStepIndex !== null && currentIdx < skipStepIndex) {
          currentIdx = skipStepIndex;
          renderStep();
        } else {
          this._dismiss({ finished: false, values: accumulatedValues });
        }
      };

      this.customEscapeHandler = handleSkipOrEsc;

      if (this._stepKeyHandler) {
        document.removeEventListener('keydown', this._stepKeyHandler, true);
      }
      this._stepKeyHandler = (e) => {
        if (!isLayerOpen(this.modalEl)) return;
        if (e.key === 'Tab') {
          const focusable = Array.from(this.modalEl.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'));
          if (focusable.length > 0) {
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (e.shiftKey) {
              if (document.activeElement === first || !this.modalEl.contains(document.activeElement)) {
                e.preventDefault();
                last.focus();
              }
            } else {
              if (document.activeElement === last || !this.modalEl.contains(document.activeElement)) {
                e.preventDefault();
                first.focus();
              }
            }
          }
        }
      };
      document.addEventListener('keydown', this._stepKeyHandler, true);

      const renderStep = () => {
        const step = steps[currentIdx];
        const stepIcon = step.icon || icon;
        const iconHtml = getIcon(stepIcon, 18, 'dialog-icon');
        const fields = step.fields || [];

        const fieldHtml = fields.map((f, idx) => {
          const id = `dialog-step-field-${idx}`;
          const label = `<label class="dialog-field-label" for="${id}">${this._escape(f.label || f.name)}${f.required ? ' <span class="req">*</span>' : ''}</label>`;
          const help = f.help ? `<div class="help-text" data-help-for="${this._escape(f.name)}">${this._escape(f.help)}</div>` : '';
          let control;
          const curVal = accumulatedValues[f.name] !== undefined ? accumulatedValues[f.name] : f.value;
          if (f.type === 'select') {
            const opts = (f.options || []).map(o => {
              const sel = String(o.value) === String(curVal ?? '') ? 'selected' : '';
              const dis = o.disabled ? 'disabled' : '';
              return `<option value="${this._escape(String(o.value))}" ${sel} ${dis}>${this._escape(o.label)}</option>`;
            }).join('');
            control = `<select id="${id}" data-name="${this._escape(f.name)}" class="select-input">${opts}</select>`;
          } else {
            control = `<input type="text" id="${id}" data-name="${this._escape(f.name)}" class="search-input dialog-text-input" placeholder="${this._escape(f.placeholder || '')}" value="${this._escape(curVal || '')}" />`;
          }
          return `<div class="dialog-field">${label}${control}${help}</div>`;
        }).join('');

        const isLast = currentIdx === steps.length - 1;
        const nextLabel = isLast ? finishText : 'Next';

        const bodyHtml = step.body ? step.body.split(/\n\s*\n/).map((p, i) =>
          `<p class="dialog-message" style="${i === 0 ? 'margin-top:0;' : ''}white-space:pre-line;">${this._escape(p.trim())}</p>`
        ).join('') : '';

        this.modalEl.innerHTML = `
          <div class="modal-dialog modal-dialog-sm" role="document">
            <div class="modal-header">
              <div class="modal-title" id="dialog-modal-title">
                <span class="modal-icon">${iconHtml}</span>
                <span>${this._escape(step.title)}</span>
              </div>
              <button class="btn-close" id="btn-dialog-close" title="Skip (Esc)">&times;</button>
            </div>
            <div class="modal-body">
              <div class="dialog-step-badge" style="font-size:11px;color:var(--text-muted,#8e8e93);margin-bottom:8px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Step ${currentIdx + 1} of ${steps.length}</div>
              ${bodyHtml}
              ${fieldHtml ? `<div class="dialog-form">${fieldHtml}</div>` : ''}
            </div>
            <div class="modal-footer" style="display:flex;justify-content:space-between;">
              <button class="btn btn-sm btn-ghost" id="btn-dialog-skip" style="color:var(--text-muted);">${this._escape(skipText)}</button>
              <div style="display:flex;gap:8px;">
                ${currentIdx > 0 ? `<button class="btn btn-sm btn-secondary" id="btn-dialog-back">Back</button>` : ''}
                <button class="btn btn-sm btn-primary" id="btn-dialog-next">${this._escape(nextLabel)}</button>
              </div>
            </div>
          </div>
        `;

        const btnClose = this.modalEl.querySelector('#btn-dialog-close');
        const btnSkip = this.modalEl.querySelector('#btn-dialog-skip');
        const btnBack = this.modalEl.querySelector('#btn-dialog-back');
        const btnNext = this.modalEl.querySelector('#btn-dialog-next');

        btnClose?.addEventListener('click', handleSkipOrEsc);
        btnSkip?.addEventListener('click', handleSkipOrEsc);

        btnBack?.addEventListener('click', () => {
          collectValues();
          if (currentIdx > 0) {
            currentIdx--;
            renderStep();
          }
        });

        btnNext?.addEventListener('click', () => {
          collectValues();
          if (isLast) {
            this._dismiss({ finished: true, values: accumulatedValues });
          } else {
            currentIdx++;
            renderStep();
          }
        });

        requestAnimationFrame(() => {
          btnNext?.focus();
        });
      };

      openLayer(this.modalEl);
      renderStep();
    });
  }

  _escape(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
}

export const dialogService = new DialogService();
