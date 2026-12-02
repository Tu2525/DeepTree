# DeepTree handoff

For the next agent working on this repo. Read `README.md` first.

## What it is
A Claude Code mod (plugin id `deeptree`, tool `mcp__deeptree__ask`). One tool sends a prompt to DeepSeek's OpenAI-compatible API (`https://api.deepseek.com/chat/completions`) and runs a tool loop (max 25 steps). All logic is in `hooks/register.ts`; `hooks/hooks.json` just points at it.

## State (2026-12-02, v0.1.0)
Done, validated with `claude plugin validate .` (passes; only README/LICENSE/icon/author directory warnings), **never run end to end**. The tool only loads in a *new* Claude Code session. First job: run two parallel `mcp__deeptree__ask` calls in a git repo and confirm worktrees, path rewriting, Bash, and the final diff stat all work.

Implemented:
- Tools for DeepSeek: Glob, Grep, Read, Edit, Write (via `$.tool.call`, paths rewritten into the worktree), Bash (`$.process.run(['bash','-c',cmd])`, cwd = worktree, 120s default / 600s max), WebFetch, WebSearch.
- Per-call worktree: `git worktree add -b ds/<id> <repo>/../.ds-worktrees/<repo>-<id> HEAD`. On finish: `git add -A`, report `diff --cached --stat`; no changes means remove worktree and branch. Changes are left staged, **not committed** (the owner's other repo rejects non-UTC/foreign-author commits on push).
- `worktree:false` opts out. Outside a git repo it silently works in cwd.
- Prompt-cache friendliness: system prompt and `TOOLS` are static and sorted by name; messages are append-only. Keep it that way (dynamic data goes in the user turn).

## Setup on the owner's machine
`~/.claude/settings.json` `env` has `DEEPSEEK_API_KEY` and `CLAUDE_CODE_PLUGIN_DIRS=F:/Workspace/DeepTree`, so edits here hot-reload. Never commit the key.

## Gotchas (learned the hard way)
- The tool name is `mcp__<plugin name>__ask`; the `tool.run` matcher in `register.ts` must match `plugin.json` `name`. Rename both together.
- Editing `register.ts` via Python string replace mangled backslashes/newlines before; use the Edit tool. Check with `claude plugin validate .`.
- API reference for the mod runtime: grep `types/` after first load (`.claude-plugin/types/`, gitignored) or the plugin-authoring skill's `claude-code.d.ts` (`$.process.run`, `$.tool.call`, `$.http.fetch`, `$.env.get`).
- Worktrees start at `HEAD`: uncommitted work is invisible to the agent. Fresh worktrees have no build cache.
- The owner's DeepSeek review findings were mostly false positives on 2026-12-01; the lead must verify its output.

## Open problems / ideas
- Untested: Windows path forms (`F:/`, `/f/`, backslashes) in `toWt`; MSYS-style paths are not mapped.
- Bash bypasses Claude's permission prompts and can leave the worktree. Consider a denylist or running with a restricted cwd check.
- Stale worktrees after a killed call: add cleanup on `session.end`, or a `/deeptree-clean` command.
- Concurrency cap (many parallel calls may hit DeepSeek rate limits; handle 429 with backoff).
- Fail the apply step gracefully: maybe a helper command that applies `diff --cached` and removes the worktree.
- A `tool.run` test (`claude plugin test`) with a fake `$.http`/`$.process`.
- Add README, LICENSE, icon polish for the plugin directory; add a CHANGELOG once released.

## Rules
MIT licensed, public repo under Tu2525. Commits authored as Tu2525 with the noreply email already set in this repo's git config; no trailers. Keep it small: lazy and boring beats clever.
