import { expect, test } from 'claude-code/testing'
import { HOUR, send, turn, world } from './kit'
import { critter } from '../hooks/band'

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
  test(`${surface}: nothing is shown while warm or while idle and cold`, async ($, on) => {
    const { clock } = setup(on)
    await $.session.start({ surface, isInteractive: true, cwd: '/work' })
    const ui = await $.ui.mount({ ...SITE, surface } as any)
    const seen = async () => JSON.stringify(await ui.drawn())
    for (const wait of [0, 30 * 60_000, HOUR]) {
      await clock.advance(wait)
      expect(await seen()).not.toContain('cache')
    }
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
  expect(shown).toContain('█▄█▄█')
  await made.clock.advance(1500)
  await pending
  expect(JSON.stringify(await ui.drawn())).not.toContain('reloading cache')
})

test('nothing is drawn before there is anything to say', async ($, on) => {
  setup(on)
  const ui = await $.ui.mount({ ...SITE, surface: 'terminal' } as any)
  const seen = async () => JSON.stringify(await ui.drawn())
  expect(await seen()).not.toContain('reloading cache')
})

test('the critter steps and the bar stays one width', () => {
  expect(critter(0).legs).not.toBe(critter(160).legs)
  expect(critter(0).bar).not.toBe(critter(800).bar)
  for (const ms of [0, 160, 2400, 5000]) expect(critter(ms).bar.length).toBe(16)
})

test('inside T3 Code on Windows the overlay is started and told when a reload begins and ends', async ($, on) => {
  const made = world(on)
  Object.assign(made.w.env, { OS: 'Windows_NT', LOCALAPPDATA: 'C:\\Local', T3CODE_THREAD_ID: 'th' })
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.step', async function* ($: unknown, e: any) {
    await made.clock.sleep(3000)
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  const signal = () => [...made.w.disk].find(([path]) => path.includes('cache-saver/loading/sess-1.json'))?.[1]
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  // A real folder before it: an unset variable once left the path as \overlay\overlay.ps1.
  expect(made.w.ran.map(argv => argv.join(' ')).join('\n')).toMatch(/-File "[A-Za-z]:\\[^"]+\\overlay\\overlay\.ps1"/)
  await made.clock.advance(2 * HOUR)
  const pending = $.turn.step({ turnId: 't', index: 0, model: 'claude-test', messageCount: 1 }).next()
  await made.clock.advance(1000)
  expect(JSON.parse(signal()!).since).toBeGreaterThan(0)
  expect(JSON.parse(signal()!).thread).toBe('th')
  await made.clock.advance(2500)
  await pending
  expect(JSON.parse(signal()!).since).toBe(0)
})

test('outside T3 Code no overlay is started', async ($, on) => {
  const made = world(on)
  made.w.env.OS = 'Windows_NT'
  on('session.start', () => ({ cwd: '/work' }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  expect(made.w.ran.some(argv => argv.join(' ').includes('overlay.ps1'))).toBe(false)
})
