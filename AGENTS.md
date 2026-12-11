# Agent notes for OrcheDev

- **New machine or new session?** Read the "Project memory" section of [CLAUDE.md](CLAUDE.md) first: people, architecture, setup, secrets (names only), releases, bug state, decisions and roadmap.
- To add, cut or ship a release, follow [RELEASING.md](RELEASING.md) exactly.
- When you find or fix a bug, add it to [BUGS.md](BUGS.md) as the next BUG-NNN: what happens, evidence, root cause, fix, and the tests that cover it (with pass counts).
- A fix that touches terminals, sessions or how a CLI is launched is not done until it has been checked against the real CLI (Claude Code, Gemini CLI, Codex) or a fake CLI that behaves like it (full-screen redraws, resize, real exit codes). Tests that only stub `restartTerminal` or copy UI logic into a harness do not count. Record the live check in the BUGS.md entry.
