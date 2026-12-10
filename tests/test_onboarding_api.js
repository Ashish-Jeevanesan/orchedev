// tests/test_onboarding_api.js
// Integration test suite for /api/onboarding endpoints (Section 8 point 16b).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

async function run() {
  console.log('\n===============================================================');
  console.log('  Testing Onboarding API Endpoints (Section 8)');
  console.log('===============================================================\n');

  const { homeDir, cleanup } = makeTempHome('onboard_api_');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard_api_work_'));
  const dbPath = path.join(workDir, 'onboarding.db');

  const server = new WorkbenchServer({
    cwd: workDir,
    port: 0,
    homeDir,
    blankStart: false,
    dbPath
  });

  const { port, sessionToken } = await server.start();
  const currentVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

  try {
    // ── 1. Fresh install state ────────────────────────────────────────────────
    console.log('[Test 1] Fresh install state');
    const res1 = await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    assert(res1.ok, 'GET /api/onboarding/status returns 200');
    const s1 = await res1.json();
    assert(s1.needsWelcome === true, 'Fresh install: needsWelcome is true');
    assert(s1.needsWhatsNew === false, 'Fresh install: needsWhatsNew is false');

    // ── 2. PrivacyAck plus lastSeen 0.0.1 -> needsWhatsNew ───────────────────
    console.log('\n[Test 2] PrivacyAck plus lastSeen 0.0.1');
    server.store.setSetting('notice.privacyAcknowledged', true);
    server.store.setSetting('onboarding.completed', true);
    server.store.setSetting('onboarding.lastSeenVersion', '0.0.1');

    const res2 = await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    assert(res2.ok, 'GET /api/onboarding/status returns 200 for upgraded user');
    const s2 = await res2.json();
    assert(s2.needsWelcome === false, 'Upgraded user: needsWelcome is false');
    assert(s2.needsWhatsNew === true, 'Upgraded user (0.0.1): needsWhatsNew is true');
    assert(Array.isArray(s2.changelog) && s2.changelog.length > 0, 'Changelog items returned');
    assert(s2.changelog[0].version === currentVer, `Changelog includes current version ${currentVer}`);
    assert(!s2.changelog.some(c => c.version === '0.0.1'), 'Changelog does NOT include already-seen 0.0.1');

    // ── 3. Same version: nothing ──────────────────────────────────────────────
    console.log('\n[Test 3] Same version scenario');
    server.store.setSetting('onboarding.lastSeenVersion', currentVer);
    const res3 = await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    const s3 = await res3.json();
    assert(s3.needsWelcome === false, 'Same version: needsWelcome is false');
    assert(s3.needsWhatsNew === false, 'Same version: needsWhatsNew is false');

    // ── 4. Downgrade scenario: lastSeenVersion > currentVersion ───────────────
    console.log('\n[Test 4] Downgrade scenario');
    server.store.setSetting('onboarding.lastSeenVersion', '9.9.9');
    const res4 = await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    const s4 = await res4.json();
    assert(s4.needsWelcome === false, 'Downgrade: needsWelcome is false');
    assert(s4.needsWhatsNew === false, 'Downgrade: needsWhatsNew is false');
    assert(server.store.getSetting('onboarding.lastSeenVersion') === '9.9.9', 'Downgrade keeps stored version 9.9.9 unchanged');

    // ── 5. Corrupt stored version treated as missing ─────────────────────────
    console.log('\n[Test 5] Corrupt stored version');
    server.store.setSetting('onboarding.lastSeenVersion', 'garbage-corrupt-version');
    const res5 = await fetch(`http://127.0.0.1:${port}/api/onboarding/status`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    const s5 = await res5.json();
    assert(s5.lastSeenVersion === null, 'Corrupt version treated as missing (null)');
    assert(s5.needsWhatsNew === true, 'Privacy-acknowledged user with corrupt lastSeen gets current version notes');
    assert(s5.changelog.length === 1 && s5.changelog[0].version === currentVer, 'Only current version notes returned');

    // ── 6. Validation tests for POST /api/onboarding/dismiss (every 400) ──────
    console.log('\n[Test 6] POST /api/onboarding/dismiss validation tests');

    // Baseline settings for proving Fix 6 (that 400 changes nothing)
    server.store.setSetting('onboarding.completed', false);
    server.store.setSetting('notice.privacyAcknowledged', false);
    server.store.setSetting('onboarding.lastSeenVersion', null);
    server.setAutoCheckUpdates(true);

    const assertStoreUntouched = (label) => {
      assert(server.store.getSetting('onboarding.completed', false) === false, `${label}: onboarding.completed still false`);
      assert(server.store.getSetting('notice.privacyAcknowledged', false) === false, `${label}: notice.privacyAcknowledged still false`);
      assert(server.store.getSetting('onboarding.lastSeenVersion', null) === null, `${label}: onboarding.lastSeenVersion still null`);
      assert(server.getAutoCheckUpdates() === true, `${label}: autoCheckUpdates still true`);
    };

    // 6.1 Bad JSON syntax -> 400
    const rBadJson = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: '{"invalid": json'
    });
    assert(rBadJson.status === 400, 'Rejects malformed JSON with 400');
    assertStoreUntouched('After malformed JSON');

    // 6.2 Array body -> 400
    const rArray = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify([{ completedWelcome: true }])
    });
    assert(rArray.status === 400, 'Rejects array body with 400');
    assertStoreUntouched('After array body');

    // 6.3 Unknown key -> 400 (even when accompanied by autoCheckUpdates: false)
    const rUnknown = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ autoCheckUpdates: false, unknownField: 123 })
    });
    assert(rUnknown.status === 400, 'Rejects unknown key with 400');
    assertStoreUntouched('After unknown key');

    // 6.4 completedWelcome non-boolean -> 400
    const rBadWelcome = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ autoCheckUpdates: false, completedWelcome: 'true' })
    });
    assert(rBadWelcome.status === 400, 'Rejects string completedWelcome with 400');
    assertStoreUntouched('After string completedWelcome');

    // 6.5 autoCheckUpdates non-boolean -> 400
    const rBadAuto = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ autoCheckUpdates: 1 })
    });
    assert(rBadAuto.status === 400, 'Rejects numeric autoCheckUpdates with 400');
    assertStoreUntouched('After numeric autoCheckUpdates');

    // 6.6 Wrong acknowledgedVersion -> 400 (even when accompanied by autoCheckUpdates: false)
    const rWrongVer = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: JSON.stringify({ autoCheckUpdates: false, acknowledgedVersion: '0.0.1' })
    });
    assert(rWrongVer.status === 400, 'Rejects wrong acknowledgedVersion with 400');
    assertStoreUntouched('After wrong acknowledgedVersion (Fix 6 proved: autoCheckUpdates was not written)');

    // 6.7 Body > 4 KB -> 400
    const bigBody = JSON.stringify({ autoCheckUpdates: false, padding: 'x'.repeat(5000) });
    const rBig = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
      body: bigBody
    });
    assert(rBig.status === 400, 'Rejects body > 4 KB with 400');
    assertStoreUntouched('After body > 4 KB');

    // ── 7. Unauthorized check (no token -> 401) ──────────────────────────────
    console.log('\n[Test 7] Unauthorized check (no token -> 401)');
    const rNoToken = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ completedWelcome: true })
    });
    assert(rNoToken.status === 401, 'POST /api/onboarding/dismiss without token returns 401');

    const rNoTokenStatus = await fetch(`http://127.0.0.1:${port}/api/onboarding/status`);
    assert(rNoTokenStatus.status === 401, 'GET /api/onboarding/status without token returns 401');

    // ── 8. GET /api/onboarding/changelog limit validation ─────────────────────
    console.log('\n[Test 8] GET /api/onboarding/changelog limit validation');
    const rChangelogNoToken = await fetch(`http://127.0.0.1:${port}/api/onboarding/changelog`);
    assert(rChangelogNoToken.status === 401, 'GET /api/onboarding/changelog without token returns 401');

    for (const badLimit of ['0', '11', 'abc', '-1', '2.5']) {
      const rBadLim = await fetch(`http://127.0.0.1:${port}/api/onboarding/changelog?limit=${badLimit}`, {
        headers: { 'X-Session-Token': sessionToken }
      });
      assert(rBadLim.status === 400, `limit=${badLimit} returns 400`);
    }

    const rLim2 = await fetch(`http://127.0.0.1:${port}/api/onboarding/changelog?limit=2`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    assert(rLim2.status === 200, 'limit=2 returns 200');
    const dLim2 = await rLim2.json();
    assert(Array.isArray(dLim2.changelog) && dLim2.changelog.length <= 2, `limit=2 returned <= 2 entries (got ${dLim2.changelog.length})`);
    if (dLim2.changelog.length > 0) {
      assert(dLim2.changelog[0].version === currentVer, `First version is current version ${currentVer}`);
    }

    const rDefaultLim = await fetch(`http://127.0.0.1:${port}/api/onboarding/changelog`, {
      headers: { 'X-Session-Token': sessionToken }
    });
    assert(rDefaultLim.status === 200, 'GET /api/onboarding/changelog without limit returns 200');
    const dDefault = await rDefaultLim.json();
    assert(Array.isArray(dDefault.changelog) && dDefault.changelog.length <= 3, `Default limit returns <= 3 entries (got ${dDefault.changelog.length})`);

    // ── 9. ORCHEDEV_DESKTOP=1 desktop update settings file mirror ────────────
    console.log('\n[Test 9] ORCHEDEV_DESKTOP=1 file mirror');
    const origDesktop = process.env.ORCHEDEV_DESKTOP;
    try {
      process.env.ORCHEDEV_DESKTOP = '1';
      const rDesk = await fetch(`http://127.0.0.1:${port}/api/onboarding/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': sessionToken },
        body: JSON.stringify({
          completedWelcome: true,
          autoCheckUpdates: false,
          acknowledgedVersion: currentVer
        })
      });
      assert(rDesk.status === 200, 'POST /api/onboarding/dismiss in desktop mode returns 200');

      const updateSettingsPath = path.join(workDir, 'state', 'update_settings.json');
      assert(fs.existsSync(updateSettingsPath), 'update_settings.json exists in desktop mode');
      const deskContent = JSON.parse(fs.readFileSync(updateSettingsPath, 'utf8'));
      assert(deskContent.autoCheck === false, 'update_settings.json says autoCheck is false');
    } finally {
      if (origDesktop === undefined) delete process.env.ORCHEDEV_DESKTOP;
      else process.env.ORCHEDEV_DESKTOP = origDesktop;
    }

  } finally {
    await server.shutdown();
    cleanup();
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n===============================================================`);
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log(`===============================================================`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal error in tests/test_onboarding_api.js:', err);
  process.exit(1);
});
