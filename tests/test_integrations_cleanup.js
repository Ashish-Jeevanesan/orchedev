// tests/test_integrations_cleanup.js
// BUG-027: removeIntegrations() removes only OrcheDev's Gemini extension files and its exact
// temp files, never another tool's files, never a file a live OrcheDev server owns.
// Uses scratch home/temp folders only.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { removeIntegrations } from '../server/integrations_cleanup.js';

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { passed++; console.log(`  [PASS] ${desc}`); }
  else { failed++; console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`); }
};
const write = (p, s = '{}') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };

async function run() {
  console.log('\n=== BUG-027: removeIntegrations ===\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integ_clean_'));
  const home = path.join(root, 'home');
  const temp = path.join(root, 'temp');
  fs.mkdirSync(temp, { recursive: true });

  // A live "other OrcheDev server" on some port.
  const live = http.createServer(() => {});
  await new Promise((r) => live.listen(0, '127.0.0.1', r));
  const livePort = live.address().port;

  try {
    const extDir = path.join(home, '.gemini', 'extensions', 'orchedev-workbench');
    const ext = write(path.join(extDir, 'gemini-extension.json'), '{"name":"orchedev-workbench"}');
    const extTmp = write(path.join(extDir, 'gemini-extension.json.tmp_1_abc'));
    const other = write(path.join(home, '.gemini', 'extensions', 'other-tool', 'gemini-extension.json'));
    const settings = write(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: { workbench: { command: 'node' } } }));

    const dead = [
      write(path.join(temp, 'orchedev_claude_mcp_config_1.json')),
      write(path.join(temp, 'orchedev_claude_settings_1.json')),
      write(path.join(temp, 'orchedev_claude_mcp_config_claude-2_1.json')),
      write(path.join(temp, 'orchedev_session.json'), JSON.stringify({ port: 1 }))
    ];
    const policy = write(path.join(temp, 'orchedev_gemini_guard_policy.toml'), '# p');
    const ownFile = write(path.join(temp, 'orchedev_claude_mcp_config_7777.json'));
    const liveFile = write(path.join(temp, `orchedev_claude_settings_${livePort}.json`));
    const untouched = [
      write(path.join(temp, 'unrelated_tool_temp.txt')),
      write(path.join(temp, 'orchedev_something_else.json')),
      write(path.join(temp, 'orchedev_claude_mcp_config_1.json.bak'))
    ];

    // keepShared: a Gemini terminal of the caller is running.
    let res = await removeIntegrations({ homeDir: home, tempDir: temp, ownPorts: [7777], keepShared: true });
    assert(res.ok === true, 'cleanup reports ok');
    assert(!fs.existsSync(ext) && !fs.existsSync(extTmp) && !fs.existsSync(extDir), 'our extension manifest, its .tmp_ leftover and the empty folder are removed');
    assert(fs.existsSync(other), "another tool's extension is untouched");
    assert(JSON.parse(fs.readFileSync(settings, 'utf8')).mcpServers.workbench, '~/.gemini/settings.json is not edited');
    assert(dead.every((f) => !fs.existsSync(f)), 'temp files of servers that are gone are removed (incl. extra-terminal names and the session file)');
    assert(fs.existsSync(ownFile), "the caller's own temp file (its port) is kept");
    assert(fs.existsSync(liveFile), 'a temp file whose port is still live (another OrcheDev) is kept');
    assert(fs.existsSync(policy), 'the shared Gemini policy is kept while keepShared is set');
    assert(untouched.every((f) => fs.existsSync(f)), 'files that only look similar are untouched (no orchedev_* glob)');
    assert(res.kept.length === 3, `kept list names the 3 in-use files (${res.kept.length})`);

    res = await removeIntegrations({ homeDir: home, tempDir: temp });
    assert(!fs.existsSync(policy), 'without keepShared the Gemini policy is removed');

    // Non-empty extension folder: our files go, the folder and the stranger's file stay.
    write(path.join(extDir, 'gemini-extension.json'));
    const stranger = write(path.join(extDir, 'notes.txt'), 'user file');
    await removeIntegrations({ homeDir: home, tempDir: temp });
    assert(fs.existsSync(stranger) && !fs.existsSync(path.join(extDir, 'gemini-extension.json')),
      'a file we did not write keeps the extension folder (non-recursive removal)');

    for (const [desc, opts] of [
      ['empty homeDir', { homeDir: '', tempDir: temp }],
      ['empty tempDir', { homeDir: home, tempDir: '' }],
      ['root homeDir', { homeDir: path.parse(root).root, tempDir: temp }],
      ['root tempDir', { homeDir: home, tempDir: path.parse(root).root }]
    ]) {
      let err = null;
      try { await removeIntegrations(opts); } catch (e) { err = e; }
      assert(err, `refused: ${desc}`);
    }
  } finally {
    live.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n  Tests completed: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
