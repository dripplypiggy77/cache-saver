// Pure functions: no `$`, so every rule here is testable on its own.

export type Ttl = '5m' | '1h'

export const ttlMs = (ttl: Ttl) => (ttl === '1h' ? 3_600_000 : 300_000)

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  return n >= 1000 ? Math.round(n / 1000) + 'k' : String(Math.round(n))
}

export function fmtDuration(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h}h ${min % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export const estimateTokens = (chars: number) => Math.ceil(chars / 4)

// ---------------------------------------------------------------- secrets

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]'],
  [/(\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s"']{8,}/gi, '$1[REDACTED]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi, '$1[REDACTED]$2'],
  [/(\b[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]*["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;]{6,}/gi, '$1[REDACTED]'],
]

export function redactPatterns(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

// ---------------------------------------------------------------- cold guard

export type ColdInput = {
  now: number
  contextTokens: number | undefined
  /** When the cache goes cold, when something knows it. */
  expiresAt: number | undefined
  lastRequestAt: number | undefined
  ttl: Ttl | undefined
}

export type ColdVerdict = { isCold: boolean; idleMs: number | undefined; tokens: number }

/** Missing data means "not cold": the guard never blocks on a guess it cannot make. */
export function judgeCold(i: ColdInput): ColdVerdict {
  const tokens = i.contextTokens ?? 0
  const idleMs = i.lastRequestAt === undefined ? undefined : Math.max(0, i.now - i.lastRequestAt)
  let isCold = false
  if (i.expiresAt !== undefined) isCold = i.now >= i.expiresAt
  // An unknown TTL is read as the longer one, so a warm cache is not mistaken for cold.
  else if (idleMs !== undefined) isCold = idleMs >= ttlMs(i.ttl ?? '1h')
  return { isCold, idleMs, tokens }
}

export function blockMessage(v: ColdVerdict, handoff: 'handoff' | 'fallback' | 'none', savedTo: string | undefined): string {
  const idle = v.idleMs === undefined ? '' : ` after ${fmtDuration(v.idleMs)} idle`
  const fresh =
    handoff === 'none'
      ? '/clear starts fresh (no handoff was saved for this project).'
      : `/clear, then /cache-saver:continue starts fresh from the ${handoff === 'handoff' ? 'saved handoff' : 'automatic notes (no handoff for this session)'}.`
  return [
    `cache-saver stopped this prompt: the prompt cache has probably expired${idle}.`,
    `Sending it reprocesses about ${fmtTokens(v.tokens)} tokens with no cache to read.`,
    `  1. ${fresh}`,
    `  2. Send it again to continue this session anyway.`,
    savedTo ? `Your prompt is saved in ${savedTo}.` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------------------------------------------------------------- tool output

const NOISY = [
  /^(npm|pnpm|yarn|bun)(\.cmd)? +(run +)?[\w:-]*(test|build|lint|check|typecheck|install|ci|compile)/,
  /^(npx|pnpm exec|bunx) +(jest|vitest|playwright|cypress|tsc|eslint|webpack|vite|next)\b/,
  /^(jest|vitest|pytest|tox|mocha|tsc|eslint|webpack|rspec|phpunit|ctest|msbuild)\b/,
  /^(python3?|py)(\.exe)? +-m +(pytest|unittest|build|pip +install)/,
  /^(pip|pip3|poetry|uv) +(install|sync|build)/,
  /^(cargo) +(test|build|check|clippy)/,
  /^go +(test|build|vet)/,
  /^dotnet +(test|build|restore|publish)/,
  /^(mvn|gradle|\.\/gradlew|\.\\gradlew(\.bat)?)\b/,
  /^(make|cmake|ninja|bazel)\b/,
  /^(docker|podman) +(build|compose +(build|logs)|logs)/,
  /^(kubectl +logs|journalctl)\b/,
  /^(claude +plugin +test)\b/,
  /^(tail|cat|type|Get-Content|gc)\b[^|;&]*\.log\b/i,
]

// Anything that prints file contents keeps the whole command out of reach.
const READS_SOURCE = /(^|[|;&]\s*)(cat|type|sed|awk|head|less|more|grep|rg|findstr|Get-Content|gc|Select-String|git +(diff|show|log|blame|grep))\b(?![^|;&]*\.log\b)/i

export function isNoisyCommand(command: string): boolean {
  if (READS_SOURCE.test(command)) return false
  return command
    .split(/&&|\|\||[;\n|&]/)
    .map(part => part.trim().replace(/^(\w+=\S+\s+)+/, ''))
    .some(part => NOISY.some(pattern => pattern.test(part)))
}

/** Claude Code already cut this text before any hook saw it: what is missing cannot be saved or searched. */
export const isAlreadyCut = (text: string) => /\[\d+ characters truncated\]/.test(text)

const ERROR_LINE =
  /(\berr(or)?s?\b|\bfail(ed|ure|ures|s)?\b|\bfatal\b|\bexception\b|\btraceback\b|\bpanic(ked)?\b|assert|✗|✖|✘|●|\(fail\)|^E\s|Error:|error\[|error TS\d+|exit code [1-9])/i
const HEAD = 15
const TAIL = 40
const BEFORE = 3
const AFTER = 12

/** Keeps the start, the end, and every error line with what surrounds it. Undefined when trimming is not worth it. */
export function trimText(text: string, savedTo: string, aboveChars: number): string | undefined {
  if (text.length <= aboveChars) return undefined
  const lines = text.split(/\r?\n/)
  const keep = new Array<boolean>(lines.length).fill(false)
  const mark = (from: number, to: number) => {
    for (let i = Math.max(0, from); i < Math.min(lines.length, to); i++) keep[i] = true
  }
  mark(0, HEAD)
  mark(lines.length - TAIL, lines.length)
  let inTrace = false
  lines.forEach((line, i) => {
    if (ERROR_LINE.test(line)) {
      mark(i - BEFORE, i + AFTER + 1)
      inTrace = true
    } else if (inTrace && /^\s+\S/.test(line)) {
      // An indented run after an error is its stack or diff: keep all of it.
      keep[i] = true
    } else if (!keep[i]) {
      inTrace = false
    }
  })
  const out: string[] = []
  let skipped = 0
  const flush = () => {
    if (skipped) out.push(`[... ${skipped} lines omitted ...]`)
    skipped = 0
  }
  lines.forEach((line, i) => {
    if (keep[i]) {
      flush()
      out.push(line)
    } else skipped++
  })
  flush()
  out.push(`[cache-saver trimmed this output. Full text: ${savedTo}]`)
  const result = out.join('\n')
  return result.length < text.length * 0.7 ? result : undefined
}

// ---------------------------------------------------------------- handoff

export const HANDOFF_MAX_CHARS = 6000 // about 1,500 tokens

export function clampHandoff(text: string): string {
  if (text.length <= HANDOFF_MAX_CHARS) return text
  const cut = text.slice(0, HANDOFF_MAX_CHARS)
  return cut.slice(0, Math.max(cut.lastIndexOf('\n'), HANDOFF_MAX_CHARS - 500)) + '\n[cut to stay under 1,500 tokens]'
}

export type Note = { at: number; session: string; body: string }

export const writeNote = (note: Note) => `<!-- cache-saver at=${note.at} session=${note.session} -->\n${note.body}\n`

export function readNote(text: string | undefined): Note | undefined {
  if (!text) return undefined
  const m = /^<!-- cache-saver at=(\d+) session=(\S*) -->\r?\n([\s\S]*)$/.exec(text)
  return m ? { at: Number(m[1]), session: m[2]!, body: m[3]!.trim() } : { at: 0, session: '', body: text.trim() }
}

export type Prompt = { at: number; text: string }
export type Fallback = { prompts: Prompt[]; files: string[]; gitStatus: string | undefined }

export function fallbackBody(f: Fallback): string {
  const prompts = f.prompts.map(p => `- ${p.text.replace(/\s+/g, ' ').slice(0, 300)}`)
  const git = f.gitStatus?.split('\n').filter(Boolean)
  return [
    '# Automatic notes (script-written, not a summary)',
    '## Recent prompts, oldest first',
    prompts.join('\n') || '- none recorded',
    '## Files Claude edited',
    f.files.slice(-30).map(x => `- ${x}`).join('\n') || '- none recorded',
    '## git status',
    git ? git.slice(0, 40).join('\n') || 'clean' : 'not available',
  ].join('\n')
}

/** What /cache-saver:continue loads: the written handoff, or the notes where those are the newer record. */
export function pickContinuation(handoff: Note | undefined, fallback: Note | undefined): { kind: 'handoff' | 'fallback'; body: string; at: number } | undefined {
  if (handoff && (!fallback || handoff.session === fallback.session || handoff.at >= fallback.at)) {
    const later = fallback && fallback.session === handoff.session && fallback.at > handoff.at + 60_000
    const body = later ? `${handoff.body}\n\n---\nWork continued after that handoff. Newer notes:\n${fallback.body}` : handoff.body
    return { kind: 'handoff', body: clampHandoff(body), at: handoff.at }
  }
  return fallback ? { kind: 'fallback', body: clampHandoff(fallback.body), at: fallback.at } : undefined
}

// ---------------------------------------------------------------- stats

export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}
export type Turn = Usage & { at: number; agent?: true; context?: number; ttl?: Ttl; miss?: true }
export type ToolTotal = { calls: number; chars: number; saved: number }
export type Stats = { turns: Turn[]; tools: Record<string, ToolTotal> }

export const emptyStats = (): Stats => ({ turns: [], tools: {} })

/** A large re-write of what was already cached reads as a miss. A heuristic, not the API's own answer. */
export function isLikelyMiss(u: Usage, previousContext: number): boolean {
  return previousContext > 20_000 && u.cache_creation_input_tokens >= previousContext * 0.5
}

// List-price multipliers of the base input rate. A few models read cheaper than 0.1x.
const WRITE_RATE: Record<Ttl, number> = { '5m': 1.25, '1h': 2 }
const READ_RATE = 0.1

export type TtlEstimate = { gaps: number; short: number; middle: number; long: number; cost5m: number; cost1h: number }

/**
 * Replays the main conversation's gaps under each lifetime, in units of base-rate input tokens.
 * Each turn either reads the previous context or, after a gap longer than the lifetime, writes it again;
 * what the turn added is written either way. Tool steps inside one turn are not counted.
 */
export function estimateTtl(turns: Turn[]): TtlEstimate {
  const main = turns.filter(t => !t.agent && t.context !== undefined)
  const e: TtlEstimate = { gaps: 0, short: 0, middle: 0, long: 0, cost5m: 0, cost1h: 0 }
  for (let i = 1; i < main.length; i++) {
    const before = main[i - 1]!.context!
    const gap = main[i]!.at - main[i - 1]!.at
    const added = Math.max(0, main[i]!.context! - before)
    e.gaps++
    if (gap < 300_000) e.short++
    else if (gap < 3_600_000) e.middle++
    else e.long++
    for (const ttl of ['5m', '1h'] as const) {
      const cost = before * (gap >= ttlMs(ttl) ? WRITE_RATE[ttl] : READ_RATE) + added * WRITE_RATE[ttl]
      if (ttl === '5m') e.cost5m += cost
      else e.cost1h += cost
    }
  }
  return e
}

export function statsReport(stats: Stats, missCauses: readonly string[] | undefined): string {
  const sum = (turns: Turn[], key: keyof Usage) => turns.reduce((n, t) => n + t[key], 0)
  const main = stats.turns.filter(t => !t.agent)
  const agents = stats.turns.filter(t => t.agent)
  if (!stats.turns.length && !Object.keys(stats.tools).length) return 'cache-saver stats: nothing recorded in this session yet.'
  const line = (label: string, turns: Turn[]) => {
    const read = sum(turns, 'cache_read_input_tokens')
    const write = sum(turns, 'cache_creation_input_tokens')
    const input = sum(turns, 'input_tokens')
    const total = read + write + input
    const hit = total ? Math.round((read / total) * 100) : 0
    return `${label}: ${turns.length} turns · cache read ${fmtTokens(read)} · cache write ${fmtTokens(write)} · uncached ${fmtTokens(input)} · output ${fmtTokens(sum(turns, 'output_tokens'))} · ${hit}% from cache`
  }
  const misses = main.filter(t => t.miss)
  const tools = Object.entries(stats.tools)
    .sort((a, b) => b[1].chars - a[1].chars)
    .slice(0, 6)
    .map(([name, t]) => `  ${name}: ~${fmtTokens(estimateTokens(t.chars))} tokens over ${t.calls} calls${t.saved ? ` (~${fmtTokens(estimateTokens(t.saved))} trimmed away)` : ''}`)
  return [
    'cache-saver stats, this session (counts since cache-saver was loaded)',
    line('Main conversation', main),
    agents.length ? line('Subagents', agents) : '',
    `Likely cache misses (estimate): ${misses.length}${misses.length ? `, ~${fmtTokens(misses.reduce((n, t) => n + t.cache_creation_input_tokens, 0))} tokens re-written` : ''}`,
    missCauses?.length ? `Engine's likely cause of the latest miss: ${missCauses.join(', ')}` : '',
    tools.length ? `Biggest tool results (estimate, characters / 4):\n${tools.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------------------------------------------------------------- settings check

export type CheckInput = {
  stats: Stats
  settings: { promptCacheTtl: unknown; subagentPromptCacheTtl: unknown; idleCompaction: unknown }
  liveTtl: Ttl | undefined
  memoryFiles: Array<{ path: string; tokens: number }>
  mcp: Array<{ server: string; tools: number; loadedTokens: number; used: boolean }>
}

export function checkReport(i: CheckInput): string {
  const show = (v: unknown) => (v === undefined ? 'unset (default)' : String(v))
  const e = estimateTtl(i.stats.turns)
  let advice: string
  if (e.gaps < 10) advice = `Not enough recorded turns to compare 5m and 1h for your pattern (${e.gaps} gaps, 10 needed). Leave it as it is.`
  else {
    const [best, worse] = e.cost1h <= e.cost5m ? (['1h', '5m'] as const) : (['5m', '1h'] as const)
    const ratio = Math.round((1 - Math.min(e.cost1h, e.cost5m) / Math.max(e.cost1h, e.cost5m)) * 100)
    advice = `Estimate from ${e.gaps} gaps in this session (${e.short} under 5m, ${e.middle} 5m-1h, ${e.long} over 1h): ${best} would cost about ${ratio}% less input than ${worse}.`
  }
  const bigMemory = i.memoryFiles.filter(f => f.tokens > 2000)
  const idle = i.mcp.filter(m => !m.used)
  return [
    'cache-saver settings check (nothing was changed)',
    '',
    `promptCacheTtl: ${show(i.settings.promptCacheTtl)}; in effect now: ${i.liveTtl ?? 'unknown until the first response'}`,
    '  1h writes cost 2x base input, 5m writes 1.25x, reads about 0.1x. 1h pays off when you often pause 5-60 minutes.',
    `  ${advice}`,
    `subagentPromptCacheTtl: ${show(i.settings.subagentPromptCacheTtl)}`,
    '  Subagents are usually short bursts, so the default 5m is normally the cheaper choice.',
    `idleCompaction: ${show(i.settings.idleCompaction)}`,
    '  On by default. On the 1h TTL it compacts a large idle conversation while the cache is still warm. Keeping it on is usually right.',
    '',
    `CLAUDE.md and memory files: ~${fmtTokens(i.memoryFiles.reduce((n, f) => n + f.tokens, 0))} tokens in every request (estimate).`,
    ...bigMemory.map(f => `  Large: ${f.path} ~${fmtTokens(f.tokens)}. Move rarely needed detail into skills.`),
    '',
    i.mcp.length ? 'MCP servers:' : 'MCP servers: none reported.',
    ...i.mcp.map(m => `  ${m.server}: ${m.tools} tool${m.tools === 1 ? '' : 's'}, ~${fmtTokens(m.loadedTokens)} tokens loaded now${m.used ? '' : ', not used since cache-saver was installed'}`),
    idle.length ? '  An unused server with 0 tokens loaded costs little (its schemas load on demand). Disable in /mcp if you never need it.' : '',
    '',
    'To change anything, say which one. Claude must show you the edit and wait for your yes. Changing the TTL or MCP servers mid-session can itself cost a cache miss.',
  ]
    .filter((x, n, all) => x !== '' || all[n - 1] !== '')
    .join('\n')
}
