// Synthetic tests only: installed packages are read, no network or profile access.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginPath = path.resolve(here, '..', 'index.js')
const clientPath = path.resolve(here, '..', 'client.js')

function findInstallRoot() {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.resolve(process.env.DSH_INSTALL_DIR, '..'))
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai'))
    candidates.push(path.join(process.resourcesPath, 'app', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'schemastery', 'lib', 'index.mjs'))) return candidate
  }
  throw new Error('Set DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR to a supported DSH installation before running these tests')
}

const installRoot = findInstallRoot()
const importInstalled = (relative) => import(pathToFileURL(path.join(installRoot, relative)).href)
const { Context } = await importInstalled('cordis/lib/index.js')
const llm = await importInstalled('dsh-llm/lib/index.js')
const pi = await importInstalled('dsh-llm-pi-ai/lib/index.js')
const deepseek = await importInstalled('dsh-llm-deepseek/lib/index.js')
const plugin = await import(pathToFileURL(pluginPath).href)

const MIB = 1024 * 1024
const ref = { attachmentId: 'synthetic-a1', mediaType: 'image/png', bytes: 300, width: 4000, height: 3000 }

const writeVolatile = (config, field, value) => {
  const symbol = Object.getOwnPropertySymbols(config[field]).find((item) => item.description === 'cosmokit.volatile.write')
  assert.ok(symbol, `volatile write symbol for ${field}`)
  config[field][symbol](value)
}

// Mirror Loader's volatile commit: update stable refs first, then emit on the
// plugin's own fiber context so only that instance's listeners receive it.
function commitVolatile(wrapper, field, value) {
  const entries = typeof field === 'string' ? [[field, value]] : Object.entries(field)
  for (const [name, next] of entries) writeVolatile(wrapper.holder.config, name, next)
  const fiberCtx = wrapper.fiber.ctx
  const self = Object.create(fiberCtx)
  self[Context.filter] = (owner) => owner.fiber === fiberCtx.fiber
  fiberCtx.emit(self, 'loader/volatile-update', entries.map(([name]) => [name]))
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually(check, message) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await delay(2)
  }
  assert.ok(check(), message)
}

function adapterListenerCount(ctx) {
  const hooks = Array.from(ctx.events._hooks['llm/adapters-updated'] ?? [])
  return hooks.filter((hook) => !hook.removed).length
}

async function createLlm() {
  const ctx = new Context()
  const llmFiber = ctx.plugin(llm.default)
  await ctx.fiber.await()
  return { ctx, llmFiber }
}

async function mountPlugin(ctx, rawConfig) {
  const holder = {}
  const fiber = ctx.plugin({
    name: 'strip-time-context-test-host',
    Config: plugin.Config,
    apply(child, cfg) {
      holder.config = cfg
      return plugin.apply(child, cfg)
    },
  }, rawConfig)
  await fiber
  return { fiber, holder }
}

async function mountPi(ctx, providers) {
  const fiber = ctx.plugin(pi, { providers })
  await fiber
  return fiber
}

function imageMessage(id, image = ref, offloaded = false) {
  return {
    id,
    role: 'user',
    content: [{ type: 'image', attachment: image, ...(offloaded ? { offloaded: true } : {}) }],
    timestamp: 0,
  }
}

function alphaProvider(extra = {}) {
  return {
    api: 'openai-responses',
    baseURL: 'https://example.invalid/v1',
    ...extra,
    models: [{ id: 'm1', input: ['text', 'image'] }],
  }
}

test('Responses tool strict:false is on by default, reversible and independent of image settings', async t => {
  const { ctx } = await createLlm()
  t.after(() => ctx.fiber.dispose())
  await mountPi(ctx, {
    alpha: alphaProvider(),
    beta: alphaProvider({ api: 'openai-completions' }),
    gamma: alphaProvider({ compat: { supportsStrictMode: true } }),
  })
  const adapter = ctx.llm.registration('alpha').adapter
  const native = adapter.config.profiles
  const baseline = native()
  const originalModel = baseline.get('alpha').piProvider.getModels()[0]
  const target = adapter.imageRequestTarget('alpha', 'm1', ref)
  const office = await importInstalled('dsh-tool-document/lib/index.js')
  let registry
  office.apply({ on() {}, effect: f => f(), tools: { include: r => { registry = r } }, agents: { list: () => [] } }, office.Config({}))
  const tools = ['document_render', 'document_convert'].map(n => {
    const { name, description, parameters } = registry.get(n)
    return { name, description, parameters }
  })
  let captured
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    captured = JSON.parse(init?.body ?? await url.text()).tools
    return new Response('synthetic', { status: 400 })
  })
  adapter.config.resolveApiKey = async () => 'synthetic'
  async function request(provider = 'alpha') {
    captured = undefined
    const prepared = await adapter.prepareCall(provider, 'm1')
    const messages = [llm.createUserMessage({ source: { kind: 'user', rpcId: 'test' }, content: [{ type: 'text', text: 'test' }] })]
    for await (const _ of prepared.stream({ provider, model: 'm1', messages, tools })) { /* synthetic transport */ }
    assert.equal(captured?.length, 2)
    return captured
  }
  const before = await request()
  const other = await request('beta')
  const wrapper = await mountPlugin(ctx, {})
  await eventually(() => adapter.config.profiles !== native)
  const expected = before.map(tool => ({ ...tool, strict: false }))
  assert.deepEqual(await request(), expected)
  assert.deepEqual(expected.map(t => t.parameters.required), [['input'], ['input', 'format']])
  assert.deepEqual(await request('beta'), other)
  assert.equal(adapter.config.profiles().get('gamma'), baseline.get('gamma'))
  assert.equal(adapter.config.profiles(), adapter.config.profiles())
  assert.equal(adapter.imageRequestTarget('alpha', 'm1', ref).width, target.width)
  commitVolatile(wrapper, 'imageMaxDimension', 500)
  assert.deepEqual(await request(), expected)
  commitVolatile(wrapper, 'disableToolStrict', false)
  assert.deepEqual(await request(), before)
  assert.equal(adapter.imageRequestTarget('alpha', 'm1', ref).width, 500)
  commitVolatile(wrapper, 'imageMaxDimension', undefined)
  assert.equal(adapter.config.profiles, native)
  commitVolatile(wrapper, 'disableToolStrict', true)
  await eventually(() => adapter.config.profiles !== native)
  assert.deepEqual(await request(), expected)
  await wrapper.fiber.dispose()
  assert.equal(adapter.config.profiles, native)
  assert.equal(native().get('alpha').piProvider.getModels()[0], originalModel)
  assert.deepEqual(await request(), before)
})

