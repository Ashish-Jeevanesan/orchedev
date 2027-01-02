// Pointer drag-to-reorder for terminal tabs.
// Moves the existing tab button in the strip (no recreation), so listeners,
// ids and xterm containers elsewhere are untouched. No persistence: the
// caller decides what to do in onReorder() (read the new DOM order there).

const THRESHOLD_PX = 6;
const EDGE_PX = 28;
const MAX_AUTOSCROLL_PX = 14;
const CLICK_SUPPRESS_MS = 500;
const installed = new WeakMap();

export function installTabDrag(strip, onReorder) {
  if (!strip) return () => {};
  if (installed.has(strip)) return installed.get(strip);

  const doc = strip.ownerDocument || document;
  const win = doc.defaultView || window;
  const notify = typeof onReorder === 'function' ? onReorder : () => {};

  let pending = null; // pointer is down, threshold not yet crossed
  let drag = null; // threshold crossed, dragging
  let indicator = null;
  let suppressUntil = 0;
  let suppressTimer = 0;
  let lastDrag = null; // { term, at } for the post-drag dblclick guard

  const slideAnims = new WeakMap();
  const slideTimers = new WeakMap();
  const settleTimers = new WeakMap();

  const reducedMotion = () =>
    typeof win.matchMedia === 'function' &&
    win.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const isVisible = (el) =>
    !!el && !el.hidden && el.getClientRects().length > 0;

  const visibleTabs = () =>
    [...strip.querySelectorAll('.tab-btn[data-term]')].filter(isVisible);

  function cancelSlide(tab) {
    const anim = slideAnims.get(tab);
    if (anim) { try { anim.cancel(); } catch { /* already done */ } slideAnims.delete(tab); }
    const timer = slideTimers.get(tab);
    if (timer) { win.clearTimeout(timer); slideTimers.delete(tab); }
    if (tab.style && tab.dataset && tab.dataset.tabDragSlide) {
      tab.style.transition = '';
      tab.style.transform = '';
      delete tab.dataset.tabDragSlide;
    }
  }

  // FLIP: tab is already at its new layout spot; animate it from where it was.
  function slideTab(tab, fromLeft) {
    if (reducedMotion() || !tab.isConnected) return;
    const delta = fromLeft - tab.offsetLeft;
    if (!delta || Math.abs(delta) < 1) return;
    cancelSlide(tab);
    if (typeof tab.animate === 'function') {
      try {
        const anim = tab.animate(
          [{ transform: `translateX(${delta}px)` }, { transform: 'translateX(0px)' }],
          { duration: 160, easing: 'ease-out' }
        );
        slideAnims.set(tab, anim);
        return;
      } catch { /* fall through to the inline-style path */ }
    }
    tab.dataset.tabDragSlide = '1';
    tab.style.transition = 'none';
    tab.style.transform = `translateX(${delta}px)`;
    void tab.offsetWidth;
    tab.style.transition = 'transform 160ms ease-out';
    tab.style.transform = 'translateX(0px)';
    slideTimers.set(tab, win.setTimeout(() => {
      slideTimers.delete(tab);
      if (!tab.dataset.tabDragSlide) return;
      delete tab.dataset.tabDragSlide;
      tab.style.transition = '';
      tab.style.transform = '';
    }, 180));
  }

  function moveDraggedTo(refEl) {
    // refEl null means "to the end". Record neighbour layout first for FLIP.
    const prevLefts = new Map(
      visibleTabs().filter((t) => t !== drag.el).map((t) => [t, t.offsetLeft])
    );
    if (refEl) strip.insertBefore(drag.el, refEl);
    else strip.appendChild(drag.el);
    for (const [tab, left] of prevLefts) slideTab(tab, left);
  }

  function updateDrag(clientX) {
    if (!drag) return;
    if (!drag.el.isConnected) { finishDrag(false); return; }
    drag.lastX = clientX;

    const others = visibleTabs().filter((t) => t !== drag.el);
    const pointerContentX =
      clientX - drag.stripRectLeft + strip.scrollLeft - drag.borderLeft;

    let insertIdx = others.length;
    for (let i = 0; i < others.length; i++) {
      if (pointerContentX < others[i].offsetLeft + others[i].offsetWidth / 2) {
        insertIdx = i;
        break;
      }
    }
    const refEl = others[insertIdx] || null;
    const visible = visibleTabs();
    const currentNext = visible[visible.indexOf(drag.el) + 1] || null;
    if (refEl !== currentNext) moveDraggedTo(refEl);

    // Keep the tab under the pointer: layout spot may have just changed.
    const layoutLeft = drag.el.getBoundingClientRect().left - drag.translateX;
    drag.translateX = drag.startLayoutLeft + (clientX - drag.startX) - layoutLeft;
    drag.el.style.transform = `translate3d(${drag.translateX}px, 0, 0)`;

    if (indicator) {
      let x;
      if (refEl) x = refEl.offsetLeft - 2;
      else if (others.length) {
        const last = others[others.length - 1];
        x = last.offsetLeft + last.offsetWidth + 1;
      } else x = drag.el.offsetLeft - 2;
      indicator.style.left = `${x}px`;
      indicator.hidden = false;
    }
    for (const tab of others) tab.classList.toggle('tab-drop-target', tab === refEl);
  }

  function tick() {
    if (!drag) return;
    const rect = strip.getBoundingClientRect();
    let speed = 0;
    if (drag.lastX < rect.left + EDGE_PX) {
      speed = -MAX_AUTOSCROLL_PX * Math.min(1, (rect.left + EDGE_PX - drag.lastX) / EDGE_PX);
    } else if (drag.lastX > rect.right - EDGE_PX) {
      speed = MAX_AUTOSCROLL_PX * Math.min(1, (drag.lastX - (rect.right - EDGE_PX)) / EDGE_PX);
    }
    if (speed) {
      // A transformed button can extend scrollWidth beyond the actual tab row.
      const max = drag.maxScroll;
      strip.scrollLeft = Math.min(max, Math.max(0, strip.scrollLeft + speed));
    }
    updateDrag(drag.lastX);
    if (drag) drag.raf = win.requestAnimationFrame(tick);
  }

  function clearSuppress() {
    suppressUntil = 0;
    if (suppressTimer) { win.clearTimeout(suppressTimer); suppressTimer = 0; }
  }

  function armSuppress(term) {
    lastDrag = { term, at: Date.now() };
    clearSuppress();
    suppressUntil = Date.now() + CLICK_SUPPRESS_MS;
    suppressTimer = win.setTimeout(clearSuppress, CLICK_SUPPRESS_MS + 50);
  }

  function settle(el, fromX) {
    const settleTimer = settleTimers.get(el);
    if (settleTimer) { win.clearTimeout(settleTimer); settleTimers.delete(el); }
    if (reducedMotion() || !fromX || !el.isConnected) {
      el.style.transform = '';
      el.style.transition = '';
      return;
    }
    el.style.transition = 'transform 140ms ease-out';
    void el.offsetWidth;
    el.style.transform = 'translate3d(0, 0, 0)';
    settleTimers.set(el, win.setTimeout(() => {
      settleTimers.delete(el);
      el.style.transform = '';
      el.style.transition = '';
    }, 160));
  }

  function finishDrag(commit) {
    if (!drag) {
      pending = null;
      removeWindowListeners();
      return;
    }
    const el = drag.el;
    const translateX = drag.translateX;
    const startOrder = drag.startOrder;
    if (drag.raf) win.cancelAnimationFrame(drag.raf);
    drag = null;
    removeWindowListeners();

    cancelSlide(el);
    for (const tab of visibleTabs()) tab.classList.remove('tab-drop-target');
    if (indicator) { indicator.remove(); indicator = null; }
    el.classList.remove('tab-dragging');
    strip.classList.remove('tab-drag-active');

    if (!commit) {
      // Put the button back where it started, animating neighbours back.
      if (el.isConnected) {
        const prevLefts = new Map(
          visibleTabs().filter((t) => t !== el).map((t) => [t, t.offsetLeft])
        );
        const idx = startOrder.indexOf(el);
        const ref = idx >= 0 ? (startOrder[idx + 1] || null) : null;
        if (ref && ref.isConnected && strip.contains(ref)) strip.insertBefore(el, ref);
        else if (idx >= 0) strip.appendChild(el);
        el.style.transform = '';
        el.style.transition = '';
        for (const [tab, left] of prevLefts) slideTab(tab, left);
      }
    } else {
      settle(el, translateX);
    }

    armSuppress(el.dataset ? el.dataset.term : null);
    if (commit) {
      try { notify(); } catch { /* caller's callback must not break cleanup */ }
    }
  }

  function startDrag(e) {
    const el = pending.el;
    if (!el || !el.isConnected || !strip.contains(el)) {
      pending = null;
      removeWindowListeners();
      return;
    }
    const stripRect = strip.getBoundingClientRect();
    const borderLeft = parseFloat(win.getComputedStyle(strip).borderLeftWidth) || 0;
    drag = {
      el,
      id: pending.id,
      startX: pending.startX,
      startY: pending.startY,
      lastX: e.clientX,
      translateX: 0,
      raf: 0,
      stripRectLeft: stripRect.left,
      maxScroll: Math.max(0, strip.scrollWidth - strip.clientWidth),
      borderLeft,
      startLayoutLeft: stripRect.left + borderLeft + el.offsetLeft - strip.scrollLeft,
      startOrder: visibleTabs(),
    };
    pending = null;

    el.classList.add('tab-dragging');
    strip.classList.add('tab-drag-active');
    indicator = doc.createElement('div');
    indicator.className = 'tab-drop-indicator';
    indicator.hidden = true;
    indicator.setAttribute('aria-hidden', 'true');
    strip.appendChild(indicator);

    updateDrag(e.clientX);
    if (drag) drag.raf = win.requestAnimationFrame(tick);
  }

  function onPointerDown(e) {
    if (pending || drag) return;
    // A fresh press belongs to a new gesture, even immediately after Escape.
    clearSuppress();
    if (e.button !== undefined && e.button !== 0) return;
    if (e.isPrimary === false) return;
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const tab = target.closest('.tab-btn[data-term]');
    if (!tab || !strip.contains(tab)) return;
    // Close keeps its own click; rename lives on dblclick/contextmenu and is
    // untouched below the threshold because nothing is prevented yet.
    if (target.closest('.tab-close')) return;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!isVisible(tab)) return;

    pending = { el: tab, id: e.pointerId, startX: e.clientX, startY: e.clientY };
    win.addEventListener('pointermove', onPointerMove, { passive: false });
    win.addEventListener('pointerup', onPointerUp);
    win.addEventListener('pointercancel', onPointerCancel);
    win.addEventListener('keydown', onKeyDown, true);
    win.addEventListener('blur', onBlur);
  }

  function onPointerMove(e) {
    if (pending && e.pointerId === pending.id) {
      const moved = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
      if (moved < THRESHOLD_PX) return;
      startDrag(e);
      return;
    }
    if (drag && e.pointerId === drag.id) {
      e.preventDefault();
      updateDrag(e.clientX);
    }
  }

  function onPointerUp(e) {
    if (pending && e.pointerId === pending.id) {
      // Plain click: leave everything (switch, close, rename) to the click.
      pending = null;
      removeWindowListeners();
      return;
    }
    if (drag && e.pointerId === drag.id) {
      updateDrag(e.clientX);
      if (drag) finishDrag(true);
    }
  }

  function onPointerCancel(e) {
    if (pending && e.pointerId === pending.id) {
      pending = null;
      removeWindowListeners();
      return;
    }
    if (drag && e.pointerId === drag.id) finishDrag(false);
  }

  function onKeyDown(e) {
    if (e.key !== 'Escape') return;
    if (drag) { e.preventDefault(); finishDrag(false); }
    else if (pending) { pending = null; removeWindowListeners(); e.preventDefault(); }
  }

  function onBlur() {
    if (drag) finishDrag(false);
    else if (pending) { pending = null; removeWindowListeners(); }
  }

  function removeWindowListeners() {
    win.removeEventListener('pointermove', onPointerMove);
    win.removeEventListener('pointerup', onPointerUp);
    win.removeEventListener('pointercancel', onPointerCancel);
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('blur', onBlur);
  }

  // Capture phase: runs before the tab's own click handler, so a drag's
  // trailing click (target may be the strip itself) never switches tabs.
  function onClickCapture(e) {
    if (!suppressUntil) return;
    if (Date.now() > suppressUntil) { clearSuppress(); return; }
    e.preventDefault();
    e.stopPropagation();
    clearSuppress();
  }

  function onDblClickCapture(e) {
    if (!lastDrag || Date.now() - lastDrag.at >= CLICK_SUPPRESS_MS) return;
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const tab = target.closest('.tab-btn[data-term]');
    if (tab && tab.dataset.term === lastDrag.term) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onContextMenuCapture(e) {
    if (drag) e.preventDefault();
  }

  strip.addEventListener('pointerdown', onPointerDown);
  strip.addEventListener('click', onClickCapture, true);
  strip.addEventListener('dblclick', onDblClickCapture, true);
  strip.addEventListener('contextmenu', onContextMenuCapture, true);

  function uninstall() {
    if (drag) finishDrag(false);
    pending = null;
    removeWindowListeners();
    clearSuppress();
    if (indicator) { indicator.remove(); indicator = null; }
    strip.removeEventListener('pointerdown', onPointerDown);
    strip.removeEventListener('click', onClickCapture, true);
    strip.removeEventListener('dblclick', onDblClickCapture, true);
    strip.removeEventListener('contextmenu', onContextMenuCapture, true);
    installed.delete(strip);
  }

  installed.set(strip, uninstall);
  return uninstall;
}
