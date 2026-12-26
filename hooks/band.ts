// One line above the prompt, shown only while a cold cache reloads: a small pixel critter walking.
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
const TRACK = 12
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

export function forget(): void {
  band.expiresAt = band.tokens = band.loadingSince = undefined
}

const STEPS = ['▟▀▙', '▜▄▛']

/** A three-cell critter on a short track, with its trail behind it. The wait has no known length, so it goes round. */
export function walker(elapsedMs: number): string {
  const frame = Math.floor(elapsedMs / FRAME_MS)
  const at = frame % (TRACK - STEPS[0]!.length + 1)
  return '▪'.repeat(at) + STEPS[frame % 2] + '·'.repeat(TRACK - at - STEPS[0]!.length)
}

export function draw($: EngineInterface, e: any, now: number, rest: any): any {
  if (e.props.hasSurvey || band.loadingSince === undefined) return rest
  const { Box, Text } = $.ui.resolve(e) as any
  const text = (content: string, style: Record<string, unknown>) => Text({ ...style, children: [content] })
  const elapsed = now - band.loadingSince
  const line = Box({
    flexDirection: 'row',
    gap: 2,
    children: [
      text(walker(elapsed), { color: 'claude' }),
      text('reloading cache', { color: 'warning' }),
      text(`${band.tokens ? fmtTokens(band.tokens) : ''} ${Math.floor(elapsed / 1000)}s`, { dimColor: true }),
    ],
  })
  return Box({ flexDirection: 'column', children: [rest, line] })
}
