// public/js/ui_prefs.js
// Storage adapter for UI preferences (BUG-030).
// Persists preferences to the server so they survive dynamic port changes in desktop WebView2,
// while keeping localStorage synchronized for browser mode.

const HANDLED_KEYS = new Set([
  'orchedev.theme',
  'orchedev.layout.v1',
  'orchedev.notifyApprovals',
  'orchedev.hint.shiftSelect',
  'orchedev.terminalOrder.v1'
]);

class UiPrefs {
  constructor() {
    this._token = null;
    this._cache = new Map();
    this._pendingTimers = new Map();
    this._queuedWrites = new Map();

    // Synchronously seed from server-injected state if present
    const serverSeed = typeof window !== 'undefined' && window.__ORCHEDEV_UI__;
    if (serverSeed && typeof serverSeed === 'object') {
      for (const [k, v] of Object.entries(serverSeed)) {
        if (HANDLED_KEYS.has(k) && v !== null && v !== undefined) {
          this._cache.set(k, String(v));
        }
      }
    }

    // For any handled key not provided by the server, fall back to localStorage
    if (typeof localStorage !== 'undefined') {
      for (const k of HANDLED_KEYS) {
        if (!this._cache.has(k)) {
          try {
            const localVal = localStorage.getItem(k);
            if (localVal !== null && localVal !== undefined) {
              this._cache.set(k, localVal);
            }
          } catch {}
        }
      }
    }
  }

  getItem(key) {
    if (!HANDLED_KEYS.has(key)) {
      if (typeof localStorage !== 'undefined') {
        try { return localStorage.getItem(key); } catch {}
      }
      return null;
    }
    if (this._cache.has(key)) {
      return this._cache.get(key);
    }
    if (typeof localStorage !== 'undefined') {
      try {
        const localVal = localStorage.getItem(key);
        if (localVal !== null && localVal !== undefined) {
          this._cache.set(key, localVal);
          return localVal;
        }
      } catch {}
    }
    return null;
  }

  setItem(key, value) {
    if (!HANDLED_KEYS.has(key)) {
      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem(key, String(value)); } catch {}
      }
      return;
    }

    const strVal = String(value);
    this._cache.set(key, strVal);

    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem(key, strVal); } catch {}
    }

    this._queueServerWrite(key, strVal);
  }

  removeItem(key) {
    if (!HANDLED_KEYS.has(key)) {
      if (typeof localStorage !== 'undefined') {
        try { localStorage.removeItem(key); } catch {}
      }
      return;
    }

    this._cache.delete(key);
    if (typeof localStorage !== 'undefined') {
      try { localStorage.removeItem(key); } catch {}
    }
  }

  setToken(token) {
    this._token = token;

    // Flush any pending queued writes
    if (this._queuedWrites.size > 0) {
      for (const [k, v] of this._queuedWrites.entries()) {
        this._sendWrite(k, v);
      }
      this._queuedWrites.clear();
    }

    // Migration: for each handled key the server did NOT have in __ORCHEDEV_UI__,
    // but localStorage has a valid value, upload it once.
    const serverSeed = (typeof window !== 'undefined' && window.__ORCHEDEV_UI__) || {};
    if (typeof localStorage !== 'undefined') {
      for (const k of HANDLED_KEYS) {
        if (!(k in serverSeed)) {
          try {
            const localVal = localStorage.getItem(k);
            if (localVal !== null && localVal !== undefined && localVal !== '') {
              this._sendWrite(k, localVal);
            }
          } catch {}
        }
      }
    }
  }

  _queueServerWrite(key, value) {
    if (!this._token) {
      this._queuedWrites.set(key, value);
      return;
    }

    if (this._pendingTimers.has(key)) {
      clearTimeout(this._pendingTimers.get(key));
    }

    const timer = setTimeout(() => {
      this._pendingTimers.delete(key);
      this._sendWrite(key, value);
    }, 300);

    this._pendingTimers.set(key, timer);
  }

  _sendWrite(key, value) {
    if (!this._token) return;
    try {
      fetch('/api/ui-prefs', {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': this._token
        },
        body: JSON.stringify({ key, value })
      }).catch(() => {});
    } catch {}
  }
}

export const uiPrefs = new UiPrefs();
