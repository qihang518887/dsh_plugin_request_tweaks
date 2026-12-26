import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as plugin from '../index.js'

const require = createRequire(process.env.DSH_INSTALL_DIR + '/package.json')
const load = name => require('@deepseek-ai/dsh-' + name)
const { Context } = require('@deepseek-ai/cordis')
const { createScope, scopeTarget } = load('scope')
const { SessionDataService, ArraySessionData } = load('session-data')

for (const late of [true, false]) test(`time filter: ${late ? 'existing' : 'new'} Agent, retry and unload`, async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionDataService)
  await ctx.plugin(load('session-projection').SessionProjectionRegistry)
  const agent = { id: 'test' }, list = []
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  ctx.provide('agents')
  ctx.set('agents', { list: () => list })
  agent.session = load('session-store').Session.fromData(new ArraySessionData({
    header: load('session').buildSessionHeader('test', { delegationDepth: 0 }), events: [], inheritedEventCount: 0,
  }, ctx.sessionData), { mode: 'create' })
  await scope.ctx.plugin(load('time-context'), {})
  const carrier = scopeTarget(agent, agent)
  const run = async () => {
    const result = await ctx.waterfall(carrier, 'agent/pre-step', {
      agent, turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: ['retry', 'runtime-context'].map(kind => ({ source: { kind }, content: [] })) }))
    return result.messages.map(m => m.source.kind)
  }
  const native = ['retry', 'runtime-context', 'time-context']
  assert.deepEqual(await run(), native)
  let fiber
  async function mount(enabled) {
    fiber = ctx.plugin(plugin, { stripTimeContext: enabled })
    await fiber
    await ctx.fiber.await()
  }
  if (!late) await mount(true)
  list.push(agent)
  await ctx.serial(carrier, 'agent/created', { agent })
  if (late) await mount(true)
  assert.deepEqual(await run(), native.slice(0, 2))
  await fiber.dispose()
  assert.deepEqual(await run(), native)
  await mount(false)
  assert.deepEqual(await run(), native)
  await fiber.dispose()
  await scope.dispose()
})
