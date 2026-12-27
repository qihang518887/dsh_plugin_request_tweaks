/**
 * Strip injected time-context reminders from every Agent's model input, and
 * optionally follow a local HTTP(S) proxy.
 *
 * Time-context filter:
 *  - `@deepseek-ai/dsh-time-context` appends its `<system-reminder>` reading
 *    inside the `agent/pre-step` waterfall, from the preset's scoped context,
 *    using `{ prepend: true }`.
 *  - Cordis waterfalls run outermost-first and unwind innermost-to-outermost.
 *    By attaching our own prepended listener to the *Agent's* scoped context
 *    at `agent/created`, we register after the preset listener, so we are the
 *    outermost wrapper. Our post-`next()` code therefore sees the final
 *    decision with the time reading appended, and can remove it before it is
 *    committed to the session or sent to the model.
 *  - The message is identified by `source.kind === 'time-context'`, the stable
 *    source kind DSH uses in its own persistence schema and upgrade guides.
 *  - The filter is read on every step from the live config, so the setting
 *    takes effect immediately without remounting the plugin.
 *
 * System proxy follower (Windows):
 *  - DSH resolves its global undici dispatcher once at profile boot from the
 *    launch environment, so it cannot follow the Windows system proxy switch
 *    while it is running.
 *  - Every two seconds this plugin reads the current user's Internet Settings
 *    (ProxyEnable and ProxyServer). When the system proxy is on and its
 *    endpoint accepts a TCP connection, it layers DSH's own
 *    `installProxyFromEnvironment` dispatcher with that proxy. When the system
 *    proxy is switched off, or the endpoint is not reachable, it layers a
 *    direct dispatcher instead. The next tick switches back when the system
 *    proxy returns.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// A profile-linked plugin outside the profile directory is not covered by
// DSH's runtime package resolution, so load the installation's own copies of
// schemastery and the proxy library by absolute file URL.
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
  throw new Error('strip-time-context: cannot locate the DSH installation packages')
}

const installRoot = findInstallRoot()
const z = (await import(pathToFileURL(path.join(installRoot, 'schemastery', 'lib', 'index.mjs')).href)).default
const proxyLibUrl = pathToFileURL(path.join(installRoot, 'dsh-http-proxy', 'lib', 'index.js')).href

const SOURCE_KIND = 'time-context'
const PROBE_INTERVAL_MS = 2000
const PROBE_TIMEOUT_MS = 800
const INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const DIRECT_ROUTE = Object.freeze({ key: 'direct' })

/** Plugin name used by Loader diagnostics. */
export const name = 'strip-time-context'

/**
 * Live settings. Every field is volatile: the settings page writes it through
 * DSH's config editor while this plugin instance keeps running.
 */
export const Config = z.object({
  /** Remove injected time-context reminders from the model input. */
  stripTimeContext: z.boolean().default(true).volatile(),
  /** Follow the Windows system proxy: use it when enabled and reachable, connect directly otherwise. */
  proxyEnabled: z.boolean().default(false).volatile(),
  resumeEnabled: z.boolean().default(true).volatile(),
  disableToolStrict: z.boolean().default(true).volatile(),
  /** Runtime-only pi-ai request image total budget, in MiB. Empty inherits each route's native value. */
  imageBudgetMiB: z.number().min(0.001).max(8589934591).volatile(),
  /** Runtime-only maximum retained image occurrences for pi-ai routes. Empty inherits the route value. */
  imageMaxImages: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).volatile(),
  /** Runtime-only maximum image edge, in pixels, for pi-ai routes. Empty inherits the model metadata. */
  imageMaxDimension: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).volatile(),
})

const MIB = 1024 * 1024

/** Read a Config field whether it is a live Volatile ref or a plain value. */
function liveValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value
}

/**
 * Normalize the three optional settings into the native pi-ai field values.
 * @param config - plugin Config (Volatile refs) or a plain settings object.
 * @returns `{ totalBytes, maxImages, maxDimension }` containing only active overrides.
 */
