import type { Register } from 'claude-code'

const URL = 'https://api.deepseek.com/chat/completions'
const MAX_STEPS = 25
const OUT_CAP = 10_000   // ~2,500 tokens max per tool output before first send (messages stay append-only)
const DEFAULT_MODEL = 'deepseek-flash'

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } })

// Claude Code tools DeepSeek may call (Edit/Write change files); sorted deterministically by name so `tools` stays byte-identical.
const TOOLS = [
  fn('Bash', 'Run a bash command in your working directory (a private git worktree). Use for build/test/git. timeout_s default 120, max 600.', {
    command: { type: 'string' }, timeout_s: { type: 'integer' },
  }, ['command']),
  fn('Edit', 'Replace exact text in a file (read it first). old_string must be unique unless replace_all.', {
    file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' },
  }, ['file_path', 'old_string', 'new_string']),
  fn('Glob', 'Find files by glob pattern, e.g. "**/*.rs".', { pattern: { type: 'string' }, path: { type: 'string' } }, ['pattern']),
  fn('Grep', 'Search file contents with ripgrep regex.', {
    pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' },
    output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] }, '-n': { type: 'boolean' }, '-C': { type: 'integer' },
  }, ['pattern']),
  fn('Read', 'Read a file. Absolute path.', { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, ['file_path']),
  fn('Write', 'Create or overwrite a file with content. Absolute path.', { file_path: { type: 'string' }, content: { type: 'string' } }, ['file_path', 'content']),
  fn('WebFetch', 'Fetch a URL and answer a question about it.', { url: { type: 'string' }, prompt: { type: 'string' } }, ['url', 'prompt']),
  fn('WebSearch', 'Search the web.', { query: { type: 'string' } }, ['query']),
]
const ALLOWED = new Set(TOOLS.map(t => t.function.name))

// Static byte-identical system prompt: dynamic values (like PWD) go into the user turn to preserve KV prefix caching.
const SYSTEM_PROMPT =
  'You are a concise coding/research agent. Use the tools to look things up instead of guessing; paths are absolute. ' +
  'You work in your own private git worktree (path given in the task): relative paths resolve there, edits are isolated from other agents. ' +
  'Do not cd outside it and do not commit; leave changes in the working tree. When done, reply with the final answer only.'

