// OrcheDev's hard guards for Gemini CLI, written as a Gemini policy-engine file and passed
// with --policy on every Gemini launch (BUG-019).
//
// Why a policy file: Sleep Mode runs Gemini with --approval-mode yolo, where Gemini approves
// every tool call itself and OrcheDev's own prompt checks (gemini_approval_policy.js) never
// see a prompt. Gemini's policy engine still applies `deny` rules in yolo. This was checked
// against the real Gemini CLI 0.72 on 2026-12-05: with this file, write_file to secret.key
// and `rm -rf victim` were refused with "Tool execution denied by policy"; without it, the
// write succeeded. Rules without `modes` apply in every approval mode, so the same guards
// also hold when Sleep Mode is off.
//
// Files given with --policy load in Gemini's user tier, which ranks above the built-in
// yolo allow rule.
//
// Not covered here, because Gemini already refuses them in every mode, yolo included
// (also checked live): edits outside the workspace folder ("Path not in workspace") and
// writes to .env files.
//
// Patterns are RE2 (no lookahead, no backreferences), matched against Gemini's stable JSON
// of the tool arguments. In that JSON, Windows backslashes appear doubled.

export const GUARDED_EDIT_TOOLS = ['write_file', 'replace'];

// Case-insensitive without (?i:...), so the same pattern runs in RE2 and in JS tests.
function ci(word) {
  return word.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
}

// Matched against the "file_path" argument of write_file / replace.
// Optional directory prefix groups ([^\"]*[\\/])? were split into separate rules to avoid
// Gemini CLI nested-quantifier / ReDoS heuristic rejections (BUG-026).
export const DENIED_FILE_RULES = [
  { name: 'env-files', pattern: String.raw`"file_path":"\.env[^"\\/]*"`, label: '.env files' },
  { name: 'env-files-dir', pattern: String.raw`"file_path":"[^"]*[\\/]\.env[^"\\/]*"`, label: '.env files' },
  { name: 'key-files', pattern: String.raw`"file_path":"[^"]*\.key"`, label: '*.key files' },
  { name: 'pem-files', pattern: String.raw`"file_path":"[^"]*\.pem"`, label: '*.pem files' },
  { name: 'ssh-keys', pattern: String.raw`"file_path":"id_(rsa|dsa|ecdsa|ed25519)[^"\\/]*"`, label: 'SSH keys (id_*)' },
  { name: 'ssh-keys-dir', pattern: String.raw`"file_path":"[^"]*[\\/]id_(rsa|dsa|ecdsa|ed25519)[^"\\/]*"`, label: 'SSH keys (id_*)' },
  { name: 'git-dir', pattern: String.raw`"file_path":"\.git"`, label: 'the .git folder' },
  { name: 'git-dir-sub', pattern: String.raw`"file_path":"\.git[\\/][^"]*"`, label: 'the .git folder' },
  { name: 'git-dir-nested', pattern: String.raw`"file_path":"[^"]*[\\/]\.git"`, label: 'the .git folder' },
  { name: 'git-dir-nested-sub', pattern: String.raw`"file_path":"[^"]*[\\/]\.git[\\/][^"]*"`, label: 'the .git folder' }
];

// Matched against the shell command (commandRegex starts at the beginning of the command,
// so each one begins with .* to match anywhere in a chained command). These follow the
// destructive entries of DANGEROUS_PATTERNS in gemini_approval_policy.js; broad ones there
// that are fine in normal work (any curl, any '>' redirection) are not blocked here.
// del /s and rd /s use two separate rules each (before and after arguments) to avoid
// nested quantifier / ReDoS rejections (BUG-026).
export const DENIED_COMMAND_RULES = [
  { name: 'rm-rf', regex: String.raw`.*\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b`, label: 'rm -rf' },
  { name: 'del-s', regex: String.raw`.*\b(${ci('del')}|${ci('erase')})\s+/[sS]\b`, label: 'del /s' },
  { name: 'del-s-after', regex: String.raw`.*\b(${ci('del')}|${ci('erase')})\s[^&|;]*\s/[sS]\b`, label: 'del /s' },
  { name: 'rd-s', regex: String.raw`.*\b(${ci('rd')}|${ci('rmdir')})\s+/[sS]\b`, label: 'rd /s' },
  { name: 'rd-s-after', regex: String.raw`.*\b(${ci('rd')}|${ci('rmdir')})\s[^&|;]*\s/[sS]\b`, label: 'rd /s' },
  { name: 'remove-item-recurse', regex: String.raw`.*\b(${ci('remove-item')}|${ci('ri')}|${ci('rm')})\b.*\s-${ci('recurse')}\b`, label: 'Remove-Item -Recurse' },
  { name: 'format-drive', regex: String.raw`.*\b${ci('format')}(\.${ci('com')})?\s+[a-zA-Z]:`, label: 'format <drive>' },
  { name: 'shutdown', regex: String.raw`.*\b(${ci('shutdown')}|${ci('stop-computer')}|${ci('restart-computer')})\b`, label: 'shutdown' },
  { name: 'reg-delete', regex: String.raw`.*\b${ci('reg')}\s+${ci('delete')}\b`, label: 'reg delete' },
  { name: 'git-push-force', regex: String.raw`.*\bgit\s+push\b.*\s(--force(-with-lease)?|-f)\b`, label: 'git push --force' },
  { name: 'pipe-to-shell', regex: String.raw`.*\b(curl|wget|${ci('invoke-webrequest')}|${ci('invoke-restmethod')}|${ci('iwr')}|${ci('irm')})\b.*\|\s*(sh|bash|zsh|pwsh|${ci('powershell')}|${ci('iex')}|${ci('invoke-expression')})\b`, label: 'curl … | sh' },
  { name: 'sudo', regex: String.raw`.*\bsudo\s`, label: 'sudo' }
];

