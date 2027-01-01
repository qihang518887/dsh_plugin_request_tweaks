// Isolated DSH services, disposable storage and synthetic events only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { installResume } from '../resume.js'
import * as bundle from '../index.js'

const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const load = name => require('@deepseek-ai/dsh-' + name)
const { Context } = require('@deepseek-ai/cordis')
const { Session, validateSessionLog } = load('session-store')
const { ArraySessionData, SessionDataService } = load('session-data')
const { SessionProjectionRegistry } = load('session-projection')
const { buildSessionHeader, interruptedTurnClosers, KNOWN_SESSION_EVENT_TYPES } = load('session')
const { assertReleasedV4Relationships, releasedV4SessionFormatCodec: codec } = load('session-format-v3-to-v4')
const llm = load('llm')
const append = { surfaceOp: 'append' }
const position = { turn: 1, step: 1 }
const text = text => [{ type: 'text', text }]
const user = () => llm.createUserMessage({ content: text('task'), source: { kind: 'user', rpcId: randomUUID() } })
const stopped = { kind: 'aborted', reason: { kind: 'user' } }

function begin(session) {
  session.append('turn/start', { turn: 1 })
  session.append('step/start', position)
  session.append('user/message', user(), append)
}

function partial(session) {
  const stream = new llm.AssistantStreamAccumulator()
  stream.push({ time: Date.now(), chunk: { type: 'block-start', blockType: 'text', index: 0 } })
  stream.push({ time: Date.now(), chunk: { type: 'text-delta', index: 0, text: 'unfinished' } })
  session.append('assistant/message', {
    ...position, interrupted: true, stream: stream.snapshot(),
    message: llm.createAssistantMessage({ content: text('unfinished'), source: { provider: 'mock', model: 'local' } }),
  }, append)
}

function end(session, reason = stopped) {
  session.append('step/end', position)
  return session.append('turn/end', { turn: 1, reason }).seq
}

async function setup(t) {
  const ctx = new Context()
  const data = ctx.plugin(SessionDataService)
  const projections = ctx.plugin(SessionProjectionRegistry)
  t.after(async () => { await projections.dispose(); await data.dispose() })
  await data; await projections
  const make = (header = buildSessionHeader(randomUUID(), { delegationDepth: 0 }), events = []) =>
    Session.fromData(new ArraySessionData({ header, events: [...events], inheritedEventCount: 0 }, ctx.sessionData),
      { mode: events.length ? 'restore' : 'create' })
  const session = make()
  const state = { enabled: true, flush: true, native: null, wakes: [], fail: false, definition: null }
  const agent = {
    session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: job => job(new AbortController().signal),
    followup(message) {
      if (state.fail) throw new Error('test enqueue failure')
      state.wakes.push(message)
      this.inbox.nextTurn.push(message)
    },
  }
  let resume
  const key = 'requestTweaksContinuation'
  const plugin = ctx.plugin({ name: 'synthetic-resume', inject: ['sessionProjections'], async apply(child) {
    resume = await installResume({
      sessionProjections: {
        register: def => { state.definition = def; return child.sessionProjections.register(def) },
        getProjections: () => ({ values: { conversationContinuation: state.native } }),
      },
      effect: child.effect.bind(child), agents: { withoutInitiator: run => run() },
      sessionController: { resolveAgent: async () => ({ agent }) }, sessions: { flush: async () => state.flush },
    }, () => state.enabled)
  } })
  await plugin
  t.after(() => plugin.dispose())
  const offer = (s = agent.session) => ctx.sessionProjections.getProjections(s, [key]).values[key]
  return { ctx, agent, session, state, offer, make, run: seq => resume(agent.session.id, seq) }
}

