// Adapted from the doom-loop-text example by opencodejr[bot] in bronger's OpenCode issue #65603.
// https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563

import { Plugin } from "@opencode/plugin"
import { readOptions } from "./detector.ts"
import { createLoopMonitor, type Loop } from "./monitor.ts"
import { recoveryMessage } from "./recovery.ts"

const id = "doom-loop-text"

export default Plugin.define({
  id,
  setup(ctx) {
    const options = readOptions(ctx.options)
    const monitor = createLoopMonitor(options)
    const controller = new AbortController()
    const { signal } = controller

    async function interruptLoop(loop: Loop) {
      const { sessionID, channel, length } = loop
      const { interrupted } = await ctx.session.interrupt({ sessionID, resume: false }, { signal })
      if (!interrupted || signal.aborted) return

      console.warn(`[${id}] stopped ${sessionID} after repeated ${channel} (${length} characters × ${options.repeats})`)
      if (!options.autoResume) {
        if (options.message !== undefined) {
          await ctx.session.synthetic({ sessionID, text: options.message, resume: false }, { signal })
        }
        return
      }

      // The interrupt can return while the previous execution is still draining.
      await ctx.session.wait({ sessionID }, { signal })
      if (signal.aborted) return
      const promptID = monitor.reserveRecovery(loop)
      if (!promptID) {
        console.warn(`[${id}] left ${sessionID} stopped (no eligible recovery)`)
        return
      }

      await ctx.session.synthetic({
        sessionID,
        id: `msg_doom_loop_recovery_${promptID}`,
        text: options.message ?? recoveryMessage,
        metadata: { source: id, promptID },
        delivery: "steer",
        resume: true,
      }, { signal })
      console.warn(`[${id}] queued one recovery for ${sessionID}`)
    }

    async function watch() {
      const events = ctx.event.subscribe({
        types: [
          "session.text.delta",
          "session.reasoning.delta",
          "session.inbox.enqueued",
          "session.inbox.delivered",
          "session.inbox.cancelled",
          "session.deleted",
        ],
        signal,
      })
      for await (const { type, data } of events) {
        if (signal.aborted) break
        switch (type) {
          case "session.inbox.enqueued":
            if (data.item.type === "user") monitor.enqueue(data.sessionID, data.inboxID)
            break
          case "session.inbox.delivered":
            monitor.deliver(data.sessionID, data.inboxID)
            break
          case "session.inbox.cancelled":
            monitor.cancel(data.sessionID, data.inboxID)
            break
          case "session.deleted":
            monitor.remove(data.sessionID)
            break
          case "session.text.delta":
          case "session.reasoning.delta": {
            const loop = monitor.observe({
              sessionID: data.sessionID,
              messageID: data.assistantMessageID,
              channel: type === "session.text.delta" ? "text" : "reasoning",
              ordinal: data.ordinal,
              text: data.delta,
            })
            // Keep reading inbox activity and deltas while another session stops.
            if (loop) {
              void interruptLoop(loop).catch((error) => {
                if (!signal.aborted) console.warn(`[${id}] could not handle repetition in ${loop.sessionID}`, error)
              })
            }
            break
          }
        }
      }
    }

    void watch().catch((error) => {
      if (!signal.aborted) console.warn(`[${id}] event watcher stopped`, error)
    })
    return () => controller.abort()
  },
})