test('Config accepts only the three optional budget fields and normalizes MiB to integer bytes', () => {
  const empty = plugin.Config({})
  assert.equal(empty.stripTimeContext.get(), true)
  assert.equal(empty.proxyEnabled.get(), false)
  assert.equal(empty.resumeEnabled.get(), true)
  assert.equal(empty.disableToolStrict.get(), true)
  assert.equal(empty.imageBudgetMiB.get(), undefined)
  assert.equal(empty.imageMaxImages.get(), undefined)
  assert.equal(empty.imageMaxDimension.get(), undefined)
  assert.deepEqual(plugin.resolveImageBudgetOverrides({}), {})

  const live = plugin.Config({ imageBudgetMiB: 2, imageMaxImages: 3, imageMaxDimension: 500 })
  assert.deepEqual(plugin.resolveImageBudgetOverrides(live), { totalBytes: 2 * MIB, maxImages: 3, maxDimension: 500 })
  assert.deepEqual(plugin.resolveImageBudgetOverrides({ imageBudgetMiB: 0.001 }), { totalBytes: 1049 })

  assert.throws(() => plugin.Config({ imageBudgetMiB: 0 }))
  assert.throws(() => plugin.Config({ imageBudgetMiB: 0.0001 }))
  assert.throws(() => plugin.Config({ imageMaxImages: 1.5 }))
  assert.throws(() => plugin.Config({ imageMaxImages: 0 }))
  assert.throws(() => plugin.Config({ imageMaxDimension: 1.5 }))
  assert.throws(() => plugin.Config({ imageMaxDimension: 0 }))
})

test('profile copying touches only supported fields, clamps the offload quantum, and keeps incompatible totals native', () => {
  const alpha = {
    maxRequestImageBytes: 20971520, maxRequestImages: 50, imageOffloadCountQuantum: 10,
    requestImageBudgetCount: 20, requestImagePixelBudget: 4194304, provider: 'alpha', maxImageBytes: undefined,
  }
  const native = new Map([['alpha', alpha]])
  assert.equal(plugin.applyImageBudgetOverrides(native, {}), native)
  assert.equal(plugin.applyImageBudgetOverrides(null, { maxImages: 1 }), null)

  const warnings = []
  const out = plugin.applyImageBudgetOverrides(native, { totalBytes: 80, maxImages: 2, maxDimension: 500 }, (...args) => warnings.push(args))
  assert.notEqual(out, native)
  assert.deepEqual(warnings, [])
  assert.deepEqual(out.get('alpha'), { ...alpha, maxRequestImageBytes: 80, maxRequestImages: 2, imageOffloadCountQuantum: 2, requestImageMaxDimension: 500 })
  assert.deepEqual(alpha, {
    maxRequestImageBytes: 20971520, maxRequestImages: 50, imageOffloadCountQuantum: 10,
    requestImageBudgetCount: 20, requestImagePixelBudget: 4194304, provider: 'alpha', maxImageBytes: undefined,
  })

  const skipped = []
  const low = plugin.applyImageBudgetOverrides(native, { totalBytes: 79, maxImages: 4, maxDimension: 640 }, (...args) => skipped.push(args))
  assert.deepEqual(skipped, [['alpha', 79]])
  assert.equal(low.get('alpha').maxRequestImageBytes, alpha.maxRequestImageBytes)
  assert.equal(low.get('alpha').maxRequestImages, 4)
  assert.equal(low.get('alpha').requestImageMaxDimension, 640)
  assert.equal(low.get('alpha').imageOffloadCountQuantum, 4)
})

