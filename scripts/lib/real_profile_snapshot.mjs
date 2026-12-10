// scripts/lib/real_profile_snapshot.mjs
// Lightweight profile snapshot helper (BUG-034 / R14).
// Tracks top-level entries and critical hashes to detect stray file creation without deep scanning.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export function takeRealProfileSnapshot() {
  const home = os.homedir();
  const tmpDir = os.tmpdir();

  const geminiTmp = path.join(home, '.gemini', 'tmp');
  const geminiHistory = path.join(home, '.gemini', 'history');

  const topLevelTmp = fs.existsSync(geminiTmp) ? fs.readdirSync(geminiTmp) : [];
  const topLevelHistory = fs.existsSync(geminiHistory) ? fs.readdirSync(geminiHistory) : [];

  const hashFile = (p) => {
    if (!fs.existsSync(p)) return null;
    try {
      return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    } catch {
      return null;
    }
  };

  const extensionManifest = hashFile(path.join(home, '.gemini', 'extensions', 'orchedev-workbench', 'gemini-extension.json'));
  const settingsJson = hashFile(path.join(home, '.gemini', 'settings.json'));

  const tempOrchedevFiles = fs.existsSync(tmpDir)
    ? fs.readdirSync(tmpDir).filter(f => f.startsWith('orchedev_'))
    : [];

  return {
    topLevelTmp: new Set(topLevelTmp),
    topLevelHistory: new Set(topLevelHistory),
    extensionManifest,
    settingsJson,
    tempOrchedevFiles: new Set(tempOrchedevFiles)
  };
}

export function diffRealProfileSnapshot(before, after) {
  const newTmp = [...after.topLevelTmp].filter(x => !before.topLevelTmp.has(x));
  const newHistory = [...after.topLevelHistory].filter(x => !before.topLevelHistory.has(x));
  const manifestChanged = before.extensionManifest !== after.extensionManifest;
  const settingsChanged = before.settingsJson !== after.settingsJson;
  const newTempFiles = [...after.tempOrchedevFiles].filter(x => !before.tempOrchedevFiles.has(x));

  const clean = newTmp.length === 0 &&
                newHistory.length === 0 &&
                !manifestChanged &&
                !settingsChanged &&
                newTempFiles.length === 0;

  return {
    clean,
    newTmp,
    newHistory,
    manifestChanged,
    settingsChanged,
    newTempFiles
  };
}
