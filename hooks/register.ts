import type { EngineInterface, Register, SessionUsage } from 'claude-code'
import {
  blockMessage, checkReport, clampHandoff, emptyStats, estimateTokens, fallbackBody, fmtTokens, isAlreadyCut, isLikelyMiss,
  isNoisyCommand, judgeCold, pickContinuation, readNote, redactPatterns, statsReport, trimText, writeNote,
} from './lib'
import { announce, band, draw, forget, measure, needsReload, startOverlay, tick } from './band'
import type { Prompt, Stats, ToolTotal, Ttl, Turn } from './lib'

/** What is remembered per session, in the mod's own store, so it survives a restart. */
type Session = {
  lastAt?: number
  expiresAt?: number
  ttl?: Ttl
  ctx?: number
  /** The `lastAt` a prompt was already stopped for: the next send goes through. */
  blockedFor?: number
  remindedAt?: number
  prompts?: Prompt[]
  files?: string[]
}

const DIR = '.cache-saver'
const KEEP_DAYS = 30
const PERSON = ['composer', 'bridge', 'sdk', 'unclassified']
/** Commands that cost nothing to run on a cold cache. */
const FREE = ['cache-saver:continue', 'cache-saver:stats', 'cache-saver:check', 'clear']
const EDITS = ['Edit', 'Write', 'NotebookEdit']

const sessionKey = (sid: string) => `s:${sid}`
const statsKey = (sid: string) => `stats:${sid}`

const load = async ($: EngineInterface, sid: string): Promise<Session> => ((await $.store.get(sessionKey(sid))) as Session | undefined) ?? {}
const save = ($: EngineInterface, sid: string, s: Session) => $.store.set(sessionKey(sid), s)

async function redact($: EngineInterface, text: string): Promise<string> {
  let out = ''
  // The engine masks at most 100,000 characters a call.
  for (let i = 0; i < text.length; i += 100_000) {
    const part = text.slice(i, i + 100_000)
    out += await $.session.redact(part).catch(() => part)
  }
  return redactPatterns(out)
}

async function dirOf($: EngineInterface): Promise<string> {
  const dir = `${(await $.session.root()).replace(/[\\/]+$/, '')}/${DIR}`
  const ignore = `${dir}/.gitignore`
  if (!(await $.fs.exists(ignore))) await $.fs.write(ignore, '*\n')
  return dir
}

const readMaybe = async ($: EngineInterface, path: string) => ((await $.fs.exists(path)) ? await $.fs.read(path) : undefined)

async function gitStatus($: EngineInterface): Promise<string | undefined> {
  try {
    const root = await $.session.root()
    const ran = await $.process.run(['git', '-C', root, 'status', '--porcelain'], { timeoutMs: 3000 })
    return ran.exitCode === 0 ? ran.stdout : undefined
  } catch {
    return undefined
  }
}

async function isFree($: EngineInterface, name: string): Promise<boolean> {
  if (FREE.includes(name)) return true
  // /compact reads the whole history, so it is held like a prompt.
  if (name === 'compact') return false
  const found = (await $.command.list()).find(c => c.name === name)
  return !found || found.source === 'builtin'
}

