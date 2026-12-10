// server/changelog_parser.js
// Keep a Changelog parser with semver range filtering (BUG-030).
// Pure text extraction: returns plain text items and children without server-side HTML.

import { parseSemver, compareSemver } from './semver.js';

/**
 * Parses markdown changelog text and returns versions within the requested semver range.
 *
 * @param {string} markdownText
 * @param {Object} [options]
 * @param {string|null} [options.minExclusive] - Only return versions strictly greater than this
 * @param {string|null} [options.maxInclusive] - Only return versions less than or equal to this
 * @returns {Array<{ version: string, date: string, sections: Array<{ title: string, items: Array<{ text: string, children: string[] }> }> }>}
 */
export function parseChangelogRange(markdownText, { minExclusive = null, maxInclusive = null } = {}) {
  if (!markdownText || typeof markdownText !== 'string') return [];

  const versions = [];
  const lines = markdownText.split(/\r?\n/);
  let current = null;
  let currentSection = null;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (current) {
        versions.push(current);
        current = null;
        currentSection = null;
      }

      // Check if this is a valid semver version heading: ## [0.8.0] - 2026-12-08
      const m = line.match(/^##\s+\[([0-9A-Za-z.-]+)\](?:\s*-\s*(.+))?$/);
      if (m && parseSemver(m[1])) {
        current = {
          version: m[1],
          date: (m[2] || '').trim(),
          sections: []
        };
      }
      // If it starts with '## ' but is not valid semver (e.g. ## [0.1.x] or ## [Unreleased]),
      // current remains null so subsequent bullets are not assigned to previous version.
      continue;
    }

    if (!current) continue;

    if (line.startsWith('### ')) {
      const title = line.slice(4).trim();
      currentSection = { title, items: [] };
      current.sections.push(currentSection);
      continue;
    }

    if (!currentSection) continue;

    // Check for indented sub-bullet first (2 or more leading spaces followed by -)
    const subMatch = line.match(/^\s{2,}-\s+(.+)$/);
    if (subMatch) {
      const items = currentSection.items;
      if (items.length > 0) {
        items[items.length - 1].children.push(subMatch[1].trim());
      }
      continue;
    }

    // Top-level bullet item
    const itemMatch = line.match(/^-\s+(.+)$/);
    if (itemMatch) {
      currentSection.items.push({
        text: itemMatch[1].trim(),
        children: []
      });
      continue;
    }
  }

  if (current) {
    versions.push(current);
  }

  return versions.filter(v => {
    v.sections = v.sections.filter(s => s.items.length > 0);
    if (v.sections.length === 0) return false;

    if (minExclusive) {
      const cmp = compareSemver(v.version, minExclusive);
      if (cmp === null || cmp <= 0) return false;
    }
    if (maxInclusive) {
      const cmp = compareSemver(v.version, maxInclusive);
      if (cmp === null || cmp > 0) return false;
    }
    return true;
  });
}
