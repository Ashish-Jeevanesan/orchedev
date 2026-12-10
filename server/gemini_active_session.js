// server/gemini_active_session.js
// BUG-037: Follow a Gemini terminal into the session it actually writes
// Pure functions with no server state.

import fs from 'fs';
import path from 'path';

/** A /resume with no later message is re-checked for this long (the picker may still be open). */
export const RESUME_SETTLE_MS = 10 * 60 * 1000;

/**
 * Finds the project directory in ~/.gemini/tmp/<slug> whose .project_root matches cwd.
 * @param {string} homeDir
 * @param {string} cwd
 * @returns {string|null}
 */
export function findGeminiProjectDir(homeDir, cwd) {
  if (!homeDir || !cwd) return null;
  const normCwd = path.resolve(cwd).toLowerCase();
  const geminiTmp = path.join(homeDir, '.gemini', 'tmp');
  if (!fs.existsSync(geminiTmp)) return null;

  try {
    const dirs = fs.readdirSync(geminiTmp);
    for (const dir of dirs) {
      const fullDir = path.join(geminiTmp, dir);
      const rf = path.join(fullDir, '.project_root');
      if (fs.existsSync(rf)) {
        try {
          const owner = path.resolve(fs.readFileSync(rf, 'utf8').trim()).toLowerCase();
          if (owner === normCwd) {
            return fullDir;
          }
        } catch (e) {}
      }
    }
  } catch (e) {}
  return null;
}

/**
 * Parses logs.json from projectDir. Returns [] on any error or missing file.
 * @param {string} projectDir
 * @returns {Array<object>}
 */
export function readGeminiLogs(projectDir) {
  if (!projectDir) return [];
  const logFile = path.join(projectDir, 'logs.json');
  if (!fs.existsSync(logFile)) return [];
  try {
    const content = fs.readFileSync(logFile, 'utf8').trim();
    if (!content) return [];
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/**
 * Reads a chat .jsonl file backwards in 1 MB chunks without locking.
 * Collects every {"$set":{"sessionId":X}} line together with the {"$set":{"lastUpdated":T}}
 * that follows it, and stops once it reads a lastUpdated older than sinceMs - 60 s.
 * Returns [{ sessionId: X, at: T }] (where at is timestamp in ms).
 * @param {string} filePath
 * @param {number} sinceMs
 * @returns {Array<{ sessionId: string, at: number }>}
 */
export function findResumeMarkers(filePath, sinceMs) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let fd = null;
  const markers = [];
  const cutoffMs = sinceMs - 60000;

  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    let fileSize = stat.size;
    if (fileSize === 0) return [];

    const CHUNK_SIZE = 1024 * 1024; // 1 MB
    let pos = fileSize;
    let carry = '';
    let pendingLastUpdated = null;
    let stop = false;

    while (pos > 0 && !stop) {
      const readSize = Math.min(pos, CHUNK_SIZE);
      pos -= readSize;
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, pos);
      const text = buf.toString('utf8') + carry;
      const lines = text.split('\n');

      if (pos > 0) {
        carry = lines.shift() || '';
      } else {
        carry = '';
      }

      // Process lines in reverse order (bottom to top)
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;

        if (line.includes('"$set"') && line.includes('"lastUpdated"')) {
          try {
            const parsed = JSON.parse(line);
            if (parsed?.$set?.lastUpdated) {
              const luMs = new Date(parsed.$set.lastUpdated).getTime();
              pendingLastUpdated = luMs;
              if (luMs < cutoffMs) {
                stop = true;
                break;
              }
            }
          } catch (e) {}
        } else if (line.includes('"$set"') && line.includes('"sessionId"')) {
          try {
            const parsed = JSON.parse(line);
            if (parsed?.$set?.sessionId) {
              const sid = String(parsed.$set.sessionId).trim();
              const at = pendingLastUpdated || stat.mtimeMs;
              markers.push({ sessionId: sid, at });
            }
          } catch (e) {}
        }
      }
    }
  } catch (e) {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }

  return markers;
}

/**
 * Scans a chat .jsonl file backwards to check if a "type":"user" record
 * with timestamp in [fromMs, toMs] has text equal to text (first 200 chars).
 * @param {string} filePath
 * @param {string} text
 * @param {number} fromMs
 * @param {number} toMs
 * @returns {boolean}
 */
