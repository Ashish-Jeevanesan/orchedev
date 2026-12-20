// tests/test_onboarding_ui.js
// End-to-end CDP integration tests for the onboarding welcome wizard,
// guided coach-mark tour, and What's New modal (Section 8 point 16c).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WorkbenchServer } from '../server/server.js';
import { makeTempHome } from './helpers/temp_home.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${desc}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`);
  }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function findBrowser() {
  const env = process.env.CHROME_PATH;
  if (env && fs.existsSync(env)) return env;
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const candidates = process.platform === 'win32' ? [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

async function waitForJson(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch (e) {}
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${url}`);
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    this.ws.onmessage = (e) => {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString());
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      } else {
        for (const h of this.handlers) h(m);
      }
    };
  }
  open() {
    return new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = rej;
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res) => {
      this.pending.set(id, res);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result && r.result.result ? r.result.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch (e) {}
  }
}

async function main() {
  console.log('\n===============================================================');
  console.log('  Testing Onboarding UI (CDP Headless Browser)');
  console.log('===============================================================\n');

  const browser = findBrowser();
  if (!browser) {
    if (process.env.REQUIRE_BROWSER === '1') {
      assert(false, 'A Chrome/Edge browser is required for UI tests');
    } else {
      console.log('  [SKIP] No Chrome/Edge found (set REQUIRE_BROWSER=1 to fail)');
    }
    return;
  }

  const { homeDir, cleanup } = makeTempHome('onboard_ui_');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard_ui_work_'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard_ui_prof_'));
  const dbPath = path.join(work, 'onboarding_ui.db');

  const currentVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const stubPath = path.join(ROOT, 'tests', 'helpers', 'stub_cli.mjs');

  const server = new WorkbenchServer({
    cwd: work,
    port: 0,
    homeDir,
    blankStart: false,
    dbPath,
    cliOverrides: { claude: stubPath, gemini: stubPath }
  });

  // Pre-seed an active workspace so that layout and panes are populated
  const wsRecord = { id: 'ws-onboard', name: 'Onboard WS', rootDir: work, createdAt: Date.now(), updatedAt: Date.now() };
  server.store.saveWorkspace(wsRecord);
  server.store.setActiveWorkspace('ws-onboard');
  server.activeWorkspaceId = 'ws-onboard';

  let proc = null;
  let cdp = null;

  try {
    const { port, sessionToken } = await server.start();
    const debugPort = 9800 + Math.floor(Math.random() * 150);

    proc = spawn(browser, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--window-size=1600,1000',
      'about:blank'
    ], { stdio: 'ignore' });

    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json`, 20000);
    const page = targets.find(t => t.type === 'page');
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();

    const errors = [];
    cdp.handlers.push((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push(`exception: ${(d.exception && d.exception.description) || d.text} (${d.url || ''}:${d.lineNumber})`);
      }
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');

    const waitFor = async (expr, ms = 10000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await cdp.eval(expr)) return true;
        await sleep(150);
      }
      return false;
    };

    // ── Check 1: Fresh install -> welcome dialog is visible ───────────────────
    console.log('[Check 1] Fresh install welcome dialog visibility');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/#token=${sessionToken}` });
    assert(await waitFor('document.readyState === "complete" && !!document.getElementById("modal-custom-dialog") && getComputedStyle(document.getElementById("modal-custom-dialog")).display !== "none"'),
      'Fresh install: welcome dialog is visible');

    const title1 = await cdp.eval('document.getElementById("dialog-modal-title")?.textContent');
    assert(/Human-Directed Multi-Agent/i.test(title1 || ''), 'Welcome dialog shows Step 1 title');

    // ── Check 2: Skip on step 1 lands on privacy step (BUG-028 disclosure) ────
    console.log('[Check 2] Skip on step 1 jumps to privacy disclosure');
    await cdp.eval('document.getElementById("btn-dialog-skip")?.click()');
    assert(await waitFor('/Step 4 of 4/i.test(document.querySelector(".dialog-step-badge")?.textContent || "")'),
      'Skip on step 1 lands on privacy step (Step 4 of 4)');

    const privacyText = await cdp.eval('document.querySelector("#modal-custom-dialog .modal-body")?.textContent || ""');
    assert(privacyText.includes('github.com'), 'Privacy disclosure contains github.com');
    assert(privacyText.includes('.workbench_cli_sessions'), 'Privacy disclosure contains .workbench_cli_sessions');
    assert(privacyText.includes('~/.gemini/extensions/orchedev-workbench'), 'Privacy disclosure contains Gemini extension');
    assert(privacyText.includes('https://orchedev.com/privacy.html'), 'Privacy disclosure contains privacy policy URL');
    assert(await cdp.eval('!document.querySelector("#modal-custom-dialog [data-name=autoCheckUpdates]")'),
      'Browser mode: the privacy step has no update-check switch (there is no updater)');

    // Record initial inspector state before tour
    const initialInspectorOpen = await cdp.eval('!!(window.workbenchApp?.layout?.panes?.inspector?.open)');

    // ── Check 3: Finish -> tour card appears and spotlight moves over targets ─
    console.log('[Check 3] Finish welcome -> guided tour starts');
    await cdp.eval('document.getElementById("btn-dialog-next")?.click()'); // Get Started button
    assert(await waitFor('!!document.getElementById("orchedev-tour-root") && getComputedStyle(document.getElementById("orchedev-tour-root")).display !== "none"'),
      'Guided tour starts after finishing welcome flow');

    // Next through to the end of the tour
    const tourTitles = [];
    for (let stepIdx = 0; stepIdx < 10; stepIdx++) {
      const active = await cdp.eval('!!document.getElementById("orchedev-tour-root") && getComputedStyle(document.getElementById("orchedev-tour-root")).display !== "none"');
      if (!active) break;
      const title = await cdp.eval('document.getElementById("tour-card-title")?.textContent');
      const action = await cdp.eval('document.getElementById("tour-btn-next")?.textContent');
      tourTitles.push(title);
      assert(action === (title === 'Settings' ? 'Finish' : 'Next'), `Tour button for ${title}: ${action}`);
      const spotWidth = await cdp.eval('parseFloat(document.getElementById("tour-spotlight")?.style?.width || "0")');
      assert(spotWidth > 0, `Tour step ${stepIdx + 1}: spotlight geometry measured > 0px`);
      await cdp.eval('document.getElementById("tour-btn-next")?.click()');
      await sleep(350);
    }
    assert(tourTitles.slice(-4).join(', ') === 'Sessions, Skills, Appearance, Settings',
      'Tour ends with Sessions, Skills, Appearance, Settings', tourTitles.join(', '));
    assert(await waitFor('!document.getElementById("orchedev-tour-root") || getComputedStyle(document.getElementById("orchedev-tour-root")).display === "none"'),
      'Tour completed and dismissed');

    // ── Check 4: Inspector state restored and no errors ───────────────────────
    console.log('[Check 4] Inspector open/closed state restored & no errors');
    const finalInspectorOpen = await cdp.eval('!!(window.workbenchApp?.layout?.panes?.inspector?.open)');
    assert(finalInspectorOpen === initialInspectorOpen, `Inspector state restored to initial (${initialInspectorOpen})`);
    assert(errors.length === 0, 'No uncaught exceptions (Runtime.exceptionThrown)', errors.join(', '));

    // ── Check 5: Page.reload -> no visible modal ──────────────────────────────
    console.log('[Check 5] Page.reload shows zero visible modals');
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor('document.readyState === "complete"');
    await sleep(800);
    const anyModalOpenAfterReload = await cdp.eval('window.isAnyModalOpen()');
    assert(anyModalOpenAfterReload === false, 'After reload, isAnyModalOpen() returns false');

    // ── Check 6: Seed lastSeen = 0.0.1 -> reload -> What\'s New dialog appears ─
    console.log('[Check 6] Seed lastSeen = 0.0.1 -> What\'s New dialog appears');
    server.store.setSetting('onboarding.lastSeenVersion', '0.0.1');
    await cdp.send('Page.reload', { ignoreCache: true });
    assert(await waitFor('!!document.getElementById("modal-whats-new") && getComputedStyle(document.getElementById("modal-whats-new")).display === "flex"'),
      "What's New modal is visible with display: flex");

    const welcomeStillHidden = await cdp.eval('!document.getElementById("modal-custom-dialog") || getComputedStyle(document.getElementById("modal-custom-dialog")).display === "none"');
    assert(welcomeStillHidden, 'Welcome wizard remains hidden');

    const whatsNewIsDialog = await cdp.eval('document.getElementById("modal-whats-new")?.classList.contains("modal-backdrop")');
    assert(whatsNewIsDialog, "What's New has .modal-backdrop class");

    const whatsNewContent = await cdp.eval('document.getElementById("modal-whats-new")?.textContent || ""');
    assert(whatsNewContent.includes(`v${currentVer}`), `What's New modal contains v${currentVer}`);

    // ── Check 7: Esc closes it, and a reload shows nothing ────────────────────
    console.log('[Check 7] Esc closes What\'s New dialog');
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    assert(await waitFor('!document.getElementById("modal-whats-new") || getComputedStyle(document.getElementById("modal-whats-new")).display === "none"'),
      "Esc closes What's New dialog");

    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor('document.readyState === "complete"');
    await sleep(800);
    const modalAfterEscReload = await cdp.eval('window.isAnyModalOpen()');
    assert(modalAfterEscReload === false, 'After Esc dismissal and reload, no modals appear');

    // ── Check 8: Remove #btn-gemini-sleep-mode -> Sleep Mode step skipped ─────
    console.log('[Check 8] Tour skips missing elements');
    await cdp.eval('document.getElementById("btn-gemini-sleep-mode")?.remove()');
    await cdp.eval('window.workbenchApp.startGuidedTour()');
    assert(await waitFor('!!document.getElementById("orchedev-tour-root")'), 'Tour restarted');

    let sawSleepMode = false;
    for (let stepIdx = 0; stepIdx < 10; stepIdx++) {
      const active = await cdp.eval('!!document.getElementById("orchedev-tour-root") && getComputedStyle(document.getElementById("orchedev-tour-root")).display !== "none"');
      if (!active) break;
      const stepTitle = await cdp.eval('document.getElementById("tour-card-title")?.textContent || ""');
      if (/Sleep Mode/i.test(stepTitle)) {
        sawSleepMode = true;
      }
      await cdp.eval('document.getElementById("tour-btn-next")?.click()');
      await sleep(250);
    }
    assert(!sawSleepMode, 'Sleep Mode step was skipped when button was removed');

    // ── Check 9: With approval backdrop open, onboarding waits ────────────────
    console.log('[Check 9] With approval modal backdrop open, onboarding waits');
    server.store.setSetting('onboarding.completed', false);
    server.store.setSetting('notice.privacyAcknowledged', false);

    // Make #modal-approval visible
    await cdp.eval('document.getElementById("modal-approval").style.display = "flex"');
    // Trigger _checkOnboarding without waiting for the 30s timeout
    await cdp.eval('window.workbenchApp._checkOnboarding()');
    await sleep(600);

    const customDialogDuringApproval = await cdp.eval('!document.getElementById("modal-custom-dialog") || getComputedStyle(document.getElementById("modal-custom-dialog")).display === "none"');
    assert(customDialogDuringApproval, 'Welcome dialog was not stacked over open approval modal');

    // Close #modal-approval: the waiting check must now show the welcome (it waited; it didn't give up)
    await cdp.eval('document.getElementById("modal-approval").style.display = "none"');
    const welcomeVisible = 'document.getElementById("modal-custom-dialog") && getComputedStyle(document.getElementById("modal-custom-dialog")).display !== "none" && /Step 1 of/.test(document.querySelector(".dialog-step-badge")?.textContent || "")';
    assert(await waitFor(welcomeVisible, 4000), 'Once the approval modal closes, the waiting welcome appears');
    // Skip -> privacy step, Skip again -> ends (no tour, because it wasn't finished)
    await cdp.eval('document.getElementById("btn-dialog-skip")?.click()');
    await waitFor('/Step 4 of 4/.test(document.querySelector(".dialog-step-badge")?.textContent || "")');
    await cdp.eval('document.getElementById("btn-dialog-skip")?.click()');
    assert(await waitFor('!window.isAnyModalOpen()', 4000), 'Skip on the privacy step closes the welcome without starting the tour');

    // ── Check 10: XSS changelog item creates 0 img elements ───────────────────
    console.log('[Check 10] XSS injection in changelog creates 0 img elements');
    const xssTest = await cdp.eval(`(() => {
      const testContainer = document.createElement('div');
      window.renderChangelogToDom([
        {
          version: '99.0.0',
          date: '2026-12-08',
          sections: [
            {
              title: 'Security',
              items: [
                {
                  text: '<img src=x onerror="window.__xssTest=1">',
                  children: ['<img src=y onerror="window.__xssTestSub=1">']
                }
              ]
            }
          ]
        }
      ], testContainer);
      document.body.appendChild(testContainer);
      const imgCount = testContainer.querySelectorAll('img').length;
      testContainer.remove();
      return { imgCount, xssFired: !!window.__xssTest || !!window.__xssTestSub };
    })()`);
    assert(xssTest.imgCount === 0, 'Changelog parser created 0 img elements');
    assert(xssTest.xssFired === false, 'No script was executed from changelog item');

    // ── Check 11 (BUG-028, desktop): update switch on the privacy step, saved, shown in Settings
    console.log('[Check 11] Desktop mode: privacy step update switch is saved and shown in Settings');
    process.env.ORCHEDEV_DESKTOP = '1';
    try {
      server.store.setSetting('onboarding.completed', false);
      server.store.setSetting('notice.privacyAcknowledged', false);
      server.store.setSetting('onboarding.lastSeenVersion', null);
      await cdp.send('Page.reload', { ignoreCache: true });
      assert(await waitFor(welcomeVisible), 'Desktop, fresh data: the welcome appears');
      await cdp.eval('document.getElementById("btn-dialog-skip")?.click()');
      assert(await waitFor('!!document.querySelector("#modal-custom-dialog [data-name=autoCheckUpdates]")'),
        'Desktop: the privacy step has the "Check for updates automatically" switch');
      await cdp.eval(`(() => { const s = document.querySelector('#modal-custom-dialog [data-name=autoCheckUpdates]'); s.value = 'off'; s.dispatchEvent(new Event('change', { bubbles: true })); document.getElementById('btn-dialog-next').click(); return true; })()`);
      await waitFor('!!document.getElementById("orchedev-tour-root")', 4000);
      await cdp.eval('document.getElementById("tour-btn-skip")?.click()');
      await sleep(800);
      const st = await (await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { 'X-Session-Token': sessionToken } })).json();
      assert(st.privacyNoticeAcknowledged === true && st.autoCheckUpdates === false,
        'Finishing with the switch Off stores the acknowledgement and autoCheckUpdates=false', JSON.stringify({ a: st.privacyNoticeAcknowledged, u: st.autoCheckUpdates }));
      const mirror = path.join(work, 'state', 'update_settings.json');
      assert(fs.existsSync(mirror) && JSON.parse(fs.readFileSync(mirror, 'utf8')).autoCheck === false,
        'The Rust updater mirror (state/update_settings.json) says autoCheck=false');

      await cdp.send('Page.reload', { ignoreCache: true });
      await waitFor('document.readyState === "complete"');
      await sleep(1500);
      assert(await cdp.eval('window.isAnyModalOpen() === false'), 'Desktop: after a reload nothing is shown');
      await cdp.eval('window.workbenchApp.openSettings()');
      assert(await waitFor('!!document.querySelector("#modal-custom-dialog [data-name=autoCheckUpdates]")'), 'Settings opens');
      const autoVal = await cdp.eval('document.querySelector("#modal-custom-dialog [data-name=autoCheckUpdates]").value');
      assert(autoVal === 'off', 'Settings shows "Check for updates automatically" as Off', String(autoVal));
      await cdp.eval('document.getElementById("btn-dialog-cancel")?.click()');
    } finally {
      delete process.env.ORCHEDEV_DESKTOP;
    }
    // ── Check 12: an existing user starts the demo from Settings ─────────────
    console.log('[Check 12] Settings -> "Start the guided demo" for an existing user');
    const pickHelp = async (value) => {
      await waitFor('!window.isAnyModalOpen()', 4000);
      await cdp.eval('window.workbenchApp.openSettings()');
      assert(await waitFor('!!document.querySelector("#modal-custom-dialog [data-name=onboardingHelp]")'), `Settings has the welcome/demo field (${value})`);
      const has = await cdp.eval(`[...document.querySelector('#modal-custom-dialog [data-name=onboardingHelp]').options].some((o) => o.value === '${value}')`);
      assert(has, `The field offers "${value}"`);
      await cdp.eval(`(() => { const s = document.querySelector('#modal-custom-dialog [data-name=onboardingHelp]'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); document.getElementById('btn-dialog-confirm').click(); return true; })()`);
    };
    const before12 = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, { headers: { 'X-Session-Token': sessionToken } })).json();
    await pickHelp('demo');
    assert(await waitFor('!!document.getElementById("tour-card") && /Step 1 of/.test(document.getElementById("tour-card-badge")?.textContent || "")', 6000),
      'Saving Settings with "Start the guided demo" starts the tour at step 1');
    assert(await cdp.eval('!document.getElementById("modal-custom-dialog") || getComputedStyle(document.getElementById("modal-custom-dialog")).display === "none"'),
      'The demo starts without the welcome steps (no dialog open)');
    await cdp.eval('document.getElementById("tour-btn-skip")?.click()');
    const after12 = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, { headers: { 'X-Session-Token': sessionToken } })).json();
    assert(after12.needsWelcome === before12.needsWelcome && after12.lastSeenVersion === before12.lastSeenVersion,
      'The demo changes no onboarding state', JSON.stringify({ before12, after12 }));

    await pickHelp('welcomeTour');
    assert(await waitFor(welcomeVisible, 6000), 'Saving Settings with "Show the welcome steps" opens the welcome at step 1');
    await cdp.eval('document.getElementById("btn-dialog-skip")?.click()');
    await waitFor('/Step 4 of 4/.test(document.querySelector(".dialog-step-badge")?.textContent || "")');
    await cdp.eval('document.getElementById("btn-dialog-skip")?.click()');
    assert(await waitFor('!window.isAnyModalOpen()', 4000), 'The replayed welcome closes cleanly');

    assert(errors.length === 0, 'No uncaught exceptions during the whole run', errors.join(', '));

  } finally {
    if (cdp) cdp.close();
    if (proc) {
      try { proc.kill(); } catch (e) {}
    }
    await sleep(500);
    try { await server.shutdown(); } catch (e) {}
    for (const d of [work, profile]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {}
    }
    cleanup();
  }

  console.log('\n===============================================================');
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log('===============================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error in tests/test_onboarding_ui.js:', err);
  process.exit(1);
});
