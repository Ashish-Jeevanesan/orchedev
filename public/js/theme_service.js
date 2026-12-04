// public/js/theme_service.js
// Manages workbench appearance mode: 'system' | 'light' | 'dark'.
// Persisted in localStorage key 'orchedev.theme'.
// Applied to <html data-theme="light|dark"> (absent or 'system' falls back to OS prefers-color-scheme).

const STORAGE_KEY = 'orchedev.theme';
const MODES = ['system', 'light', 'dark'];

export class ThemeService {
  constructor({
    storage = (typeof localStorage !== 'undefined' ? localStorage : null),
    root = (typeof document !== 'undefined' ? document.documentElement : null),
    matchMedia = (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? (q) => window.matchMedia(q) : null),
    onChange = null
  } = {}) {
    this.storage = storage;
    this.root = root;
    this.matchMedia = matchMedia;
    this.onChange = onChange;
    this._mediaQueryList = null;

    if (this.matchMedia) {
      try {
        this._mediaQueryList = this.matchMedia('(prefers-color-scheme: dark)');
        if (this._mediaQueryList && typeof this._mediaQueryList.addEventListener === 'function') {
          this._mediaQueryList.addEventListener('change', () => this._handleSystemChange());
        } else if (this._mediaQueryList && typeof this._mediaQueryList.addListener === 'function') {
          this._mediaQueryList.addListener(() => this._handleSystemChange());
        }
      } catch (e) {}
    }
  }

  get() {
    if (!this.storage) return 'system';
    const val = this.storage.getItem(STORAGE_KEY);
    return MODES.includes(val) ? val : 'system';
  }

  set(mode) {
    const next = MODES.includes(mode) ? mode : 'system';
    if (this.storage) {
      this.storage.setItem(STORAGE_KEY, next);
    }
    this.apply();
    if (typeof this.onChange === 'function') {
      this.onChange(next, this.effective());
    }
    return next;
  }

  cycle() {
    const current = this.get();
    const idx = MODES.indexOf(current);
    const next = MODES[(idx + 1) % MODES.length];
    return this.set(next);
  }

  effective() {
    const mode = this.get();
    if (mode === 'light' || mode === 'dark') return mode;
    if (this._mediaQueryList) {
      return this._mediaQueryList.matches ? 'dark' : 'light';
    }
    return 'light';
  }

  apply() {
    if (!this.root) return;
    const mode = this.get();
    if (mode === 'light' || mode === 'dark') {
      this.root.setAttribute('data-theme', mode);
    } else {
      this.root.removeAttribute('data-theme');
    }
  }

  _handleSystemChange() {
    if (this.get() === 'system' && typeof this.onChange === 'function') {
      this.onChange('system', this.effective());
    }
  }
}