export function chatHasUserText(filePath, text, fromMs, toMs) {
  if (!filePath || !fs.existsSync(filePath) || !text) return false;
  let fd = null;
  const targetPrefix = String(text).trim().slice(0, 200);
  if (!targetPrefix) return false;

  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    let fileSize = stat.size;
    if (fileSize === 0) return false;

    const CHUNK_SIZE = 1024 * 1024; // 1 MB
    let pos = fileSize;
    let carry = '';
    let stop = false;

    while (pos > 0 && !stop) {
      const readSize = Math.min(pos, CHUNK_SIZE);
      pos -= readSize;
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, pos);
      const chunkText = buf.toString('utf8') + carry;
      const lines = chunkText.split('\n');

      if (pos > 0) {
        carry = lines.shift() || '';
      } else {
        carry = '';
      }

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes('"type"') || !line.includes('"user"')) continue;

        try {
          const parsed = JSON.parse(line);
          if (parsed?.type === 'user' && parsed.timestamp) {
            const t = new Date(parsed.timestamp).getTime();
            if (t < fromMs) {
              stop = true;
              break;
            }
            if (t >= fromMs && t <= toMs) {
              let userContent = '';
              if (typeof parsed.content === 'string') {
                userContent = parsed.content;
              } else if (Array.isArray(parsed.content)) {
                userContent = parsed.content.map((p) => p?.text || '').join('');
              } else if (typeof parsed.message === 'string') {
                userContent = parsed.message;
              }
              if (userContent.trim().slice(0, 200) === targetPrefix) {
                return true;
              }
            }
          }
        } catch (e) {}
      }
    }
  } catch (e) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }

  return false;
}

/**
 * Resolves whether a Gemini terminal switched into an active session file via /resume.
 *
 * @param {object} params
 * @param {string} params.projectDir - Path to ~/.gemini/tmp/<slug>
 * @param {object} params.terminal - { id, logSessionId, currentSessionId, startTime, lastResumeHandledAt }
 * @param {Array<object>} [params.others] - Other running Gemini terminals
 * @param {number} [params.now] - Current timestamp in ms
 * @returns {{ action: 'none'|'switch'|'ambiguous'|'refused', sessionId?: string, filePath?: string, resumeAt?: number, reason?: string, otherId?: string, candidateIds?: string[] }}
 */
