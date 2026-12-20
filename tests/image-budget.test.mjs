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
  throw new Error('Set DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR to a DSH 0.3.0-rc.4 installation before running these tests')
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

test('Config accepts only the three optional budget fields and normalizes MiB to integer bytes', () => {
  const empty = plugin.Config({})
  assert.equal(empty.stripTimeContext.get(), true)
  assert.equal(empty.proxyEnabled.get(), false)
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

test('installed pi-ai adapter applies native resize, byte and occurrence budgets; clearing and unloading restore inheritance', async (t) => {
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

  const nativeAlphaTarget = { width: 2364, height: 1773, maxImageBytes: 786432, imageTargetBytes: 786432 }
  const nativeBetaTarget = { width: 1600, height: 1200, maxImageBytes: 1048576, imageTargetBytes: 1048576 }
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), nativeAlphaTarget)
  assert.deepEqual(ctx.llm.imageRequestTarget('beta', 'm1', ref), nativeBetaTarget)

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

  wrapper = await mountPlugin(ctx, { imageBudgetMiB: 2, imageMaxImages: 3, imageMaxDimension: 500 })
  const cfg = wrapper.holder.config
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
  writeVolatile(cfg, 'imageBudgetMiB', undefined)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 500, height: 375, maxImageBytes: 786432, imageTargetBytes: 786432 })
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImages, 3)
  writeVolatile(cfg, 'imageMaxDimension', undefined)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 2364, height: 1773, maxImageBytes: 786432, imageTargetBytes: 786432 })
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImages, 3)
  writeVolatile(cfg, 'imageMaxImages', undefined)
  assert.equal(adapter.current().profiles, nativeProfiles())
  assert.equal(adapter.config.profiles().get('alpha').maxRequestImageBytes, alphaBefore.maxRequestImageBytes)
  assert.equal(adapter.config.profiles().get('beta').requestImageMaxDimension, 1600)
  assert.equal('requestImageMaxDimension' in adapter.config.profiles().get('alpha'), false)

  // Four occurrences fit again after clearing; the same native path is used.
  const restoredTypes = await collect([imageMessage('m1'), imageMessage('m2'), imageMessage('m3'), imageMessage('m4')])
  assert.deepEqual(restoredTypes, okTypes)
  assert.deepEqual(requestedTargets, [{ width: 2364, height: 1773, maxImageBytes: 786432, imageTargetBytes: 786432 }])

  // Volatile refs are live: a later write changes the next operation, including a different allocation.
  writeVolatile(cfg, 'imageBudgetMiB', 4)
  writeVolatile(cfg, 'imageMaxImages', 2)
  writeVolatile(cfg, 'imageMaxDimension', 800)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 800, height: 600, maxImageBytes: 157284, imageTargetBytes: 157284 })
  assert.equal(adapter.config.profiles().get('alpha').imageOffloadCountQuantum, 2)

  // Disposal restores the original accessor and the native targets on both routes.
  await wrapper.fiber.dispose()
  wrapper = undefined
  assert.equal(adapter.config.profiles, nativeProfiles)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), nativeAlphaTarget)
  assert.deepEqual(ctx.llm.imageRequestTarget('beta', 'm1', ref), nativeBetaTarget)
  assert.deepEqual(ctx.llm.imageRequestTarget('deepseek', 'deepseek-chat', ref), deepseekBefore)
})

test('an adapter registered after the plugin is picked up by llm/adapters-updated and restored when removed', async (t) => {
  const { ctx, llmFiber } = await createLlm()
  let wrapper
  let piFiber
  t.after(async () => {
    if (wrapper) await wrapper.fiber.dispose()
    if (piFiber) await piFiber.dispose()
    await llmFiber.dispose()
  })
  wrapper = await mountPlugin(ctx, { imageMaxDimension: 640 })
  piFiber = await mountPi(ctx, { alpha: alphaProvider() })
  const adapter = ctx.llm.registration('alpha').adapter
  assert.equal(adapter.config.profiles.__stripTimeContextImageBudget, true)
  assert.deepEqual(ctx.llm.imageRequestTarget('alpha', 'm1', ref), { width: 640, height: 480, maxImageBytes: 786432, imageTargetBytes: 786432 })
  const wrapped = adapter.config.profiles
  await piFiber.dispose()
  piFiber = undefined
  assert.notEqual(adapter.config.profiles, wrapped)
  assert.equal(adapter.config.profiles.__stripTimeContextImageBudget, undefined)
  assert.equal(adapter.config.profiles().get('alpha').requestImageMaxDimension, undefined)
  assert.deepEqual(adapter.imageRequestTarget('alpha', 'm1', ref), { width: 2364, height: 1773, maxImageBytes: 786432, imageTargetBytes: 786432 })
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

test('settings page has exactly three image inputs, sends set/unset ops, clears overrides, and validates input', async () => {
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
  const status = () => nodesOf(harness.tree, 'span').map(textOf).join(' ')
  const change = (field, value) => {
    input(field).props.onChange({ target: { value } })
    harness.settle()
  }
  const save = async () => {
    const target = button()
    assert.equal(typeof target.props.onClick, 'function')
    target.props.onClick()
    for (let i = 0; i < 8; i++) {
      await Promise.resolve()
      harness.settle()
    }
  }

  assert.equal(inputs().length, 3)
  assert.deepEqual(inputs().map((node) => node.props.id), ['stc-imageBudgetMiB', 'stc-imageMaxImages', 'stc-imageMaxDimension'])
  assert.deepEqual(inputs().map((node) => node.props.value), ['', '', ''])
  assert.equal(nodesOf(harness.tree, 'select').length, 0)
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

  // A changed base (inherited) value is shown as placeholder, not written as an override.
  snapshot = { ...snapshot, base: { ...snapshot.base, imageMaxDimension: 2048 } }
  harness.render()
  harness.settle()
  assert.match(input('imageMaxDimension').props.placeholder, /2048/)
  assert.deepEqual(snapshot.user, {})
})
