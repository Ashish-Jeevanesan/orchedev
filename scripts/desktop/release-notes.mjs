#!/usr/bin/env node
// Prints the CHANGELOG.md section for a version (used as the GitHub release body
// and shown in the in-app update dialog).
//   node scripts/desktop/release-notes.mjs 0.3.0
import fs from 'fs';

const version = (process.argv[2] || '').replace(/^v/, '');
const text = fs.readFileSync('CHANGELOG.md', 'utf8');
const lines = text.split(/\r?\n/);
const start = lines.findIndex(l => l.startsWith(`## [${version}]`));
if (start === -1) {
  console.log(`OrcheDev ${version}`);
  process.exit(0);
}
let end = lines.findIndex((l, i) => i > start && l.startsWith('## ['));
if (end === -1) end = lines.length;
console.log(lines.slice(start + 1, end).join('\n').trim());