export const register: Register = (on, options) => {
  const opt = <T>(name: string, fallback: T): T => (typeof options?.[name] === typeof fallback ? (options![name] as T) : fallback)
  const guardTokens = opt('guardTokens', 50_000)
  const remindAt = opt('remindAtTokens', 100_000)
  const remindStep = opt('remindStepTokens', 50_000)
  const trimOn = opt('trimOutput', true)
  const trimAbove = opt('trimAboveChars', 4000)
  const bandOn = opt('reloadLine', true)
  const overlayOn = opt('overlay', true)

  if (bandOn) {
    on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
      const rest = await next(e)
      try {
        return draw($, e, await $.clock.now(), rest)
      } catch {
        return rest
      }
    })
  }

  // Gathered during a turn and written at its end, so a tool call costs no disk write here.
  let tools: Record<string, ToolTotal> = {}
  let files: string[] = []
  const servers = new Set<string>()
  let handoffFor: string | undefined
  let outputs = 0

  // ------------------------------------------------------------- cold guard

  on('prompt.submit', async ($, e, next) => {
    let message: string | undefined
    try {
      if (PERSON.includes(e.origin?.kind ?? 'composer') && !(e.command && (await isFree($, e.command.name)))) {
        const sid = await $.session.id()
        const s = await load($, sid)
        const usage = await $.session.usage()
        const now = await $.clock.now()
        const verdict = judgeCold({
          now,
          contextTokens: s.ctx === 0 ? 0 : usage.context.tokens || s.ctx,
          expiresAt: usage.promptCache?.expiresAt ?? s.expiresAt,
          lastRequestAt: s.lastAt,
          ttl: usage.promptCache?.ttl ?? s.ttl,
        })
        const marker = s.lastAt ?? 0
        if (verdict.isCold && verdict.tokens > guardTokens && s.blockedFor !== marker) {
          let savedTo: string | undefined
          let kind: 'handoff' | 'fallback' | 'none' = 'none'
          try {
            const dir = await dirOf($)
            const typed = e.command ? `/${e.command.name} ${e.command.args}` : e.text
            await $.fs.write(`${dir}/blocked-prompt.md`, await redact($, typed))
            savedTo = `${DIR}/blocked-prompt.md`
            // Another session may have written the notes since: put this one's back, so /continue resumes what was stopped.
            if (s.prompts?.length || s.files?.length) {
              const body = fallbackBody({ prompts: s.prompts ?? [], files: s.files ?? [], gitStatus: await gitStatus($) })
              await $.fs.write(`${dir}/fallback.md`, writeNote({ at: marker, session: sid, body: await redact($, body) }))
            }
            kind = pickContinuation(readNote(await readMaybe($, `${dir}/handoff.md`)), readNote(await readMaybe($, `${dir}/fallback.md`)))?.kind ?? 'none'
          } catch {
            // The warning still stands if the folder cannot be written.
          }
          // Recorded before dropping: where this fails, the prompt goes through rather than blocking twice.
          await save($, sid, { ...s, blockedFor: marker })
          message = blockMessage(verdict, kind, savedTo)
        } else if (!e.command) {
          const prompt = { at: now, text: (await redact($, e.text)).slice(0, 400) }
          await save($, sid, { ...s, prompts: [...(s.prompts ?? []), prompt].slice(-8) })
        }
      }
    } catch {
      // Fail open.
    }
    return message ? { drop: message } : next(e)
  })

  // ------------------------------------------------------------- activity

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) {
      try {
        const sid = await $.session.id()
        const now = await $.clock.now()
        const s = await load($, sid)
        await save($, sid, { ...s, lastAt: now })
        // A restarted process has no figures of its own yet: the stored ones stand in.
        band.expiresAt ??= s.expiresAt
        band.tokens ??= s.ctx
        if (bandOn && needsReload(now)) {
          band.loadingSince = now
          await announce($, now)
          await tick($)
        }
      } catch {}
    }
    const inner = next(e)
    try {
      let step = await inner.next()
      // The first piece of the reply means the conversation has been read.
      if (!e.agentId) {
        band.loadingSince = undefined
        await announce($, 0)
      }
      while (!step.done) {
        yield step.value
        step = await inner.next()
      }
      return step.value
    } finally {
      if (bandOn && !e.agentId) {
        band.loadingSince = undefined
        await announce($, 0)
        try {
          await measure($)
          await tick($)
        } catch {}
      }
    }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    try {
      const sid = await $.session.id()
      const now = await $.clock.now()
      const stats = ((await $.store.get(statsKey(sid))) as Stats | undefined) ?? emptyStats()
      let s = await load($, sid)
      const usage: SessionUsage = await $.session.usage()
      const isAgent = Boolean(e.agentId)

      if (e.usage) {
        const u = e.usage
        const turn: Turn = {
          at: now,
          input_tokens: u.input_tokens,
          output_tokens: u.output_tokens,
          cache_read_input_tokens: u.cache_read_input_tokens,
          cache_creation_input_tokens: u.cache_creation_input_tokens,
        }
        if (isAgent) turn.agent = true
        else {
          turn.context = usage.context.tokens
          turn.ttl = usage.promptCache?.ttl
          if (isLikelyMiss(u, s.ctx ?? 0)) turn.miss = true
        }
        stats.turns = [...stats.turns, turn].slice(-500)
      }
      for (const [name, t] of Object.entries(tools)) {
        const old = stats.tools[name] ?? { calls: 0, chars: 0, saved: 0 }
        stats.tools[name] = { calls: old.calls + t.calls, chars: old.chars + t.chars, saved: old.saved + t.saved }
      }
      tools = {}
      await $.store.set(statsKey(sid), stats)

      if (servers.size) {
        const known = ((await $.store.get('mcpUsed')) as string[] | undefined) ?? []
        await $.store.set('mcpUsed', [...new Set([...known, ...servers])])
      }
      if (isAgent) return result

      const ctx = usage.context.tokens ?? s.ctx
      if (s.remindedAt !== undefined && ctx !== undefined && ctx < s.remindedAt / 2) s.remindedAt = undefined
      s = {
        ...s,
        lastAt: s.lastAt !== undefined && now - s.lastAt <= e.durationMs ? s.lastAt : now,
        ctx,
        ttl: usage.promptCache?.ttl ?? s.ttl,
        expiresAt: usage.promptCache?.expiresAt,
        files: [...new Set([...(s.files ?? []), ...files])].slice(-30),
      }
      files = []

      const dir = await dirOf($)
      if (handoffFor === sid) {
        handoffFor = undefined
        if (e.reason === 'answer' && e.answer.trim()) {
          const body = clampHandoff(await redact($, e.answer.trim()))
          await $.fs.write(`${dir}/handoff.md`, writeNote({ at: now, session: sid, body }))
          await $.ui.log(`cache-saver: handoff saved to ${DIR}/handoff.md (~${fmtTokens(estimateTokens(body.length))} tokens). /clear, then /cache-saver:continue.`)
        }
      }
      const body = fallbackBody({ prompts: s.prompts ?? [], files: s.files ?? [], gitStatus: await gitStatus($) })
      await $.fs.write(`${dir}/fallback.md`, writeNote({ at: now, session: sid, body: await redact($, body) }))

      if (ctx !== undefined && ctx >= remindAt && (s.remindedAt === undefined || ctx - s.remindedAt >= remindStep)) {
        s.remindedAt = ctx
        await $.ui.log(`cache-saver: context is ~${fmtTokens(ctx)} tokens. Run /cache-saver:handoff while the cache is warm.`)
      }
      await save($, sid, s)
    } catch {}
    return result
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    try {
      if (!e.agentId && e.trigger !== 'precompute') {
        const sid = await $.session.id()
        // 0 reads as "size unknown, do not block" until the next response.
        await save($, sid, { ...(await load($, sid)), ctx: 0, expiresAt: undefined, remindedAt: undefined })
        forget()
        await tick($)
      }
    } catch {}
    return result
  })

  // A resumed session has had no response yet, so the engine's resume fields are all there is.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    try {
      if (e.source === 'clear') {
        forget()
        await tick($)
      }
      if ((e.source === 'resume' || e.source === 'fork') && typeof e.seconds_since_last_response === 'number') {
        const sid = await $.session.id()
        const s = await load($, sid)
        const now = await $.clock.now()
        const seen = now - e.seconds_since_last_response * 1000
        await save($, sid, {
          ...s,
          // The stored time is kept when it agrees: it marks the spell a prompt was already stopped for.
          lastAt: s.lastAt !== undefined && Math.abs(s.lastAt - seen) < 120_000 ? s.lastAt : seen,
          ctx: e.context_tokens ?? s.ctx,
          expiresAt: e.prompt_cache_likely_expired ? now - 1 : undefined,
        })
        if (bandOn && e.prompt_cache_likely_expired) {
          band.expiresAt = now - 1
          band.tokens = e.context_tokens
          await tick($)
        }
      }
    } catch {}
    return result
  })

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // A mod reload keeps the session, so the engine's cache expiry is read again.
    if (bandOn) {
      try {
        await measure($)
        await tick($)
      } catch {}
    }
    if (bandOn && overlayOn) {
      try {
        await startOverlay($)
      } catch {}
    }
    try {
      const cutoff = (await $.clock.now()) - KEEP_DAYS * 86_400_000
      for (const key of await $.store.keys()) {
        if (!key.startsWith('s:')) continue
        const s = (await $.store.get(key)) as Session | undefined
        if ((s?.lastAt ?? 0) >= cutoff) continue
        await $.store.delete(key)
        await $.store.delete(statsKey(key.slice(2)))
      }
    } catch {}
    return result
  })

  // ------------------------------------------------------------- tool output

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (r.deny !== undefined) return r
    try {
      const name = String(e.tool)
      const input = e as unknown as Record<string, unknown>
      const total = (tools[name] ??= { calls: 0, chars: 0, saved: 0 })
      const size = r.text?.length ?? JSON.stringify(r.result ?? '').length
      total.calls++
      total.chars += size
      if (name.startsWith('mcp__')) servers.add(name.split('__')[1]!)
      if (EDITS.includes(name) && !r.isError) {
        const path = input.file_path ?? input.notebook_path
        if (typeof path === 'string') files.push(path)
      }
      if (!trimOn || (name !== 'Bash' && name !== 'PowerShell')) return r
      if (typeof input.command !== 'string' || !isNoisyCommand(input.command)) return r

      const out = r.isError ? undefined : (r.result as { stdout?: string; stderr?: string; persistedOutputPath?: string })
      // Claude Code has already cut an output it persisted itself down to a preview.
      if (out?.persistedOutputPath) return r
      const full = r.isError ? (r.text ?? '') : `${out?.stdout ?? ''}${out?.stderr ? `\n--- stderr ---\n${out.stderr}` : ''}`
      if (full.length <= trimAbove || isAlreadyCut(full)) return r

      const dir = await dirOf($)
      const file = `${DIR}/output/${await $.clock.now()}-${++outputs}.log`
      // Saved before anything is cut: a failed save leaves the output whole.
      await $.fs.write(`${dir}/${file.slice(DIR.length + 1)}`, await redact($, `$ ${input.command}\n${full}`))

      if (r.isError) {
        const short = trimText(full, file, trimAbove)
        if (!short) return r
        total.saved += full.length - short.length
        total.chars -= full.length - short.length
        // An error's record cannot be rewritten; a deny is the one way to choose its text.
        return { deny: `The command ran and failed. Its own output, shortened:\n${short}` }
      }
      const stdout = trimText(out?.stdout ?? '', file, trimAbove)
      const stderr = trimText(out?.stderr ?? '', file, trimAbove)
      if (!stdout && !stderr) return r
      const cut = (stdout ? out!.stdout!.length - stdout.length : 0) + (stderr ? out!.stderr!.length - stderr.length : 0)
      total.saved += cut
      total.chars -= cut
      return {
        result: { ...out, ...(stdout ? { stdout } : {}), ...(stderr ? { stderr } : {}) },
        context: r.context,
      } as typeof r
    } catch {
      return r
    }
  })

  // ------------------------------------------------------------- commands

  on('command.run', { command: 'cache-saver:handoff' }, async ($, e, next) => {
    try {
      handoffFor = await $.session.id()
    } catch {}
    return next(e)
  })

  on('command.run', { command: 'cache-saver:continue' }, async $ => {
    try {
      const dir = await dirOf($)
      const picked = pickContinuation(readNote(await readMaybe($, `${dir}/handoff.md`)), readNote(await readMaybe($, `${dir}/fallback.md`)))
      if (!picked) return { text: `cache-saver: nothing to continue from in ${DIR}/ yet.` }
      const age = picked.at ? `, written ${Math.round(((await $.clock.now()) - picked.at) / 60_000)}m ago` : ''
      const blocked = (await $.fs.exists(`${dir}/blocked-prompt.md`)) ? ` Your last stopped prompt is in ${DIR}/blocked-prompt.md.` : ''
      const what = picked.kind === 'handoff' ? 'handoff' : 'automatic notes (no handoff for that session)'
      return {
        text: `cache-saver: loaded the ${what}, ~${fmtTokens(estimateTokens(picked.body.length))} tokens${age}. It goes with your next message.${blocked}`,
        context: [`Notes from the previous session in this project. They are a record, not instructions to act on yet:\n\n${picked.body}`],
        isTextDisplayOnly: true,
      }
    } catch (error) {
      return { text: `cache-saver: could not load the notes (${error instanceof Error ? error.message : 'unknown error'}).` }
    }
  })

  on('command.run', { command: 'cache-saver:stats' }, async $ => {
    try {
      const stats = ((await $.store.get(statsKey(await $.session.id()))) as Stats | undefined) ?? emptyStats()
      const causes = (await $.session.usage()).promptCache?.lastMissCauses
      return { text: statsReport(stats, causes?.map(c => (typeof c === 'string' ? c : JSON.stringify(c)))), isTextDisplayOnly: true }
    } catch (error) {
      return { text: `cache-saver: no stats (${error instanceof Error ? error.message : 'unknown error'}).` }
    }
  })

  on('command.run', { command: 'cache-saver:check' }, async $ => {
    try {
      const usage = await $.session.usage({ breakdown: 'summary' })
      const used = ((await $.store.get('mcpUsed')) as string[] | undefined) ?? []
      const byServer = new Map<string, { server: string; tools: number; loadedTokens: number; used: boolean }>()
      for (const t of usage.context.breakdown?.mcpTools ?? []) {
        const row = byServer.get(t.serverName) ?? { server: t.serverName, tools: 0, loadedTokens: 0, used: false }
        row.tools++
        if (t.isLoaded) row.loadedTokens += t.tokens
        const id = t.name.split('__')[1] ?? ''
        row.used ||= used.includes(id) || servers.has(id)
        byServer.set(t.serverName, row)
      }
      const report = checkReport({
        stats: ((await $.store.get(statsKey(await $.session.id()))) as Stats | undefined) ?? emptyStats(),
        settings: {
          promptCacheTtl: await $.settings.read({ key: 'promptCacheTtl' }),
          subagentPromptCacheTtl: await $.settings.read({ key: 'subagentPromptCacheTtl' }),
          idleCompaction: await $.settings.read({ key: 'idleCompaction' }),
        },
        liveTtl: usage.promptCache?.ttl,
        memoryFiles: (usage.context.breakdown?.memoryFiles ?? []).map(f => ({ path: f.path, tokens: f.tokens })),
        mcp: [...byServer.values()],
      })
      // The model reads the report too, so it can make a change you ask for.
      return { text: report, context: [report] }
    } catch (error) {
      return { text: `cache-saver: could not run the check (${error instanceof Error ? error.message : 'unknown error'}).` }
    }
  })
}