// Gemini CLI v0.72.1 constraints (bundle/chunk-57FPKB5U.js)
export const GEMINI_MAX_PATTERN_LENGTH = 2048;
export const GEMINI_NESTED_QUANTIFIER = /\([^)]*[*+?{][^\n\r\u2028\u2029]*\)[*+?{]/;

/**
 * Validates a regex pattern against Gemini CLI's policy engine constraints (RE2 syntax + ReDoS heuristic).
 * @param {string} pattern
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateGuardPattern(pattern) {
  if (typeof pattern !== 'string') {
    return { ok: false, error: 'Pattern must be a string' };
  }
  if (pattern.length > GEMINI_MAX_PATTERN_LENGTH) {
    return { ok: false, error: `Pattern exceeds length limit of ${GEMINI_MAX_PATTERN_LENGTH} characters` };
  }
  if (GEMINI_NESTED_QUANTIFIER.test(pattern)) {
    return { ok: false, error: 'Nested quantifier detected (potential ReDoS)' };
  }
  if (/\(\?[=!<]/.test(pattern)) {
    return { ok: false, error: 'Lookaround is forbidden in RE2' };
  }
  // Inline flags like (?i:...) or (?i) are forbidden, but non-capturing (?:...) is allowed.
  if (/\(\?(?![!=:<>])[a-z-]*[:)]/i.test(pattern)) {
    return { ok: false, error: 'Inline flags are forbidden in RE2' };
  }
  // Backreference: unescaped backslash followed by a digit 1-9
  if (/(^|[^\\])(\\\\)*\\([1-9])/.test(pattern)) {
    return { ok: false, error: 'Backreferences are forbidden in RE2' };
  }
  try {
    new RegExp(pattern);
  } catch (err) {
    return { ok: false, error: `Invalid regular expression: ${err.message}` };
  }
  return { ok: true };
}

/**
 * Validates all defined guard rules and returns a list of invalid entries.
 * @returns {Array<{ name: string, error: string, pattern: string }>}
 */
export function validateGuardRules() {
  const invalid = [];
  for (const r of DENIED_FILE_RULES) {
    const res = validateGuardPattern(r.pattern);
    if (!res.ok) invalid.push({ name: r.name, error: res.error, pattern: r.pattern });
  }
  for (const r of DENIED_COMMAND_RULES) {
    const res = validateGuardPattern(r.regex);
    if (!res.ok) invalid.push({ name: r.name, error: res.error, pattern: r.regex });
  }
  return invalid;
}

function tomlLiteral(s) {
  // TOML literal strings cannot contain a single quote; none of the patterns above do.
  if (s.includes("'")) throw new Error(`Pattern contains a single quote: ${s}`);
  return `'${s}'`;
}

export function buildGeminiGuardPolicy({ onInvalid } = {}) {
  const out = [
    '# Generated by OrcheDev (server/gemini_guard_policy.js). Do not edit: it is rewritten on',
    '# every Gemini launch. Deny rules apply in every approval mode, including yolo.',
    ''
  ];
  for (const r of DENIED_FILE_RULES) {
    const check = validateGuardPattern(r.pattern);
    if (!check.ok) {
      if (typeof onInvalid === 'function') {
        onInvalid({ name: r.name, error: check.error, pattern: r.pattern });
      }
      continue;
    }
    out.push('[[rule]]');
    out.push(`toolName = [${GUARDED_EDIT_TOOLS.map((t) => `"${t}"`).join(', ')}]`);
    out.push(`argsPattern = ${tomlLiteral(r.pattern)}`);
    out.push('decision = "deny"');
    out.push('priority = 900');
    out.push(`denyMessage = "Blocked by OrcheDev: editing ${r.label} is not allowed"`);
    out.push('');
  }
  for (const r of DENIED_COMMAND_RULES) {
    const check = validateGuardPattern(r.regex);
    if (!check.ok) {
      if (typeof onInvalid === 'function') {
        onInvalid({ name: r.name, error: check.error, pattern: r.regex });
      }
      continue;
    }
    out.push('[[rule]]');
    out.push('toolName = "run_shell_command"');
    out.push(`commandRegex = ${tomlLiteral(r.regex)}`);
    out.push('decision = "deny"');
    out.push('priority = 900');
    out.push(`denyMessage = "Blocked by OrcheDev: ${r.label} is not allowed"`);
    out.push('');
  }
  // YOLO would otherwise bypass the PTY approval checks for skills.
  out.push('[[rule]]', 'toolName = "activate_skill"', 'decision = "ask_user"', 'priority = 950', '');
  return out.join('\n');
}

export const GEMINI_APPROVAL_MODES = ['default', 'yolo'];
