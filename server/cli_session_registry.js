// server/cli_session_registry.js
// Lists past Claude/Gemini/Codex CLI conversation sessions for this project, so the UI can
// offer to resume one via the CLI's own native --resume flag or resume subcommand.
//
// This queries each CLI's own persisted session store directly rather than keeping our
// own eager record of "every terminal we ever spawned" -- a terminal that was started
// and closed without any real exchange is never written to disk by either CLI, so an
// eager record would list "ghost" sessions that fail with "Invalid session identifier"
// the moment you try to resume them. Querying the CLI's own store means we only ever
// offer sessions that genuinely exist and are genuinely resumable.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { logger } from './logger.js';
import { canonicalizePath } from './intercom_service.js';

// Claude Code derives its per-project transcript folder name by replacing non-alphanumeric
// characters or [:\\/ _] with '-'. On Windows, 'D:\Ashish_P\AI-Tools\custom-OCT' maps to
// 'D--Ashish-P-AI-Tools-custom-OCT' (replacing both path separators and underscores).
export function claudeProjectDirName(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Resolves the actual directory under ~/.claude/projects/ corresponding to cwd.
 * Checks both computed candidates and existing entries whose names normalize to cwd.
 */
export function resolveClaudeProjectDir(cwd, baseProjectsDir = path.join(os.homedir(), '.claude', 'projects')) {
  if (!cwd) return baseProjectsDir;

  const candidates = [
    String(cwd).replace(/[^a-zA-Z0-9]/g, '-'),
    String(cwd).replace(/[:\\/ _]/g, '-'),
    String(cwd).replace(/[:\\/ ]/g, '-')
  ];

  for (const name of candidates) {
    const p = path.join(baseProjectsDir, name);
    if (fs.existsSync(p)) return p;
  }

  // Scan entries in baseProjectsDir for any existing directory matching normalized cwd
  try {
    if (fs.existsSync(baseProjectsDir)) {
      const targetNorm = String(cwd).replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
      const entries = fs.readdirSync(baseProjectsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const entryNorm = entry.name.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
          if (entryNorm === targetNorm) {
            return path.join(baseProjectsDir, entry.name);
          }
        }
      }
    }
  } catch (e) {}

  // Fallback to primary candidate
  return path.join(baseProjectsDir, candidates[0]);
}

// Best-effort extraction of a human-readable title and user message count from a Claude transcript.
function extractClaudeSessionMeta(filePath) {
  let title = null;
  let messageCount = 0;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n').filter(Boolean);
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (e) {
        continue;
      }
      if (obj?.type !== 'user') continue;
      messageCount++;
      if (!title) {
        const msg = obj.message || obj;
        let text = null;
        if (typeof msg?.content === 'string') {
          text = msg.content;
        } else if (Array.isArray(msg?.content)) {
          const textPart = msg.content.find((p) => p?.type === 'text' && typeof p.text === 'string');
          if (textPart) text = textPart.text;
        }
        if (text && !text.trim().startsWith('<')) {
          title = text.trim().slice(0, 120);
        }
      }
    }
  } catch (e) {
    // Unreadable/corrupt transcript -- not fatal
  }
  return { title, messageCount };
}

// True for the setup message Gemini CLI stores as "type":"user" when a session starts:
// every text part is a <session_context> block.
function isGeminiContextMessage(obj) {
  const parts = Array.isArray(obj?.content) ? obj.content : [obj?.content];
  const texts = parts.map((p) => (typeof p === 'string' ? p : p?.text)).filter((t) => typeof t === 'string');
  return texts.length > 0 && texts.every((t) => t.trim().startsWith('<session_context>'));
}

export class CliSessionRegistry {
  constructor({ cwd, homeDir = os.homedir() } = {}) {
    this.cwd = cwd;
    this.home = homeDir || os.homedir();
    this._codexCache = new Map();
  }

