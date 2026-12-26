// Two small rows above the prompt, shown only while a cold cache reloads: a pixel critter and a bar.
// It only reads times Claude Code already reports, and never sends a request.
import type { EngineInterface } from 'claude-code'
import { fmtTokens } from './lib'

export type Band = {
  expiresAt?: number
  tokens?: number
  /** Set while a request is re-reading a conversation the cache no longer holds. */
  loadingSince?: number
}

export const band: Band = {}

let timer: { cancel: () => void } | undefined
let period = 0

const FRAME_MS = 160
const TRACK = 16
/** Below this a reload is over before the animation says anything. */
const WORTH_SHOWING = 10_000

export function needsReload(now: number): boolean {
  return band.expiresAt !== undefined && now >= band.expiresAt && (band.tokens ?? 0) >= WORTH_SHOWING
}

/** Animates while a reload is under way, and runs no timer otherwise. */
export async function tick($: EngineInterface): Promise<void> {
  const want = band.loadingSince !== undefined ? FRAME_MS : 0
  if (want !== period) {
    timer?.cancel()
    period = want
    timer = want ? $.clock.every(want, () => $.ui.invalidate('ui.render')) : undefined
  }
  $.ui.invalidate('ui.render')
}

/** Takes the engine's own cache figures, which move on every request. */
export async function measure($: EngineInterface): Promise<void> {
  const usage = await $.session.usage()
  const cache = usage.promptCache
  if (cache?.expiresAt !== undefined) band.expiresAt = cache.expiresAt
  if (usage.context.tokens) band.tokens = usage.context.tokens
}

/** Set where the overlay was started: a window over T3 Code, which mods cannot draw in. */
let signal: string | undefined
let thread: string | undefined
let signalled = false

export async function startOverlay($: EngineInterface): Promise<void> {
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  const local = await $.env.get('LOCALAPPDATA')
  thread = await $.env.get('T3CODE_THREAD_ID')
  if (!windows || !local || !thread) return
  signal = `${local.replace(/\\/g, '/')}/cache-saver/loading/${await $.session.id()}.json`
  // Start-Process detaches it; a second copy exits by itself. The path goes in a single-quoted PowerShell string.
  const script = `${$.plugin.root}/overlay/overlay.ps1`.replace(/\//g, '\\').replace(/'/g, "''")
  const launch = `Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile -STA -ExecutionPolicy Bypass -File "${script}"'`
  await $.process.run(['powershell', '-NoProfile', '-Command', launch], { timeoutMs: 5000 })
}

/** Tells the overlay a reload began, or with 0 that it ended. */
export async function announce($: EngineInterface, since: number): Promise<void> {
  if (!signal || (!since && !signalled)) return
  signalled = since > 0
  try {
    await $.fs.write(signal, JSON.stringify({ since, tokens: band.tokens ?? 0, thread }))
  } catch {}
}

export function forget(): void {
  band.expiresAt = band.tokens = band.loadingSince = undefined
}

const HEAD = '█▄█▄█'
const LEGS = ['▘▘ ▝▝', ' ▌ ▐ ']

/**
 * Two rows: the critter walking on the spot, with the bar beside its legs.
 * The wait has no known length, so the bar fills and starts over.
 */
export function critter(elapsedMs: number): { head: string; legs: string; bar: string } {
  const frame = Math.floor(elapsedMs / FRAME_MS)
  const filled = (frame % TRACK) + 1
  return { head: HEAD, legs: LEGS[frame % 2]!, bar: '▰'.repeat(filled) + '▱'.repeat(TRACK - filled) }
}

export function draw($: EngineInterface, e: any, now: number, rest: any): any {
  if (e.props.hasSurvey || band.loadingSince === undefined) return rest
  const { Box, Text } = $.ui.resolve(e) as any
  const text = (content: string, style: Record<string, unknown>) => Text({ ...style, children: [content] })
  const row = (children: unknown[]) => Box({ flexDirection: 'row', gap: 1, children })
  const elapsed = now - band.loadingSince
  const art = critter(elapsed)
  const size = band.tokens ? `${fmtTokens(band.tokens)} tokens, ` : ''
  const loader = Box({
    flexDirection: 'column',
    ...(e.surface === 'terminal' ? {} : { mono: true }),
    children: [
      row([text(art.head, { color: 'claude' }), text('reloading cache', { color: 'warning' }), text(`${size}${Math.floor(elapsed / 1000)}s`, { dimColor: true })]),
      row([text(art.legs, { color: 'claude' }), text(art.bar, { color: 'claude' })]),
    ],
  })
  return Box({ flexDirection: 'column', children: [rest, loader] })
}
