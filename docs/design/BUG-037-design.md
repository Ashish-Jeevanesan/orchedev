# BUG-037 design: follow a Gemini terminal into the session it actually writes

Author: Apollo, 2026-12-09. This replaces Atlas's draft of the same name: its switch detection read only the last 8 KB of each chat file and relied on `logs.json` showing the new session, and neither holds (see 1.2).

## 1. Facts (checked on the live files, 2026-12-09)

### 1.1 What Gemini 0.72.1 writes
- **`logs.json` keeps logging under the ID the process was started with, even after `/resume`.** `~/.gemini/tmp/custom-oct/logs.json`:
  ```
  2026-12-08T12:35:25.424Z ae219d3f 0 "/resume"
  2026-12-08T12:44:31.282Z ae219d3f 1 "[OrcheDev] New task CORR_1796733869167_6"
  2026-12-08T12:56:46.169Z ae219d3f 2 "[OrcheDev] New task CORR_1796734603772_c"
  ```
  Both tasks went into `61542a00`'s file. So `logs.json` tells **which terminal** typed `/resume` and **when**, not where it went. A process started with `--resume X` logs under X (the `3da04a9b` entries continue across OrcheDev's exit-199 relaunch at 14:57).
- **Every resume appends three records to the resumed file**, whether it was the `/resume` picker or `--resume`:
  ```
  6702: {"$set":{"sessionId":"61542a00-437f-403e-a339-c6fd57d8a67f"}}
  6703: {"$patch":{"updates":[{"id":"d04923d3…","content":[{"text":"<session_context>…
  6704: {"$set":{"lastUpdated":"2026-12-08T12:35:27.321Z"}}
  ```
  (`session-2026-12-07T12-55-61542a00.jsonl`; the same triple is at lines 1146–1148 of `3da04a9b`, from OrcheDev's `--resume` at 14:57:58.) The ID is always the file's **own** ID. A fresh session never writes a `$set.sessionId` record.
- The resume marker can be far from the end: line 6702 of 7244, with 43 MB in total. `{"$set":{"lastUpdated":…}}` is written after almost every record (2,501 times in that file), so a reader always knows the time of the part it is reading.
- The chat record of a typed message can be logged later than its `logs.json` entry: 12:44:31.282 in `logs.json` and `"timestamp":"2026-12-08T12:44:42.967Z"` in the chat.

### 1.2 Code today (grep lines)
```
server/terminal_manager.js:1779:    const cliSessionId = resumeSessionId || newSessionId;
server/terminal_manager.js:1840:      cliSessionId,
server/terminal_manager.js:1858:      startTime: Date.now(),
server/terminal_manager.js:2071:            const next = this.startTerminal(id, { cwd: terminalRecord.cwd, resumeSessionId: terminalRecord.cliSessionId || null });
server/terminal_manager.js:2087:    for (const listener of this._globalExitListeners) {
server/terminal_manager.js:1120:      cliSessionId: term.cliSessionId,        (hibernate)
server/server.js:177:    this.terminalManager.onGlobalExit((id) => {
server/server.js:607:    if (!status?.cliSessionId) return;
server/server.js:613:      this.transcriptMirror.mirrorGemini(status.cliSessionId, this.currentProjectCwd);
server/server.js:506:      const claudeId = this.terminalManager.getStatus('claude').cliSessionId;   (pairing)
server/server.js:802:      const sessionId = st?.cliSessionId || null;
server/server.js:807:      if (sessionId && this.cliSessionRegistry.isSessionResumable('gemini', sessionId)) {
server/server.js:1821:              currentSessions[st.cliSessionId] = inst.id;
server/server.js:1922:          if (currentStatus?.status === 'RUNNING' && currentStatus?.cliSessionId === sessionId) {
server/transcript_mirror.js:143:            if (parsed.sessionId === cliSessionId || f.includes(cliSessionId.slice(0, 8))) {
server/cli_session_registry.js:223:              sessionId = first.sessionId || null;
server/cli_session_registry.js:468:      return diskSessions.some((s) => s.id === sid && (s.messageCount || 0) >= 1);
```
`terminalRecord.cliSessionId` is set once at spawn and never changes. Everything above reads it: mirror, pairing, Sessions list, "already running this session", approval switch, exit-199 relaunch, hibernate. **So the fix is to keep `cliSessionId` equal to the session Gemini is really writing.** Then every consumer is right without being changed. The mirror (`transcript_mirror.js:143`) and `isSessionResumable` find a session by the first-line ID, and that already works for `61542a00` (its first line is `"sessionId":"61542a00-…"`).

The exit listeners (`terminal_manager.js:2087`) run synchronously before the 100 ms exit-199 relaunch timer reads `terminalRecord.cliSessionId` (line 2071). So a refresh done in the server's exit listener (`server.js:177` → `_mirrorTerminal`) is in time.

## 2. Design

### 2.1 New: `server/gemini_active_session.js` (pure functions, no server state)
- `findGeminiProjectDir(homeDir, cwd)` **NEW**: the `~/.gemini/tmp/<slug>` whose `.project_root` matches `cwd`. Same comparison as `transcript_mirror.js` (`path.resolve(...).toLowerCase()`). Moved there and reused by the mirror, not copied.
- `readGeminiLogs(projectDir)` **NEW**: parses `logs.json` (small: 41 entries today). Returns `[]` on any error.
- `findResumeMarkers(filePath, sinceMs)` **NEW**: reads the file **backwards** in 1 MB chunks with `fs.openSync(p, 'r')` + `readSync`, so nothing is locked (BUG-040). It collects every `{"$set":{"sessionId":X}}` line together with the `{"$set":{"lastUpdated":T}}` that follows it, and stops once it reads a `lastUpdated` older than `sinceMs - 60 s`. It returns `[{ sessionId: X, at: T }]`. Cost: only what was written since the resume, and it runs once per new `/resume` (2.2).
- `chatHasUserText(filePath, text, fromMs, toMs)` **NEW**: backwards scan of the same kind. True if a `"type":"user"` record whose `timestamp` falls in the window has text equal to `text` (first 200 chars).
- `resolveGeminiSwitch({ projectDir, terminal, others, now })` **NEW**, where `terminal = { id, logSessionId, currentSessionId, startTime, lastResumeHandledAt }`. It returns `{ action: 'none' | 'switch' | 'ambiguous' | 'refused', sessionId?, filePath?, resumeAt, reason }`:
  1. `R` = the newest `logs.json` entry with `sessionId === logSessionId`, `message.trim()` equal to `/resume` or starting with `/resume `, `timestamp >= startTime - 2 s`, and `timestamp > lastResumeHandledAt`. If there is none, return `none` (the common case, and cheap: one small JSON read).
  2. Window `W = [R.t - 1 s, N.t + 60 s]`, where `N` is the next `logs.json` entry under `logSessionId` after `R`. If there is none, the window ends at `now`.
  3. Candidates: every chat file with `mtimeMs >= R.t - 1 s`, other than the current session's file. For each, `findResumeMarkers(file, R.t)`. Keep markers with `at` in `W` and `sessionId !== currentSessionId`.
  4. No candidate: return `none` with `resumeAt: R.t` (the picker was cancelled, or the user picked the current session).
  5. Drop a candidate that is another **running** Gemini terminal's `currentSessionId` (`others`). Return `refused`: two terminals would write one file.
  6. **Two terminals:** if `R`'s window overlaps another running terminal's own `/resume` window (step 2 computed for each of `others`), the candidate is attributed only if `N` exists and `chatHasUserText(candidate, N.message, N.t - 5 s, N.t + 120 s)` is true. Otherwise return `ambiguous`. The same applies when more than one candidate is left.
  7. Exactly one candidate left: return `switch`.

### 2.2 Terminal record (terminal_manager.js)
- **NEW** `terminalRecord.geminiLogSessionId`: set to `cliSessionId` at spawn (next to line 1840), never changed afterwards. It is the ID that `logs.json` uses for this process.
- **NEW** `terminalRecord.lastResumeHandledAt = 0`.
- **NEW** method `switchCliSession(id, sessionId, resumeAt)`: sets `cliSessionId = sessionId` and `lastResumeHandledAt = resumeAt`. It returns the old ID. `getStatus` keeps returning `cliSessionId` (now the active one), and also returns `logSessionId` for diagnostics.
- **NEW** method `markResumeHandled(id, resumeAt)`, for `none`, `ambiguous` and `refused`, so that the same `/resume` is not scanned again.

### 2.3 Server (server.js)
- **NEW** `_refreshGeminiSession(id)`: for a running Gemini terminal, it calls `resolveGeminiSwitch` with the other running Gemini terminals as `others`.
  - On `switch`:
    - calls `switchCliSession`;
    - logs `MIRROR:GEMINI_SESSION_SWITCHED` with `{ terminalId, from, to, file, bytes }`;
    - calls `_recordSessionPairing()`;
    - broadcasts `terminal_status`.
  - On `ambiguous`: logs `MIRROR:GEMINI_SESSION_SWITCH_AMBIGUOUS` once per `/resume`, with the candidate IDs. It never switches.
  - On `refused`: logs `MIRROR:GEMINI_SESSION_SWITCH_REFUSED` with the other terminal's ID.
- It is called:
  - at the start of `_mirrorTerminal` for Gemini terminals (`server.js:604`), which runs on quiet output (10 s debounce), on task events and on exit, including the exit before an exit-199 relaunch;
  - at the start of `_switchGeminiApprovalMode`, before line 802 reads `cliSessionId`, so that a `/resume` from the last 10 s is not missed.
- `_switchGeminiApprovalMode`: no other change. With `cliSessionId` now `61542a00`, line 807 checks the right session.

### 2.4 Large-session warning (BUG-021), warn and never block
- **NEW** in `startTerminal`, when a Gemini terminal is started with `resumeSessionId`: find the file with `findGeminiProjectDir` plus a first-line ID match. If it is over 20 MB (**NEW** constant `GEMINI_LARGE_RESUME_BYTES`), log `TERMINAL:GEMINI_LARGE_RESUME` (WARN) with `{ terminalId, sessionId, bytes }`, and set `terminalRecord.resumeSizeBytes`. `getStatus` returns it, so the pane can show it later. The resume always goes ahead.
- This one place covers the approval switch, the exit-199 relaunch, a manual resume from the Sessions list and a hibernate wake.

### 2.5 Order with BUG-040
After this fix, the mirror copies the big file that Gemini is really writing (43 MB). Today it copies the small dead launch file. With today's `copyFileSync` that makes BUG-040 (EBUSY) more likely, so **BUG-040's shared-read, append-only mirror must ship in the same release.** `findResumeMarkers` already reads without locking.

## 3. The incident walked through
1. 12:34:52: the terminal starts. `cliSessionId = geminiLogSessionId = ae219d3f`, `startTime = 12:34:52`.
2. 12:35:25: `/resume` is logged under `ae219d3f`. 12:35:27: the marker triple is written to `61542a00`.
3. The next `_mirrorTerminal('gemini')` (quiet output, within about 10 s):
   - `R` = 12:35:25, and there is no `N` yet, so the window is 12:35:24 to now;
   - the candidate is `61542a00` (mtime 12:35:27), with marker `at` 12:35:27, inside the window;
   - no other Gemini terminal is running, so the result is `switch`;
   - the log shows `MIRROR:GEMINI_SESSION_SWITCHED ae219d3f → 61542a00`, and the mirror copies `61542a00` from then on.
4. 12:44 to 14:00: both tasks run. The mirror keeps copying `61542a00`. Later `logs.json` entries are not `/resume`, so this costs one small JSON read per tick.
5. 14:00:22: Sleep Mode turns on.
   - `_refreshGeminiSession` returns `none`, because the `/resume` was already handled.
   - `isSessionResumable('gemini','61542a00')` is true.
   - The restart uses `--resume 61542a00…` and logs `TERMINAL:GEMINI_LARGE_RESUME` (43 MB).
   - The switch logs `resumed: true`, so the conversation is kept.
6. The launch file `ae219d3f` is still deleted by Gemini at exit (it has no user turns). Nothing refers to it any more.

## 4. Existing behaviour kept
| Behaviour | Kept how |
|---|---|
| No `/resume`: everything uses the launch ID, as today | `resolveGeminiSwitch` returns `none` at step 1, so `cliSessionId` is unchanged |
| BUG-018: a never-typed session is not resumed | `isSessionResumable` is unchanged, and the switch checks the resolved ID |
| A failed resume falls back to a fresh start (BUG-018) | unchanged: `onResumeFailure` |
| Exit-199 relaunch resumes "the same session" | now the session it was really in: the exit listener refreshes before the 100 ms timer |
| Claude terminals | untouched: `_refreshGeminiSession` runs only for Gemini integrations |
| Hibernate and wake resume `cliSessionId` | now the active one |
| The mirror finds files by first-line ID | unchanged |

## 5. Tests: new `tests/test_gemini_session_switch.js`
It uses a temp HOME with `~/.gemini/tmp/proj/{.project_root, logs.json, chats/*.jsonl}`, written in the real formats above (the marker triple and `lastUpdated` records).
1. **Unit, `resolveGeminiSwitch`:**
   - 1.1 no `/resume` → `none`;
   - 1.2 `/resume` plus the marker in an older file → `switch` to that file. The marker sits **before 2 MB of later records** (catches a tail-only scan);
   - 1.3 `/resume` then a cancelled picker (no marker) → `none`, and the resume is marked handled;
   - 1.4 the marker is older than the `/resume` (an earlier resume of that file) → not a candidate;
   - 1.5 a `/resume` from before this terminal's `startTime` is ignored.
2. **Two terminals in one folder:**
   - 2.1 A resumes into X, B has no `/resume` → A switches, B stays;
   - 2.2 A and B both type `/resume` within the same minute, X is updated, and only A's next message text is in X → A switches, B gets `ambiguous` or `none` and never X;
   - 2.3 the same without any next message → both `ambiguous`, nobody switches;
   - 2.4 A resumes into B's current session → `refused`.
3. **Server integration:**
   - a real `WorkbenchServer` with the stub CLI (`tests/helpers/stub_cli.mjs`) as `gemini`, temp HOME;
   - write the files for its `logSessionId`, call `_mirrorTerminal('gemini')`, then assert `getStatus().cliSessionId` is the new ID, `MIRROR:GEMINI_SESSION_SWITCHED` is in the log and the mirror folder has the file;
   - then `_switchGeminiApprovalMode('gemini','yolo','test')` → the stub's `env` / argv probe shows `--resume <new id>`.
4. **Exit 199:** the stub exits 199 after the switch, and the relaunch argv has the new ID.
5. **Large resume:** a 21 MB file → `TERMINAL:GEMINI_LARGE_RESUME`, and the resume still happens. A 19 MB file → no warning.
6. **Mutations** (each must make a named test FAIL, with the FAIL lines pasted from a real run, then the file restored and `grep MUTATION` = 0):
   - (a) scan only the last 8 KB → 1.2;
   - (b) skip step 6 → 2.2 / 2.3;
   - (c) skip step 5 → 2.4;
   - (d) don't refresh in `_switchGeminiApprovalMode` → 3;
   - (e) block instead of warn → 5.
- Add the file to TEST_GATE in `scripts/release.mjs`.

**Live check (BUGS.md):**
- (1) Stub CLI: add a `resume <file>` command to `tests/helpers/stub_cli.mjs` that writes the real marker triple and the `logs.json` entry, then run checks 3 and 4 against a real server.
- (2) Real Gemini, after the release, in the installed app: `/resume` into an older chat, then turn Sleep Mode on → the log shows `SESSION_SWITCHED`, then `resumed: true`, and the conversation is intact.

## 6. Requirement table
| Fix step / acceptance criterion (BUGS.md) | Section |
|---|---|
| Resume the conversation Gemini was really in | 2.1, 2.3, 3 (step 5) |
| The mirror follows the file and logs `MIRROR:GEMINI_SESSION_SWITCHED` | 2.3, 3 (step 3) |
| Never resume another terminal's session; ambiguous → don't switch | 2.1 steps 5–6, tests 2.x |
| Warn (don't block) over 20 MB (BUG-021) | 2.4, test 5 |
| Sleep Mode switch in the middle of a conversation → `resumed: true` | 3 (step 5), test 3 |
| The mirror has every conversation (no gaps) | 2.3; the copy itself is BUG-040 (2.5) |
| Tests: fake chat folders, the active file changes, the lookup returns it | 5 |
