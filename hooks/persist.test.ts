import { expect, test } from 'claude-code/testing'
import { decide, SCHEDULED_RAN_NOTE } from './think.ts'

const W = 'mcp__claude-code-remote__update_trigger'
const T = 'mcp__remote-devices__sequential-thinking__sequentialthinking'

function engine(on: any, store: Map<string, unknown>, broken = false,
  call: (_: any, e: any) => any = () => ({ result: {} })) {
  on('store.get', (_: any, e: any) => { if (broken) throw new Error('boom'); return { value: store.get(e.key) } })
  on('store.set', (_: any, e: any) => { if (broken) throw new Error('boom'); store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', (_: any, e: any) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('session.id', () => ({ value: 'S1' }))
  on('clock.now', () => ({ value: 1_000_000_000 }))
  on('env.get', () => ({ value: undefined }))
  on('tool.list', () => ({ value: [{ name: T }, { name: W }] }))
  on('tool.call', call)
}

const denied = (r: any) => /think-first: blocked/.test(String(r.deny ?? (r.isError ? r.text : '') ?? ''))

test('control: a fresh process with nothing saved blocks the write', async ($, on) => {
  engine(on, new Map())
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
})

test('a thinking step is saved under the session id', async ($, on) => {
  const store = new Map<string, unknown>()
  engine(on, store)
  await $.tool.call({ tool: T, thought: 'x', thoughtNumber: 1, totalThoughts: 1, nextThoughtNeeded: false } as any)
  expect((store.get('turn:S1') as any)?.thoughtUntil).toBe(1_000_000_000 + 10 * 60 * 1000)
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)
})

test('restart: a new module reads the saved thinking step back and allows the write', async ($, on) => {
  const store = new Map<string, unknown>([['turn:S1', { thoughtUntil: 1_000_060_000, failed: [], thinkErrors: 0, degraded: null, at: 1_000_000_000 }]])
  engine(on, store)
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)
})

test('another session id does not inherit the step', async ($, on) => {
  const store = new Map<string, unknown>([['turn:OTHER', { thoughtUntil: 1_000_060_000, failed: [], thinkErrors: 0, degraded: null, at: 1_000_000_000 }]])
  engine(on, store)
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
})

test('a broken store falls back to memory: think then write still works', async ($, on) => {
  engine(on, new Map(), true)
  await $.tool.call({ tool: T, thought: 'x', thoughtNumber: 1, totalThoughts: 1, nextThoughtNeeded: false } as any)
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)
})

test('a new user message keeps a saved step that has not expired (0.4.0)', async ($, on) => {
  const store = new Map<string, unknown>([['turn:S1', { thoughtUntil: 1_000_060_000, failed: [], thinkErrors: 0, degraded: null, at: 1_000_000_000 }]])
  engine(on, store)
  on('prompt.submit', (_: any, e: any) => ({ ...e }))
  await ($ as any).prompt.submit({ text: 'next request' })
  expect((store.get('turn:S1') as any)?.thoughtUntil).toBe(1_000_060_000)
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)
})

test('a saved step past its expiry blocks the write', async ($, on) => {
  engine(on, new Map<string, unknown>([['turn:S1', { thoughtUntil: 999_999_999, failed: [], thinkErrors: 0, degraded: null, at: 999_000_000 }]]))
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
})

test('a record saved before 0.4.0 (thought: true, no expiry) counts as expired', async ($, on) => {
  engine(on, new Map<string, unknown>([['turn:S1', { thought: true, failed: [], thinkErrors: 0, degraded: null, at: 1_000_000_000 }]]))
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
})

// 1.6.0 (AA Task 40e25bc3): the thinking tool is LISTED but every call errors with a
// parameter error. Measured 2026-11-04 on the bridged server.
const NAN = 'MCP error -32602: Invalid input: expected number, received NaN at thoughtNumber'
const ST = { tool: T, thoughtNumber: 1, totalThoughts: 1, nextThoughtNeeded: false, thought: 'x' } as any

function brokenThinker(on: any, store: Map<string, unknown>) {
  engine(on, store, false, (_: any, e: any) => e.tool === T ? { result: NAN, text: NAN, isError: true } : { result: {} })
}

test('listed but broken: ONE parameter error still blocks the write', async ($, on) => {
  const store = new Map<string, unknown>()
  brokenThinker(on, store)
  await $.tool.call(ST)
  expect((store.get('turn:S1') as any)?.thinkErrors).toBe(1)
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
})

test('listed but broken: TWO parameter errors allow the write, stamped ST DEGRADED', async ($, on) => {
  const store = new Map<string, unknown>()
  brokenThinker(on, store)
  await $.tool.call(ST)
  await $.tool.call(ST)
  expect((store.get('turn:S1') as any)?.degraded).toContain('received NaN at thoughtNumber')
  const r: any = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)
  expect(JSON.stringify(r.context ?? [])).toContain('ST DEGRADED')
})

// 1.6.1 (2026-11-05, KB 40125bc3-529a-815d): the block log must name the origin that
// actually set `unattended`, not a later continuation that left it alone. Measured before
// the fix: a scheduled email-review run logged 18 of 18 warns as "task-notification" and
// ZERO as "scheduled-trigger", so the log read as if the unattended path never fired when
// it had fired every time. decide() branches on s.unattended; the log printed s.origin;
// the CONTINUES branch moved one without the other.
test('the block log names the SCHEDULE, not a later continuation, as the decision origin', async ($, on) => {
  const store = new Map<string, unknown>()
  engine(on, store)
  on('prompt.submit', (_: any, e: any) => ({ ...e }))

  // A schedule fires the stored prompt, then a task notification continues the same run.
  await ($ as any).prompt.submit({ text: 'stored prompt', origin: { kind: 'scheduled-trigger' } })
  await ($ as any).prompt.submit({ text: 'a background task finished', origin: { kind: 'task-notification' } })

  const r: any = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)   // unattended, so the block becomes a warning

  const log = (store.get('log') ?? []) as any[]
  expect(log.length).toBe(1)
  expect(log[0].decision).toBe('warn')
  expect(log[0].origin).toBe('scheduled-trigger')
})

