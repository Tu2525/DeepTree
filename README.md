# DeepTree

Run many [DeepSeek](https://www.deepseek.com) agents in parallel from Claude Code, each in its own **git worktree**, so they can edit files and run commands without stepping on each other (or on you).

DeepTree is a Claude Code mod that adds one tool, `mcp__deeptree__ask`. Claude hands DeepSeek a self-contained task; DeepSeek works in a private worktree and branch, and Claude reviews the diff.

## What an agent can do

Glob, Grep, Read, Edit, Write, **Bash**, WebFetch, WebSearch.

## How it works

1. Each call creates `<repo>/../.ds-worktrees/<repo>-<id>` on branch `ds/<id>` from `HEAD`.
2. File paths the agent uses are redirected into that worktree; `Bash` runs there too.
3. When done, changes are **staged, not committed**, and the reply ends with the path and a diff stat. No changes means the worktree and branch are removed.
4. You (or Claude) review and apply:

```bash
git -C <path> diff --cached            # review
git -C <path> diff --cached | git apply   # apply to your tree
git worktree remove --force <path>     # clean up
```

Outside a git repo, or with `worktree: false`, it works in the current directory (don't do that for parallel calls).

Tool parameters: `prompt` (required), `model` (`deepseek-flash` default, `deepseek-v4-pro`, `deepseek-chat`, `deepseek-reasoner`), `thinking`, `worktree`.

## Install

1. Clone this repo.
2. Put your key in `~/.claude/settings.json`:
   ```json
   { "env": {
       "DEEPSEEK_API_KEY": "sk-...",
       "CLAUDE_CODE_PLUGIN_DIRS": "/absolute/path/to/DeepTree"
   } }
   ```
   (Use `;` to separate several plugin dirs on Windows, `:` elsewhere.)
3. Start a new Claude Code session.

Or try it for one session: `claude --plugin-dir /path/to/DeepTree`.

## Caveats

- Worktrees start from `HEAD`: uncommitted changes aren't visible to the agent.
- `Bash` runs through the mod, **bypassing Claude's permission prompts**, and nothing stops a command from leaving the worktree. Only use it where you'd trust the model with a shell.
- Don't put secrets in prompts; they go to DeepSeek's API.
- Each worktree has no build cache (e.g. a fresh `target/` for Rust).
- A killed call can leave a stale worktree: `git worktree prune` and delete `.ds-worktrees`.
- DeepSeek output can be confidently wrong. Review diffs.

## License

MIT