  async list(agent = null, options = {}) {
    const currentSessions = options?.currentSessions || {};
    const isCurrent = (id) => {
      if (!currentSessions) return false;
      if (currentSessions instanceof Set) return currentSessions.has(id);
      if (Array.isArray(currentSessions)) return currentSessions.includes(id);
      if (currentSessions instanceof Map) return currentSessions.has(id);
      return typeof currentSessions === 'object' && !!currentSessions[id];
    };
    const getTerminalId = (id) => {
      if (!currentSessions) return null;
      if (currentSessions instanceof Map) return currentSessions.get(id) || null;
      if (typeof currentSessions === 'object' && !Array.isArray(currentSessions) && !(currentSessions instanceof Set)) {
        return currentSessions[id] || null;
      }
      return null;
    };

    const results = [];
    if (!agent || agent === 'claude') results.push(...this._listClaude());
    if (!agent || agent === 'gemini') results.push(...(await this._listGemini()));
    if (!agent || agent === 'codex') results.push(...this._listCodex());

    // Filter out OrcheDev test-run sessions
    const filtered = results.filter((s) => {
      if (!s.title) return true;
      if (/^Echo:\s*CONSEC_/i.test(s.title)) return false;
      if (/^\[OrcheDev test\]/i.test(s.title)) return false;
      return true;
    });

    for (const s of filtered) {
      if (isCurrent(s.id)) {
        s.current = true;
        s.currentTerminalId = getTerminalId(s.id);
      }
    }

    filtered.sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
    return filtered;
  }

  _listClaude() {
    try {
      const sessionsMap = new Map();

      const scanDir = (dirPath) => {
        if (!fs.existsSync(dirPath)) return;
        const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
        for (const f of files) {
          const fullPath = path.join(dirPath, f);
          let stat;
          try {
            stat = fs.statSync(fullPath);
          } catch (e) {
            continue;
          }
          if (stat.size === 0) continue;
          const id = f.replace(/\.jsonl$/, '');
          const meta = extractClaudeSessionMeta(fullPath);
          if ((meta.messageCount || 0) < 1) continue;
          const title = meta.title || `Claude session — ${stat.mtime.toLocaleString()}`;
          const existing = sessionsMap.get(id);
          if (!existing || new Date(stat.mtime).getTime() > new Date(existing.lastActiveAt).getTime()) {
            sessionsMap.set(id, {
              id,
              agent: 'claude',
              title,
              lastActiveAt: stat.mtime.toISOString(),
              messageCount: meta.messageCount || 0
            });
          }
        }
      };

      // 1. Scan local home directory
      const baseDir = path.join(this.home, '.claude', 'projects');
      const localDirPath = resolveClaudeProjectDir(this.cwd, baseDir);
      scanDir(localDirPath);
      const legacyPath = path.join(baseDir, this.cwd.replace(/[:\\/ ]/g, '-'));
      if (legacyPath !== localDirPath) scanDir(legacyPath);

      // 2. Scan mirrored sessions directory
      const mirrorDirPath = path.join(this.cwd, '.workbench_cli_sessions', 'claude');
      scanDir(mirrorDirPath);

      return Array.from(sessionsMap.values());
    } catch (e) {
      logger.warn('CLI_SESSIONS:CLAUDE_LIST_FAILED', `Failed to list Claude sessions: ${e.message}`);
      return [];
    }
  }

