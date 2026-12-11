// Deterministic, auditable policy for auto-approving Gemini CLI's own native
// interactive permission prompts (the "Allow execution of [Tool]? 1. Allow once ..."
// confirmations Gemini prints into its own terminal output).
//
// This is intentionally NOT "ask an AI to judge this command": the prompt text itself
// can contain content Gemini read from an external source (a ticket, a document, a
// file), so handing it to another model to classify as safe/unsafe just moves the
// prompt-injection attack surface one step sideways instead of closing it. Decisions
// here are made by matching the command against fixed, explicit categories -- the same
// kind of "read-only / no side effects" categories Claude Code itself treats as
// low-risk -- never by reasoning about the specific text.
//
// Hard rule, no exceptions: any prompt carrying Gemini's own "untrusted input" /
// "CRITICAL SECURITY WARNING" marker is always escalated to the human. That marker
// means an argument's *value* came from external content Gemini processed, which this
// policy has no way to independently verify -- the command name alone (even something
// as mundane as `cat`) tells you nothing about whether that value is safe.
//
// File-edit prompts ("Apply this change?") are a separate, narrower case: they are
// auto-approved only when the target file is one Claude itself listed in
// `expectedFiles` on a task it delegated to Gemini -- a task a human already approved
// through the workbench's own "Task Delegation Approval Required" modal before it ever
// reached Gemini's inbox. This is not a live judgment on the diff's content (which
// could itself contain adversarial text), just recognizing that the human's approval
// of that task already covers writes within its declared file list.

const UNTRUSTED_MARKERS = [
  'CRITICAL SECURITY WARNING',
  'Untrusted Command Flags Detected',
  'sourced from untrusted input'
];

// Gemini's prompt is a raw PTY snapshot, so it carries ANSI color/cursor-movement
// escape sequences and control characters. Stripped once, at the top of evaluate().
export function stripAnsi(text) {
  return String(text)
    // 1. replace cursor-forward \x1b[(\d*)C with that many spaces (default 1)
    .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(n ? parseInt(n, 10) : 1))
    // 2. remove OSC \x1b][\s\S]*?(?:\x07|\x1b\\)
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    // 3. remove CSI with private and intermediate bytes \x1b\[[0-?]*[ -/]*[@-~]
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // 4. remove other ESC two-byte sequences \x1b[@-Z\\-_]
    .replace(/\x1b[@-Z\\-_]/g, '')
    // 5. remove remaining C0 control characters except \n, \r and \t
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// Broad, Claude-Code-like "read-only, side-effect-free" categories. Matched against
// the command's leading verb/cmdlet, not the full text, so flags/arguments don't need
// to be enumerated -- but DANGEROUS_PATTERNS below still runs first as a hard veto.
const SAFE_CATEGORIES = [
  { name: 'fs-read-only', test: (cmd) => /^(Get-ChildItem|Get-Content|Get-Item|Get-Location|ls|dir|cat|head|tail|find|tree|pwd|wc|stat)\b/i.test(cmd) },
  { name: 'git-read-only', test: (cmd) => /^git\s+(status|log|diff|show|branch|remote(\s+-v)?|rev-parse|blame|describe)\b/i.test(cmd) },
  { name: 'process-inspect', test: (cmd) => /^(Get-Process|tasklist|ps)\b/i.test(cmd) },
  { name: 'echo-noop', test: (cmd) => /^(echo|Write-Output|Write-Host)\b/i.test(cmd) },
  { name: 'npm-read-only', test: (cmd) => /^npm\s+(list|ls|view|outdated|audit(\s+--dry-run)?)\b/i.test(cmd) }
];

// Hard veto, checked before categories: never auto-approve regardless of category
// match. Defense-in-depth in case a read-only-looking command is chained with
// something destructive.
const DANGEROUS_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bdel\s+\/[sf]/i,
  /Remove-Item/i,
  /\bformat\b/i,
  /\bshutdown\b/i,
  /\bnetsh\b/i,
  /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b/i,
  /\bsudo\b/i,
  /reg\s+add|reg\s+delete/i,
  />/ // any output redirection -- treat as a write even on a "read-only" verb
];

