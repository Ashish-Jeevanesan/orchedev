// server/ui_prefs_store.js
// BUG-030: UI preferences kept on the server, because the desktop page's origin (and its
// localStorage) changes at every launch. Only these keys, each strictly validated when
// written AND when read: index.html is served without a token and carries them in a <script>.

export const UI_PREF_KEYS = Object.freeze([
  'orchedev.theme',
  'orchedev.layout.v1',
  'orchedev.notifyApprovals',
  'orchedev.hint.shiftSelect',
  'orchedev.terminalOrder.v1'
]);

// Terminal ids (terminal_manager INSTANCE_ID_RE): primaries and instance ids alike.
const TERMINAL_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TERMINAL_ORDER_MAX = 100;

export const UI_PREF_MAX_BODY = 4096;

const PANES = ['sidebar', 'inspector'];
const BS = String.fromCharCode(92); // backslash
const LS = new RegExp(String.fromCharCode(0x2028), 'g');
const PS = new RegExp(String.fromCharCode(0x2029), 'g');

/** Returns the clean string to store, or null when the value is not allowed. */
export function validateUiPref(key, value) {
  if (typeof value !== 'string') return null;
  switch (key) {
    case 'orchedev.theme':
      return ['system', 'light', 'dark'].includes(value) ? value : null;
    case 'orchedev.notifyApprovals':
      return value === 'on' || value === 'off' ? value : null;
    case 'orchedev.hint.shiftSelect':
      return value === 'true' ? value : null;
    case 'orchedev.terminalOrder.v1': {
      let parsed;
      try { parsed = JSON.parse(value); } catch { return null; }
      if (!Array.isArray(parsed) || parsed.length > TERMINAL_ORDER_MAX) return null;
      const seen = new Set();
      for (const id of parsed) {
        if (typeof id !== 'string' || !TERMINAL_ID_RE.test(id) || seen.has(id)) return null;
        seen.add(id);
      }
      return JSON.stringify(parsed);
    }
    case 'orchedev.layout.v1': {
      let parsed;
      try { parsed = JSON.parse(value); } catch { return null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const clean = {};
      for (const [pane, v] of Object.entries(parsed)) {
        if (!PANES.includes(pane)) return null;
        if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
        const keys = Object.keys(v);
        if (keys.some((k) => k !== 'width' && k !== 'open')) return null;
        if (!Number.isInteger(v.width) || v.width < 0 || v.width > 4000) return null;
        if (typeof v.open !== 'boolean') return null;
        clean[pane] = { width: v.width, open: v.open };
      }
      return JSON.stringify(clean);
    }
    default:
      return null;
  }
}

/** The validated preferences currently stored (invalid stored values are dropped). */
export function readUiPrefs(store) {
  const out = {};
  if (!store) return out;
  for (const key of UI_PREF_KEYS) {
    const raw = store.getSetting(`ui.${key}`, null);
    const clean = raw === null || raw === undefined ? null : validateUiPref(key, raw);
    if (clean !== null) out[key] = clean;
  }
  return out;
}

/** `<script>` that seeds window.__ORCHEDEV_UI__, safe to place in HTML (no `<` survives). */
export function uiPrefsScriptTag(prefs) {
  // `<` can't close the script; U+2028/U+2029 are line breaks inside a JS string in old engines.
  const json = JSON.stringify(prefs)
    .replace(/</g, BS + 'u003c')
    .replace(LS, BS + 'u2028')
    .replace(PS, BS + 'u2029');
  return `<script>window.__ORCHEDEV_UI__=${json};</script>`;
}

/** Returns 'os-mac' for 'darwin', otherwise '' (BUG-043). */
export function platformHtmlClass(platform) {
  return platform === 'darwin' ? 'os-mac' : '';
}
