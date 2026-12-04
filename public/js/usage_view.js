// public/js/usage_view.js
// Header meters for plan usage per provider (Claude, Codex, Gemini). Limits belong to an
// account, so terminals of the same CLI share one meter.

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function level(pct) {
  if (pct === null || pct === undefined) return 'unknown';
  if (pct >= 90) return 'critical';
  if (pct >= 70) return 'warn';
  return 'ok';
}

export function formatReset(ms, now = Date.now()) {
  if (!ms) return '';
  const diff = ms - now;
  if (diff <= 0) return 'resetting now';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `resets in ${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `resets in ${hours} h ${mins % 60} min`;
  return `resets ${new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
}

const ORDER = ['claude', 'codex', 'gemini'];

export class UsageView {
  constructor({ containerId = 'usage-pills' } = {}) {
    this.el = typeof document !== 'undefined' ? document.getElementById(containerId) : null;
    this.snapshot = { providers: {}, context: {} };
    this.timer = null;
  }

  init() {
    // Refresh the "resets in" text every minute without new data
    this.timer = setInterval(() => this.render(), 60000);
  }

  update(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    this.snapshot = { providers: snapshot.providers || {}, context: snapshot.context || {} };
    this.render();
  }

  contextFor(terminalId) {
    return (this.snapshot.context || {})[terminalId] || null;
  }

  render() {
    if (!this.el) return;
    const providers = this.snapshot.providers || {};
    const keys = Object.keys(providers).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    if (keys.length === 0) {
      this.el.innerHTML = '';
      this.el.hidden = true;
      return;
    }
    this.el.hidden = false;
    this.el.innerHTML = keys.map((key) => {
      const p = providers[key];
      const windows = (p.windows || []).filter(w => w.pct !== null && w.pct !== undefined);
      if (windows.length === 0) return '';
      const worst = Math.max(...windows.map(w => (w.reset ? 0 : w.pct)));
      const tip = [
        `${p.label} plan usage${p.estimate ? ' (estimate)' : ''}`,
        ...windows.map(w => {
          if (w.reset) {
            return `${w.label}: 0% used (reset, waiting for new data)`;
          }
          return `${w.label}: ${Math.round(w.pct)}% used${w.used !== undefined ? ` (${w.used} of ${w.limit} requests)` : ''}${w.resetsAt ? `, ${formatReset(w.resetsAt)}` : ''}`;
        }),
        p.source ? `Source: ${p.source}` : '',
        p.updatedAt ? `Updated ${new Date(p.updatedAt).toLocaleTimeString()}` : ''
      ].filter(Boolean).join('\n');
      const meters = windows.map((w) => {
        const pctVal = w.reset ? 0 : w.pct;
        return `
        <span class="usage-meter usage-${level(pctVal)}">
          <span class="usage-window">${esc(w.label)}</span>
          <span class="usage-bar" aria-hidden="true"><span class="usage-fill" style="width:${Math.max(2, Math.min(100, pctVal))}%"></span></span>
          <span class="usage-pct">${p.estimate ? '~' : ''}${Math.round(pctVal)}%</span>
        </span>`;
      }).join('');
      return `<div class="pill usage-pill usage-${level(worst)}" data-provider="${esc(key)}" title="${esc(tip)}" role="img" aria-label="${esc(tip.replace(/\n/g, '. '))}">
        <span class="pill-label">${esc(p.label)}</span>${meters}
      </div>`;
    }).join('');
  }
}
