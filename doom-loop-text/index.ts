// Adapted from the doom-loop-text example by opencodejr[bot] in bronger's OpenCode issue #65603.
// https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563

import { Plugin } from "@opencode/plugin"
import { readOptions, scanDelta } from "./detector.ts"
import { createRecovery, recoveryMessage } from "./recovery.ts"

const id = "doom-loop-text"
const maxStreams = 200
const maxMessages = 500

export default Plugin.define({
  id,
  setup(ctx) {
    const options = readOptions(ctx.options)
    const controller = new AbortController()
    const { signal } = controller
    const streams = new Map<string, { message: string; tail: string }>()
    const recovery = createRecovery()
    const messages = new Map<string, { task: ReturnType<typeof recovery.current>; stopped: boolean }>()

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
            if (data.item.type === "user") recovery.enqueue(data.sessionID, data.inboxID)
            continue
          case "session.inbox.delivered":
            recovery.deliver(data.sessionID, data.inboxID)
            continue
          case "session.inbox.cancelled":
            recovery.cancel(data.sessionID, data.inboxID)
            continue
          case "session.deleted":
            recovery.remove(data.sessionID)
            continue
        }
        const { sessionID, assistantMessageID, ordinal, delta } = data
        const message = JSON.stringify([sessionID, assistantMessageID])
        let state = messages.get(message)
        if (!state) {
          state = { task: recovery.current(sessionID), stopped: false }
          messages.set(message, state)
          if (messages.size > maxMessages) messages.delete(messages.keys().next().value!)
        }
        if (state.stopped) continue
        const task = state.task

        const stream = JSON.stringify([message, type, ordinal])
        const match = scanDelta(streams.get(stream)?.tail ?? "", delta, options)
        streams.delete(stream)
        if (!match.length) {
          streams.set(stream, { message, tail: match.tail })
          if (streams.size > maxStreams) streams.delete(streams.keys().next().value!)
          continue
        }

        state.stopped = true
        for (const [key, buffer] of streams) {
          if (buffer.message === message) streams.delete(key)
        }

        // An interrupt in one session should not block detection in another.
        void (async () => {
          const { interrupted } = await ctx.session.interrupt({ sessionID, resume: false })
          if (!interrupted || signal.aborted) return
          console.warn(`[${id}] stopped ${sessionID} after repeated ${type === "session.text.delta" ? "text" : "reasoning"} (${match.length} characters × ${options.repeats})`)
          if (options.autoResume) {
            // interrupt() requests cancellation; the previous execution may still be draining.
            // Wait for it to settle before starting another inference request.
            await ctx.session.wait({ sessionID }, { signal })
            if (signal.aborted) return
            if (!task || !recovery.reserve(sessionID, task)) {
              console.warn(`[${id}] left ${sessionID} stopped (${task ? "no eligible recovery remaining" : "no delivered user prompt tracked"})`)
              return
            }
            await ctx.session.synthetic({
              sessionID,
              id: `msg_doom_loop_recovery_${task.promptID}`,
              text: options.message ?? recoveryMessage,
              metadata: { source: id, promptID: task.promptID },
              delivery: "steer",
              resume: true,
            })
            console.warn(`[${id}] queued one recovery for ${sessionID}`)
          } else if (options.message !== undefined) {
            await ctx.session.synthetic({ sessionID, text: options.message, resume: false })
          }
        })().catch((error) => console.warn(`[${id}] could not handle repetition in ${sessionID}`, error))
      }
    }

    void watch().catch((error) => {
      if (!signal.aborted) console.warn(`[${id}] event watcher stopped`, error)
    })
    return () => controller.abort()
  },
})
