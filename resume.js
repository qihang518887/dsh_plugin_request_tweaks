import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// Do not surface authentication, configuration or context-limit errors as
// retriable. Native eligibility is checked independently, including at click.
const transient = new Set([
  'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED',
  'INVALID_TOOL_ARGUMENTS', 'LLM_STREAM_IDLE_TIMEOUT', 'MALFORMED_RESPONSE', 'PI_AI_ERROR',
  'ABORTED', 'UNKNOWN',
])

const initial = {
  open: false, admitted: false, unknown: false, partial: null, pending: [],
  attempted: false, answered: false, offer: null,
}

// All facts come from the event log. No prompt, tool arguments or model output
// are copied into the projection, and restoring a checkpoint needs no UI state.
function fold(state, event) {
  const { type, data, seq, surfaceOp } = event
  if (type === 'turn/start') return { ...initial, open: true }
  if (!state.open) {
    // A successful replacement survives failure to enqueue. A second click
    // must reuse that replacement rather than trying to replace a stale seq.
    if (state.offer && type === 'user/message' && surfaceOp?.op === 'replace'
      && surfaceOp.startSeq === state.partial && surfaceOp.endSeq === state.partial
      && data.source.kind === 'retry' && data.content.length === 0) {
      return { ...state, partial: null }
    }
    return state.offer && surfaceOp !== undefined ? initial : state
  }
  switch (type) {
    case 'user/message':
      if (surfaceOp !== 'append' || state.admitted) return state
      return (data.source.kind === 'user' && data.content.length > 0)
        || (data.source.kind === 'retry' && data.content.length === 0)
        ? { ...state, admitted: true } : state
    case 'step/start':
      return { ...state, attempted: false }
    case 'assistant/attempt':
      return { ...state, attempted: true }
    case 'assistant/message': {
      const content = data.message.content
      const calls = content.filter(block => block.type === 'tool-call').map(block => block.id)
      if (data.interrupted === true) {
        // An interrupted generation may only discard text/reasoning. Anything
        // else is not a safe boundary, even if a newer runtime labels it so.
        if (content.some(block => block.type !== 'text' && block.type !== 'reasoning')) return initial
        return { ...state, partial: seq, attempted: true }
      }
      return { ...state, pending: [...state.pending, ...calls], answered: calls.length === 0 }
    }
    case 'tool/result':
      if (surfaceOp !== 'append') return state
      return {
        ...state, pending: state.pending.filter(id => id !== data.message.toolCallId),
        // A started tool may have committed externally even if its successful
        // result was replaced by ABORTED while cancellation drained the body.
        unknown: state.unknown || ['TOOL_OUTCOME_UNKNOWN', 'ABORTED'].includes(data.error?.code),
      }
    case 'turn/end': {
      const reason = data.reason
      const stopped = reason.kind === 'interrupted'
        || (reason.kind === 'aborted' && ['user', 'disposed'].includes(reason.reason.kind))
      const failed = reason.kind === 'error' && state.attempted && transient.has(reason.error.code)
      if (!state.admitted || state.answered || state.pending.length || !(stopped || failed)) return initial
      return { ...initial, partial: state.partial, offer: { seq, unknown: state.unknown } }
    }
    default: return state
  }
}

function projection(z) {
  const seq = z.number().int().nonnegative()
  const viewSchema = z.object({ seq, unknown: z.boolean() }).nullable()
  return {
    key: 'requestTweaksContinuation', stateVersion: 1,
    stateSchema: z.object({
      open: z.boolean(), admitted: z.boolean(), unknown: z.boolean(), partial: seq.nullable(),
      pending: z.array(z.string()), attempted: z.boolean(), answered: z.boolean(), offer: viewSchema,
    }),
    init: () => initial, apply: fold,
    wire: { summary: false, viewSchema, view: state => state.offer },
  }
}

/** Install on a context scoped to the Host services, not on an individual Agent. */
export async function installResume(ctx, enabled, installDir = process.env.DSH_INSTALL_DIR) {
  const require = createRequire(join(installDir, 'package.json'))
  const { createUserMessage } = require('@deepseek-ai/dsh-llm')
  const handle = await ctx.sessionProjections.register(projection(require('zod').z))
  const retry = () => createUserMessage({ content: [], source: { kind: 'retry', rpcId: randomUUID() } })
  const unavailable = { status: 'unavailable' }
  const active = new Set()
  let closed = false
  ctx.effect(() => () => { closed = true }, 'request-tweaks: stop accepting resume requests')

  return async (sessionId, seq, confirmed = false) => {
    if (closed || !enabled() || !Number.isSafeInteger(seq) || seq < 0 || active.has(sessionId)) return unavailable
    active.add(sessionId)
    try {
      return await ctx.agents.withoutInitiator(async () => {
        const result = await ctx.sessionController.resolveAgent(sessionId)
        if ('error' in result) return unavailable
        const { agent } = result
        const { session, inbox } = agent
        if (agent.status !== 'idle' || session.id !== sessionId || session.header.origin === 'subagent') return unavailable
        // Same exclusive admission gate used by DSH's own empty-prompt command.
        // No await between rechecking the durable ending and queueing the wake.
        const response = await agent.runMaintenance(async signal => {
          if (closed || !enabled() || signal.aborted || inbox.nextTurn.length
            || inbox.nextStep.some(m => m.source.kind === 'user' || m.source.kind === 'retry')) return unavailable
          const native = ctx.sessionProjections.getProjections(session, ['conversationContinuation'])
          if (native.error || native.values.conversationContinuation != null) return unavailable
          const { offer, partial } = handle.stateOf(session)
          if (offer?.seq !== seq) return unavailable
          if (offer.unknown && confirmed !== true) return { status: 'unknown' }
          const wake = retry()
          if (partial !== null) {
            if (session.surface.nodes.at(-1) !== partial) return unavailable
            session.append('user/message', retry(), {
              surfaceOp: { op: 'replace', startSeq: partial, endSeq: partial }, sourceEventSeqs: [partial],
            })
          }
          agent.followup(wake)
          return { status: 'accepted' }
        })
        if (response.status !== 'accepted') return response
        // The wake has already been accepted. Never encourage a second click
        // merely because the persistence acknowledgement failed.
        try {
          if (await ctx.sessions.flush(session)) return response
        } catch { /* reported as unsaved below */ }
        return { status: 'unsaved' }
      })
    } finally {
      active.delete(sessionId)
    }
  }
}