  _listGeminiFromDisk() {
    try {
      const sessionsMap = new Map();

      const parseGeminiChat = (fullPath, fileStat) => {
        let sessionId = null;
        let title = null;
        let messageCount = 0;

        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          const lines = content.split('\n').filter(Boolean);
          if (lines.length > 0) {
            try {
              const first = JSON.parse(lines[0]);
              sessionId = first.sessionId || null;
            } catch (e) {}
          }
          for (const line of lines) {
            let obj;
            try {
              obj = JSON.parse(line);
            } catch (e) {
              continue;
            }
            if (obj?.$set?.summary) {
              title = obj.$set.summary;
            }
            // Gemini CLI writes its own "type":"user" <session_context> message the moment a
            // session starts, before anyone types; that one is not a user message.
            if (obj?.type === 'user' && !isGeminiContextMessage(obj)) {
              messageCount++;
              if (!title && Array.isArray(obj.content)) {
                for (const part of obj.content) {
                  const txt = part?.text;
                  if (txt && typeof txt === 'string' && !txt.trim().startsWith('<')) {
                    title = txt.trim().slice(0, 120);
                    break;
                  }
                }
              }
            }
          }
        } catch (e) {}

        if (sessionId && messageCount >= 1 && fileStat.size > 0) {
          const existing = sessionsMap.get(sessionId);
          if (!existing || new Date(fileStat.mtime).getTime() > new Date(existing.lastActiveAt).getTime()) {
            sessionsMap.set(sessionId, {
              id: sessionId,
              agent: 'gemini',
              title: title || `Gemini session — ${fileStat.mtime.toLocaleString()}`,
              lastActiveAt: fileStat.mtime.toISOString(),
              messageCount
            });
          }
        }
      };

      // 1. Scan local ~/.gemini/tmp directories matching this project's CWD
      const geminiTmp = path.join(this.home, '.gemini', 'tmp');
      if (fs.existsSync(geminiTmp)) {
        const normCwd = canonicalizePath(this.cwd);
        const dirs = fs.readdirSync(geminiTmp);
        for (const dir of dirs) {
          const fullDir = path.join(geminiTmp, dir);
          try {
            if (!fs.statSync(fullDir).isDirectory()) continue;
          } catch (e) { continue; }

          const rootFile = path.join(fullDir, '.project_root');
          if (!fs.existsSync(rootFile)) continue;

          let rootPath = '';
          try {
            rootPath = fs.readFileSync(rootFile, 'utf8').trim();
          } catch (e) { continue; }

          if (canonicalizePath(rootPath) !== normCwd) continue;

          const chatsDir = path.join(fullDir, 'chats');
          if (!fs.existsSync(chatsDir)) continue;

          const files = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.jsonl'));
          for (const f of files) {
            const fullPath = path.join(chatsDir, f);
            try {
              const fileStat = fs.statSync(fullPath);
              parseGeminiChat(fullPath, fileStat);
            } catch (e) {}
          }
        }
      }

      // 2. Scan mirrored sessions directory
      const mirrorGeminiDir = path.join(this.cwd, '.workbench_cli_sessions', 'gemini');
      if (fs.existsSync(mirrorGeminiDir)) {
        const files = fs.readdirSync(mirrorGeminiDir).filter((f) => f.endsWith('.jsonl'));
        for (const f of files) {
          const fullPath = path.join(mirrorGeminiDir, f);
          try {
            const fileStat = fs.statSync(fullPath);
            parseGeminiChat(fullPath, fileStat);
          } catch (e) {}
        }
      }

      return Array.from(sessionsMap.values());
    } catch (e) {
      logger.warn('CLI_SESSIONS:GEMINI_DISK_READ_FAILED', `Failed reading Gemini sessions from disk: ${e.message}`);
      return null;
    }
  }

  async _listGemini() {
    const diskSessions = this._listGeminiFromDisk();
    if (diskSessions !== null) {
      return diskSessions;
    }

    return new Promise((resolve) => {
      execFile('gemini', ['--list-sessions'], { cwd: this.cwd, timeout: 5000, windowsHide: true, shell: true }, (err, stdout) => {
        if (err || !stdout) {
          if (err) logger.warn('CLI_SESSIONS:GEMINI_LIST_FAILED', `Failed to list Gemini sessions: ${err.message}`);
          return resolve(diskSessions || []);
        }
        // Gemini's own output, e.g.: "  2. Compare slides (4 minutes ago) [uuid]"
        const re = /^\s*(\d+)\.\s+(.+?)\s+\(([^)]+)\)\s+\[([0-9a-fA-F-]{36})\]\s*$/;
        const sessions = [];
        for (const line of stdout.split(/\r?\n/)) {
          const m = line.match(re);
          if (!m) continue;
          const index = parseInt(m[1], 10);
          sessions.push({
            id: m[4],
            agent: 'gemini',
            title: m[2].trim(),
            lastActiveLabel: m[3].trim(),
            lastActiveAt: new Date(Date.now() - (index - 1) * 1000).toISOString(),
            messageCount: 0
          });
        }
        resolve(sessions);
      });
    });
  }

  _listCodexFromDisk() {
    try {
      const codexDir = path.join(this.home, '.codex', 'sessions');
      if (!fs.existsSync(codexDir)) return [];

      const sessionsMap = new Map();
      const normCwd = canonicalizePath(this.cwd);

      const files = [];
      const walk = (d, depth) => {
        if (files.length >= 200) return;
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
        entries.sort((a, b) => b.name.localeCompare(a.name));
        for (const e of entries) {
          if (files.length >= 200) break;
          const full = path.join(d, e.name);
          if (e.isDirectory()) {
            if (depth < 4) walk(full, depth + 1);
          } else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
            try {
              const stat = fs.statSync(full);
              files.push({ path: full, mtime: stat.mtime, mtimeMs: stat.mtimeMs });
            } catch (err) {}
          }
        }
      };
      walk(codexDir, 0);

      for (const f of files) {
        const cached = this._codexCache.get(f.path);
        if (cached && cached.mtimeMs === f.mtimeMs) {
          if (cached.session) sessionsMap.set(cached.session.id, cached.session);
          continue;
        }

        try {
          const content = fs.readFileSync(f.path, 'utf8');
          const lines = content.split('\n').filter(Boolean);
          if (lines.length === 0) continue;

          let meta = null;
          try { meta = JSON.parse(lines[0]); } catch (e) {}
          if (!meta || meta.type !== 'session_meta' || !meta.payload) continue;

          const payload = meta.payload;
          if (!payload.id || !payload.cwd) continue;
          if (canonicalizePath(payload.cwd) !== normCwd) {
            this._codexCache.set(f.path, { mtimeMs: f.mtimeMs, session: null });
            continue;
          }

          // Modern rollouts record each prompt as both a response item and a user event.
          const events = [];
          const items = [];
          for (const line of lines.slice(1)) {
            let obj;
            try { obj = JSON.parse(line); } catch { continue; }
            const p = obj?.payload ?? obj;
            if (p?.type === 'user_message' && typeof p.message === 'string') {
              events.push(p.message.trim());
            } else if (p?.role === 'user') {
              const text = Array.isArray(p.content)
                ? p.content.find(c => ['text', 'input_text'].includes(c?.type))?.text
                : p.content;
              if (typeof text === 'string' && !/^<(environment_context|instructions|permissions instructions)\b/i.test(text.trim())) {
                items.push(text.trim());
              }
            }
          }
          const prompts = events.length ? events : items;
          const messageCount = prompts.length;
          const title = prompts.find(text => text && !text.startsWith('<'))?.slice(0, 120);

          if (messageCount < 1) {
            this._codexCache.set(f.path, { mtimeMs: f.mtimeMs, session: null });
            continue;
          }

          const lastActiveAt = f.mtime.toISOString();
          const session = {
            id: payload.id,
            agent: 'codex',
            title: title || `Codex session — ${f.mtime.toLocaleString()}`,
            lastActiveAt,
            messageCount
          };
          this._codexCache.set(f.path, { mtimeMs: f.mtimeMs, session });
          sessionsMap.set(session.id, session);
        } catch (err) {
          this._codexCache.set(f.path, { mtimeMs: f.mtimeMs, session: null });
        }
      }

      return Array.from(sessionsMap.values());
    } catch (e) {
      logger.warn('CLI_SESSIONS:CODEX_LIST_FAILED', `Failed to list Codex sessions: ${e.message}`);
      return [];
    }
  }

  _listCodex() {
    return this._listCodexFromDisk().map(session => ({ ...session }));
  }

  /**
   * Verifies that a session file exists on disk for this project and has at least 1 user message.
   */
  isSessionResumable(agent, sessionId) {
    if (!sessionId || !agent) return false;
    const ag = String(agent).toLowerCase().trim();
    const sid = String(sessionId).trim();

    if (ag === 'gemini') {
      const diskSessions = this._listGeminiFromDisk() || [];
      return diskSessions.some((s) => s.id === sid && (s.messageCount || 0) >= 1);
    }
    if (ag === 'claude') {
      const claudeSessions = this._listClaude() || [];
      return claudeSessions.some((s) => s.id === sid && (s.messageCount || 0) >= 1);
    }
    if (ag === 'codex') {
      const codexSessions = this._listCodexFromDisk() || [];
      return codexSessions.some((s) => s.id === sid && (s.messageCount || 0) >= 1);
    }
    return false;
  }
}