export function resolveGeminiSwitch({ projectDir, terminal, others = [], now = Date.now() }) {
  if (!projectDir || !terminal || !terminal.logSessionId) {
    return { action: 'none' };
  }

  const logs = readGeminiLogs(projectDir);
  if (!logs || logs.length === 0) {
    return { action: 'none' };
  }

  // 1. R = newest logs.json entry with sessionId === logSessionId, message.trim() equal to /resume
  //    or starting with /resume , timestamp >= startTime - 2 s, and timestamp > lastResumeHandledAt.
  const startTime = terminal.startTime || 0;
  const lastResumeHandledAt = terminal.lastResumeHandledAt || 0;

  let R = null;
  let rIndex = -1;
  for (let i = logs.length - 1; i >= 0; i--) {
    const entry = logs[i];
    if (entry.sessionId === terminal.logSessionId && typeof entry.message === 'string') {
      const msg = entry.message.trim();
      if (msg === '/resume' || msg.startsWith('/resume ')) {
        const t = new Date(entry.timestamp).getTime();
        if (t >= startTime - 2000 && t > lastResumeHandledAt) {
          R = { ...entry, t };
          rIndex = i;
          break;
        }
      }
    }
  }

  if (!R) {
    return { action: 'none' };
  }

  // 2. Window W = [R.t - 1 s, N.t + 60 s], where N is the next logs.json entry under logSessionId after R.
  //    If there is none, the window ends at now.
  let N = null;
  for (let i = rIndex + 1; i < logs.length; i++) {
    const entry = logs[i];
    if (entry.sessionId === terminal.logSessionId) {
      N = { ...entry, t: new Date(entry.timestamp).getTime() };
      break;
    }
  }

  const windowStart = R.t - 1000;
  const windowEnd = N ? N.t + 60000 : now;
  // (Apollo) The /resume is "settled" once the terminal logged something after it (the picker
  // is closed) or 10 minutes passed. Before that, "no candidate" or "ambiguous" may change on
  // the next check (the user is still in the picker, or the next message that disambiguates
  // has not arrived), so the resume must not be marked handled yet.
  const settled = !!N || (now - R.t) > RESUME_SETTLE_MS;

  // 3. Candidates: every chat file with mtimeMs >= R.t - 1 s, other than the current session's file.
  const chatsDir = path.join(projectDir, 'chats');
  if (!fs.existsSync(chatsDir)) {
    return settled ? { action: 'none', resumeAt: R.t } : { action: 'none', pending: true, pendingResumeAt: R.t };
  }

  let chatFiles = [];
  try {
    chatFiles = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.jsonl'));
  } catch (e) {
    return settled ? { action: 'none', resumeAt: R.t } : { action: 'none', pending: true, pendingResumeAt: R.t };
  }

  const candidateMap = new Map(); // sessionId -> { filePath, sessionId, at }

  for (const f of chatFiles) {
    const fp = path.join(chatsDir, f);
    try {
      const st = fs.statSync(fp);
      if (st.mtimeMs < windowStart) continue;

      // Check first line to skip current session file
      let firstLineSessionId = null;
      let fd = null;
      try {
        fd = fs.openSync(fp, 'r');
        const buf = Buffer.alloc(2048);
        const bytesRead = fs.readSync(fd, buf, 0, 2048, 0);
        const firstLine = buf.toString('utf8', 0, bytesRead).split('\n')[0];
        const parsed = JSON.parse(firstLine);
        firstLineSessionId = parsed.sessionId || null;
      } catch (e) {} finally {
        if (fd !== null) try { fs.closeSync(fd); } catch (e) {}
      }

      if (firstLineSessionId === terminal.currentSessionId) {
        continue;
      }

      const markers = findResumeMarkers(fp, R.t);
      for (const m of markers) {
        if (m.at >= windowStart && m.at <= windowEnd && m.sessionId !== terminal.currentSessionId) {
          candidateMap.set(m.sessionId, { filePath: fp, sessionId: m.sessionId, at: m.at });
        }
      }
    } catch (e) {}
  }

  const candidates = Array.from(candidateMap.values());

  // 4. No candidate: none. resumeAt (= mark handled) only once settled.
  if (candidates.length === 0) {
    return settled ? { action: 'none', resumeAt: R.t } : { action: 'none', pending: true, pendingResumeAt: R.t };
  }

  // 5. Drop a candidate that is another running Gemini terminal's currentSessionId (others).
  //    Return refused: two terminals would write one file.
  for (const other of others) {
    if (other && other.currentSessionId) {
      const match = candidates.find((c) => c.sessionId === other.currentSessionId);
      if (match) {
        return {
          action: 'refused',
          reason: 'another_terminal_owns_session',
          sessionId: match.sessionId,
          otherId: other.id,
          resumeAt: R.t
        };
      }
    }
  }

  // 6. Two terminals: if R's window overlaps another running terminal's own /resume window,
  //    the candidate is attributed only if N exists and chatHasUserText(candidate, N.message, N.t - 5 s, N.t + 120 s) is true.
  //    Otherwise return ambiguous. The same applies when more than one candidate is left.
  let hasOverlappingOtherResume = false;
  for (const other of others) {
    if (!other || !other.logSessionId) continue;
    for (let i = logs.length - 1; i >= 0; i--) {
      const entry = logs[i];
      if (entry.sessionId === other.logSessionId && typeof entry.message === 'string') {
        const msg = entry.message.trim();
        if (msg === '/resume' || msg.startsWith('/resume ')) {
          const otherRt = new Date(entry.timestamp).getTime();
          if (otherRt >= (other.startTime || 0) - 2000) {
            let otherNt = now;
            for (let j = i + 1; j < logs.length; j++) {
              if (logs[j].sessionId === other.logSessionId) {
                otherNt = new Date(logs[j].timestamp).getTime();
                break;
              }
            }
            const otherWStart = otherRt - 1000;
            const otherWEnd = otherNt + 60000;
            if (Math.max(windowStart, otherWStart) <= Math.min(windowEnd, otherWEnd)) {
              hasOverlappingOtherResume = true;
              break;
            }
          }
        }
      }
    }
    if (hasOverlappingOtherResume) break;
  }

  if (hasOverlappingOtherResume || candidates.length > 1) {
    if (N && typeof N.message === 'string') {
      const validCandidates = candidates.filter((c) =>
        chatHasUserText(c.filePath, N.message, N.t - 5000, N.t + 120000)
      );
      if (validCandidates.length === 1) {
        return {
          action: 'switch',
          sessionId: validCandidates[0].sessionId,
          filePath: validCandidates[0].filePath,
          resumeAt: R.t
        };
      }
    }
    return {
      action: 'ambiguous',
      reason: 'overlapping_resumes_or_multiple_candidates',
      resumeAt: R.t,
      settled,
      candidateIds: candidates.map((c) => c.sessionId)
    };
  }

  // 7. Exactly one candidate left: return switch.
  return {
    action: 'switch',
    sessionId: candidates[0].sessionId,
    filePath: candidates[0].filePath,
    resumeAt: R.t
  };
}