test('mounted bundle: command resolves the stopped session and schedules one empty wake', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(load('commands').CommandRuntime)
  const header = buildSessionHeader(randomUUID(), { delegationDepth: 0 })
  const session = Session.fromData(new ArraySessionData({ header, events: [], inheritedEventCount: 0 }, ctx.sessionData), { mode: 'create' })
  const wakes = []
  const agent = { id: session.id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: f => f(new AbortController().signal), followup: message => wakes.push(message) }
  for (const [key, service] of Object.entries({ agents: { list: () => [], withoutInitiator: f => f() },
    sessions: { flush: async () => true }, sessionController: { resolveAgent: async () => ({ agent }) } })) {
    ctx.provide(key)
    ctx.set(key, service)
  }
  const plugin = ctx.plugin(bundle, {})
  await plugin
  await ctx.fiber.await()
  begin(session); partial(session); const seq = end(session)
  const key = 'requestTweaksContinuation'
  const candidate = () => ctx.sessionProjections.getProjections(session, [key]).values[key]
  for (let i = 0; i < 100 && !candidate(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(candidate(), { seq, unknown: false })
  const run = () => ctx.commands.execute(agent, `/tweaks-resume ${seq}`, [], new AbortController().signal)
  assert.equal((await run())?.result.kind, 'success')
  assert.deepEqual(wakes.map(m => m.content), [[]])
  assert.deepEqual(session.deriveMessages().map(m => m.content), [text('task'), []])
  await plugin.dispose()
  assert.equal(await run(), undefined)
})

test('empty retry restores only the interrupted tail; enqueue failure, stale sequence and double click', async t => {
  const { session, state, offer, run } = await setup(t)
  begin(session); partial(session)
  assert.equal(offer(), null)
  const seq = end(session)
  assert.deepEqual(offer(), { seq, unknown: false })
  assert.equal((await run(seq - 1)).status, 'unavailable')
  state.enabled = false
  assert.equal((await run(seq)).status, 'unavailable')
  state.enabled = true
  state.fail = true
  await assert.rejects(run(seq), /enqueue failure/)
  assert.deepEqual(session.surface.nodes, [2, 6])
  assert.deepEqual(offer(), { seq, unknown: false })
  state.fail = false
  const results = await Promise.all([run(seq), run(seq)])
  assert.deepEqual(results.map(r => r.status), ['accepted', 'unavailable'])
  assert.equal(state.wakes.length, 1)
  assert.equal(state.wakes[0].source.kind, 'retry')
  assert.deepEqual(state.wakes[0].content, [])
  assert.equal((await run(seq)).status, 'unavailable')
  assert.deepEqual(session.deriveMessages().map(m => m.content), [text('task'), []])
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('user/message', state.wakes[0], append)
  assert.equal(offer(), null)
  const events = await session.readEvents()
  const decoder = codec.createDecoder(codec.encodeHeader(session.header, 0))
  const restored = []
  for (const event of events) decoder.decodeRow(JSON.parse(JSON.stringify(codec.encodeEvent(event))), {
    emitRun() {}, emitEvent: event => restored.push(event),
  })
  assert.equal(restored.length, events.length)
  assertReleasedV4Relationships({ header: session.header, events: restored, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
  validateSessionLog(session.header, restored, 0)
})

test('native offers, unfinished input, blocked and completed turns are not intercepted', async t => {
  const { state, session, agent, make, offer, run } = await setup(t)
  begin(session)
  session.append('assistant/attempt', { ...position, stream: [] })
  const seq = end(session, { kind: 'error', error: { code: 'SERVER', message: 'down' } })
  state.native = seq
  assert.equal((await run(seq)).status, 'unavailable')
  state.native = null
  agent.inbox.nextStep.push(user())
  assert.equal((await run(seq)).status, 'unavailable')
  agent.inbox.nextStep.length = 0
  agent.status = 'running'
  assert.equal((await run(seq)).status, 'unavailable')
  agent.status = 'idle'
  for (const reason of [{ kind: 'blocked' }, { kind: 'completed' }, { kind: 'max-tokens' }, { kind: 'forked' },
    { kind: 'aborted', reason: { kind: 'parent' } }]) {
    const s = make(); begin(s); end(s, reason); assert.equal(offer(s), null)
  }
  const cold = make(); begin(cold); end(cold, { kind: 'aborted', reason: { kind: 'disposed' } })
  assert.equal(offer(cold).unknown, false)
  assert.equal(state.wakes.length, 0)
  state.flush = false
  assert.equal((await run(seq)).status, 'unsaved')
  assert.equal(state.wakes.length, 1)
})

test('started tools aborted during dispatch flag uncertain outcomes, unlike unstarted tools', async t => {
  const { make, offer } = await setup(t)
  for (const code of ['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'TOOL_NOT_STARTED']) {
    const s = make(); begin(s)
    s.append('assistant/message', { ...position, stream: [], message: llm.createAssistantMessage({
      source: { provider: 'mock', model: 'local' }, content: [{ type: 'tool-call', id: 'file', name: 'save', arguments: {} }],
    }) }, append)
    s.append('tool/result', { ...position, error: { code, name: 'AbortError' }, message: llm.createToolResultMessage({
      callId: 'file', content: text('cancelled'), isError: true,
    }) }, append)
    end(s)
    assert.equal(offer(s).unknown, code === 'ABORTED')
  }
})

test('crash repair preserves paired results and flags unknown outcomes', async t => {
  const { session, agent, make, offer, run, state } = await setup(t)
  begin(session)
  const calls = ['ok', 'lost'].map(id => ({ type: 'tool-call', id, name: 'save', arguments: {} }))
  session.append('assistant/message', { ...position, stream: [], message: llm.createAssistantMessage({
    source: { provider: 'mock', model: 'local' }, content: calls,
  }) }, append)
  for (const call of calls) session.append('tool/call', { ...position, callId: call.id, name: call.name, arguments: {} })
  session.append('tool/result', { ...position, message: llm.createToolResultMessage({
    callId: 'ok', content: text('done'), isError: false,
  }) }, append)
  const events = await session.readEvents()
  const repaired = [...events, ...interruptedTurnClosers(events)]
  agent.session = make(session.header, repaired)
  const { seq, unknown } = offer()
  assert.equal(unknown, true)
  assert.equal(state.wakes.length, 0)
  assert.equal((await run(seq)).status, 'accepted')
  const messages = agent.session.deriveMessages()
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.toolCallId), ['ok', 'lost'])
  assert.deepEqual(messages[2].content, text('done'))
  assert.equal(messages[3].isError, true)
})

test('error endings without an attempt or with non-transient codes offer one promptless manual resume', async t => {
  const { session, agent, state, offer, make, run } = await setup(t)
  const errors = [
    { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter' } },
    { kind: 'error', error: { code: 'INVALID_REQUEST', message: 'bad request' } },
    { kind: 'error', error: { code: 'AUTH', message: 'expired' } },
    { kind: 'error', error: { message: 'unstructured failure' } },
  ]
  for (const reason of errors) {
    for (const attempt of [false, true]) {
      const s = make()
      begin(s)
      if (attempt) s.append('assistant/attempt', { ...position, stream: [] })
      const seq = end(s, reason)
      assert.deepEqual(offer(s), { seq, unknown: false }, JSON.stringify({ reason, attempt }))
    }
  }

  begin(session)
  const seq = end(session, { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter' } })
  const surfaceBefore = [...session.surface.nodes]
  state.native = seq
  assert.equal((await run(seq)).status, 'unavailable')
  state.native = null
  agent.status = 'running'
  assert.equal((await run(seq)).status, 'unavailable')
  agent.status = 'idle'
  agent.inbox.nextTurn.push(user())
  assert.equal((await run(seq)).status, 'unavailable')
  agent.inbox.nextTurn.length = 0
  agent.inbox.nextStep.push(user())
  assert.equal((await run(seq)).status, 'unavailable')
  agent.inbox.nextStep.length = 0
  assert.equal((await run(seq - 1)).status, 'unavailable')
  assert.equal(state.wakes.length, 0)

  assert.deepEqual(await run(seq), { status: 'accepted' })
  assert.equal(state.wakes.length, 1)
  assert.equal(state.wakes[0].source.kind, 'retry')
  assert.deepEqual(state.wakes[0].content, [])
  assert.deepEqual(session.surface.nodes, surfaceBefore)
  assert.equal((await run(seq)).status, 'unavailable')
  assert.equal(state.wakes.length, 1)

  // Admit the wake the way agent-loop does, then check history and v4 validity.
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('user/message', state.wakes[0], append)
  assert.equal(offer(), null)
  assert.deepEqual(session.deriveMessages().map(m => m.content), [text('task'), []])
  const events = await session.readEvents()
  const decoder = codec.createDecoder(codec.encodeHeader(session.header, 0))
  const restored = []
  for (const event of events) decoder.decodeRow(JSON.parse(JSON.stringify(codec.encodeEvent(event))), {
    emitRun() {}, emitEvent: event => restored.push(event),
  })
  assertReleasedV4Relationships({ header: session.header, events: restored, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
  validateSessionLog(session.header, restored, 0)
})

test('error endings keep admission, answer and tool-pair protections', async t => {
  const { make, offer } = await setup(t)
  const failure = { kind: 'error', error: { code: 'SERVER', message: 'down' } }

  const unadmitted = make()
  unadmitted.append('turn/start', { turn: 1 })
  unadmitted.append('step/start', position)
  unadmitted.append('user/message', llm.createUserMessage({
    content: text('context only'), source: { kind: 'runtime-context' },
  }), append)
  end(unadmitted, failure)
  assert.equal(offer(unadmitted), null)

  const answered = make()
  begin(answered)
  answered.append('assistant/message', { ...position, stream: [], message: llm.createAssistantMessage({
    source: { provider: 'mock', model: 'local' }, content: text('done'),
  }) }, append)
  end(answered, failure)
  assert.equal(offer(answered), null)

  const steered = make()
  begin(steered)
  steered.append('assistant/message', { ...position, stream: [], message: llm.createAssistantMessage({
    source: { provider: 'mock', model: 'local' }, content: text('first answer'),
  }) }, append)
  steered.append('step/end', position)
  steered.append('step/start', { turn: 1, step: 2 })
  steered.append('user/message', user(), append)
  steered.append('step/end', { turn: 1, step: 2 })
  const seq = steered.append('turn/end', { turn: 1, reason: failure }).seq
  assert.equal(offer(steered).seq, seq)

  const pending = make()
  begin(pending)
  pending.append('assistant/message', { ...position, stream: [], message: llm.createAssistantMessage({
    source: { provider: 'mock', model: 'local' },
    content: [{ type: 'tool-call', id: 't1', name: 'save', arguments: {} }],
  }) }, append)
  end(pending, failure)
  assert.equal(offer(pending), null)

  // Completed tool results from an earlier step are kept and do not block.
  const toolRound = make()
  begin(toolRound)
  toolRound.append('assistant/message', { ...position, stream: [], message: llm.createAssistantMessage({
    source: { provider: 'mock', model: 'local' },
    content: [{ type: 'tool-call', id: 't3', name: 'read', arguments: {} }],
  }) }, append)
  toolRound.append('tool/result', { ...position, message: llm.createToolResultMessage({
    callId: 't3', content: text('kept result'), isError: false,
  }) }, append)
  toolRound.append('step/end', position)
  toolRound.append('step/start', { turn: 1, step: 2 })
  const toolSeq = end(toolRound, { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter' } })
  assert.deepEqual(offer(toolRound), { seq: toolSeq, unknown: false })
})

test('stateVersion 3 skips stale v2 cached null offers and replays current checkpoints identically', async t => {
  const { ctx, session, state, offer, make } = await setup(t)
  begin(session)
  const seq = end(session, { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter' } })
  const events = await session.readEvents()
  assert.equal(state.definition.stateVersion, 3)
  const key = 'requestTweaksContinuation'

  // A v2 row cached before upgrade holds offer: null at the log end, where
  // suffix-only folding would never revisit turn/end.
  const legacyRows = { [key]: {
    ver: 2, seq,
    val: { open: false, admitted: false, unknown: false, partial: null, pending: [], attempted: false, answered: false, offer: null },
  } }
  assert.equal(ctx.sessionData.states.decodeCheckpoint(legacyRows, [key]), undefined)
  const staleTarget = make(session.header, events)
  ctx.sessionData.states.restoreFromCheckpoint(staleTarget, legacyRows)
  assert.deepEqual(offer(staleTarget), { seq, unknown: false })

  // A current-version row at an earlier watermark plus suffix replay matches
  // full replay over the same log.
  let prefix = state.definition.init()
  for (const event of events.slice(0, -1)) prefix = state.definition.apply(prefix, event)
  const currentRows = { [key]: { ver: 3, seq: events.at(-2).seq, val: prefix } }
  assert.equal(ctx.sessionData.states.decodeCheckpoint(currentRows, [key]).meta[key].seq, events.at(-2).seq)
  const currentTarget = make(session.header, events)
  ctx.sessionData.states.restoreFromCheckpoint(currentTarget, currentRows)
  assert.deepEqual(offer(currentTarget), { seq, unknown: false })
})

for (const kind of ['jsonl', 'sqlite']) test(`${kind}: close and reopen interrupted session and masked history`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-resume-test-'))
  t.after(async () => {
    assert.equal(dirname(root), tmpdir())
    assert.match(basename(root), /^dsh-resume-test-[a-zA-Z0-9]+$/)
    await rm(root, { recursive: true, force: true })
  })
  const { session, agent, make, offer, run } = await setup(t)
  begin(session); partial(session); const seq = end(session)
  async function withStore(work) {
    const ctx = new Context()
    const backend = ctx.plugin(load('session-persistence-' + kind), { root, coldAfterDays: 0 })
    try { await backend; await work(ctx.sessionPersistence) } finally { await backend.dispose() }
  }
  await withStore(async store => {
    const writer = await store.create(session.header)
    try { await writer.append(await session.readEvents()); await writer.flush() } finally { await writer.close() }
  })
  await withStore(async store => {
    const writer = await store.open(session.id, 'write')
    try {
      const { events } = await writer.read(0)
      agent.session = make(writer.header, events)
      assert.deepEqual(offer(), { seq, unknown: false })
      assert.equal((await run(seq)).status, 'accepted')
      await writer.append(await agent.session.readEvents(events.length)); await writer.flush()
    } finally { await writer.close() }
  })
  await withStore(async store => {
    const reader = await store.open(session.id, 'read')
    try {
      const { events } = await reader.read(0)
      assert.equal(events[3].data.interrupted, true)
      assert.deepEqual(make(reader.header, events).deriveMessages().map(m => m.content), [text('task'), []])
    } finally { await reader.close() }
  })
})