test('compatibility checks skip malformed registries and adapters instead of failing or wrapping them', () => {
  const originalProfiles = () => new Map()
  const messages = []
  const report = (message) => messages.push(message)

  // All-empty overrides (plain values or Volatile refs) never touch ctx or llm.
  let touched = false
  const untouchedCtx = new Proxy({}, {
    get() { touched = true; throw new Error('ctx touched while all image budgets are empty') },
  })
  plugin.installImageBudgetOverrides(untouchedCtx, {}, report)()
  plugin.installImageBudgetOverrides(untouchedCtx, plugin.Config({ disableToolStrict: false }), report)()
  assert.equal(touched, false)

  const missing = plugin.installImageBudgetOverrides({ get: () => ({ adapters: null }), on: () => () => {} }, { imageMaxImages: 2 }, report)
  assert.equal(typeof missing, 'function')
  assert.match(messages.at(-1), /does not expose the pi-ai adapter registry/)
  missing()

  class PiAiAdapter {
    constructor() {
      this.config = { profiles: originalProfiles, resolveApiKey: async () => undefined }
    }
  }
  const badAdapter = new PiAiAdapter()
  const badLlm = { adapters: new Map([['bad', { adapter: badAdapter }]]) }
  const disposeBad = plugin.installImageBudgetOverrides({ get: () => badLlm, on: () => () => {} }, { imageMaxImages: 2 }, report)
  assert.equal(badAdapter.config.profiles, originalProfiles)
  assert.match(messages.at(-1), /skipped an incompatible pi-ai adapter/)
  disposeBad()

  class OtherAdapter {
    constructor() { this.config = { credentials: {}, endpoint: 'synthetic' } }
  }
  const other = new OtherAdapter()
  const otherMessages = []
  const disposeOther = plugin.installImageBudgetOverrides({ get: () => ({ adapters: new Map([['other', { adapter: other }]]) }), on: () => () => {} }, { imageMaxImages: 2 }, (message) => otherMessages.push(message))
  assert.equal(other.config.profiles, undefined)
  assert.deepEqual(otherMessages, [])
  disposeOther()

  class PiAiAdapterUnwritable {
    constructor() {
      this.config = { resolveApiKey: async () => undefined }
      Object.defineProperty(this.config, 'profiles', { value: originalProfiles, writable: false, configurable: false })
    }
    prepareCall() {}
    streamWithSnapshot() {}
    imageRequestTarget() {}
    current() {}
  }
  const frozen = new PiAiAdapterUnwritable()
  const frozenMessages = []
  const disposeFrozen = plugin.installImageBudgetOverrides({ get: () => ({ adapters: new Map([['frozen', { adapter: frozen }]]) }), on: () => () => {} }, { imageMaxImages: 2 }, (message) => frozenMessages.push(message))
  assert.equal(frozen.config.profiles, originalProfiles)
  assert.match(frozenMessages.at(-1), /skipped an incompatible pi-ai adapter/)
  disposeFrozen()
})

