// Stands in for Claude Code: an in-memory store and disk, a clock, and the session figures.
import { mock } from 'claude-code/testing'

export const HOUR = 3_600_000
export const NOW = 1_000_000_000

export type World = {
  store: Map<string, unknown>
  disk: Map<string, string>
  logs: string[]
  usage: { tokens: number | undefined; expiresAt: number | undefined; ttl: '5m' | '1h' | undefined }
  /** Names of calls that fail, to stand in for a broken machine. */
  broken: Set<string>
  git: string
  /** What a tool call answers. */
  tool: any
  env: Record<string, string>
  /** Commands the mod ran. */
  ran: string[][]
}

export function world(on: any, start: Partial<World['usage']> = {}) {
  const w: World = {
    store: new Map(),
    disk: new Map(),
    logs: [],
    usage: { tokens: 120_000, expiresAt: NOW + HOUR, ttl: '1h', ...start },
    broken: new Set(),
    git: ' M src/app.ts\n',
    tool: { result: 'ok' },
    env: {},
    ran: [],
  }
  const clock = mock.clock(on, { now: NOW })
  const path = (p: string) => p.replace(/\\/g, '/').replace(/^.*?\/work\//, '')
  const stub = (name: string, fn: (e: any) => unknown) =>
    on(name, ($: unknown, e: any) => {
      if (w.broken.has(name)) return { deny: `${name} is broken` }
      return fn(e)
    })
  stub('store.get', e => ({ value: w.store.get(e.key) }))
  stub('store.set', e => (w.store.set(e.key, e.value), { value: undefined }))
  stub('store.delete', e => (w.store.delete(e.key), { value: undefined }))
  stub('store.keys', () => ({ value: [...w.store.keys()] }))
  stub('session.id', () => ({ value: 'sess-1' }))
  stub('session.root', () => ({ value: '/work' }))
  stub('session.redact', e => ({ value: e.text }))
  stub('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: w.usage.tokens, window: 200_000 },
      rateLimits: [],
      promptCache: w.usage.ttl ? { isWarm: true, expiresAt: w.usage.expiresAt, ttl: w.usage.ttl } : undefined,
    },
  }))
  stub('command.list', () => ({ value: [{ name: 'help', description: '', source: 'builtin' }, { name: 'deploy', description: '', source: 'skill' }] }))
  stub('fs.exists', e => ({ value: w.disk.has(path(e.path)) }))
  stub('fs.read', e => ({ value: w.disk.get(path(e.path)) ?? '' }))
  stub('fs.write', e => (w.disk.set(path(e.path), e.text), { value: undefined }))
  stub('process.run', e => (w.ran.push([...e.argv]), { value: { exitCode: 0, stdout: w.git, stderr: '' } }))
  stub('env.get', e => ({ value: w.env[e.name] }))
  stub('ui.log', e => (w.logs.push(e.text), { value: undefined }))
  on('prompt.submit', ($: unknown, e: any) => ({ text: e.text }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => w.tool)
  return { w, clock }
}

export const send = ($: any, text = 'add a retry to the fetcher') => $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false })

export const turn = ($: any, extra: Record<string, unknown> = {}) =>
  $.turn.complete({
    turnId: 't1',
    reason: 'answer',
    answer: 'done',
    durationMs: 1000,
    isAborted: false,
    usage: { model: 'claude-test', input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 2000 },
    ...extra,
  })