// A single PowerShell "call operator" invocation of a quoted path, e.g.
// & 'C:\Program Files\Git\bin\git.exe' status -- this is how PowerShell invokes an
// executable whose path contains spaces, not command chaining. Only this one leading
// occurrence is stripped before the chaining/piping check below; any further &, ;, or |
// left in the command still vetoes it as a compound command refused rather than reasoned
// about.
function stripLeadingCallOperator(cmd) {
  const match = cmd.match(/^&\s*(?:'[^']*'|"[^"]*")/);
  return match ? cmd.slice(match[0].length) : cmd;
}

function hasChainingOrPiping(cmd) {
  return /[|;&]/.test(stripLeadingCallOperator(cmd));
}

function containsUntrustedMarker(promptText) {
  const lower = promptText.toLowerCase();
  return UNTRUSTED_MARKERS.some((m) => lower.includes(m.toLowerCase()));
}

// File types never auto-approved for edit even if listed in a task's expectedFiles --
// defense-in-depth against a delegated task's own expectedFiles list being used to
// smuggle through a change to something security/CI-relevant.
const SENSITIVE_FILE_PATTERNS = [
  /package(-lock)?\.json$/i,
  /\.env(\..+)?$/i,
  /^\.github\/workflows\//i,
  /(^|\/)dockerfile$/i,
  /\.ya?ml$/i
];

// How Gemini CLI (@google/gemini-cli, bundle/interactiveCli-*.js, ToolConfirmationMessage)
// draws a confirmation, top to bottom, usually inside the tool group's own border:
//
//   shell ("exec"):  header line  "Shell <description>"          (tool display name + text)
//                    body         ╭──────────────╮
//                                 │ git status   │                 (the exact command, colorized)
//                                 ╰──────────────╯
//                    question     "Allow execution of [Shell]?"   then "1. Allow once" ...
//   edit:            header line  "Edit <relpath>: <old> => <new>"  | "Edit Create <relpath>"
//                                 | "WriteFile Writing to <relpath>"   (EditTool / WriteFileTool getDescription)
//                    body         ╭── diff of the change ──╮ ... ╰──╯
//                    question     "Apply this change?"            then "1. Allow once" ...
//
// Older builds printed "Target: <file>" for edits; that is still accepted.
//
// Everything is read from the text ABOVE the question of the newest prompt only. The body
// box must sit directly above the question. The header is searched only above that box,
// so text inside a diff or a command (which an agent controls) can never pose as the header.

// Enough for a full-screen prompt on a large terminal (e.g. 250 columns x 100 rows).
const MAX_PROMPT_LOOKBACK = 40000;

const BORDER_ONLY =/^[\s─━═┄┈╌╭╮╰╯┌┐└┘┏┓┗┛│┃║]*$/;

function unbox(line) {
  return line.replace(/^[\s│┃║]+/, '').replace(/[\s│┃║]+$/, '');
}

/**
 * Split the text above a question into the body box that sits directly above it and the
 * header text above that box. Returns { body: string[]|null, header: string[] }.
 */
function splitPromptRegion(pre) {
  const lines = pre.split(/\r?\n/);
  let i = lines.length - 1;
  while (i >= 0 && unbox(lines[i]) === '') i--; // blank lines between box and question
  if (i < 0 || !/[╰└┗]/.test(lines[i]) || !BORDER_ONLY.test(lines[i])) {
    return { body: null, header: lines };
  }
  const bottom = i;
  let top = -1;
  for (let j = bottom - 1; j >= 0; j--) {
    if (/[╭┌┏]/.test(lines[j]) && BORDER_ONLY.test(lines[j])) { top = j; break; }
  }
  if (top === -1) return { body: null, header: lines };
  const body = lines.slice(top + 1, bottom).map(unbox).filter(l => l !== '');
  // The header belongs to this prompt only if it sits inside the same outer tool box: stop
  // at that box's top border (a border line that is not itself inside a box). Without one
  // (older builds), everything above the body box is searched, nearest line first.
  let outerTop = -1;
  for (let j = top - 1; j >= 0; j--) {
    if (/^\s*[╭┌┏]/.test(lines[j]) && BORDER_ONLY.test(lines[j])) { outerTop = j; break; }
  }
  return { body, header: lines.slice(outerTop + 1, top) };
}

function lastHeaderMatch(headerLines, regex) {
  for (let i = headerLines.length - 1; i >= 0; i--) {
    const m = unbox(headerLines[i]).match(regex);
    if (m) return m;
  }
  return null;
}

export const HIDDEN_LINES_MARKER = /\.\.\.\s+(?:(?:first|last)\s+)?\d+\s+(?:lines?\s+)?hidden\b/i;

/** The command of the newest shell prompt, or { error } when it cannot be read safely. */
export function extractRequestedCommand(pre, { allowMultiLine = false } = {}) {
  const { body, header } = splitPromptRegion(pre);
  if (body) {
    if (body.length === 1) {
      // (Apollo) A line Gemini cut off ("…") or a hidden-lines marker hides text we cannot
      // check, such as a "; rm -rf" tail after a safe-looking start. Always ask the human.
      if (isTruncatedLine(body[0])) return { error: 'command-truncated' };
      return { command: body[0].trim(), lines: [body[0].trim()] };
    }
    if (allowMultiLine) {
      if (body.some(isTruncatedLine)) {
        return { error: 'multi-line-hidden' };
      }
      return { command: body.join('\n'), lines: body };
    }
    return { error: 'multi-line-command' };
  }
  // No body box (older builds): "Shell <command>" on the header line. \b keeps a window
  // title such as "Windows PowerShell 5.1" from matching.
  const m = lastHeaderMatch(header, /\b(?:Shell|run_shell_command)\s{1,4}(.+)$/);
  if (m && isTruncatedLine(m[1])) return { error: 'command-truncated' };
  return m ? { command: m[1].trim(), lines: [m[1].trim()] } : { error: 'command-not-parsed' };
}

/** A command line that hides text: a hidden-lines marker, or cut off with "…". */
function isTruncatedLine(line) {
  return HIDDEN_LINES_MARKER.test(line) || String(line).trim().endsWith('…');
}

/** The target file of the newest edit prompt, or null. */
function extractEditTarget(pre) {
  const { header } = splitPromptRegion(pre);
  const m = lastHeaderMatch(header, /\b(?:Edit|WriteFile)\s{1,4}(?:Create\s+|Writing to\s+|No file changes to\s+)?(.+?)(?::\s.*)?$/);
  // With several edits queued, Gemini 0.72 adds a right-aligned "1 of 2" to the header line.
  if (m) return m[1].replace(/\s{2,}\d+\s+of\s+\d+\s*$/, '').trim().replace(/^["']|["']$/g, '');
  const legacy = lastHeaderMatch(header, /Target:\s*["']?([^"']+)["']?$/i);
  return legacy ? legacy[1].trim() : null;
}

function extractSkillName(promptText) {
  const match = promptText.match(/Activate Skill\s+"([^"]+)"/i);
  return match ? match[1].trim() : null;
}

function normalizeForCompare(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function fileMatchesExpected(fileName, expectedFiles) {
  if (!fileName || !Array.isArray(expectedFiles) || expectedFiles.length === 0) return null;
  const norm = normalizeForCompare(fileName);
  return expectedFiles.find((ef) => {
    const efNorm = normalizeForCompare(ef);
    return norm === efNorm || norm.endsWith('/' + efNorm) || efNorm.endsWith('/' + norm);
  }) || null;
}

// sleepMode is the user-controlled "Sleep Mode" toggle (see server.js / the workbench
// header button): an opt-in, explicitly logged widening of shell auto-approval for
// unattended stretches (e.g. overnight). It only widens the SAFE_CATEGORIES allowlist
// below -- the untrusted-input-marker check and DANGEROUS_PATTERNS veto above are NOT
// affected by it and stay in force unconditionally. It never applies to edit or skill
// prompts, only shell execution prompts.
function evaluateShellPrompt(region, sleepMode = false) {
  if (containsUntrustedMarker(region.all)) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'untrusted-input-marker' };
  }

  const { command, lines, error } = extractRequestedCommand(region.pre, { allowMultiLine: sleepMode });
  if (!command) {
    return { isPrompt: true, decision: 'ESCALATE', reason: error || 'command-not-parsed' };
  }

  if (lines && lines.length > 1) {
    // Multi-line in Sleep Mode: verify every line on its own, joined with '', and joined with ' '
    for (const line of lines) {
      if (hasChainingOrPiping(line) || DANGEROUS_PATTERNS.some((p) => p.test(line))) {
        return { isPrompt: true, decision: 'ESCALATE', reason: 'matches-dangerous-pattern', command };
      }
    }
    const joinEmpty = lines.join('');
    if (hasChainingOrPiping(joinEmpty) || DANGEROUS_PATTERNS.some((p) => p.test(joinEmpty))) {
      return { isPrompt: true, decision: 'ESCALATE', reason: 'matches-dangerous-pattern', command };
    }
    const joinSpace = lines.join(' ');
    if (hasChainingOrPiping(joinSpace) || DANGEROUS_PATTERNS.some((p) => p.test(joinSpace))) {
      return { isPrompt: true, decision: 'ESCALATE', reason: 'matches-dangerous-pattern', command };
    }
    return { isPrompt: true, decision: 'AUTO_APPROVE', reason: 'sleep-mode-multi-line', command };
  }

  if (hasChainingOrPiping(command) || DANGEROUS_PATTERNS.some((p) => p.test(command))) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'matches-dangerous-pattern', command };
  }

  const matched = SAFE_CATEGORIES.find((c) => c.test(command.trim()));
  if (matched) {
    return { isPrompt: true, decision: 'AUTO_APPROVE', reason: matched.name, command };
  }

  if (sleepMode) {
    return { isPrompt: true, decision: 'AUTO_APPROVE', reason: 'sleep-mode-all-shell', command };
  }

  return { isPrompt: true, decision: 'ESCALATE', reason: 'no-safe-category-match', command };
}