test('pi-ai overrides attach only when non-empty, leave blank fields native, and restore immediately when cleared', async (t) => {
  const { ctx, llmFiber } = await createLlm()
  let wrapper
  let dsFiber
  let piFiber
  t.after(async () => {
    if (wrapper) await wrapper.fiber.dispose()
    if (dsFiber) await dsFiber.dispose()
    if (piFiber) await piFiber.dispose()
    await llmFiber.dispose()
  })

  piFiber = await mountPi(ctx, {
    alpha: alphaProvider(),
    beta: alphaProvider({ maxRequestImageBytes: 31457280, maxRequestImages: 30, imageOffloadCountQuantum: 5, requestImageMaxDimension: 1600 }),
  })
  const adapter = ctx.llm.registration('alpha').adapter
  assert.equal(adapter.constructor.name, 'PiAiAdapter')
  const nativeProfiles = adapter.config.profiles
  const alphaBefore = nativeProfiles().get('alpha')
  const betaBefore = nativeProfiles().get('beta')
  assert.deepEqual({ ...alphaBefore }, { ...alphaBefore })
  assert.equal(alphaBefore.maxRequestImageBytes, 20 * MIB)
  assert.equal(alphaBefore.maxRequestImages, 50)
  assert.equal(alphaBefore.imageOffloadCountQuantum, 10)
  assert.equal(alphaBefore.requestImageBudgetCount, 20)
  assert.equal(betaBefore.maxRequestImageBytes, 30 * MIB)
  assert.equal(betaBefore.maxRequestImages, 30)
  assert.equal(betaBefore.imageOffloadCountQuantum, 5)
  assert.equal(betaBefore.requestImageMaxDimension, 1600)
  assert.equal('requestImageMaxDimension' in alphaBefore, false)

  // Read native targets from the installed version instead of hardcoding
  // version-specific default dimensions (e.g. 2364x1773 vs 2000x1500).
  const nativeAlphaTarget = ctx.llm.imageRequestTarget('alpha', 'm1', ref)
  const nativeBetaTarget = ctx.llm.imageRequestTarget('beta', 'm1', ref)
  assert.ok(nativeAlphaTarget.width > 0 && nativeAlphaTarget.height > 0)
  assert.equal(nativeBetaTarget.width, 1600)
  const baselineListeners = adapterListenerCount(ctx)

  // A native Messages route in the same registry must stay outside this pi-ai setting.
  dsFiber = ctx.plugin({
    name: 'deepseek-test-route',
    inject: ['llm'],
    apply(child) {
      const options = deepseek.plainOptions(deepseek.Config({ baseURL: 'https://example.invalid', models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }] }))
      deepseek.registerDeepSeekProvider(child, 'deepseek', { options: () => options, models: async () => options.models })
    },
  })
  await dsFiber
  const deepseekAdapter = ctx.llm.registration('deepseek').adapter
  assert.equal(deepseekAdapter.constructor.name, 'DeepSeekAdapter')
  const deepseekBefore = ctx.llm.imageRequestTarget('deepseek', 'deepseek-chat', ref)
  assert.deepEqual(deepseekBefore, { width: 1512, height: 1134, maxImageBytes: 33554432, imageTargetBytes: 2097152 })

  // All three empty at startup: native function untouched and no adapter listener.
  wrapper = await mountPlugin(ctx, { disableToolStrict: false })
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)

  // Unrelated volatile changes while all image fields stay empty stay detached.
  commitVolatile(wrapper, 'stripTimeContext', false)
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)

  // Setting one field attaches; the other two remain native on every route.
  commitVolatile(wrapper, 'imageMaxDimension', 640)
  await eventually(() => adapter.config.profiles !== nativeProfiles, 'override wrapper was not attached')
  assert.ok(adapterListenerCount(ctx) > baselineListeners)
  const wrappedOnce = adapter.config.profiles
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { ...nativeAlphaTarget, width: 640, height: 480 })
  assert.deepEqual(ctx.llm.imageRequestTarget('beta', 'm1', ref), { ...nativeBetaTarget, width: 640, height: 480 })
  assert.equal(adapter.config.profiles().get('beta').maxRequestImageBytes, 30 * MIB)
  assert.equal(adapter.config.profiles().get('beta').maxRequestImages, 30)

  // Changing active overrides reuses the single wrapper; clearing one of two keeps the other.
  commitVolatile(wrapper, 'imageMaxDimension', 640)
  assert.equal(adapter.config.profiles, wrappedOnce)
  commitVolatile(wrapper, 'imageMaxImages', 4)
  assert.equal(adapter.config.profiles, wrappedOnce)
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImages, 4)
  assert.equal(adapter.config.profiles().get('alpha').imageOffloadCountQuantum, 4)
  commitVolatile(wrapper, 'imageMaxDimension', undefined)
  assert.equal(adapter.config.profiles, wrappedOnce)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), nativeAlphaTarget)
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImages, 4)

  // Clearing the last field restores the exact original function and listener synchronously.
  commitVolatile(wrapper, 'imageMaxImages', undefined)
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)
  assert.equal(adapter.current().profiles, nativeProfiles())
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), nativeAlphaTarget)

  // Rapid set -> clear -> set in one tick never stacks wrappers or leaks listeners.
  commitVolatile(wrapper, 'imageMaxDimension', 720)
  commitVolatile(wrapper, 'imageMaxDimension', undefined)
  commitVolatile(wrapper, 'imageMaxDimension', 720)
  await eventually(() => adapter.config.profiles !== nativeProfiles, 'rapid re-attach did not wrap')
  const rapidWrapped = adapter.config.profiles
  await delay(20)
  assert.equal(adapter.config.profiles, rapidWrapped)
  assert.equal(adapterListenerCount(ctx), baselineListeners + 1)
  commitVolatile(wrapper, 'imageMaxDimension', undefined)
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)
  await delay(20)
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)

  // Apply the three budgets together to exercise native resize, byte and occurrence budgets.
  commitVolatile(wrapper, { imageBudgetMiB: 2, imageMaxImages: 3, imageMaxDimension: 500 })
  await eventually(() => adapter.config.profiles !== nativeProfiles, 'three-field override was not attached')
  assert.notEqual(adapter.config.profiles, nativeProfiles)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 500, height: 375, maxImageBytes: 78642, imageTargetBytes: 78642 })
  assert.deepEqual(ctx.llm.imageRequestTarget('beta', 'm1', ref), { width: 500, height: 375, maxImageBytes: 78642, imageTargetBytes: 78642 })
  const alphaAfter = adapter.config.profiles().get('alpha')
  const betaAfter = adapter.config.profiles().get('beta')
  assert.deepEqual(alphaAfter, { ...alphaBefore, maxRequestImageBytes: 2 * MIB, maxRequestImages: 3, imageOffloadCountQuantum: 3, requestImageMaxDimension: 500 })
  assert.deepEqual(betaAfter, { ...betaBefore, maxRequestImageBytes: 2 * MIB, maxRequestImages: 3, imageOffloadCountQuantum: 3, requestImageMaxDimension: 500 })
  const changed = (before, after) => Object.keys(after).filter((key) => !Object.is(before[key], after[key]) || !(key in before)).sort()
  assert.deepEqual(changed(alphaBefore, alphaAfter), ['imageOffloadCountQuantum', 'maxRequestImageBytes', 'maxRequestImages', 'requestImageMaxDimension'])
  assert.deepEqual(changed(betaBefore, betaAfter), ['imageOffloadCountQuantum', 'maxRequestImageBytes', 'maxRequestImages', 'requestImageMaxDimension'])
  assert.equal(alphaBefore.maxRequestImageBytes, 20 * MIB)
  assert.equal(betaBefore.requestImageMaxDimension, 1600)
  assert.equal('requestImageMaxDimension' in alphaBefore, false)
  assert.equal(alphaAfter.requestImagePixelBudget, alphaBefore.requestImagePixelBudget)
  assert.equal(betaAfter.requestImagePixelBudget, betaBefore.requestImagePixelBudget)
  assert.deepEqual(ctx.llm.imageRequestTarget('deepseek', 'deepseek-chat', ref), deepseekBefore)
  assert.equal(deepseekAdapter.config, undefined)

  // Native stream path: fake attachments and a fake pi-ai provider stream, no HTTP.
  let requestedTargets = []
  let lastProviderContext
  adapter.config.resolveAttachments = () => ({
    readImageRequest: async (image, target) => {
      requestedTargets.push(target)
      return {
        bytes: 300, mediaType: 'image/png', width: target.width ?? 100, height: target.height ?? 100,
        data: new Uint8Array([1, 2, 3]), variantId: 'synthetic-v1', attachment: image, depth: 'uchar', space: 'srgb', hasAlpha: false,
      }
    },
  })
  adapter.config.resolveImageAccess = () => undefined
  const nativeSnapshot = adapter.current()
  assert.equal(nativeSnapshot.models, adapter.current().models)
  const fakeProvider = nativeSnapshot.models.getProvider('alpha')
  fakeProvider.streamSimple = (model, context) => {
    lastProviderContext = context
    return (async function* () {
      yield { type: 'start' }
      yield { type: 'text_start', contentIndex: 0 }
      yield { type: 'text_delta', contentIndex: 0, delta: 'ok' }
      yield { type: 'text_end', contentIndex: 0, content: 'ok' }
      yield {
        type: 'done', reason: 'stop', message: {
          role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: 'openai-responses', provider: 'alpha', model: 'm1',
          usage: { input: 1, output: 1, totalTokens: 2 }, stopReason: 'stop', timestamp: 0,
        },
      }
    })()
  }
  const collect = async (messages) => {
    requestedTargets = []
    const types = []
    for await (const chunk of adapter.stream({ provider: 'alpha', model: 'm1', messages })) types.push(chunk.type)
    return types
  }

  const okTypes = await collect([imageMessage('m1'), imageMessage('m2', ref), imageMessage('m3', ref)])
  assert.deepEqual(okTypes, ['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.deepEqual(requestedTargets, [{ width: 500, height: 375, maxImageBytes: 78642, imageTargetBytes: 78642 }])
  assert.ok(lastProviderContext.messages.length > 0)
  assert.equal(requestedTargets.length, 1) // one unique attachment, three retained occurrences

  await assert.rejects(async () => {
    await collect([imageMessage('m1'), imageMessage('m2'), imageMessage('m3'), imageMessage('m4')])
  }, (error) => {
    assert.equal(error.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(error.failure.offloadImages, 3)
    assert.match(error.message, /3 more oldest occurrence\(s\) must be offloaded/)
    return true
  })

  // Clearing each field individually falls back to its native value without writing a default.
  commitVolatile(wrapper, 'imageBudgetMiB', undefined)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 500, height: 375, maxImageBytes: 786432, imageTargetBytes: 786432 })
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImages, 3)
  commitVolatile(wrapper, 'imageMaxDimension', undefined)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { ...nativeAlphaTarget })
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImages, 3)
  commitVolatile(wrapper, 'imageMaxImages', undefined)
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapter.current().profiles, nativeProfiles())
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImageBytes, alphaBefore.maxRequestImageBytes)
  assert.equal(adapter.config.profiles().get('beta').requestImageMaxDimension, 1600)
  assert.equal('requestImageMaxDimension' in adapter.config.profiles().get('alpha'), false)

  // Four occurrences fit again after clearing; the same native path is used.
  const restoredTypes = await collect([imageMessage('m1'), imageMessage('m2'), imageMessage('m3'), imageMessage('m4')])
  assert.deepEqual(restoredTypes, okTypes)
  assert.deepEqual(requestedTargets, [nativeAlphaTarget])

  // Volatile refs are live: a later write changes the next operation, including a different allocation.
  commitVolatile(wrapper, { imageBudgetMiB: 4, imageMaxImages: 2, imageMaxDimension: 800 })
  await eventually(() => adapter.config.profiles !== nativeProfiles, 're-attach after clearing did not wrap')
  await eventually(() => ctx.llm.imageRequestTarget('alpha', 'm1', ref).width === 800, 'live override did not reach next request')
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 800, height: 600, maxImageBytes: 157284, imageTargetBytes: 157284 })
  assert.equal(adapter.config.profiles().get('alpha').imageOffloadCountQuantum, 2)

  // Disposal restores the original accessor and the native targets on both routes.
  await wrapper.fiber.dispose()
  wrapper = undefined
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), nativeAlphaTarget)
  assert.deepEqual(ctx.llm.imageRequestTarget('beta', 'm1', ref), nativeBetaTarget)
  assert.deepEqual(ctx.llm.imageRequestTarget('deepseek', 'deepseek-chat', ref), deepseekBefore)
})

