// tests/test_onboarding_parser.js
// Unit tests for semver comparison and Keep a Changelog parsing (Section 8 point 16a).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSemver, isValidSemver, compareSemver } from '../server/semver.js';
import { parseChangelogRange } from '../server/changelog_parser.js';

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

console.log('\n===============================================================');
console.log('  Testing Semver Comparison & Changelog Parser');
console.log('===============================================================\n');

// ── Part 1: parseSemver and isValidSemver ────────────────────────────────────
console.log('[Part 1] parseSemver validation');

assert(isValidSemver('0.8.0') === true, '0.8.0 is valid semver');
assert(isValidSemver('v0.8.0') === true, 'v0.8.0 with v prefix is valid semver');
assert(isValidSemver('1.12.3-beta.1') === true, '1.12.3-beta.1 with prerelease is valid');

const p1 = parseSemver('0.10.0');
assert(p1.major === 0 && p1.minor === 10 && p1.patch === 0, 'parseSemver handles multi-digit numbers (0.10.0)');

// Garbage and non-semver strings return null (Section 8 point 6)
assert(parseSemver('0.1.x') === null, '0.1.x returns null (not strict semver)');
assert(parseSemver('Unreleased') === null, 'Unreleased returns null');
assert(parseSemver('') === null, 'empty string returns null');
assert(parseSemver(null) === null, 'null returns null');
assert(parseSemver(123) === null, 'number returns null');
assert(parseSemver('garbage-text') === null, 'garbage text returns null');

// ── Part 2: compareSemver numerical ordering ─────────────────────────────────
console.log('\n[Part 2] compareSemver numerical comparison');

assert(compareSemver('0.8.0', '0.7.1') === 1, '0.8.0 > 0.7.1');
assert(compareSemver('0.7.1', '0.8.0') === -1, '0.7.1 < 0.8.0');
assert(compareSemver('0.8.0', '0.8.0') === 0, '0.8.0 == 0.8.0');
assert(compareSemver('v0.8.0', '0.8.0') === 0, 'v0.8.0 == 0.8.0 (v prefix ignored)');

// Numerical check: 0.10.0 > 0.9.0 (alphabetical would say 0.10.0 < 0.9.0!)
assert(compareSemver('0.10.0', '0.9.0') === 1, '0.10.0 > 0.9.0 (numerical, not alphabetical)');
assert(compareSemver('0.9.0', '0.10.0') === -1, '0.9.0 < 0.10.0');

// Prerelease comparison: release > prerelease
assert(compareSemver('1.0.0', '1.0.0-beta') === 1, '1.0.0 > 1.0.0-beta');
assert(compareSemver('1.0.0-beta', '1.0.0') === -1, '1.0.0-beta < 1.0.0');

// Compare with invalid versions returns null (not 0!) (Section 8 point 6)
assert(compareSemver('0.8.0', 'garbage') === null, 'compareSemver with garbage returns null');
assert(compareSemver('garbage', '0.8.0') === null, 'compareSemver with garbage returns null');

// ── Part 3: parseChangelogRange on real CHANGELOG.md ────────────────────────
console.log('\n[Part 3] parseChangelogRange on authentic CHANGELOG.md');

const changelogPath = path.join(ROOT, 'CHANGELOG.md');
assert(fs.existsSync(changelogPath), 'CHANGELOG.md exists in repo root');
const changelogText = fs.readFileSync(changelogPath, 'utf8');

// Test point 5d: range (0.7.0, 0.8.0] returns exactly 0.8.0 and 0.7.1
const range1 = parseChangelogRange(changelogText, { minExclusive: '0.7.0', maxInclusive: '0.8.0' });
assert(range1.length === 2, `Range (0.7.0, 0.8.0] returned 2 versions (got ${range1.length})`);
assert(range1[0]?.version === '0.8.0', 'First version in range is 0.8.0');
assert(range1[1]?.version === '0.7.1', 'Second version in range is 0.7.1');

// Test point 5d: 0.1.x bullets never appear in 0.2.0
const range2 = parseChangelogRange(changelogText, { minExclusive: '0.1.0', maxInclusive: '0.2.0' });
assert(range2.length === 1 && range2[0].version === '0.2.0', 'Range for 0.2.0 returns only 0.2.0');
const allText020 = JSON.stringify(range2[0]);
assert(!allText020.includes('0.1.x'), '0.1.x content did NOT bleed into 0.2.0');

// Check sections accepted (any ### title, not just the 6 standard names) (point 5b)
const v070 = parseChangelogRange(changelogText, { minExclusive: '0.6.0', maxInclusive: '0.7.0' })[0];
assert(v070 && v070.sections.some(s => s.title === 'Security'), 'Accepted ### Security section title');

// Check indented sub-bullets kept as children (point 5c)
const secSection = v070.sections.find(s => s.title === 'Security');
assert(secSection.items[0].children.length === 2, 'Sub-bullets kept as children of parent item (got 2)');
assert(secSection.items[0].children[0].includes('.env'), 'First sub-bullet includes .env rule');

// ── Part 4: Fixture with ## [Unreleased] and non-semver headings ─────────────
console.log('\n[Part 4] Fixture with [Unreleased] and boundary terminations');

const fixtureMarkdown = `
# Changelog

## [Unreleased]
### Added
- Unreleased future feature A.
- Unreleased future feature B.

## [2.0.0] - 2027-01-01
### Added
- Feature Two.
  - Sub-item 2.1.
  - Sub-item 2.2.

## [1.5.x] - beta branch
### Fixed
- Should not attach to 2.0.0!

## [1.0.0] - 2026-05-01
### Added
- Initial release.
`;

// Range (1.0.0, 2.0.0] must return only 2.0.0
const fixtureRange = parseChangelogRange(fixtureMarkdown, { minExclusive: '1.0.0', maxInclusive: '2.0.0' });
assert(fixtureRange.length === 1, `Fixture range returned exactly 1 version (got ${fixtureRange.length})`);
assert(fixtureRange[0].version === '2.0.0', 'Version is 2.0.0');
assert(!JSON.stringify(fixtureRange[0]).includes('Unreleased'), 'Unreleased bullets not attached to 2.0.0');
assert(!JSON.stringify(fixtureRange[0]).includes('1.5.x'), '1.5.x bullets not attached to 2.0.0');
assert(fixtureRange[0].sections[0].items[0].children.length === 2, 'Preserved 2 sub-items under Feature Two');

console.log(`\n===============================================================`);
console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
console.log(`===============================================================`);
if (failed > 0) process.exit(1);