// 1.6.2, 2026-11-11 (KB 41525bc3-529a-81ec): the block must say a step ran and EXPIRED, with
// how long ago, so an expired step is never misread as a step the gate failed to record.
test('an expired step: the block says it ran and how long ago it expired', async ($, on) => {
  engine(on, new Map<string, unknown>([['turn:S1', { thoughtUntil: 999_976_000, failed: [], thinkErrors: 0, degraded: null, at: 999_000_000 }]]))
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
  expect(String(r.deny)).toContain('The last thinking step DID run, but it expired 24 s ago')
})

test('no step at all: the block says none has run, not that one expired', async ($, on) => {
  engine(on, new Map())
  const r = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(true)
  expect(String(r.deny)).toContain('No thinking step has run yet in this session.')
  expect(String(r.deny)).not.toContain('DID run')
})

// 1.6.5 (2026-12-12, KB 43425bc3-529a-81bb / 40c25bc3-529a-8166 instance 7): the scheduled-run
// note must not ORDER the run to report the warn. It used to end "Say in your report that it ran
// without a thinking step." Six consecutive digests duly reported warn-on-scheduled-runs as a
// flag — behaviour KB 40c25bc3 had already retired as by design — and the 7th opened an AA Task
// against it. The runs were obeying this string, injected at the moment of action, over a KB
// entry one layer away. Asserted on the warn text a scheduled run actually receives, not on the
// constant, so a future refactor that stops appending it also fails here.
test('a scheduled run is told NOT to flag the warn, and is never told to report it', async ($, on) => {
  const store = new Map<string, unknown>()
  engine(on, store)
  on('prompt.submit', (_: any, e: any) => ({ ...e }))
  await ($ as any).prompt.submit({ text: 'stored prompt', origin: { kind: 'scheduled-trigger' } })

  const r: any = await $.tool.call({ tool: W } as any)
  expect(denied(r)).toBe(false)              // unattended: warn, not deny
  const warn = JSON.stringify(r.context ?? [])

  // The run still learns the call went through — that part must survive.
  expect(warn).toContain('the call ran')
  // It is told the behaviour is designed, and where the record lives.
  expect(warn).toContain('Designed behaviour')
  expect(warn).toContain('block log')
  // The prohibition is explicit.
  expect(warn).toContain('never as a flag, finding or defect')
  // And the old instruction is gone. This is the assertion that goes red on the old code.
  expect(/[Ss]ay in your report/.test(warn)).toBe(false)
})

// 1.6.5, chaos-engineer finding 1 (High): verdict() appends the scheduled suffix to all three of
// its branches, so the "never as a flag" exemption must NOT reach the two that are real problems.
// A gate whose own settings are broken is a defect and must still ask to be reported.
// decide() is called directly: the harness has no event for injecting a broken plugin config,
// and this exercises the real branch rather than a constant.
test('a scheduled run IS told to report broken gate settings — the exemption does not reach them', () => {
  const st = { thoughtUntil: 0, failed: new Set<string>(), thinkErrors: 0, degraded: null,
    unattended: true, origin: 'scheduled-trigger', at: 0 } as any
  const broken = { res: [], errors: ['writes: bad pattern "("'] }
  const ok = { res: [], errors: [] }

  const d: any = decide(W, st, broken, ok, 'enforce', 1_000)
  expect(d.kind).toBe('warn')                       // unattended, so warn not deny
  expect(d.reason).toContain('settings have errors')
  expect(d.reason).toContain('IS a defect')         // still asks to be reported
  expect(/never as a flag/.test(d.reason)).toBe(false)

  // The retired non-defect branch, same State, keeps the exemption.
  const d2: any = decide(W, st, { res: [/update_trigger/], errors: [] }, ok, 'enforce', 1_000)
  expect(d2.kind).toBe('warn')
  expect(d2.reason).toContain('never as a flag, finding or defect')
})

// 1.6.5, chaos-engineer finding 1: the retry branch is a failed write being retried blind, not the
// retired non-defect. It states only that the call ran, and claims nothing about being by design.
test('the retry suffix states the call ran and does NOT grant the flag exemption', async ($, on) => {
  expect(String(SCHEDULED_RAN_NOTE)).toContain('the call ran')
  expect(/never as a flag|Designed behaviour/.test(String(SCHEDULED_RAN_NOTE))).toBe(false)
})

// 1.6.5, chaos-engineer finding 5 (Low): ST DEGRADED and the absent-tool note are genuine
// degradations on a different code path (decide() returns allow before verdict). Guard against a
// later edit spreading "never as a flag" onto them.
test('the ST DEGRADED note still asks to be disclosed', async ($, on) => {
  engine(on, new Map<string, unknown>([['turn:S1',
    { thoughtUntil: 0, failed: [], thinkErrors: 2, degraded: 'received NaN at thoughtNumber', at: 999_000_000 }]]))
  const r: any = await $.tool.call({ tool: W } as any)
  const text = JSON.stringify(r.context ?? [])
  expect(text).toContain('ST DEGRADED')
  expect(text).toContain('Say so in your reply')
  expect(/never as a flag/.test(text)).toBe(false)
})
