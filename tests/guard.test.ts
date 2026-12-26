import { expect, test } from 'claude-code/testing'
import { HOUR, NOW, send, turn, world } from './kit'

test('warm cache: the prompt goes through', async ($, on) => {
  world(on)
  await turn($)
  const out = await send($)
  expect(out.drop).toBeUndefined()
  expect(out.text).toBe('add a retry to the fetcher')
})

test('cold cache over 50k: stopped before the model, prompt saved', async ($, on) => {
  const { w, clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  const out = await send($)
  expect(out.drop).toMatch(/probably expired after 2h 0m idle/)
  expect(out.drop).toMatch(/120k tokens/)
  expect(out.drop).toMatch(/\/clear, then \/cache-saver:continue/)
  expect(out.drop).not.toMatch(/compact/)
  expect(w.disk.get('.cache-saver/blocked-prompt.md')).toBe('add a retry to the fetcher')
  expect(w.disk.get('.cache-saver/.gitignore')).toBe('*\n')
})

test('resend after a block: the second send goes through, a later cold spell blocks again', async ($, on) => {
  const { w, clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  expect((await send($)).drop).toBeDefined()
  expect((await send($)).drop).toBeUndefined()
  w.usage.expiresAt = NOW + 3 * HOUR
  await turn($)
  await clock.advance(2 * HOUR)
  expect((await send($)).drop).toBeDefined()
})

test('small context: a cold send is not worth stopping', async ($, on) => {
  const { clock } = world(on, { tokens: 30_000 })
  await turn($)
  await clock.advance(2 * HOUR)
  expect((await send($)).drop).toBeUndefined()
})

test('the threshold is configurable', { options: { guardTokens: 10_000 } }, async ($, on) => {
  const { clock } = world(on, { tokens: 30_000 })
  await turn($)
  await clock.advance(2 * HOUR)
  expect((await send($)).drop).toBeDefined()
})

test('missing data: nothing recorded and no figures from the engine means no block', async ($, on) => {
  world(on, { tokens: undefined, expiresAt: undefined, ttl: undefined })
  expect((await send($)).drop).toBeUndefined()
})

test('hook crash: a broken store lets the prompt through', async ($, on) => {
  const { w, clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  w.broken.add('store.get')
  const out = await send($)
  expect(out.drop).toBeUndefined()
  expect(out.text).toBe('add a retry to the fetcher')
})

test('hook crash: an unwritable store does not block twice', async ($, on) => {
  const { w, clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  w.broken.add('store.set')
  expect((await send($)).drop).toBeUndefined()
})

test('hook crash: an unwritable project folder still warns, and the resend passes', async ($, on) => {
  const { w, clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  w.broken.add('fs.write')
  expect((await send($)).drop).toMatch(/probably expired/)
  expect((await send($)).drop).toBeUndefined()
})

test('a resumed session is judged from the resume fields', async ($, on) => {
  world(on, { tokens: undefined, expiresAt: undefined, ttl: undefined })
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 7200, context_tokens: 90_000, prompt_cache_likely_expired: true })
  const out = await send($)
  expect(out.drop).toMatch(/90k tokens/)
})

test('resuming again after a block does not block a second time', async ($, on) => {
  world(on, { tokens: undefined, expiresAt: undefined, ttl: undefined })
  on('classic.SessionStart', () => ({}))
  const resume = () => $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 7200, context_tokens: 90_000, prompt_cache_likely_expired: true })
  await resume()
  expect((await send($)).drop).toBeDefined()
  await resume()
  expect((await send($)).drop).toBeUndefined()
})

test('cold /compact and skill commands are held, built-ins and continue are not', async ($, on) => {
  const { clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  const run = (name: string) => $.prompt.submit({ text: `/${name}`, origin: { kind: 'composer' }, command: { name, args: '' }, wait: false })
  expect((await run('help')).drop).toBeUndefined()
  expect((await run('cache-saver:continue')).drop).toBeUndefined()
  expect((await run('compact')).drop).toBeDefined()
})

test('a background task report is never dropped', async ($, on) => {
  const { clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  const out = await $.prompt.submit({ text: 'task finished', origin: { kind: 'task-notification' }, wait: false })
  expect(out.drop).toBeUndefined()
})