test('adapters registered or removed while active are handled, and while empty never get wrapped or listened', async (t) => {
  const { ctx, llmFiber } = await createLlm()
  let wrapper
  let piFiber
  t.after(async () => {
    if (wrapper) await wrapper.fiber.dispose()
    if (piFiber) await piFiber.dispose()
    await llmFiber.dispose()
  })
  const baselineListeners = adapterListenerCount(ctx)
  wrapper = await mountPlugin(ctx, { imageMaxDimension: 640, disableToolStrict: false })
  await eventually(() => adapterListenerCount(ctx) === baselineListeners + 1, 'active override did not subscribe to adapter updates')
  piFiber = await mountPi(ctx, { alpha: alphaProvider() })
  const adapter = ctx.llm.registration('alpha').adapter
  assert.equal(adapter.config.profiles.__stripTimeContextImageBudget, true)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 640, height: 480, maxImageBytes: 786432, imageTargetBytes: 786432 })
  const wrapped = adapter.config.profiles

  // Clearing while the adapter lives restores it immediately and removes the adapter listener.
  commitVolatile(wrapper, 'imageMaxDimension', undefined)
  const restoredProfiles = adapter.config.profiles
  assert.notEqual(restoredProfiles, wrapped)
  assert.equal(restoredProfiles.__stripTimeContextImageBudget, undefined)
  assert.equal(restoredProfiles().get('alpha').requestImageMaxDimension, undefined)
  assert.notEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref).width, 640)
  assert.equal(adapterListenerCount(ctx), baselineListeners)
  await piFiber.dispose()
  piFiber = undefined
  assert.equal(adapter.config.profiles, restoredProfiles)

  // A route registered while empty stays native; activating later wraps it via initial refresh,
  // and removing it while active restores its accessor without re-wrapping on later updates.
  piFiber = await mountPi(ctx, { beta: alphaProvider() })
  const lateAdapter = ctx.llm.registration('beta').adapter
  const lateNativeProfiles = lateAdapter.config.profiles
  await delay(20)
  assert.equal(lateAdapter.config.profiles, lateNativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)

  commitVolatile(wrapper, 'imageMaxImages', 2)
  await eventually(() => lateAdapter.config.profiles !== lateNativeProfiles, 'later-registered adapter was not wrapped')
  assert.equal(lateAdapter.config.profiles().get('beta').maxRequestImages, 2)
  assert.equal('requestImageMaxDimension' in lateAdapter.config.profiles().get('beta'), false)
  assert.equal(adapterListenerCount(ctx), baselineListeners + 1)

  const lateWrapped = lateAdapter.config.profiles
  await piFiber.dispose()
  piFiber = undefined
  assert.equal(lateAdapter.config.profiles, lateNativeProfiles)
  assert.equal(lateAdapter.config.profiles.__stripTimeContextImageBudget, undefined)
  ctx.emit('llm/adapters-updated')
  assert.equal(lateAdapter.config.profiles, lateNativeProfiles)
  assert.notEqual(lateWrapped, lateNativeProfiles)

  // Unload while active restores every remaining adapter and listener.
  piFiber = await mountPi(ctx, { gamma: alphaProvider() })
  const gammaAdapter = ctx.llm.registration('gamma').adapter
  const gammaWrapped = gammaAdapter.config.profiles
  assert.equal(gammaWrapped.__stripTimeContextImageBudget, true)
  await wrapper.fiber.dispose()
  wrapper = undefined
  assert.notEqual(gammaAdapter.config.profiles, gammaWrapped)
  assert.equal(gammaAdapter.config.profiles.__stripTimeContextImageBudget, undefined)
  assert.equal(gammaAdapter.config.profiles().get('gamma').maxRequestImages, 50)
  assert.equal(lateAdapter.config.profiles, lateNativeProfiles)
  assert.equal(adapterListenerCount(ctx), baselineListeners)
})