function evaluateEditPrompt(region, context) {
  if (containsUntrustedMarker(region.all)) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'untrusted-input-marker' };
  }

  const fileName = extractEditTarget(region.pre);
  if (!fileName) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'edit-target-not-parsed' };
  }

  if (SENSITIVE_FILE_PATTERNS.some((p) => p.test(fileName))) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'sensitive-file', command: fileName };
  }

  const claimedTasks = (context && (context.claimedDelegatedTasks || context.claimedClaudeDelegatedTasks)) || [];
  for (const task of claimedTasks) {
    const matchedEntry = fileMatchesExpected(fileName, task.expectedFiles);
    if (matchedEntry) {
      return {
        isPrompt: true,
        decision: 'AUTO_APPROVE',
        reason: `delegated-task:${task.correlationId}`,
        command: fileName
      };
    }
  }

  // BUG-036: Check if file matches expected files of a recently timed-out task
  const timedOutTasks = (context && context.recentlyTimedOutTasks) || [];
  for (const task of timedOutTasks) {
    const matchedEntry = fileMatchesExpected(fileName, task.expectedFiles);
    if (matchedEntry) {
      return {
        isPrompt: true,
        decision: 'ESCALATE',
        reason: 'timed-out-task',
        command: fileName,
        correlationId: task.correlationId
      };
    }
  }

  return { isPrompt: true, decision: 'ESCALATE', reason: 'no-matching-delegated-task', command: fileName };
}