export function resolveImageBudgetOverrides(config) {
  const overrides = {}
  const mib = liveValue(config?.imageBudgetMiB)
  if (typeof mib === 'number' && Number.isFinite(mib)) {
    const totalBytes = Math.round(mib * MIB)
    if (Number.isSafeInteger(totalBytes) && totalBytes > 0) overrides.totalBytes = totalBytes
  }
  const maxImages = liveValue(config?.imageMaxImages)
  if (Number.isSafeInteger(maxImages) && maxImages > 0) overrides.maxImages = maxImages
  const maxDimension = liveValue(config?.imageMaxDimension)
  if (Number.isSafeInteger(maxDimension) && maxDimension > 0) overrides.maxDimension = maxDimension
  return overrides
}

/**
 * Copy pi-ai route profiles with only the three supported image-budget
 * overrides. The native profiles and the native config remain untouched.
 * @param profiles - profiles returned by the installed PiAiAdapter.
 * @param overrides - normalized overrides from {@link resolveImageBudgetOverrides}.
 * @param report - optional diagnostic sink for a route that cannot accept the total budget.
 * @returns the native Map when no override applies, otherwise a new Map for the affected routes.
 */
export function applyImageBudgetOverrides(profiles, overrides, report) {
  if (!(profiles instanceof Map)) return profiles
  if (overrides.totalBytes === undefined
    && overrides.maxImages === undefined
    && overrides.maxDimension === undefined) return profiles
  let changed = false
  const next = new Map(profiles)
  for (const [provider, profile] of profiles) {
    if (profile === null || typeof profile !== 'object') continue
    const copy = { ...profile }
    let routeChanged = false
    if (overrides.totalBytes !== undefined) {
      const count = profile.requestImageBudgetCount
      if (Number.isSafeInteger(count) && count > 0 && overrides.totalBytes >= count * 4) {
        copy.maxRequestImageBytes = overrides.totalBytes
        routeChanged = true
      } else {
        report?.(provider, overrides.totalBytes)
      }
    }
    if (overrides.maxImages !== undefined) {
      copy.maxRequestImages = overrides.maxImages
      if (typeof profile.imageOffloadCountQuantum === 'number'
        && profile.imageOffloadCountQuantum > overrides.maxImages) {
        copy.imageOffloadCountQuantum = overrides.maxImages
      }
      routeChanged = true
    }
    if (overrides.maxDimension !== undefined) {
      copy.requestImageMaxDimension = overrides.maxDimension
      routeChanged = true
    }
    if (routeChanged) {
      next.set(provider, copy)
      changed = true
    }
  }
  return changed ? next : profiles
}

function imageBudgetKey(overrides) {
  if (overrides.totalBytes === undefined
    && overrides.maxImages === undefined
    && overrides.maxDimension === undefined) return ''
  return `${overrides.totalBytes ?? ''}|${overrides.maxImages ?? ''}|${overrides.maxDimension ?? ''}`
}

function hasPiOverrides(config) {
  return config.disableToolStrict?.get() === true || imageBudgetKey(resolveImageBudgetOverrides(config)) !== ''
}

// Standard Responses omits strict unless this capability is advertised.
// For ordinary DSH function tools pi-ai then emits strict:false. Do not
// mutate the shared model catalog, schemas, or saved provider configuration.
function nonStrictResponses(profiles) {
  let result = profiles
  for (const [id, profile] of profiles) {
    const provider = profile?.piProvider
    const models = provider?.getModels?.()
    if (!Array.isArray(models)) continue
    const needsFlag = m => m.api === 'openai-responses' && m.compat?.supportsStrictMode !== true
    if (!models.some(needsFlag)) continue
    const adjusted = models.map(m => needsFlag(m)
      ? { ...m, compat: { ...m.compat, supportsStrictMode: true } } : m)
    if (result === profiles) result = new Map(profiles)
    result.set(id, { ...profile, piProvider: { ...provider, getModels: () => adjusted } })
  }
  return result
}