function createHookHarness() {
  let states = []
  let effects = []
  let cursor = 0
  let queuedEffects = []
  let scheduled = false
  let component
  let getProps
  let tree
  const React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) } }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (update) => {
        const next = typeof update === 'function' ? update(states[index]) : update
        if (Object.is(next, states[index])) return
        states[index] = next
        scheduled = true
      }]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = effects[index]
      const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))
      queuedEffects.push({ index, effect, deps: deps ? [...deps] : undefined, changed })
    },
  }
  const render = () => {
    cursor = 0
    queuedEffects = []
    scheduled = false
    tree = component(getProps())
    const effectsToRun = queuedEffects
    queuedEffects = []
    for (const item of effectsToRun) {
      if (!item.changed) continue
      const previous = effects[item.index]
      if (previous?.cleanup) previous.cleanup()
      const cleanup = item.effect()
      effects[item.index] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
    return tree
  }
  const settle = () => {
    for (let guard = 0; scheduled && guard < 20; guard++) render()
    assert.equal(scheduled, false, 'hook render did not settle')
  }
  return {
    React,
    mount(nextComponent, nextProps) { component = nextComponent; getProps = () => nextProps; states = []; effects = []; return render() },
    render,
    settle,
    get tree() { return tree },
  }
}

function nodesOf(tree, type) {
  const found = []
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if (node.type === type) found.push(node)
    const children = node.props?.children
    if (Array.isArray(children)) children.forEach(visit)
    else if (children !== undefined) visit(children)
  }
  visit(tree)
  return found
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return node?.props ? textOf(node.props.children) : ''
}