function evaluateSkillActivationPrompt(promptText, context) {
  if (containsUntrustedMarker(promptText)) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'untrusted-input-marker' };
  }

  // A workspace skill can shadow an approved user skill. Require an explicit
  // source plus a fresh check of the entire installed tree and launch identity.
  const skillName = extractSkillName(promptText) || /^Activate Skill: ([a-z0-9-]+)\b/.exec(promptText)?.[1];
  // Gemini 0.72 prints the absolute directory after the resource summary.
  // Never accept a path embedded in free-form description text.
  const header = /^Activate Skill(?: "[a-z0-9-]+"|: [a-z0-9-]+)\r?\n(?:Location|Source):[ \t]*([^\r\n]+SKILL\.md)\r?$/m.exec(promptText);
  const resources = [...promptText.matchAll(/Resources to be shared with the model:/gi)];
  const folder = resources.length === 1 && /Showing up to \d+ items \(files \+ folders\)\.[^\r\n]*\r?\n[\s│]*?((?:\/|[A-Za-z]:\\)[^\r\n│]+[\\/])[ \t│]*\r?$/m.exec(promptText.slice(resources[0].index));
  const source = resources.length ? (folder && folder[1] + 'SKILL.md') : header?.[1];
  if (!skillName || !source || !context.trustedSkill?.(skillName, source)) {
    return { isPrompt: true, decision: 'ESCALATE', reason: 'unverified-skill', command: skillName };
  }
  return { isPrompt: true, decision: 'AUTO_APPROVE', reason: 'skill-activation', command: skillName };
}

