// server/semver.js
// Pure semver parsing and comparison (major.minor.patch[-prerelease]).

/**
 * Parses a semantic version string.
 * Returns { major, minor, patch, prerelease } or null if invalid.
 *
 * @param {string} v
 * @returns {{ major: number, minor: number, patch: number, prerelease: string|null }|null}
 */
export function parseSemver(v) {
  if (!v || typeof v !== 'string') return null;
  const clean = v.trim().replace(/^v/, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;

  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);

  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    prerelease: m[4] || null
  };
}

/**
 * Returns true if v is a valid semantic version string.
 */
export function isValidSemver(v) {
  return parseSemver(v) !== null;
}

/**
 * Compares two semantic version strings.
 * Returns 1 if a > b, -1 if a < b, 0 if a == b.
 * Returns null if either version is invalid.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number|null}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Prerelease comparison: release > prerelease (e.g. 1.0.0 > 1.0.0-beta)
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease && pb.prerelease) {
    if (pa.prerelease === pb.prerelease) return 0;
    return pa.prerelease.localeCompare(pb.prerelease) > 0 ? 1 : -1;
  }

  return 0;
}
