/** The native human-command channel resolves cold Sessions, and records only
 * command/run + command/done. Never submit the command as a chat prompt. */
export function installBridge(ctx, resume) {
  return ctx.commands.register({
    name: 'tweaks-resume',
    description: 'Resume a stopped turn using the ▶ button in the composer.',
    recordInput: false,
    async handler({ agent, rawInput, signal }) {
      const match = /^(0|[1-9]\d*)$/.exec(rawInput.trim())
      if (!match || !Number.isSafeInteger(Number(match[1])) || signal.aborted) {
        return { kind: 'error', text: 'Use the ▶ button on the interrupted conversation.' }
      }
      // Don't accept a Session ID from the caller's command arguments. The Host
      // rechecks the turn sequence and queue.
      const { status } = await resume(agent.id, Number(match[1]))
      if (status === 'accepted') return { kind: 'success' }
      if (status === 'unsaved') return { kind: 'success', text: 'Resume started; persistence could not be confirmed.' }
      return { kind: 'error', text: 'This turn is no longer available for resumption.' }
    },
  })
}