/**
 * @param {string} promptText - a quiet-output snapshot of the Gemini terminal's raw
 *   PTY output (may include ANSI escape sequences).
 * @param {{claimedDelegatedTasks?: Array<{correlationId: string, expectedFiles: string[]}>, claimedClaudeDelegatedTasks?: Array<{correlationId: string, expectedFiles: string[]}>, sleepMode?: boolean}} [context]
 *   - claimedDelegatedTasks: currently CLAIMED/RUNNING tasks delegated to this terminal,
 *     used to scope edit-prompt auto-approval to files declared in expectedFiles.
 *   - sleepMode: user-controlled toggle that widens shell-prompt auto-approval beyond
 *     SAFE_CATEGORIES to any command that isn't dangerous/untrusted. Has no effect on edit
 *     or skill-activation prompts.
 * @returns {{isPrompt: boolean, decision?: 'AUTO_APPROVE'|'ESCALATE', reason?: string, command?: string}}
 */
export function evaluate(promptText, context = {}) {
  const stripped = stripAnsi(promptText);

  // The snapshot is a rolling window of recent output, so it can still hold prompts that
  // were already answered. Only the newest prompt counts: the one whose question appears
  // last. Its region runs from the end of the previous question (or at most
  // MAX_PROMPT_LOOKBACK chars back) to the end of the snapshot. A long diff fills the whole
  // screen: in Gemini 0.72 at 169x59 the "Edit <file>" header sits ~8,200 characters above
  // the question (BUG-019), so the window must cover a full screen.
  const QUESTIONS = [
    { type: 'edit', re: /Apply this change\?/g },
    { type: 'shell', re: /Allow execution of/g },
    { type: 'skill', re: /Activate Skill/g }
  ];
  const hits = [];
  for (const q of QUESTIONS) {
    for (const m of stripped.matchAll(q.re)) hits.push({ type: q.type, idx: m.index, end: m.index + m[0].length });
  }
  if (hits.length === 0) return { isPrompt: false };
  hits.sort((a, b) => a.idx - b.idx);
  const latest = hits[hits.length - 1];
  const previous = hits.length > 1 ? hits[hits.length - 2] : null;
  const start = Math.max(previous ? previous.end : 0, latest.idx - MAX_PROMPT_LOOKBACK);
  const pre = stripped.slice(start, latest.idx);
  const post = stripped.slice(latest.idx);
  const region = { pre, post, all: pre + post };

  if (latest.type === 'edit') {
    if (!/Allow once/i.test(post)) return { isPrompt: false };
    return evaluateEditPrompt(region, context);
  }
  if (latest.type === 'shell') {
    if (!/Allow once/i.test(post)) return { isPrompt: false };
    // MCP tool calls ask "Allow execution of MCP tool ..."; they are not shell commands.
    if (/^Allow execution of\s+MCP tool/i.test(post)) {
      return { isPrompt: true, decision: 'ESCALATE', reason: 'mcp-tool' };
    }
    return evaluateShellPrompt(region, !!context.sleepMode);
  }
  if (latest.type === 'skill') {
    if (!/Do you want to proceed\?/i.test(post) && !/Allow once/i.test(post)) return { isPrompt: false };
    return evaluateSkillActivationPrompt(post, context);
  }
  return { isPrompt: false };
}