/**
 * Attach runtime-only overrides on the installed pi-ai adapter instances for
 * one active override session. When all pi-ai overrides are off, returns a
 * no-op disposer without touching `llm`, `llm.adapters`, adapter profiles, or
 * `llm/adapters-updated`. Callers own detaching the session when the last
 * override is cleared. This is intentionally limited to the verified
 * PiAiAdapter shape: its `config.profiles` accessor is the single source used
 * by native resizing, budget checks, offload counting, pricing, and prepared
 * calls. No network interception or persistent provider configuration is
 * involved.
 * @param ctx - Cordis context carrying `llm`.
 * @param config - plugin Config with live Volatile refs.
 * @param report - warning sink for unavailable or incompatible routes.
 * @returns disposer restoring every wrapped accessor.
 */
export function installImageBudgetOverrides(ctx, config, report) {
  if (!hasPiOverrides(config)) return () => {}
  const llm = ctx?.get?.('llm') ?? ctx?.llm
  if (llm === null || typeof llm !== 'object' || !(llm.adapters instanceof Map)) {
    report('image budget overrides are unavailable: the installed DSH does not expose the pi-ai adapter registry')
    return () => {}
  }
  const records = new Map()
  const warned = new Set()
  const incompatible = new WeakSet()
  const warnIncompatible = (provider, totalBytes) => {
    const key = `${provider}|${totalBytes}`
    if (warned.has(key)) return
    warned.add(key)
    report(`image total budget ${totalBytes} bytes cannot be applied to route "${provider}" without violating its fixed allocation divisor; keeping the route's native total budget`)
  }
  const restore = (adapter, record) => {
    try {
      if (adapter.config?.profiles === record.wrapped) adapter.config.profiles = record.original
    } catch (error) {
      report(`could not restore the pi-ai profile accessor: ${errorMessage(error)}`)
    }
  }
  const warnIncompatibleAdapter = (adapter) => {
    if (incompatible.has(adapter)) return
    incompatible.add(adapter)
    report('image budget overrides skipped an incompatible pi-ai adapter; its native image budgets are unchanged')
  }
  const refresh = () => {
    const active = new Set()
    for (const registration of llm.adapters.values()) {
      if (registration?.adapter !== null && typeof registration?.adapter === 'object') active.add(registration.adapter)
    }
    for (const [adapter, record] of records) {
      if (active.has(adapter)) continue
      restore(adapter, record)
      records.delete(adapter)
    }
    for (const adapter of active) {
      if (records.has(adapter)) continue
      const options = adapter?.config
      const namedPiAi = adapter?.constructor?.name === 'PiAiAdapter'
      if (!namedPiAi) {
        // A future bundle may rename the class; warn only when it still looks
        // like the pi-ai adapter rather than for unrelated adapters.
        if (options !== null && typeof options === 'object'
          && typeof options.profiles === 'function'
          && typeof options.resolveApiKey === 'function') warnIncompatibleAdapter(adapter)
        continue
      }
      if (options?.profiles?.__stripTimeContextImageBudget === true) continue
      if (
        typeof adapter.prepareCall !== 'function'
        || typeof adapter.streamWithSnapshot !== 'function'
        || typeof adapter.imageRequestTarget !== 'function'
        || options === null || typeof options !== 'object'
        || typeof options.profiles !== 'function'
        || typeof options.resolveApiKey !== 'function'
        || typeof adapter.current !== 'function') {
        warnIncompatibleAdapter(adapter)
        continue
      }
      const record = { original: options.profiles, wrapped: undefined }
      const wrapped = function wrappedPiAiProfiles() {
        const native = record.original.call(options)
        const overrides = resolveImageBudgetOverrides(config)
        const nonStrict = config.disableToolStrict?.get() === true
        const key = (nonStrict ? 'non-strict:' : '') + imageBudgetKey(overrides)
        if (key === '') return native
        if (record.native === native && record.key === key) return record.result
        const budgets = applyImageBudgetOverrides(native, overrides, warnIncompatible)
        const result = nonStrict && budgets instanceof Map ? nonStrictResponses(budgets) : budgets
        record.native = native
        record.key = key
        record.result = result
        return result
      }
      wrapped.__stripTimeContextImageBudget = true
      record.wrapped = wrapped
      try {
        options.profiles = wrapped
        records.set(adapter, record)
      } catch (error) {
        report(`image budget overrides are unavailable for a pi-ai adapter: ${errorMessage(error)}`)
      }
    }
  }
  refresh()
  const off = ctx.on?.('llm/adapters-updated', refresh)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (typeof off === 'function') off()
    for (const [adapter, record] of records) restore(adapter, record)
    records.clear()
  }
}