export const CONTEXT_WINDOWS = {
  default: 1_000_000,
  'gemini-2.0-flash': 1_000_000,
  'gemini-2.5-flash': 1_000_000,
  'gemini-2.5-pro': 2_000_000,
  'gemini-1.5-pro': 2_000_000,
  'gemini-1.5-flash': 1_000_000
};

/**
 * Shared read (BUG-040) of the last 512 KB of a Gemini chat .jsonl file.
 * Returns the last {"tokens":{"input":N...}} and {"model":"..."}, or null.
 * With no token record, falls back to { bytes }.
 *
 * @param {string} filePath
 * @returns {{ bytes: number, inputTokens: number|null, outputTokens: number|null, cachedTokens: number|null, model: string|null }|null}
 */
/** The sessionId on a chat file's first line (Gemini writes `{"sessionId":…}` there), or null. */
export function firstLineSessionId(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const line = buf.toString('utf8', 0, n).split('\n')[0];
    return JSON.parse(line)?.sessionId || null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (e) {}
  }
}

export function readGeminiContext(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize === 0) {
      return { bytes: 0, inputTokens: null, outputTokens: null, cachedTokens: null, model: null };
    }

    const readSize = Math.min(fileSize, 512 * 1024);
    const pos = fileSize - readSize;
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, pos);
    fs.closeSync(fd);
    fd = null;

    const text = buf.toString('utf8');
    const lines = text.split('\n');

    let foundTokens = null;
    let foundModel = null;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!foundTokens && line.includes('"tokens"') && line.includes('"input"')) {
        try {
          const parsed = JSON.parse(line);
          const extracted = _extractTokensAndModel(parsed);
          if (extracted?.tokens) {
            foundTokens = extracted.tokens;
            if (!foundModel && extracted.model) foundModel = extracted.model;
          }
        } catch (e) {}
      } else if (!foundModel && line.includes('"model"')) {
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed?.model === 'string') {
            foundModel = parsed.model;
          }
        } catch (e) {}
      }
      if (foundTokens && foundModel) break;
    }

    return {
      bytes: fileSize,
      inputTokens: foundTokens ? (foundTokens.input ?? null) : null,
      outputTokens: foundTokens ? (foundTokens.output ?? null) : null,
      cachedTokens: foundTokens ? (foundTokens.cached ?? null) : null,
      model: foundModel || null
    };
  } catch (err) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

function _extractTokensAndModel(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let tokens = null;
  let model = typeof obj.model === 'string' ? obj.model : null;

  if (obj.tokens && typeof obj.tokens.input === 'number') {
    tokens = obj.tokens;
  }

  if (!tokens) {
    for (const key of Object.keys(obj)) {
      if (typeof obj[key] === 'object' && obj[key] !== null) {
        const sub = _extractTokensAndModel(obj[key]);
        if (sub?.tokens) {
          tokens = sub.tokens;
          if (!model && sub.model) model = sub.model;
          break;
        }
      }
    }
  }

  return tokens ? { tokens, model } : null;
}
