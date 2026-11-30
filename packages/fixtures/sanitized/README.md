# Sanitized fixtures

Real Claude Code sessions, recorded in a throwaway test project ("fixture-lab") with `scripts/fixtures/capture-hook.mjs`, and Codex app-server control responses, are cleaned before they are committed. The raw Claude recordings stay in `../raw/` (git-ignored).

| File                                        | Session                                                                                              |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `sessione-01`                               | multi-file rename (Grep, Read, Edit)                                                                 |
| `sessione-02`                               | a failing test fixed and re-run (Bash, Read, Edit)                                                   |
| `sessione-03`                               | a subagent explores `src/`, then a new file (Agent, Write)                                           |
| `sessione-04`                               | a denied `npx tsc` through the PowerShell tool                                                       |
| `sessione-05`                               | a missing file (Read error, Glob)                                                                    |
| `ollama-chat.synthetic.jsonl`               | hand-written `/api/chat` stream, not a recording                                                     |
| `claude-initialize.control.jsonl`           | Claude Code 2.1.326 answer to `initialize`: every model, a few commands and agents, no account field |
| `codex-experimental-features.control.jsonl` | Codex 0.171.0 `experimentalFeature/list`: beta, stable and removed examples                          |
| `codex-skills.control.jsonl`                | Codex 0.171.0 `skills/list`: one skill with paths replaced by fixture paths                          |
| `codex-mcp-servers.control.jsonl`           | Codex 0.171.0 `mcpServerStatus/list` in an isolated Codex home with no configured servers            |

Each session is `<name>.jsonl` (stream-json) plus `<name>.hooks.jsonl` (`{capturedAt, payload}`).

What the sanitizer guarantees:

- only the keys the normalizers need;
- file contents replaced by `<redacted>` lines, with line and diff counts kept;
- the workspace shown as `C:\fixtures\workspace` and any home as `C:\Users\user`;
- no user name, host name, git identity, e-mail address or secret.

`node scripts/fixtures/sanitize.mjs --check` verifies it, in CI too.
