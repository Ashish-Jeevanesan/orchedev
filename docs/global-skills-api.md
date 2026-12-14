# Global Skills API

Use X-Session-Token and JSON under /api/skills. All successes return 200 with the full snapshot below. Refresh on skills_changed (empty event payload).

```js
{
  skills: [{
    name, enabled, cli: {claude:true,gemini:true,codex:true},
    active: Version|null, pending: Version|null, previous: Version|null,
    sync: {claude: Sync, gemini: Sync, codex: Sync}
  }],
  sessions: [{id, cli, stale, idle}],
  conflicts: [{name,cli,message}]
}
// Version = {hash,description,markdown,files:[{path,size}],warnings:[string],createdAt,approvedAt}
// timestamps in ms, approvedAt null for unapproved
// Sync = {status, message} status is synced | disabled | pending | conflict | error
```

* GET /api/skills reads state.
* POST /api/skills stages {files:[{path,data}]} (base64 data, relative paths including optional matching top folder) or {archive:{name,data}} (.zip or .skill, base64). Limit 200 files, 5 MiB decoded total, 8 MiB JSON. Returns extra staged (skill name). A new upload replaces pending only. Review markdown, warnings and files. Scripts can run with user privileges.
* POST /api/skills/:name/approve {hash} activates that pending hash, retaining one previous approved version. First approval enables all three by default. Updates preserve switches.
* POST /api/skills/:name/rollback {hash} swaps previous (supply its hash) and active.
* PATCH /api/skills/:name {enabled:boolean} and/or {cli:{codex:false}} merges switches.
* DELETE /api/skills/:name removes all versions and unmodified managed copies. DELETE /api/skills/:name/pending discards staged version only.
* POST /api/skills/reconcile {} retries sync. Conflicts preserve personal or edited files. Resolve manually then reconcile.
* POST /api/skills/restart-idle {ids:[terminalId,...]} explicitly restarts selected stale idle sessions fresh. Returns extra restarted:[id], skipped:[id]. Busy or uncertain sessions wait. No automatic restarts. Stale means restart recommended even if CLI hot reloads.

Errors return {error:string,code:string} (auth may omit code), 400 invalid input, 401 unauthorized, 404 missing, 409 version mismatch, 413 too large, 500 storage failure. Inspect sync even on success. Scope is this data directory across all workspaces. CLI home copies can also be visible outside OrcheDev.

## Storage and compatibility

The work store's global_skills table holds each version's files, its SHA-256 digest, switches and installation receipts. Hashing covers sorted relative paths and contents, including auxiliary files. SKILL.md uses UTF-8 with CRLF normalized to LF and a 256 KiB cap. Use lowercase ASCII names starting with a letter or digit and containing only letters, digits and hyphens (64 characters maximum). The top folder, when supplied, must match. Portable relative file names only. The importer rejects archive links, duplicate paths, embedded hooks and MCP configuration.

The server places copies under the configured home in .claude/skills, .gemini/skills and .codex/skills. Each directory has an .orchedev-managed receipt. Reconciliation runs at startup, on CLI launch, after mutations and on explicit retry. Missing copies are restored. Ownership and content are checked before replacement or cleanup. Integrations removal disables the skills and preserves their database versions. Personal skills and locally edited copies stay in place. Custom CLI home overrides, project-local precedence and third-party extensions may affect what a CLI sees. Synced reports the managed copy's state. Scripts are stored without executable permissions.

## Isolated discovery checks

On macOS, Gemini 0.72.1 listed the enabled copy with gemini skills list and omitted it after disable on the next invocation. Claude Code 2.1.346 debug logs reported one user skill and then zero on a fresh invocation after disable. The empty-input print probe exited 1, so this checks discovery only. Codex 0.177.4 app-server skills/list returned the isolated test skill, then dropped it on forceReload after removal. Interactive hot reload and model invocation remain unverified. A stale session requires an explicit fresh restart for predictable discovery. Save any draft first.

Gemini's generated policy asks for activation even in Sleep Mode. A bare skill name cannot authorize a prompt. Automatic approval requires a recognized source in the prompt, a matching launch snapshot and a currently approved, enabled, intact managed tree. Missing, wrapped or ambiguous paths may require manual approval. This checks the terminal prompt and local files. It cannot authenticate arbitrary terminal text. The policy and prompt handling were tested with fake CLIs and representative output. A live model request in YOLO mode was not tested.

Run `npm run test:skills:qa` with Gemini CLI on PATH for the independent integration checks. The discovery test uses a temporary home and working directory. It stages, approves and deletes a skill through OrcheDev's authenticated handlers and checks each state with a fresh `gemini skills list` process. The terminal lifecycle tests use stub CLIs. This suite runs separately from the offline release checks because it requires Gemini CLI.
