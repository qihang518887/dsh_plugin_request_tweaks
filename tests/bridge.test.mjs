// Exercise DSH's installed command registry against an isolated synthetic Agent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { installBridge } from '../bridge.js'

const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = req('@deepseek-ai/cordis')
const { CommandRuntime } = req('@deepseek-ai/dsh-commands')

async function setup(t) {
  const ctx = new Context()
  const fiber = ctx.plugin(CommandRuntime)
  await fiber
  t.after(() => fiber.dispose())
  const log = [], calls = []
  const agent = { id: 'synthetic', session: { append: (type, data) => log.push({ type, data }) } }
  const fixture = { calls, log, status: 'accepted' }
  fixture.dispose = installBridge(ctx, async (...args) => {
    calls.push(args)
    return { status: fixture.status }
  })
  fixture.execute = async (id, line, files) => {
    assert.equal(id, agent.id)
    return { ok: true, value: await ctx.commands.execute(agent, line, files, new AbortController().signal) }
  }
  return fixture
}

test('native command validates the sequence, binds the requested session and writes no model input', async t => {
  const f = await setup(t)
  const call = args => f.execute('synthetic', `/tweaks-resume ${args}`, [])
  for (const bad of ['', '-1', '1.5', '9007199254740992', 'other 5', '34 true', '2 confirm more']) {
    assert.equal((await call(bad)).value.result.kind, 'error')
  }
  assert.equal(f.calls.length, 0)
  assert.equal((await call('10')).value.result.kind, 'success')
  assert.deepEqual(f.calls, [['synthetic', 10, false]])
  assert.ok(f.log.every(({ type }) => type === 'command/run' || type === 'command/done'))
  assert.equal(f.log.at(-2).type, 'command/run')
  assert.equal(f.log.at(-2).data.args, undefined)
  await f.dispose()
  assert.equal((await call('10')).value, undefined)
})

// Minimal hook renderer: the real slot injector and command bridge run unchanged.
async function mount(t) {
  const f = await setup(t)
  let descriptor, Seat, spec, dictionaries, phase, cleanup
  const lock = { current: false }
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: () => lock,
    useState: initial => [phase ?? initial, next => { phase = next }],
    useEffect: fn => { cleanup?.(); cleanup = fn() },
  }
  const saved = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: d => { descriptor = d } } }
  try { await import(`../client.js?bridge=${Date.now()}-${Math.random()}`) }
  finally { if (saved === undefined) delete globalThis.window; else globalThis.window = saved }
  const client = descriptor.factory(() => React)
  const form = { status: 'ready', value: {} }
  const ctx = {
    inject: (_, cb) => cb(ctx), effect: fn => fn(),
    locale: { bind: () => key => dictionaries.zh[key], register: (_, dicts) => { dictionaries = dicts } },
    configForms: { get: () => form, whileServed: (_, cb) => cb() },
    slots: {
      inject: (_, cb) => cb(),
      register: (s, component) => {
        if (s.name === 'conversation.input.activity') { Seat = component; spec = s }
      },
    },
    remote: { commands: { execute: f.execute } },
  }
  client.apply(ctx)
  const input = { phase: 'plain', draft: '', attachmentIds: [], queue: [] }
  const session = { openState: 'open', subagent: null, running: false, pendingSubmissions: [] }
  const projections = {
    conversationContinuation: null, requestTweaksContinuation: { seq: 25, unknown: false },
    inbox: { 'next-turn': [], 'next-step': [] },
  }
  const props = {
    ...spec.inject('synthetic'), sessionId: 'synthetic', useAccess: () => true, t: ctx.locale.bind(),
    useSettings: select => select(form), useInput: select => select(input), useSession: select => select(session),
    useProjection: key => projections[key], onActiveChange: active => { f.expanded = active },
  }
  f.render = () => { const node = Seat(props); return node && node.type(node.props) }
  return Object.assign(f, { input, session, projections, form, props })
}

test('button yields to native retry, queue, draft, attachments, running state, blocked access and disabled config', async t => {
  const f = await mount(t)
  for (const [obj, key, value] of [
    [f.projections, 'conversationContinuation', 0], [f.projections, 'requestTweaksContinuation', null],
    [f.projections.inbox, 'next-turn', [{}]], [f.projections.inbox, 'next-step', [{ source: { kind: 'user' } }]],
    [f.input, 'draft', 'text'], [f.input, 'attachmentIds', ['id']], [f.input, 'phase', 'edit'], [f.input, 'queue', [{}]],
    [f.session, 'running', true], [f.session, 'openState', 'opening'], [f.session, 'subagent', {}],
    [f.session, 'pendingSubmissions', [{}]], [f.props, 'locked', true], [f.props, 'useAccess', () => false],
    [f.form.value, 'resumeEnabled', false],
  ]) {
    const original = obj[key]; obj[key] = value
    assert.equal(f.render(), null, key)
    obj[key] = original
  }
  const button = f.render()
  assert.equal(button.children[0], '▶')
  await Promise.all([button.props.onClick(), button.props.onClick()])
  assert.deepEqual(f.calls, [['synthetic', 25, false]])
  assert.equal(f.render().props.disabled, true)
})

test('unknown tool outcome requires a separate confirmation, including a fresh Host warning', async t => {
  const f = await mount(t)
  f.projections.requestTweaksContinuation.unknown = true
  f.render().props.onClick()
  const warning = f.render()
  assert.equal(f.expanded, true)
  assert.equal(f.calls.length, 0)
  warning.children[1].props.onClick()
  assert.equal(f.render().children[0], '▶')
  assert.equal(f.expanded, false)
  f.projections.requestTweaksContinuation.unknown = false
  f.status = 'unknown'
  await f.render().props.onClick()
  assert.deepEqual(f.calls, [['synthetic', 25, false]])
  f.status = 'unsaved'
  await f.render().children[2].props.onClick()
  assert.deepEqual(f.calls.at(-1), ['synthetic', 25, true])
  assert.equal(f.render().props.role, 'alert')
})
