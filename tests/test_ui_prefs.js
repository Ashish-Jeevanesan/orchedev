// tests/test_ui_prefs.js
// Unit tests for BUG-030: UI Preferences Persistence across dynamic origins.
// Tests the uiPrefs adapter, debounced network writes, legacy localStorage migration,
// POST /api/ui-prefs endpoint, and server-side pre-paint HTML injection.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchServer } from '../server/server.js';
import { platformHtmlClass, validateUiPref, UI_PREF_KEYS, TERMINAL_ORDER_MAX } from '../server/ui_prefs_store.js';
import { makeTempHome } from './helpers/temp_home.js';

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  console.log('\n===============================================================');
  console.log('  Testing UI Preferences Persistence (BUG-030)');
  console.log('===============================================================\n');

  // ──────────────────────────────────────────────────────────────────────────
  // Part 0: orchedev.terminalOrder.v1 validator (unit, no server)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('[Part 0] terminalOrder validator');
  const TK = 'orchedev.terminalOrder.v1';
  assert(UI_PREF_KEYS.includes(TK), 'terminalOrder is a handled server pref key');
  assert(validateUiPref(TK, '["gemini", "claude", "opencode-2"]') === '["gemini","claude","opencode-2"]',
    'terminalOrder accepts unique ids and canonicalizes JSON');
  assert(validateUiPref(TK, '[]') === '[]', 'terminalOrder accepts an empty array');
  assert(validateUiPref(TK, JSON.stringify(Array.from({ length: TERMINAL_ORDER_MAX }, (_, i) => `t-${i}`))) !== null,
    `terminalOrder accepts ${TERMINAL_ORDER_MAX} ids`);
  const badOrder = [
    ['not JSON', '{nope'],
    ['an object, not an array', '{"0":"claude"}'],
    ['duplicate ids', '["claude","gemini","claude"]'],
    ['a non-string id', '["claude",1]'],
    ['an empty id', '["claude",""]'],
    ['an uppercase id', '["Claude"]'],
    ['an id with a script tag', '["claude","</script>"]'],
    ['an id over 40 chars', JSON.stringify(['a'.repeat(41)])],
    ['too many ids', JSON.stringify(Array.from({ length: TERMINAL_ORDER_MAX + 1 }, (_, i) => `t-${i}`))]
  ];
  for (const [desc, value] of badOrder) {
    assert(validateUiPref(TK, value) === null, `terminalOrder rejects ${desc}`);
  }
  assert(validateUiPref(TK, ['claude']) === null, 'terminalOrder rejects a non-string value');
  assert(validateUiPref(TK, null) === null, 'terminalOrder rejects null');

  // ──────────────────────────────────────────────────────────────────────────
  // Part 1: Server endpoint & HTML injection
  // ──────────────────────────────────────────────────────────────────────────
  console.log('[Part 1] Server HTML injection and /api/ui-prefs endpoint');

  const { homeDir, cleanup } = makeTempHome('uiprefs_');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uiprefs_work_'));
  const dbPath = path.join(workDir, 'test_ui.db');

  const server = new WorkbenchServer({
    cwd: workDir,
    port: 0,
    homeDir,
    blankStart: false,
    dbPath
  });

  const { port, sessionToken } = await server.start();

  try {
    // 1. Initial GET / without settings: should not have __ORCHEDEV_UI__ assignment or data-theme
    const res1 = await fetch(`http://127.0.0.1:${port}/`);
    assert(res1.ok, 'GET / returned 200 OK');
    const html1 = await res1.text();
    assert(!html1.includes('window.__ORCHEDEV_UI__ ='), 'Unconfigured server does not inject window.__ORCHEDEV_UI__ assignment');
    assert(!html1.includes('data-theme="light"'), 'Unconfigured server does not inject data-theme="light"');

    // 2. POST /api/ui-prefs with valid key/value
    const postRes = await fetch(`http://127.0.0.1:${port}/api/ui-prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      },
      body: JSON.stringify({
        key: 'orchedev.theme',
        value: 'light'
      })
    });
    assert(postRes.ok, 'POST /api/ui-prefs succeeded with 200');
    const postData = await postRes.json();
    assert(postData.ok === true && postData.key === 'orchedev.theme', 'POST response confirms key');

    // Also store layout
    await fetch(`http://127.0.0.1:${port}/api/ui-prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      },
      body: JSON.stringify({
        key: 'orchedev.layout.v1',
        value: JSON.stringify({ sidebar: { width: 280, open: true }, inspector: { width: 450, open: false } })
      })
    });

    // Also store terminal tab order
    const orderRes = await fetch(`http://127.0.0.1:${port}/api/ui-prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      },
      body: JSON.stringify({
        key: 'orchedev.terminalOrder.v1',
        value: '["gemini", "claude", "opencode-2"]'
      })
    });
    assert(orderRes.ok, 'POST /api/ui-prefs succeeded for terminalOrder');
    assert(server.store.getSetting('ui.orchedev.terminalOrder.v1') === '["gemini","claude","opencode-2"]',
      'Server store recorded canonical ui.orchedev.terminalOrder.v1');

    // 3. Verify SQLite store received the settings
    assert(server.store.getSetting('ui.orchedev.theme') === 'light', 'Server store recorded ui.orchedev.theme');
    const savedLayout = JSON.parse(server.store.getSetting('ui.orchedev.layout.v1'));
    assert(savedLayout.inspector.width === 450, 'Server store recorded ui.orchedev.layout.v1');

    // 4. GET / with stored settings: must inject data-theme="light" and window.__ORCHEDEV_UI__
    const res2 = await fetch(`http://127.0.0.1:${port}/`);
    assert(res2.ok, 'GET / returned 200 OK');
    const html2 = await res2.text();
    const seedAt = html2.indexOf('window.__ORCHEDEV_UI__=');
    const themeScriptAt = html2.indexOf("localStorage.getItem('orchedev.theme')");
    assert(seedAt > html2.indexOf('<head>') && seedAt < themeScriptAt && themeScriptAt < html2.indexOf('<link'),
      'Pre-paint: the seed script comes first in <head>, before the inline theme script and every stylesheet');
    assert(html2.includes('window.__ORCHEDEV_UI__'), 'window.__ORCHEDEV_UI__ bootstrap script injected');
    assert(html2.includes('"orchedev.theme":"light"'), 'Bootstrap object contains orchedev.theme');
    assert(html2.includes('"orchedev.layout.v1"'), 'Bootstrap object contains orchedev.layout.v1');
    assert(html2.includes('orchedev.terminalOrder.v1'), 'Bootstrap object contains orchedev.terminalOrder.v1');

    // 5. POST /api/ui-prefs rejected with invalid key
    const badPost = await fetch(`http://127.0.0.1:${port}/api/ui-prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': sessionToken
      },
      body: JSON.stringify({
        key: 'malicious.key',
        value: 'hacked'
      })
    });
    assert(badPost.status === 400, 'POST /api/ui-prefs rejects unhandled key with 400');

    // 6. POST /api/ui-prefs rejected without token
    const unauthPost = await fetch(`http://127.0.0.1:${port}/api/ui-prefs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        key: 'orchedev.theme',
        value: 'dark'
      })
    });
    assert(unauthPost.status === 401, 'POST /api/ui-prefs rejects unauthenticated request with 401');

    // 7. Strict value validation (each must be 400 and leave the stored value alone)
    const post = (body, raw) => fetch(`http://127.0.0.1:${port}/api/ui-prefs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: raw !== undefined ? raw : JSON.stringify(body)
    });
    const L = (o) => JSON.stringify(o);
    const bad = [
      ['theme "blue"', { key: 'orchedev.theme', value: 'blue' }],
      ['theme with </script>', { key: 'orchedev.theme', value: '</script><script>alert(1)</script>' }],
      ['theme as a number', { key: 'orchedev.theme', value: 1 }],
      ['notifyApprovals "yes"', { key: 'orchedev.notifyApprovals', value: 'yes' }],
      ['hint "false"', { key: 'orchedev.hint.shiftSelect', value: 'false' }],
      ['layout not JSON', { key: 'orchedev.layout.v1', value: '{nope' }],
      ['layout with an extra pane', { key: 'orchedev.layout.v1', value: L({ sidebar: { width: 300, open: true }, evil: { width: 1, open: true } }) }],
      ['layout with an extra field', { key: 'orchedev.layout.v1', value: L({ sidebar: { width: 300, open: true, x: '</script>' } }) }],
      ['layout negative width', { key: 'orchedev.layout.v1', value: L({ sidebar: { width: -5, open: true } }) }],
      ['layout width 1e9', { key: 'orchedev.layout.v1', value: L({ sidebar: { width: 1e9, open: true } }) }],
      ['layout fractional width', { key: 'orchedev.layout.v1', value: L({ sidebar: { width: 300.5, open: true } }) }],
      ['layout open as string', { key: 'orchedev.layout.v1', value: L({ sidebar: { width: 300, open: 'yes' } }) }],
      ['layout as an array', { key: 'orchedev.layout.v1', value: '[]' }],
      ['terminalOrder with duplicate ids', { key: 'orchedev.terminalOrder.v1', value: '["claude","claude"]' }],
      ['terminalOrder as an object', { key: 'orchedev.terminalOrder.v1', value: '{"0":"claude"}' }],
      ['terminalOrder with a non-string id', { key: 'orchedev.terminalOrder.v1', value: '["claude",2]' }],
      ['terminalOrder with a </script> id', { key: 'orchedev.terminalOrder.v1', value: '["</script><script>alert(1)</script>"]' }],
      ['terminalOrder not JSON', { key: 'orchedev.terminalOrder.v1', value: 'claude,gemini' }]
    ];
    for (const [desc, body] of bad) {
      const r = await post(body);
      assert(r.status === 400, `rejects ${desc} with 400 (got ${r.status})`);
    }
    assert(server.store.getSetting('ui.orchedev.theme') === 'light', 'rejected writes left the stored theme unchanged');
    assert(server.store.getSetting('ui.orchedev.terminalOrder.v1') === '["gemini","claude","opencode-2"]', 'rejected writes left the stored terminalOrder unchanged');
    const big = await post(null, JSON.stringify({ key: 'orchedev.theme', value: 'x'.repeat(5000) }));
    assert(big.status === 413, `a body over 4 KB is refused (${big.status})`);

    // 8. A bad value already in the store (older version, hand edit) is dropped when serving, and
    //    nothing in the page can close the <script>.
    server.store.setSetting('ui.orchedev.theme', '</script><script>window.PWNED=1</script>');
    server.store.setSetting('ui.orchedev.terminalOrder.v1', '["claude","claude"]');
    server.store.setSetting('ui.orchedev.layout.v1', JSON.stringify({ sidebar: { width: 310, open: true } }));
    const html3 = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    const seed = html3.slice(html3.indexOf('window.__ORCHEDEV_UI__='), html3.indexOf('</script>', html3.indexOf('window.__ORCHEDEV_UI__=')));
    assert(!html3.includes('PWNED'), 'a stored theme containing </script> is not served');
    assert(seed.includes('"orchedev.layout.v1"') && !seed.includes('"orchedev.theme"'), 'the valid layout is still served, the invalid theme is dropped');
    assert(!seed.includes('orchedev.terminalOrder.v1'), 'an invalid stored terminalOrder (duplicate ids) is dropped when serving');
    const { uiPrefsScriptTag } = await import('../server/ui_prefs_store.js');
    const tag = uiPrefsScriptTag({ 'orchedev.theme': '</script><b>' });
    assert(!tag.slice(0, -'</script>'.length).includes('<') || tag.indexOf('<', 1) === tag.length - '</script>'.length,
      'uiPrefsScriptTag escapes every < inside the JSON (only its own tags remain)', tag);
    server.store.setSetting('ui.orchedev.theme', 'light');

  } finally {
    await server.shutdown();
    cleanup();
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }

  // Part 1c: a new server (new port) on the same database serves the same preferences.
  {
    const { homeDir: h2, cleanup: c2 } = makeTempHome('uiprefs2_');
    const w2 = fs.mkdtempSync(path.join(os.tmpdir(), 'uiprefs_work2_'));
    const db2 = path.join(w2, 'test_ui.db');
    const a = new WorkbenchServer({ cwd: w2, port: 0, homeDir: h2, blankStart: true, dbPath: db2 });
    const sa = await a.start();
    await fetch(`http://127.0.0.1:${sa.port}/api/ui-prefs`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sa.sessionToken },
      body: JSON.stringify({ key: 'orchedev.theme', value: 'light' }) });
    await a.shutdown();
    const b = new WorkbenchServer({ cwd: w2, port: 0, homeDir: h2, blankStart: true, dbPath: db2 });
    const sb = await b.start();
    const htmlB = await (await fetch(`http://127.0.0.1:${sb.port}/`)).text();
    assert(sb.port !== sa.port && htmlB.includes('"orchedev.theme":"light"'),
      `after a restart on a new port (${sa.port} -> ${sb.port}) the page still carries the theme`);
    await b.shutdown();
    c2();
    try { fs.rmSync(w2, { recursive: true, force: true }); } catch {}
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Part 2: Client uiPrefs storage adapter in simulated DOM environment
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 2] Client uiPrefs adapter logic');

  // Create isolated global environment
  const mockStorage = new Map();
  globalThis.localStorage = {
    getItem: (k) => mockStorage.has(k) ? mockStorage.get(k) : null,
    setItem: (k, v) => mockStorage.set(k, String(v)),
    removeItem: (k) => mockStorage.delete(k)
  };

  // Seed window with server state
  globalThis.window = {
    __ORCHEDEV_UI__: {
      'orchedev.theme': 'light',
      'orchedev.hint.shiftSelect': 'true'
    }
  };

  // Mock fetch calls
  const fetchCalls = [];
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url, opts, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const { uiPrefs } = await import('../public/js/ui_prefs.js');

  // Check initial synchronous seeding from __ORCHEDEV_UI__
  assert(uiPrefs.getItem('orchedev.theme') === 'light', 'getItem(orchedev.theme) seeded from server state');
  assert(uiPrefs.getItem('orchedev.hint.shiftSelect') === 'true', 'getItem(orchedev.hint.shiftSelect) seeded from server state');

  // Fallback to localStorage for keys not in server state
  mockStorage.set('orchedev.notifyApprovals', 'on');
  assert(uiPrefs.getItem('orchedev.notifyApprovals') === 'on', 'getItem falls back to localStorage when not in server state');

  // Passthrough for non-handled keys
  uiPrefs.setItem('some.custom.key', 'val123');
  assert(mockStorage.get('some.custom.key') === 'val123', 'Non-handled key passes straight through to localStorage');
  assert(uiPrefs.getItem('some.custom.key') === 'val123', 'Non-handled key getItem reads straight from localStorage');

  // Queued writes before token is set
  uiPrefs.setItem('orchedev.theme', 'dark');
  assert(uiPrefs.getItem('orchedev.theme') === 'dark', 'In-memory cache updated immediately');
  assert(mockStorage.get('orchedev.theme') === 'dark', 'localStorage updated immediately');
  assert(fetchCalls.length === 0, 'No fetch called before token is set');

  // Now setToken: flushes queued writes AND migrates unseeded localStorage keys
  mockStorage.set('orchedev.layout.v1', JSON.stringify({ sidebar: { width: 250, open: true } }));
  uiPrefs.setToken('test-token-xyz');

  assert(fetchCalls.length >= 2, `setToken flushed queue and migrated legacy key (calls: ${fetchCalls.length})`);
  const keysUploaded = fetchCalls.map(c => c.body.key);
  assert(keysUploaded.includes('orchedev.theme'), 'Uploaded queued theme write');
  assert(keysUploaded.includes('orchedev.layout.v1'), 'Migrated legacy layout from localStorage');

  // Test 300ms write debouncing
  fetchCalls.length = 0;
  uiPrefs.setItem('orchedev.layout.v1', 'layout-burst-1');
  uiPrefs.setItem('orchedev.layout.v1', 'layout-burst-2');
  uiPrefs.setItem('orchedev.layout.v1', 'layout-burst-final');

  assert(fetchCalls.length === 0, 'Burst writes did not trigger immediate fetch');
  await sleep(400);

  assert(fetchCalls.length === 1, `Burst writes debounced to exactly 1 request (got ${fetchCalls.length})`);
  assert(fetchCalls[0].body.value === 'layout-burst-final', 'Debounced fetch sent latest value');

  // terminalOrder is a handled key: cached, mirrored to localStorage, synced to the server
  fetchCalls.length = 0;
  uiPrefs.setItem('orchedev.terminalOrder.v1', '["gemini","claude"]');
  assert(uiPrefs.getItem('orchedev.terminalOrder.v1') === '["gemini","claude"]', 'terminalOrder cached by uiPrefs');
  assert(mockStorage.get('orchedev.terminalOrder.v1') === '["gemini","claude"]', 'terminalOrder mirrored to localStorage');
  await sleep(400);
  assert(fetchCalls.length === 1 && fetchCalls[0].body.key === 'orchedev.terminalOrder.v1'
    && fetchCalls[0].body.value === '["gemini","claude"]', 'terminalOrder synced to the server via /api/ui-prefs');

  // ──────────────────────────────────────────────────────────────────────────
  // Part 4: platformHtmlClass (BUG-043)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n[Part 4] platformHtmlClass (BUG-043)');
  assert(platformHtmlClass('darwin') === 'os-mac', "platformHtmlClass('darwin') is 'os-mac'");
  assert(platformHtmlClass('win32') === '', "platformHtmlClass('win32') is empty string");
  assert(platformHtmlClass('linux') === '', "platformHtmlClass('linux') is empty string");
  assert(platformHtmlClass(undefined) === '', "platformHtmlClass(undefined) is empty string");

  console.log(`\n===============================================================`);
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log(`===============================================================`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal error in tests/test_ui_prefs.js:', err);
  process.exit(1);
});
