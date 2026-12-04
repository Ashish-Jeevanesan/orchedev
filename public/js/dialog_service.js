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
        this._dismiss(null);
      }
    });
  }

  _dismiss(value) {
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

  _escape(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
}

export const dialogService = new DialogService();
