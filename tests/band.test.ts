import { expect, test } from 'claude-code/testing'
import { HOUR, send, turn, world } from './kit'
import { clock as fmt, sprite } from '../hooks/band'

const SITE = {
  plugin: 'cache-saver',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

const setup = (on: any) => {
  const made = world(on)
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.step', async function* ($: unknown, e: any) {
    yield { kind: 'text', index: 0, text: 'ok' }
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return made
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: counts down while warm, then says cold`, { timeoutMs: 60_000 }, async ($, on) => {
    const { clock } = setup(on)
    await $.session.start({ surface, isInteractive: true, cwd: '/work' })
    const ui = await $.ui.mount({ ...SITE, surface } as any)
    const seen = async () => JSON.stringify(await ui.drawn())
    expect(JSON.stringify(await ui.drawn())).toContain('cache cooldown')
    expect(await seen()).toContain('1:00:00')
    await clock.advance(30 * 60_000)
    expect(await seen()).toContain('30:00')
    await clock.advance(HOUR)
    expect(await seen()).toContain('cache cold')
    expect(await seen()).toContain('120k tokens to reload')
  })

  test(`${surface}: the critter shows from a cold send until the model answers`, async ($, on) => {
    const { clock } = setup(on)
    await $.session.start({ surface, isInteractive: true, cwd: '/work' })
    await clock.advance(2 * HOUR)
    const ui = await $.ui.mount({ ...SITE, surface } as any)
    const seen = async () => JSON.stringify(await ui.drawn())
    const stream = $.turn.step({ turnId: 't', index: 0, model: 'claude-test', messageCount: 1 })
    await stream.next()
    let step = await stream.next()
    while (step.done !== true) step = await stream.next()
    expect(await seen()).not.toContain('reloading cache')
  })
}

test('the critter is on screen while a cold reload is still waiting', async ($, on) => {
  const made = world(on)
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.step', async function* ($: unknown, e: any) {
    await made.clock.sleep(3000)
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await made.clock.advance(2 * HOUR)
  const ui = await $.ui.mount({ ...SITE, surface: 'terminal' } as any)
  const pending = $.turn.step({ turnId: 't', index: 0, model: 'claude-test', messageCount: 1 }).next()
  await made.clock.advance(1600)
  const shown = JSON.stringify(await ui.drawn())
  expect(shown).toContain('reloading cache')
  expect(shown).toContain('120k tokens, 1s')
  expect(shown).toContain('▰')
  await made.clock.advance(1500)
  await pending
  expect(JSON.stringify(await ui.drawn())).not.toContain('reloading cache')
})

test('nothing is drawn before there is anything to say', async ($, on) => {
  setup(on)
  const ui = await $.ui.mount({ ...SITE, surface: 'terminal' } as any)
  const seen = async () => JSON.stringify(await ui.drawn())
  expect(await seen()).not.toContain('cache cooldown')
})

test('the critter walks and the bar stays one width', () => {
  const a = sprite(0, 28)
  const b = sprite(1600, 28)
  expect(a[0]).not.toBe(b[0])
  expect(a[3]!.length).toBe(28)
  expect(b[3]!.length).toBe(28)
  expect(fmt(3_600_000)).toBe('1:00:00')
  expect(fmt(65_000)).toBe('01:05')
})
