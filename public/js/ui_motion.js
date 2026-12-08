// D:\Ashish_P\AI-Tools\custom-OCT\public\js\ui_motion.js
// Fluid interaction primitives (after Apple's "Designing Fluid Interfaces"):
//  - critically damped springs that start from the live value and carry velocity (interruptible)
//  - 1:1 pane resizing with pointer capture, rubber-banding past limits, and velocity hand-off
//  - layered sheets that materialize in and mirror their path out

import { uiPrefs } from './ui_prefs.js';

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Apple's rubber-band function: the further past the bound, the less it follows. */
export function rubberband(overshoot, dimension, constant = 0.55) {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

/** Momentum projection (scroll-deceleration form) used to pick a resting target from a flick. */
export function project(velocityPxPerSec, decelerationRate = 0.998) {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

const activeSprings = new Map(); // key -> { cancel, value, velocity }

/**
 * Animate a scalar with a damped spring (Apple parameters: damping ratio + response).
 * Re-targeting the same key starts from the current value AND velocity, so motion never jumps.
 */
export function springTo(key, { from, to, velocity = 0, damping = 1, response = 0.35, onUpdate, onComplete }) {
  const existing = activeSprings.get(key);
  let x = existing ? existing.value : from;
  let v = existing ? existing.velocity : (Number.isFinite(velocity) ? velocity : 0);
  if (existing) existing.cancel();
  // Synthetic or very fast flicks can report absurd velocities; keep the hand-off physical
  v = Math.max(-6000, Math.min(6000, v));

  if (prefersReducedMotion()) {
    onUpdate(to);
    activeSprings.delete(key);
    if (onComplete) onComplete();
    return () => {};
  }

  const stiffness = Math.pow((2 * Math.PI) / response, 2);
  const damp = (4 * Math.PI * damping) / response;
  let last = performance.now();
  let raf = 0;
  let cancelled = false;
  let watchdog = 0;

  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    cancelAnimationFrame(raf);
    clearTimeout(watchdog);
    onUpdate(to);
    if (activeSprings.get(key) === state) activeSprings.delete(key);
    if (onComplete) onComplete();
  };

  const state = {
    value: x,
    velocity: v,
    cancel: () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      clearTimeout(watchdog);
    }
  };
  activeSprings.set(key, state);
  // If frames are throttled (background window), still land on the target
  watchdog = setTimeout(finish, Math.max(900, response * 4000));

  const step = (now) => {
    if (cancelled) return;
    let dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    // Sub-step for stability at low frame rates
    while (dt > 0) {
      const h = Math.min(dt, 1 / 240);
      const force = -stiffness * (x - to) - damp * v;
      v += force * h;
      x += v * h;
      dt -= h;
    }
    state.value = x;
    state.velocity = v;
    if (Math.abs(x - to) < 0.3 && Math.abs(v) < 8) {
      finish();
      return;
    }
    onUpdate(x);
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  return state.cancel;
}

export function stopSpring(key) {
  const s = activeSprings.get(key);
  if (s) {
    s.cancel();
    activeSprings.delete(key);
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Layered sheets (dialogs): materialize in, mirror out
// ──────────────────────────────────────────────────────────────────────────

export function openLayer(el) {
  if (!el) return;
  if (el._layerTimer) {
    clearTimeout(el._layerTimer);
    el._layerTimer = null;
  }
  el.classList.remove('is-closing');
  el.style.display = 'flex';
  // Next frame: apply the open state so the transition runs from the closed pose
  requestAnimationFrame(() => {
    requestAnimationFrame(() => el.classList.add('is-open'));
  });
}

export function closeLayer(el, onHidden = null) {
  if (!el || el.style.display === 'none') {
    if (onHidden) onHidden();
    return;
  }
  el.classList.remove('is-open');
  el.classList.add('is-closing');
  if (el._layerTimer) clearTimeout(el._layerTimer);
  el._layerTimer = setTimeout(() => {
    el._layerTimer = null;
    el.classList.remove('is-closing');
    el.style.display = 'none';
    if (onHidden) onHidden();
  }, prefersReducedMotion() ? 120 : 190);
}

export function isLayerOpen(el) {
  return !!el && el.style.display === 'flex' && !el.classList.contains('is-closing');
}

// ──────────────────────────────────────────────────────────────────────────
// Workbench layout: resizable + collapsible side panes
// ──────────────────────────────────────────────────────────────────────────

const STORE_KEY = 'orchedev.layout.v1';

function loadLayout() {
  try {
    return JSON.parse(uiPrefs.getItem(STORE_KEY) || '{}') || {};
  } catch (e) {
    return {};
  }
}

function saveLayout(data) {
  try {
    uiPrefs.setItem(STORE_KEY, JSON.stringify(data));
  } catch (e) {}
}

export class LayoutController {
  constructor({ onLayoutChange = null } = {}) {
    this.layout = document.getElementById('workbench-layout');
    this.onLayoutChange = onLayoutChange;
    this.saved = loadLayout();
    this.panes = {
      sidebar: {
        el: document.getElementById('sidebar-pane'),
        resizer: document.getElementById('resizer-sidebar'),
        toggle: document.getElementById('btn-toggle-sidebar'),
        cssVar: '--sidebar-w-live',
        side: 'left',
        min: 260,
        max: 520,
        def: 320
      },
      inspector: {
        el: document.getElementById('inspector-pane'),
        resizer: document.getElementById('resizer-inspector'),
        toggle: document.getElementById('btn-toggle-inspector'),
        cssVar: '--inspector-w-live',
        side: 'right',
        min: 300,
        max: 640,
        def: 380
      }
    };
    for (const [name, p] of Object.entries(this.panes)) {
      const saved = this.saved[name] || {};
      p.width = Math.min(p.max, Math.max(p.min, Number(saved.width) || p.def));
      p.open = saved.open !== false;
      p.current = p.open ? p.width : 0;
    }
    this.compact = false;
  }

  init() {
    if (!this.layout) return;
    document.body.classList.add('no-transition');
    requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('no-transition')));
    this._updateCompact(true);
    for (const [name, p] of Object.entries(this.panes)) {
      this._apply(name, p.current);
      this._syncToggle(name);
      this._bindResizer(name);
      p.toggle?.addEventListener('click', () => this.toggle(name));
    }

    window.addEventListener('resize', () => this._updateCompact(false));
    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === 'b') {
        e.preventDefault();
        this.toggle('sidebar');
      } else if (key === 'i' && !e.target.closest('textarea, input')) {
        e.preventDefault();
        this.toggle('inspector');
      }
    });
  }

  _updateCompact(initial) {
    const compact = window.innerWidth < 1180;
    if (compact === this.compact && !initial) return;
    this.compact = compact;
    document.body.classList.toggle('layout-compact', compact);
    const insp = this.panes.inspector;
    if (compact) {
      // Inspector floats over the terminal; its grid column collapses
      stopSpring('pane:inspector');
      this.layout.style.setProperty(insp.cssVar, '0px');
      if (initial) insp.open = false;
      insp.el.classList.toggle('is-collapsed', !insp.open);
    } else {
      insp.current = insp.open ? insp.width : 0;
      this._apply('inspector', insp.current);
    }
    this._syncToggle('inspector');
    this._notify();
  }

  _apply(name, width) {
    const p = this.panes[name];
    p.current = width;
    if (name === 'inspector' && this.compact) return;
    this.layout.style.setProperty(p.cssVar, `${Math.max(0, width)}px`);
    p.resizer?.style.setProperty('visibility', width < 4 ? 'hidden' : '');
  }

  _syncToggle(name) {
    const p = this.panes[name];
    if (p.toggle) p.toggle.setAttribute('aria-pressed', String(p.open));
  }

  _persist() {
    const out = {};
    for (const [name, p] of Object.entries(this.panes)) out[name] = { width: Math.round(p.width), open: p.open };
    saveLayout(out);
  }

  _notify() {
    // Let xterm re-fit after geometry settles
    window.dispatchEvent(new Event('resize'));
    if (typeof this.onLayoutChange === 'function') this.onLayoutChange();
  }

  isOpen(name) {
    return this.panes[name].open;
  }

  show(name) {
    if (!this.panes[name].open) this.toggle(name, true);
  }

  toggle(name, force = null) {
    const p = this.panes[name];
    const open = force === null ? !p.open : !!force;
    if (open === p.open) return;
    p.open = open;
    this._syncToggle(name);
    this._persist();

    if (name === 'inspector' && this.compact) {
      p.el.classList.toggle('is-collapsed', !open);
      return;
    }

    if (open) p.el.classList.remove('is-collapsed');
    // Interruptible: re-toggling mid-flight starts from the live width and velocity
    springTo(`pane:${name}`, {
      from: p.current,
      to: open ? p.width : 0,
      damping: 1,
      response: 0.34,
      onUpdate: (w) => this._apply(name, w),
      onComplete: () => {
        if (!p.open) p.el.classList.add('is-collapsed');
        this._notify();
      }
    });
  }

  _bindResizer(name) {
    const p = this.panes[name];
    const handle = p.resizer;
    if (!handle) return;

    let startX = 0;
    let startW = 0;
    let history = [];
    let dragging = false;
    let fitTimer = null;

    // The pane can never take more than ~36% of the window (mirrors the CSS cap)
    const maxFor = () => Math.max(p.min, Math.min(p.max, Math.floor(window.innerWidth * 0.36)));

    const widthFor = (clientX) => {
      const dx = clientX - startX;
      const raw = p.side === 'left' ? startW + dx : startW - dx;
      const max = maxFor();
      if (raw < p.min) return p.min - rubberband(p.min - raw, p.min);
      if (raw > max) return max + rubberband(raw - max, max);
      return raw;
    };

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !p.open) return;
      if (name === 'inspector' && this.compact) return;
      stopSpring(`pane:${name}`);
      handle.setPointerCapture(e.pointerId);
      dragging = true;
      startX = e.clientX;
      startW = Math.min(p.current, maxFor());
      history = [{ x: e.clientX, t: performance.now() }];
      handle.classList.add('is-dragging');
      document.body.classList.add('is-resizing');
      e.preventDefault();
    });

    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const w = widthFor(e.clientX);
      this._apply(name, w); // 1:1 with the pointer, respecting the grab offset
      history.push({ x: e.clientX, t: performance.now() });
      if (history.length > 6) history.shift();
      if (!fitTimer) {
        fitTimer = setTimeout(() => {
          fitTimer = null;
          window.dispatchEvent(new Event('resize'));
        }, 60);
      }
    });

    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing');
      try { handle.releasePointerCapture(e.pointerId); } catch (err) {}

      // Release velocity (px/s) in width space
      let velocity = 0;
      if (history.length >= 2) {
        const a = history[0];
        const b = history[history.length - 1];
        const dt = Math.max(1, b.t - a.t) / 1000;
        velocity = ((b.x - a.x) / dt) * (p.side === 'left' ? 1 : -1);
      }
      const target = Math.min(maxFor(), Math.max(p.min, p.current));
      p.width = target;
      this._persist();
      // Hand the gesture's velocity to the spring so there is no seam
      springTo(`pane:${name}`, {
        from: p.current,
        to: target,
        velocity,
        damping: 1,
        response: 0.3,
        onUpdate: (w) => this._apply(name, w),
        onComplete: () => this._notify()
      });
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);

    // Double-click restores the default width
    handle.addEventListener('dblclick', () => {
      p.width = p.def;
      this._persist();
      springTo(`pane:${name}`, {
        from: p.current,
        to: p.def,
        onUpdate: (w) => this._apply(name, w),
        onComplete: () => this._notify()
      });
    });

    // Keyboard resizing for accessibility
    handle.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const delta = (e.shiftKey ? 48 : 16) * dir * (p.side === 'left' ? 1 : -1);
      p.width = Math.min(p.max, Math.max(p.min, p.width + delta));
      this._persist();
      springTo(`pane:${name}`, {
        from: p.current,
        to: p.width,
        onUpdate: (w) => this._apply(name, w),
        onComplete: () => this._notify()
      });
    });
  }
}