function stripTimeContext(decision) {
  if (decision.kind === 'reject') return decision
  const messages = decision.messages
  if (!messages.some((message) => message.source?.kind === SOURCE_KIND)) return decision
  return {
    ...decision,
    messages: messages.filter((message) => message.source?.kind !== SOURCE_KIND),
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Parse the configured proxy address, accepting only http(s) URLs. */
function parseProxyUrl(raw) {
  let url
  try {
    url = new URL(String(raw ?? '').trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.hostname === '') return undefined
  return url
}

/**
 * Parse the ProxyServer value Windows stores: either one address for every
 * protocol or semicolon-separated `protocol=address` entries.
 * @param raw - the ProxyServer registry value.
 * @returns normalized http/https proxy URLs; undefined for unsupported schemes.
 */
export function parseWindowsProxyServer(raw) {
  const protocols = new Map()
  let common
  for (const part of String(raw ?? '').split(';')) {
    const piece = part.trim()
    if (piece === '') continue
    const eq = piece.indexOf('=')
    if (eq > 0 && /^[a-z][a-z0-9+.-]*$/i.test(piece.slice(0, eq))) {
      protocols.set(piece.slice(0, eq).toLowerCase(), piece.slice(eq + 1).trim())
    } else {
      common = piece
    }
  }
  const clean = (value) => {
    if (value === undefined || value === '') return undefined
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
    return parseProxyUrl(candidate) === undefined ? undefined : candidate
  }
  return {
    httpProxy: clean(protocols.get('http') ?? common),
    httpsProxy: clean(protocols.get('https') ?? common ?? protocols.get('http')),
  }
}

/**
 * Read the proxy switch and server from `reg query` output of the current
 * user's Internet Settings.
 * @param output - `reg query` stdout.
 * @returns the enabled flag, parsed http/https proxies, and whether a PAC URL is set.
 */
export function parseWindowsProxySettings(output) {
  const values = new Map()
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+(REG_\w+)\s+(.*)$/.exec(line)
    if (match !== null) values.set(match[1], { type: match[2], value: match[3].trim() })
  }
  const rawPac = values.get('AutoConfigURL')?.value ?? ''
  const pac = rawPac !== ''
  const enable = values.get('ProxyEnable')
  if (enable === undefined) return { enabled: false, httpProxy: undefined, httpsProxy: undefined, pac }
  const enabled = enable.type === 'REG_DWORD'
    ? Number.parseInt(enable.value, 16) !== 0
    : enable.value !== '' && enable.value !== '0'
  if (!enabled) return { enabled: false, httpProxy: undefined, httpsProxy: undefined, pac }
  const { httpProxy, httpsProxy } = parseWindowsProxyServer(values.get('ProxyServer')?.value ?? '')
  return { enabled: true, httpProxy, httpsProxy, pac }
}

/** Read the current user's Windows Internet Settings from the registry. */
function queryWindowsInternetSettings() {
  return new Promise((resolve, reject) => {
    const regExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
    execFile(regExe, ['query', INTERNET_SETTINGS_KEY], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
      maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      if (error !== null) reject(error)
      else resolve(stdout)
    })
  })
}

/** Resolve true when the proxy endpoint accepts a TCP connection. */
function probeProxy(url) {
  return new Promise((resolve) => {
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * @param ctx - Cordis plugin context.
 * @param config - live settings refs.
 */
export function apply(ctx, config) {
  const agentDisposers = new Map()
  // Only the verified v4 session format supports this recovery path. Keep
  // older installations on their own native conversation handling.
  const installDir = path.join(installRoot, 'dsh')
  const require = createRequire(path.join(installDir, 'package.json'))
  if (require('@deepseek-ai/dsh-session').SESSION_FORMAT_VERSION === 4) {
    ctx.inject(['sessionProjections', 'sessionController', 'agents', 'sessions', 'commands'], async child => {
      const [{ installResume }, { installBridge }] = await Promise.all([import('./resume.js'), import('./bridge.js')])
      const resume = await installResume(child, () => config.resumeEnabled.get(), installDir)
      installBridge(child, resume)
    })
  }

  // `agent/created` is a serial, scope-filtered event; a Host listener receives
  // it for every agent. Registering on `agent.ctx` scopes the effect to that
  // agent, so the listener is disposed automatically when the agent leaves.
  // Unloading this plugin does NOT dispose registrations on another context,
  // so keep each disposer here as well and release them on our own teardown.
  const attachTimeFilter = agent => {
    if (agentDisposers.has(agent)) return
    const off = agent.ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      return config.stripTimeContext.get() ? stripTimeContext(decision) : decision
    }, { prepend: true })
    const forget = agent.ctx.effect(() => () => { agentDisposers.delete(agent) }, 'forget time filter')
    agentDisposers.set(agent, () => { off(); forget() })
  }
  ctx.on('agent/created', ({ agent }) => attachTimeFilter(agent))
  // A hot-loaded plugin receives no creation event for existing Agents.
  ctx.inject(['agents'], child => {
    for (const agent of child.agents.list()) attachTimeFilter(agent)
  })
  ctx.effect(() => () => {
    for (const dispose of agentDisposers.values()) dispose()
    agentDisposers.clear()
  }, 'strip-time-context: release agent listeners')

  let stopped = false
  let timer
  let ticking
  // Active dispatcher layer installed by this plugin: { key, dispose }.
  let active
  let proxyLib
  let proxyLibWarned = false
  let monitorWarned = false
  let platformWarned = false
  let readWarned = false
  let pacWarned = false
  let unsupportedWarned = false

  const report = (message) => {
    ctx.logger?.warn?.(`strip-time-context: ${message}`)
  }

  // Share a single accessor for model compatibility and image overrides.
  // A Volatile ref exposes only `.get()`; Loader commits the new value into the
  // stable ref and then emits `loader/volatile-update` on this plugin's fiber.
  // Listening on our own ctx (not an inject child with another fiber) receives
  // that instance-scoped event. While detached, neither `llm.adapters` nor
  // `llm/adapters-updated` is touched; clearing the last field restores the
  // original `profiles` function and removes the listener synchronously.
  let imageSession
  const releaseImageSession = (current) => {
    current.closed = true
    current.dispose?.()
    current.dispose = undefined
    const pending = current.fiber?.dispose?.()
    if (pending && typeof pending.catch === 'function') {
      pending.catch((error) => report(`image budget cleanup failed: ${errorMessage(error)}`))
    }
  }
  const syncImageBudgets = () => {
    if (stopped) return
    if (!hasPiOverrides(config)) {
      const current = imageSession
      if (current === undefined) return
      imageSession = undefined
      releaseImageSession(current)
      return
    }
    if (imageSession !== undefined) return
    const current = { closed: false, dispose: undefined }
    imageSession = current
    current.fiber = ctx.inject(['llm'], (child) => {
      if (current.closed || stopped) return
      const dispose = installImageBudgetOverrides(child, config, report)
      if (current.closed || stopped) {
        dispose()
        return
      }
      current.dispose = dispose
      child.effect(() => dispose, 'strip-time-context: image budget overrides')
    })
  }
  const offImageVolatile = ctx.on('loader/volatile-update', syncImageBudgets)
  syncImageBudgets()

  const loadProxyLib = async () => {
    if (proxyLib === undefined) {
      proxyLib = await import(proxyLibUrl)
    }
    return proxyLib
  }

  /** Replace our dispatcher layer with the requested route. */
  const switchTo = async (route) => {
    if (active !== undefined && active.key === route.key) return
    const previous = active
    active = undefined
    if (previous !== undefined) {
      try {
        await previous.dispose()
      } catch (error) {
        report(`failed to restore the previous proxy layer: ${errorMessage(error)}`)
      }
    }
    if (stopped) return

    let lib
    try {
      lib = await loadProxyLib()
    } catch (error) {
      if (!proxyLibWarned) {
        proxyLibWarned = true
        report(`proxy support is unavailable in this DSH version: ${errorMessage(error)}`)
      }
      return
    }
    if (stopped) return

    const env = route.key === 'direct'
      ? { get: () => undefined }
      : {
          get: (name) => {
            if (name === 'http_proxy' || name === 'HTTP_PROXY') {
              return route.httpProxy === undefined ? undefined : { value: route.httpProxy }
            }
            if (name === 'https_proxy' || name === 'HTTPS_PROXY') {
              return route.httpsProxy === undefined ? undefined : { value: route.httpsProxy }
            }
            return undefined
          },
        }
    let dispose
    try {
      dispose = await lib.installProxyFromEnvironment(env, (message) => {
        report(message)
      })
    } catch (error) {
      report(`failed to install the proxy dispatcher: ${errorMessage(error)}`)
      return
    }
    if (stopped) {
      try {
        await dispose()
      } catch (error) {
        report(`failed to release the proxy dispatcher: ${errorMessage(error)}`)
      }
      return
    }
    active = { key: route.key, dispose }
  }

  const tick = async () => {
    if (stopped) return
    if (!config.proxyEnabled.get()) {
      await switchTo(DIRECT_ROUTE)
      return
    }
    if (process.platform !== 'win32') {
      if (!platformWarned) {
        platformWarned = true
        report('following the Windows system proxy is only supported on Windows; connecting directly')
      }
      await switchTo(DIRECT_ROUTE)
      return
    }
    let output
    try {
      output = await queryWindowsInternetSettings()
    } catch (error) {
      if (!readWarned) {
        readWarned = true
        report(`cannot read the Windows system proxy settings: ${errorMessage(error)}`)
      }
      await switchTo(DIRECT_ROUTE)
      return
    }
    readWarned = false
    const system = parseWindowsProxySettings(output)
    if (!system.enabled) {
      if (system.pac) {
        if (!pacWarned) {
          pacWarned = true
          report('the system proxy uses a PAC script, which is not supported; connecting directly')
        }
      } else {
        pacWarned = false
      }
      await switchTo(DIRECT_ROUTE)
      return
    }
    pacWarned = false
    if (system.httpProxy === undefined && system.httpsProxy === undefined) {
      if (!unsupportedWarned) {
        unsupportedWarned = true
        report('the system proxy has no supported http/https server; connecting directly')
      }
      await switchTo(DIRECT_ROUTE)
      return
    }
    unsupportedWarned = false
    const reachable = await probeProxy(new URL(system.httpsProxy ?? system.httpProxy))
    if (stopped) return
    if (reachable) {
      await switchTo({
        key: `proxy|${system.httpProxy ?? ''}|${system.httpsProxy ?? ''}`,
        httpProxy: system.httpProxy,
        httpsProxy: system.httpsProxy,
      })
    } else {
      await switchTo(DIRECT_ROUTE)
    }
  }

  const maybeTick = () => {
    if (stopped || ticking !== undefined) return
    ticking = tick()
      .catch((error) => {
        if (!monitorWarned) {
          monitorWarned = true
          report(`proxy monitor error: ${errorMessage(error)}`)
        }
      })
      .finally(() => {
        ticking = undefined
      })
  }

  maybeTick()
  timer = setInterval(maybeTick, PROBE_INTERVAL_MS)
  timer.unref?.()

  return async () => {
    stopped = true
    offImageVolatile()
    const current = imageSession
    imageSession = undefined
    if (current !== undefined) {
      current.closed = true
      current.dispose?.()
      current.dispose = undefined
      await current.fiber?.dispose?.()
    }
    if (timer !== undefined) clearInterval(timer)
    if (ticking !== undefined) await ticking.catch(() => {})
    const last = active
    active = undefined
    if (last !== undefined) {
      try {
        await last.dispose()
      } catch (error) {
        report(`failed to release the proxy dispatcher: ${errorMessage(error)}`)
      }
    }
  }
}
