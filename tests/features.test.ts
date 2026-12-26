import { expect, test } from 'claude-code/testing'
import { HOUR, send, turn, world } from './kit'
import { estimateTtl, isNoisyCommand, redactPatterns, trimText } from '../hooks/lib'

const run = ($: any, command: string) => $.command.run({ command, args: '' })

test('handoff reply is saved, redacted and capped', async ($, on) => {
  const { w } = world(on)
  on('command.run', () => ({}))
  await run($, 'cache-saver:handoff')
  await turn($, { answer: `## Goal\nship it\npassword = hunter2hunter2\n${'x'.repeat(9000)}` })
  const saved = w.disk.get('.cache-saver/handoff.md')!
  expect(saved).toMatch(/## Goal/)
  expect(saved).not.toMatch(/hunter2/)
  expect(saved.length).toBeLessThan(6200)
})

test('continue loads the handoff and nothing else', async ($, on) => {
  const { w } = world(on)
  w.disk.set('.cache-saver/handoff.md', '<!-- cache-saver at=999000000 session=sess-1 -->\n## Goal\nship it\n')
  const out = await run($, 'cache-saver:continue')
  expect(out.text).toMatch(/loaded the handoff/)
  expect(out.context![0]).toMatch(/ship it/)
  expect(out.isTextDisplayOnly).toBe(true)
})

test('with no handoff, continue loads the script-written notes', async ($, on) => {
  world(on)
  await send($, 'fix the login bug')
  await $.tool.call({ tool: 'Edit', file_path: '/work/src/login.ts', old_string: 'a', new_string: 'b' })
  await turn($)
  const out = await run($, 'cache-saver:continue')
  expect(out.text).toMatch(/automatic notes/)
  expect(out.context![0]).toMatch(/fix the login bug/)
  expect(out.context![0]).toMatch(/src\/login\.ts/)
  expect(out.context![0]).toMatch(/M src\/app\.ts/)
})

test('a block picks the handoff of the stopped session, even after another session wrote notes', async ($, on) => {
  const { w, clock } = world(on)
  await send($, 'round the refunds')
  await turn($)
  w.disk.set('.cache-saver/handoff.md', '<!-- cache-saver at=1000000000 session=sess-1 -->\n## Goal\nrounding\n')
  w.disk.set('.cache-saver/fallback.md', '<!-- cache-saver at=1000999999 session=other -->\nsomething unrelated\n')
  await clock.advance(2 * HOUR)
  expect((await send($)).drop).toMatch(/from the saved handoff/)
  const out = await run($, 'cache-saver:continue')
  expect(out.context![0]).toMatch(/rounding/)
  expect(out.context![0]).not.toMatch(/unrelated/)
})

test('the reminder fires once per 50k of growth', async ($, on) => {
  const { w } = world(on)
  const reminders = () => w.logs.filter(l => l.includes('/cache-saver:handoff')).length
  await turn($)
  await turn($)
  expect(reminders()).toBe(1)
  w.usage.tokens = 160_000
  await turn($)
  expect(reminders()).toBe(1)
  w.usage.tokens = 171_000
  await turn($)
  expect(reminders()).toBe(2)
})

test('stats report counts and likely misses', async ($, on) => {
  const { clock } = world(on)
  await turn($)
  await clock.advance(2 * HOUR)
  await turn($, { usage: { model: 'claude-test', input_tokens: 5, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 121_000 } })
  const out = await run($, 'cache-saver:stats')
  expect(out.text).toMatch(/cache read 100k · cache write 123k/)
  expect(out.text).toMatch(/Likely cache misses \(estimate\): 1/)
})

const LOG = [
  ...Array.from({ length: 300 }, (_, i) => `ok ${i} passes`),
  'Error: expected 2 to equal 3',
  '    at Object.<anonymous> (math.test.js:4:1)',
  ...Array.from({ length: 300 }, (_, i) => `ok ${i + 300} passes`),
  'Tests: 1 failed, 600 passed',
].join('\n')

test('noisy test output is trimmed, errors kept, full text saved', async ($, on) => {
  const { w } = world(on)
  w.tool = { result: { stdout: LOG, stderr: '', interrupted: false }, text: LOG }
  const out: any = await $.tool.call({ tool: 'Bash', command: 'npm test' })
  expect(out.result.stdout.length).toBeLessThan(LOG.length / 3)
  expect(out.result.stdout).toMatch(/Error: expected 2 to equal 3/)
  expect(out.result.stdout).toMatch(/math\.test\.js:4:1/)
  expect(out.result.stdout).toMatch(/1 failed, 600 passed/)
  const saved = [...w.disk.entries()].find(([p]) => p.startsWith('.cache-saver/output/'))!
  expect(saved[1]).toMatch(/ok 150 passes/)
})

test('a failed command keeps its exit code', async ($, on) => {
  const { w } = world(on)
  w.tool = { isError: true, result: undefined, text: `Exit code 1\n${LOG}` }
  const out: any = await $.tool.call({ tool: 'Bash', command: 'npm test' })
  expect(out.deny).toMatch(/Exit code 1/)
  expect(out.deny).toMatch(/Error: expected 2 to equal 3/)
})

test('a failed output Claude Code had already cut is left as it is', async ($, on) => {
  const { w } = world(on)
  const cut = `Exit code 1\n${LOG.slice(0, 5000)}\n... [20012 characters truncated] ...\n${LOG.slice(-5000)}`
  w.tool = { isError: true, result: undefined, text: cut }
  const out: any = await $.tool.call({ tool: 'Bash', command: 'npm test' })
  expect(out.deny).toBeUndefined()
  expect(out.text).toBe(cut)
  expect([...w.disk.keys()].some(p => p.includes('output/'))).toBe(false)
})

test('source reads are never trimmed', async ($, on) => {
  const { w } = world(on)
  w.tool = { result: { stdout: LOG, stderr: '', interrupted: false }, text: LOG }
  const out: any = await $.tool.call({ tool: 'Bash', command: 'cat src/build.ts' })
  expect(out.result.stdout).toBe(LOG)
})

test('when the full output cannot be saved, nothing is cut', async ($, on) => {
  const { w } = world(on)
  w.broken.add('fs.write')
  w.tool = { result: { stdout: LOG, stderr: '', interrupted: false }, text: LOG }
  const out: any = await $.tool.call({ tool: 'Bash', command: 'npm test' })
  expect(out.result.stdout).toBe(LOG)
})

test('which commands count as noisy', () => {
  for (const c of ['npm test', 'cd app && pnpm run build', 'pytest -q 2>&1', 'cargo clippy', 'tail -n 500 server.log', 'CI=1 npx jest']) expect(isNoisyCommand(c)).toBe(true)
  for (const c of ['cat package.json', 'git diff', 'npm test && cat src/a.ts', 'ls', 'grep -r build src', 'Get-Content src/test.ts']) expect(isNoisyCommand(c)).toBe(false)
})

test('secrets are redacted', () => {
  const out = redactPatterns('API_KEY=abcdef123456 ghp_abcdefghijklmnopqrstuvwx postgres://u:p4ssw0rd@db/x Authorization: Bearer abcdefgh12345')
  for (const secret of ['abcdef123456', 'ghp_', 'p4ssw0rd', 'abcdefgh12345']) expect(out).not.toMatch(secret)
})

test('short output is left alone', () => {
  expect(trimText('all good', 'f.log', 4000)).toBeUndefined()
})

test('the TTL estimate prefers 1h for 20-minute pauses and 5m for quick turns', () => {
  const turns = (gap: number) =>
    Array.from({ length: 12 }, (_, i) => ({ at: i * gap, context: 100_000 + i * 2000, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }))
  const paused = estimateTtl(turns(20 * 60_000))
  const quick = estimateTtl(turns(60_000))
  expect(paused.cost1h).toBeLessThan(paused.cost5m)
  expect(quick.cost5m).toBeLessThan(quick.cost1h)
})