function toggleComponentsOf(tree) {
  const found = []
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if (typeof node.type === 'function' && 'checked' in (node.props ?? {})) found.push(node)
    const children = node.props?.children
    if (Array.isArray(children)) children.forEach(visit)
    else if (children !== undefined) visit(children)
  }
  visit(tree)
  return found
}

test('settings page has three image inputs, set/unset and restore-native buttons, no image switch, and validation', async () => {
  const harness = createHookHarness()
  let definition
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
  try {
    await import(pathToFileURL(clientPath).href + '?synthetic=' + Date.now())
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
  assert.equal(definition.id, '@local/strip-time-context')
  const client = definition.factory((name) => {
    if (name === 'react') return harness.React
    throw new Error(`unexpected client require: ${name}`)
  })

  let snapshot = {
    status: 'ready', writable: true, revision: 1,
    value: { stripTimeContext: true, proxyEnabled: false },
    base: { stripTimeContext: true, proxyEnabled: false }, user: {},
  }
  const calls = []
  let mutateResult = true
  const form = {
    set: async (field, value) => { calls.push({ set: [field, value] }); return true },
    mutate: async (ops) => {
      calls.push({ ops: structuredClone(ops) })
      if (!mutateResult) return false
      const user = { ...snapshot.user }
      for (const op of ops) {
        if (op.op === 'set') user[op.path[0]] = op.value
        else delete user[op.path[0]]
      }
      snapshot = { ...snapshot, revision: snapshot.revision + 1, user }
      return true
    },
  }
  const dictionaries = {}
  let component
  let sectionSpec
  const ctx = {
    locale: {
      bind: (ns) => (key) => dictionaries[ns]?.zh?.[key] ?? key,
      register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} },
    },
    effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    configForms: {
      get: (ns) => { assert.equal(ns, 'strip-time-context'); return form },
      whileServed: (namespaces, fn) => { assert.deepEqual(namespaces, ['strip-time-context']); return fn() },
    },
    slots: {
      inject: (name, fn) => { assert.equal(name, 'settings.section'); return fn() },
      register: (spec, nextComponent) => { sectionSpec = spec; component = nextComponent; return () => {} },
    },
  }
  client.apply(ctx)
  assert.ok(dictionaries['settings.stripTimeContext'].zh.imageTitle)
  assert.ok(dictionaries['settings.stripTimeContext'].en.imageTitle)
  const zhDict = dictionaries['settings.stripTimeContext'].zh
  const enDict = dictionaries['settings.stripTimeContext'].en
  for (const key of Object.keys(zhDict)) assert.equal(typeof enDict[key], 'string', `missing English label for ${key}`)
  assert.equal(zhDict.imageResetNative, '恢复原生')
  assert.equal(enDict.imageResetNative, 'Restore native')
  assert.equal(sectionSpec.id, 'strip-time-context')
  const face = sectionSpec.inject()
  assert.equal(typeof face.mutate, 'function')
  assert.equal(typeof face.setField, 'function')
  const t = ctx.locale.bind('settings.stripTimeContext')
  harness.mount(component, {
    ...face,
    useSettings: (selector) => selector(snapshot),
    t,
  })
  harness.settle()

  const inputs = () => nodesOf(harness.tree, 'input')
  const input = (field) => inputs().find((node) => node.props.id === `stc-${field}`)
  const button = () => nodesOf(harness.tree, 'button').find((node) => /保存|保存中/.test(textOf(node)))
  const resetButton = () => nodesOf(harness.tree, 'button').find((node) => textOf(node) === '恢复原生')
  const status = () => nodesOf(harness.tree, 'span').map(textOf).join(' ')
  const change = (field, value) => {
    input(field).props.onChange({ target: { value } })
    harness.settle()
  }
  const clickAction = async (target) => {
    assert.ok(target, 'expected action button to be rendered')
    assert.equal(typeof target.props.onClick, 'function')
    target.props.onClick()
    for (let i = 0; i < 8; i++) {
      await Promise.resolve()
      harness.settle()
    }
  }
  const save = () => clickAction(button())
  const saveReset = () => clickAction(resetButton())

  assert.equal(inputs().length, 3)
  assert.deepEqual(inputs().map((node) => node.props.id), ['stc-imageBudgetMiB', 'stc-imageMaxImages', 'stc-imageMaxDimension'])
  assert.deepEqual(inputs().map((node) => node.props.value), ['', '', ''])
  assert.equal(nodesOf(harness.tree, 'select').length, 0)
  assert.equal(toggleComponentsOf(harness.tree).length, 4)
  assert.match(textOf(harness.tree), /扩展继续生成/)
  assert.match(textOf(harness.tree), /关闭工具严格模式/)
  assert.ok(resetButton())
  assert.equal(resetButton().props.disabled, false)
  assert.match(textOf(harness.tree), /pi-ai/)
  assert.match(input('imageBudgetMiB').props.placeholder, /继承/)

  await save()
  assert.equal(calls.length, 0)
  assert.match(status(), /没有需要保存的更改/)

  change('imageBudgetMiB', '2')
  change('imageMaxImages', '3')
  change('imageMaxDimension', '500')
  await save()
  assert.deepEqual(calls.at(-1).ops, [
    { op: 'set', path: ['imageBudgetMiB'], value: 2 },
    { op: 'set', path: ['imageMaxImages'], value: 3 },
    { op: 'set', path: ['imageMaxDimension'], value: 500 },
  ])
  assert.equal(snapshot.user.imageBudgetMiB, 2)
  assert.match(status(), /已保存/)

  // Clearing one field sends only that field's unset; the other two stay overridden.
  change('imageBudgetMiB', '')
  await save()
  assert.deepEqual(calls.at(-1).ops, [{ op: 'unset', path: ['imageBudgetMiB'] }])
  assert.equal('imageBudgetMiB' in snapshot.user, false)
  assert.equal(snapshot.user.imageMaxImages, 3)
  assert.equal(input('imageBudgetMiB').props.value, '')

  change('imageMaxImages', '')
  change('imageMaxDimension', '')
  await save()
  assert.deepEqual(calls.at(-1).ops, [
    { op: 'unset', path: ['imageMaxImages'] },
    { op: 'unset', path: ['imageMaxDimension'] },
  ])
  assert.deepEqual(snapshot.user, {})

  const beforeInvalid = calls.length
  change('imageBudgetMiB', 'abc')
  await save()
  assert.equal(calls.length, beforeInvalid)
  assert.match(status(), /请输入大于等于 0.001/)
  change('imageBudgetMiB', '')
  change('imageMaxImages', '1.5')
  await save()
  assert.equal(calls.length, beforeInvalid)
  assert.match(status(), /请输入正整数/)
  change('imageMaxImages', '')
  change('imageMaxDimension', '0')
  await save()
  assert.equal(calls.length, beforeInvalid)
  assert.match(status(), /请输入正整数/)

  // A refused write leaves the draft intact and reports failure.
  change('imageMaxDimension', '600')
  mutateResult = false
  await save()
  assert.equal(input('imageMaxDimension').props.value, '600')
  assert.match(status(), /保存失败/)
  assert.deepEqual(snapshot.user, {})
  mutateResult = true

  // A changed base (inherited) value is shown as placeholder, not written as an override.
  snapshot = { ...snapshot, base: { ...snapshot.base, imageMaxDimension: 2048 } }
  harness.render()
  harness.settle()
  assert.match(input('imageMaxDimension').props.placeholder, /2048/)
  assert.deepEqual(snapshot.user, {})

  // Restore native clears saved overrides and unsaved drafts in one saved mutation.
  change('imageMaxDimension', '')
  change('imageBudgetMiB', '5')
  change('imageMaxImages', '12')
  await save()
  change('imageMaxDimension', '1234') // dirty draft, not saved yet
  await saveReset()
  assert.deepEqual(calls.at(-1).ops, [
    { op: 'unset', path: ['imageBudgetMiB'] },
    { op: 'unset', path: ['imageMaxImages'] },
  ])
  assert.deepEqual(snapshot.user, {})
  assert.deepEqual(inputs().map((node) => node.props.value), ['', '', ''])
  assert.match(status(), /已恢复原生图片预算/)

  // With nothing saved, restore native only clears local drafts and skips a redundant write.
  const beforeDraftOnly = calls.length
  change('imageMaxDimension', '900')
  await saveReset()
  assert.equal(calls.length, beforeDraftOnly)
  assert.deepEqual(inputs().map((node) => node.props.value), ['', '', ''])
  assert.match(status(), /已恢复原生图片预算/)

  // A refused restore-native write keeps stored overrides and restores the prior drafts.
  change('imageBudgetMiB', '6')
  await save()
  change('imageMaxDimension', '777')
  mutateResult = false
  const beforeRefused = calls.length
  await saveReset()
  assert.equal(calls.length, beforeRefused + 1)
  assert.deepEqual(snapshot.user, { imageBudgetMiB: 6 })
  assert.equal(input('imageBudgetMiB').props.value, '6')
  assert.equal(input('imageMaxDimension').props.value, '777')
  assert.match(status(), /保存失败/)

  mutateResult = true
  await saveReset()
  assert.deepEqual(snapshot.user, {})
  assert.deepEqual(inputs().map((node) => node.props.value), ['', '', ''])
  assert.match(status(), /已恢复原生图片预算/)

  // English locale renders the same three inputs and Restore native button.
  harness.mount(component, {
    ...face,
    useSettings: (selector) => selector(snapshot),
    t: (key) => enDict[key] ?? key,
  })
  harness.settle()
  assert.equal(inputs().length, 3)
  assert.ok(nodesOf(harness.tree, 'button').some((node) => textOf(node) === 'Restore native'))
})
