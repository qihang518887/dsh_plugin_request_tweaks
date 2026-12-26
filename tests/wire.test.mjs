import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = require('@deepseek-ai/cordis')
const llm = require('@deepseek-ai/dsh-llm')
const pi = require('@deepseek-ai/dsh-llm-pi-ai')
const ds = require('@deepseek-ai/dsh-llm-deepseek')
const { convertResponsesMessages } = require(join(process.env.DSH_INSTALL_DIR, '../../@earendil-works/pi-ai/dist/api/openai-responses-shared.js'))
const baseURL = 'https://example.invalid/v1'
const text = text => [{ type: 'text', text }]
const retry = () => llm.createUserMessage({ content: [], source: { kind: 'retry', rpcId: randomUUID() } })
const input = llm.createUserMessage({ content: text('synthetic task'), source: { kind: 'user', rpcId: randomUUID() } })
const withTool = [input,
  llm.createAssistantMessage({ source: { provider: 'alpha', model: 'm1' }, content: [
    { type: 'tool-call', id: 'call_123', name: 'example', arguments: {} },
  ] }),
  llm.createToolResultMessage({ callId: 'call_123', content: text('synthetic result') }),
]

async function compare(capture) {
  for (const prefix of [[input], withTool]) {
    const before = await capture(prefix)
    assert.ok(JSON.stringify(before).includes('synthetic task'))
    if (prefix === withTool) assert.equal(JSON.stringify(before).split('synthetic result').length, 2)
    for (const tail of [[retry()], [retry(), retry()]]) {
      assert.deepEqual(await capture([...prefix, ...tail]), before)
      const next = llm.createUserMessage({ content: text('next'), source: { kind: 'user', rpcId: randomUUID() } })
      assert.deepEqual(await capture([...prefix, ...tail, next]), await capture([...prefix, next]))
    }
  }
}

test('Responses: one or two control nodes leave the wire input unchanged', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(llm.default)
  await ctx.plugin(pi, { providers: { alpha: { api: 'openai-responses', baseURL, models: [{ id: 'm1', input: ['text'] }] } } })
  const adapter = ctx.llm.registration('alpha').adapter
  const provider = adapter.current().models.getProvider('alpha')
  await compare(async messages => {
    let captured
    provider.streamSimple = (model, context) => {
      captured = convertResponsesMessages(model, context, new Set(['alpha']))
      throw new Error('captured')
    }
    const stream = adapter.stream({ provider: 'alpha', model: 'm1', messages })
    for await (const chunk of stream) {
      if (!captured && chunk.type === 'finish') assert.fail(JSON.stringify(chunk))
    }
    assert.ok(captured)
    return captured
  })
})

test('DeepSeek Messages: retry control nodes never reach the network payload', async t => {
  const options = ds.plainOptions(ds.Config({ baseURL, models: [{ id: 'm1', name: 'm1' }] }))
  const adapter = new ds.DeepSeekAdapter({
    options: () => ds.resolveAdapterOptions(options, {}), resolveUserId: () => 'synthetic',
    resolveAuth: async () => ({ headers: {}, credentialHeaders: [] }),
    prepareExtensions: async () => ({ fields: {} }),
  })
  let captured
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    captured = JSON.parse(init.body).messages
    throw new Error('captured')
  })
  await compare(async messages => {
    captured = undefined
    const stream = adapter.stream({ provider: 'alpha', model: 'm1', messages })
    try { for await (const _ of stream) { /* consume synthetic transport failure */ } }
    catch (err) { if (!captured) throw err }
    assert.ok(captured)
    return captured
  })
})
