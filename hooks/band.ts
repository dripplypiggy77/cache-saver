// The row above the prompt: the cache cooldown, and a small pixel critter while a cold cache reloads.
// It only reads times Claude Code already reports, and never sends a request.
import type { EngineInterface } from 'claude-code'
import { fmtTokens } from './lib'

export type Band = {
  expiresAt?: number
  lifeMs?: number
  tokens?: number
  /** Set while a request is re-reading a conversation the cache no longer holds. */
  loadingSince?: number
}

export const band: Band = {}

let timer: { cancel: () => void } | undefined
let period = 0

const FRAME_MS = 160
const TRACK = 12
/** Below this a reload is over before the animation says anything. */
const WORTH_SHOWING = 10_000

export function needsReload(now: number): boolean {
  return band.expiresAt !== undefined && now >= band.expiresAt && (band.tokens ?? 0) >= WORTH_SHOWING
}

/** Redraws once a second while counting down, faster while loading, and not at all once cold. */
export async function tick($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const want = band.loadingSince !== undefined ? FRAME_MS : band.expiresAt !== undefined && now < band.expiresAt ? 1000 : 0
  if (want !== period) {
    timer?.cancel()
    period = want
    timer = want ? $.clock.every(want, () => void tick($).catch(() => {})) : undefined
  }
  $.ui.invalidate('ui.render')
}

/** Takes the engine's own cache figures, which move on every request. */
export async function measure($: EngineInterface): Promise<void> {
  const usage = await $.session.usage()
  const cache = usage.promptCache
  if (cache?.expiresAt !== undefined) {
    band.expiresAt = cache.expiresAt
    band.lifeMs = cache.ttl === '1h' ? 3_600_000 : 300_000
  }
  if (usage.context.tokens) band.tokens = usage.context.tokens
}

export function forget(): void {
  band.expiresAt = band.lifeMs = band.tokens = band.loadingSince = undefined
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`
}

const STEPS = ['▟▀▙', '▜▄▛']

/** A three-cell critter on a short track, with its trail behind it. The wait has no known length, so it goes round. */
export function walker(elapsedMs: number): string {
  const frame = Math.floor(elapsedMs / FRAME_MS)
  const at = frame % (TRACK - STEPS[0]!.length + 1)
  return '▪'.repeat(at) + STEPS[frame % 2] + '·'.repeat(TRACK - at - STEPS[0]!.length)
}

export function draw($: EngineInterface, e: any, now: number, rest: any): any {
  const known = band.expiresAt !== undefined
  if (e.props.hasSurvey || (!known && band.loadingSince === undefined)) return rest
  const { Box, Text } = $.ui.resolve(e) as any
  const text = (content: string, style: Record<string, unknown> = {}) => Text({ ...style, children: [content] })
  const row = (children: unknown[]) => Box({ flexDirection: 'row', gap: 2, children })
  const size = band.tokens ? fmtTokens(band.tokens) : ''
  let mine: unknown

  if (band.loadingSince !== undefined) {
    const elapsed = now - band.loadingSince
    mine = row([
      text(walker(elapsed), { color: 'claude' }),
      text('reloading cache', { color: 'warning' }),
      text(`${size} ${Math.floor(elapsed / 1000)}s`, { dimColor: true }),
    ])
  } else if (now < band.expiresAt!) {
    const left = band.expiresAt! - now
    const cells = Math.min(20, Math.max(1, Math.ceil((left / (band.lifeMs ?? left)) * 20)))
    mine = row([
      text('cache cooldown', { color: 'warning', bold: true }),
      text(clock(left), { color: 'warning' }),
      text('▰'.repeat(cells) + '▱'.repeat(20 - cells), { color: 'warning' }),
      ...(size ? [text(`${size} cached`, { dimColor: true })] : []),
    ])
  } else {
    mine = row([text('cache cold', { color: 'warning', bold: true }), ...(size ? [text(`${size} tokens to reload`, { dimColor: true })] : [])])
  }
  return Box({ flexDirection: 'column', children: [rest, mine] })
}
