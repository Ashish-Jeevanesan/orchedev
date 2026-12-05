// tests/test_terminal_scroll_follow.js
// Verification suite for BUG-016: Terminal scroll decoupling, follow mode, and New Output pill.

import xtermPkg from '@xterm/xterm';
const { Terminal } = xtermPkg;

let passed = 0;
let failed = 0;

function assert(condition, desc) {
  if (condition) {
    console.log(`  [PASS] ${desc}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${desc}`);
    failed++;
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Test harness mirroring TerminalViewController follow mode & output logic
class TerminalFollowHarness {
  constructor(options = {}) {
    this.term = new Terminal({
      rows: options.rows || 15,
      cols: options.cols || 60,
      ...(options.scrollback ? { scrollback: options.scrollback } : {}),
      scrollOnUserInput: true
    });
    this.follow = true;
    this.pillVisible = false;

    this.term.onScroll(() => {
      const atBottom = this.isAtBottom();
      this.follow = atBottom;
      if (atBottom) {
        this.pillVisible = false;
      }
    });

    this.customKeyHandler = (e) => {
      if (e.type === 'keydown' && e.key === 'End' && !e.ctrlKey && !e.altKey && !e.metaKey
          && (this.follow === false || !this.isAtBottom())) {
        this.scrollToBottomAndFollow();
        return false;
      }
      return true;
    };
    this.term.attachCustomKeyEventHandler(this.customKeyHandler);
  }

  isAtBottom() {
    if (!this.term?.buffer?.active) return true;
    const buf = this.term.buffer.active;
    return buf.viewportY >= buf.baseY - 1;
  }

  showPill() {
    if (this.follow === false) {
      this.pillVisible = true;
    }
  }

  hidePill() {
    this.pillVisible = false;
  }

  scrollToBottomAndFollow() {
    this.follow = true;
    this.hidePill();
    this.term.scrollToBottom();
  }

  // The decoupled write handler implemented in ws.onmessage
  writeOutput(data) {
    return new Promise((resolve) => {
      const wasAtBottom = this.isAtBottom() && this.follow !== false;

      this.term.write(data, () => {
        if (wasAtBottom) {
          this.term.scrollToBottom();
          this.follow = true;
          this.hidePill();
        } else {
          this.showPill();
        }
        resolve();
      });
    });
  }

  // Simulates user wheel scroll up
  userScrollUp(lines) {
    this.follow = false;
    this.term.scrollLines(-lines);
  }

  // Simulates tab switch away and back
  simulateTabSwitch() {
    const wasAtBottom = this.isAtBottom() && this.follow !== false;
    const prevViewportY = this.term.buffer?.active?.viewportY;
    // Simulate layout fit or re-render
    if (wasAtBottom) {
      this.term.scrollToBottom();
    } else if (typeof prevViewportY === 'number') {
      this.term.scrollToLine(prevViewportY);
    }
  }

  // Simulates window resize
  simulateResize(newCols, newRows) {
    const wasAtBottom = this.isAtBottom() && this.follow !== false;
    const prevViewportY = this.term.buffer?.active?.viewportY;
    this.term.resize(newCols, newRows);
    if (wasAtBottom) {
      this.term.scrollToBottom();
    } else if (typeof prevViewportY === 'number') {
      this.term.scrollToLine(prevViewportY);
    }
  }
}

async function runTests() {
  console.log('===============================================================');
  console.log('  Testing Terminal Scroll Follow & Decoupling (BUG-016)');
  console.log('===============================================================');

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Initial output and baseline at bottom
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 1] Initial buffer creation and bottom pinning');
  const h = new TerminalFollowHarness({ rows: 10, cols: 50 });

  // Fill buffer with 60 lines so scrollback exists
  for (let i = 0; i < 60; i++) {
    await h.writeOutput(`Initial log line ${i + 1}\r\n`);
  }
  await delay(20);

  assert(h.isAtBottom() === true, 'Initially at bottom after 60 lines');
  assert(h.follow === true, 'follow is true by default');
  assert(h.pillVisible === false, 'Pill is hidden while at bottom');
  const initialBaseY = h.term.buffer.active.baseY;
  const initialViewportY = h.term.buffer.active.viewportY;
  assert(initialViewportY === initialBaseY, 'viewportY equals baseY at bottom');

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Streamed chunks when at bottom keep viewport pinned to bottom
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 2] Output streaming while at bottom follows continuously');
  for (let i = 0; i < 20; i++) {
    await h.writeOutput(`Bottom stream chunk ${i + 1}\r\n`);
  }
  await delay(20);

  assert(h.term.buffer.active.baseY > initialBaseY, 'baseY advanced with new output');
  assert(h.term.buffer.active.viewportY === h.term.buffer.active.baseY, 'viewportY followed baseY to bottom');
  assert(h.follow === true, 'follow mode remained active');
  assert(h.pillVisible === false, 'Pill remained hidden while following at bottom');

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Viewport scrolled up: 30 streamed chunks do NOT move viewportY
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 3] Viewport scrolled up: 30 streamed chunks do not move viewportY');
  // Scroll up by 40 lines
  h.userScrollUp(40);
  await delay(20);

  const scrolledViewportY = h.term.buffer.active.viewportY;
  assert(h.isAtBottom() === false, 'isAtBottom is false after scrolling up');
  assert(h.follow === false, 'follow is false after scrolling up');
  assert(scrolledViewportY < h.term.buffer.active.baseY - 10, 'Viewport is scrolled significantly above bottom');

  // Stream 30 chunks containing regular output, timer updates, and spinner sequences (\x1b[1A\x1b[2K)
  for (let i = 0; i < 30; i++) {
    if (i % 3 === 0) {
      // Simulate Claude Code thinking spinner redraw: cursor up 1 line, clear line, rewrite
      await h.writeOutput(`\x1b[1A\x1b[2KThinking... (${i + 1}s)\r\n`);
    } else {
      await h.writeOutput(`Agent work streaming token chunk #${i + 1}\r\n`);
    }
  }
  await delay(30);

  assert(h.term.buffer.active.viewportY === scrolledViewportY, `viewportY remained rock-solid at ${scrolledViewportY} across all 30 chunks`);
  assert(h.pillVisible === true, 'Pill is visible because new output arrived while scrolled up');
  assert(h.follow === false, 'follow remained false during output streaming');

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Pill dismissal and resuming follow (click, End key, scroll to bottom)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 4] Pill dismissal & returning to bottom');

  // 4a. Click pill / scrollToBottomAndFollow()
  h.scrollToBottomAndFollow();
  await delay(20);
  assert(h.isAtBottom() === true, 'Returned to bottom after scrollToBottomAndFollow()');
  assert(h.follow === true, 'follow restored to true');
  assert(h.pillVisible === false, 'Pill hidden after clicking / resuming follow');

  // 4b. Scroll up again and test End key
  h.userScrollUp(30);
  await h.writeOutput('More background output while scrolled up\r\n');
  await delay(20);
  assert(h.pillVisible === true, 'Pill appeared again upon new output');

  // Trigger End key event
  const keyHandled = h.customKeyHandler({ type: 'keydown', key: 'End' }) === false;
  await delay(20);
  assert(keyHandled === true, 'End key handled by customKeyEventHandler');
  assert(h.isAtBottom() === true, 'End key returned viewport to bottom');
  assert(h.follow === true, 'End key restored follow = true');
  assert(h.pillVisible === false, 'End key dismissed pill');

  // 4c. Scroll up again and test manual scroll to bottom
  h.userScrollUp(25);
  await h.writeOutput('Background output for manual scroll test\r\n');
  await delay(20);
  assert(h.pillVisible === true, 'Pill visible');
  h.term.scrollToBottom();
  await delay(20);
  assert(h.isAtBottom() === true, 'Manual scroll to bottom reached bottom');
  assert(h.follow === true, 'onScroll handler reset follow = true at bottom');
  assert(h.pillVisible === false, 'onScroll handler hid pill at bottom');

  // 4d. At the bottom, End belongs to the CLI (end-of-line), not to scrolling
  const endAtBottom = h.customKeyHandler({ type: 'keydown', key: 'End' });
  assert(endAtBottom === true, 'End at the bottom is passed through to the terminal');
  const ctrlEnd = (() => { h.userScrollUp(5); return h.customKeyHandler({ type: 'keydown', key: 'End', ctrlKey: true }); })();
  assert(ctrlEnd === true, 'Ctrl+End is not captured');
  h.scrollToBottomAndFollow();

  // 4e. Full scrollback: the line being read stays on screen while old lines are trimmed
  {
    const t = new TerminalFollowHarness({ rows: 10, cols: 40, scrollback: 50 });
    for (let i = 0; i < 100; i++) await t.writeOutput(`line ${i}\r\n`);
    t.userScrollUp(20);
    const buf = t.term.buffer.active;
    const topBefore = buf.getLine(buf.viewportY).translateToString(true);
    for (let i = 100; i < 130; i++) await t.writeOutput(`line ${i}\r\n\x1b[1A\x1b[2Kspin ${i}\r\n`);
    const topAfter = buf.getLine(buf.viewportY).translateToString(true);
    assert(topAfter === topBefore, `Full scrollback: top line stays "${topBefore}" (got "${topAfter}")`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 5. Tab switch away and back preserves viewportY when not following
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 5] Tab switch preserves viewportY');
  h.userScrollUp(35);
  await delay(20);
  const preTabSwitchY = h.term.buffer.active.viewportY;
  assert(h.follow === false, 'Scrolled up before tab switch');

  // Tab switch away and back
  h.simulateTabSwitch();
  await delay(20);
  assert(h.term.buffer.active.viewportY === preTabSwitchY, `Tab switch preserved viewportY at ${preTabSwitchY}`);

  // Background output arrives while still in tab
  await h.writeOutput('Background message after tab switch\r\n');
  await delay(20);
  assert(h.term.buffer.active.viewportY === preTabSwitchY, 'Output after tab switch does not move viewportY');
  assert(h.pillVisible === true, 'Pill visible after output arrives in preserved tab view');

  // ──────────────────────────────────────────────────────────────────────────
  // 6. Resize preserves viewportY when not following
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 6] Resize preserves viewportY');
  const preResizeY = h.term.buffer.active.viewportY;
  h.simulateResize(55, 12);
  await delay(20);
  // Viewport should not be yanked to bottom on resize
  assert(h.term.buffer.active.viewportY < h.term.buffer.active.baseY - 5, 'Resize did not yank viewport to bottom');

  // Reset back to bottom for final clean state
  h.scrollToBottomAndFollow();
  await delay(20);
  assert(h.isAtBottom() === true, 'Final reset to bottom confirmed');

  console.log('\n===============================================================');
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('===============================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error('Test suite uncaught error:', e);
  process.exit(1);
});