function extractCacheHit(usage: any): number {
  if (!usage || typeof usage !== 'object') return 0
  const candidates = [
    usage.prompt_cache_hit_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.cache_read_input_tokens,
    usage.cached_content_token_count,
  ]
  for (const v of candidates) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  }
  return 0
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'ask',
      description:
        'Run a DeepSeek agent on a self-contained task and return its final answer. It has no memory of this conversation, so give a complete brief. ' +
        'It can call tools itself: Glob, Grep, Read, Edit, Write, Bash, WebFetch, WebSearch. When the session is in a git repo, each call runs in its own git worktree (branch ds/<id>) so parallel calls never collide; the reply ends with the worktree path and diff stat. Changes are left staged, uncommitted: review with `git -C <path> diff --cached`, apply with `git -C <path> diff --cached | git apply`, then `git worktree remove --force <path>`. Calls with no changes clean up after themselves. Pass worktree:false to work directly in the session directory (do not do that for parallel calls). ' +
        'Optional `model`: "deepseek-flash" (default, 1M ctx), "deepseek-v4-pro", "deepseek-chat", or "deepseek-reasoner". ' +
        'Optional `thinking`: boolean (default false for fast/cheap drafting; true enables thinking mode). Several calls in one message run in parallel. Never put secrets in the prompt.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          model: { type: 'string', enum: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'] },
          thinking: { type: 'boolean' },
          worktree: { type: 'boolean' },
        },
        required: ['prompt'],
      },
      isDeferred: false,
      isReadOnly: false,
      isConcurrencySafe: true,
    })
    return next(e)
  })

  on('tool.run', { tool: 'mcp__deepseek__ask' }, async ($, e, next) => {
    const { prompt, model, thinking, worktree } = e as unknown as { prompt: string; model?: string; thinking?: boolean; worktree?: boolean }
    const key = await $.env.get('DEEPSEEK_API_KEY')
    if (!key) return { deny: 'DEEPSEEK_API_KEY is not set in the environment Claude Code was started from.' }
    const selectedModel = model ?? DEFAULT_MODEL
    const useThinking = selectedModel === 'deepseek-reasoner' ? true : Boolean(thinking)
    const git = async (argv: string[], cwd?: string) => $.process.run(['git', ...argv], cwd ? { cwd } : undefined)
    const id = Math.random().toString(36).slice(2, 8)
    let root = '', wt = '', pwd = (await $.env.get('PWD')) ?? 'unknown'
    if (worktree !== false) {
      try {
        const top = await git(['rev-parse', '--show-toplevel'])
        if (top.exitCode === 0) {
          root = top.stdout.trim().replace(/\\/g, '/')
          const prefix = (await git(['rev-parse', '--show-prefix'])).stdout.trim()
          const dir = `${root}/../.ds-worktrees/${root.split('/').pop()}-${id}`
          const add = await git(['worktree', 'add', '-b', `ds/${id}`, dir, 'HEAD'])
          if (add.exitCode === 0) {
            wt = (await git(['rev-parse', '--show-toplevel'], dir)).stdout.trim().replace(/\\/g, '/')
            pwd = prefix ? `${wt}/${prefix.replace(/[/\\]$/, '')}` : wt
          } else root = ''
        }
      } catch { root = ''; wt = '' }
    }
    // Map any path the agent gives into its worktree (absolute paths under the repo root, or relative ones).
    const toWt = (p: unknown): unknown => {
      if (!wt || typeof p !== 'string') return p
      const n = p.replace(/\\/g, '/')
      if (n.toLowerCase().startsWith(root.toLowerCase() + '/') || n.toLowerCase() === root.toLowerCase()) return wt + n.slice(root.length)
      if (!/^([a-zA-Z]:)?\//.test(n)) return `${pwd}/${n}`
      return p
    }
    const finish = async (text: string): Promise<string> => {
      if (!wt) return text
      await git(['add', '-A'], wt)
      const stat = await git(['diff', '--cached', '--stat'], wt)
      if (!stat.stdout.trim()) {
        await git(['worktree', 'remove', '--force', wt])
        await git(['branch', '-D', `ds/${id}`])
        return `${text}\n\n[worktree: no changes, removed]`
      }
      return `${text}\n\n[worktree: ${wt} (branch ds/${id}, changes staged, uncommitted)]\n${stat.stdout.trim()}`
    }
    // Keep messages[0] + TOOLS strictly static and messages strictly append-only across tool steps for prefix caching.
    const messages: any[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `Working directory${wt ? ' (private git worktree)' : ''}: ${pwd}\n\n${prompt}` },
    ]
    let totalPrompt = 0
    let totalCacheHit = 0
    let totalOut = 0
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        if (next.signal?.aborted) return { deny: 'cancelled' }
        const body: Record<string, unknown> = { model: selectedModel, messages, tools: TOOLS }
        if (!useThinking && (selectedModel === 'deepseek-flash' || selectedModel === 'deepseek-v4-pro')) {
          body.thinking = { type: 'disabled' }
        }
        const r = await $.http.fetch(URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
          timeoutMs: 300_000,
        })
        if (!r.ok) return { deny: `DeepSeek ${r.status}: ${r.text.slice(0, 500)}` }
        const parsed = JSON.parse(r.text)
        const usage = parsed?.usage
        if (usage && typeof usage === 'object') {
          totalPrompt += Number(usage.prompt_tokens ?? 0)
          totalCacheHit += extractCacheHit(usage)
          totalOut += Number(usage.completion_tokens ?? 0)
        }
        const msg = parsed?.choices?.[0]?.message
        if (!msg) return { deny: `DeepSeek returned no message: ${r.text.slice(0, 500)}` }
        const calls = msg.tool_calls ?? []
        // Inside an active multi-round tool loop, preserve reasoning_content verbatim (required by thinking APIs).
        const assistantMsg: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content ?? '',
          ...(calls.length ? { tool_calls: calls } : {}),
          ...(calls.length && msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
        }
        messages.push(assistantMsg)
        if (!calls.length) {
          const text = msg.content || '(empty reply)'
          const stats = `[deepseek: ${selectedModel} · ${step + 1} step(s) · cache_hit=${totalCacheHit}/${totalPrompt} · out=${totalOut}]`
          return { result: await finish(`${text}\n\n${stats}`) }
        }
        const outs = await Promise.all(calls.map(async (c: any) => {
          let out: string
          try {
            if (!ALLOWED.has(c.function.name)) throw new Error(`tool ${c.function.name} is not available`)
            const args = JSON.parse(c.function.arguments || '{}')
            if (c.function.name === 'Bash') {
              const r = await $.process.run(['bash', '-c', String(args.command)], {
                cwd: wt ? pwd : undefined,
                timeoutMs: Math.min(Math.max(Number(args.timeout_s) || 120, 1), 600) * 1000,
              })
              return { role: 'tool', tool_call_id: c.id, content: `exit ${r.exitCode}\n${r.stdout}${r.stderr ? '\nstderr:\n' + r.stderr : ''}`.slice(0, OUT_CAP) }
            }
            if (wt) {
              for (const k of ['file_path', 'path']) if (k in args) args[k] = toWt(args[k])
              if ((c.function.name === 'Glob' || c.function.name === 'Grep') && !args.path) args.path = pwd
            }
            const res: any = await $.tool.call({ tool: c.function.name, ...args } as any)
            out = res.deny ? `error: ${res.deny}` : String(res.text ?? JSON.stringify(res.result))
          } catch (err) {
            out = `error: ${String(err)}`
          }
          return { role: 'tool', tool_call_id: c.id, content: out.slice(0, OUT_CAP) }
        }))
        messages.push(...outs)
      }
      return { result: await finish(`DeepSeek agent hit the ${MAX_STEPS}-step limit without a final answer.`) }
    } catch (err) {
      return { result: await finish(`DeepSeek call failed: ${String(err).slice(0, 500)}`) }
    }
  })
}
