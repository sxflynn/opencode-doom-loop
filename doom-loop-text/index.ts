// Adapted from the doom-loop-text example by opencodejr[bot] in bronger's OpenCode issue #65603.
// https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563

import { Plugin, Rpc } from "@opencode/plugin"
import { readOptions } from "./detector.ts"
import { createLoopMonitor, type Loop } from "./monitor.ts"
import { recoveryMessage } from "./recovery.ts"

const id = "doom-loop-text"

const goalRPC = Rpc.define({
  id: "opencode.goal",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {},
    },
  },
  events: {},
})

function goalState(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("status" in value) ||
    typeof value.status !== "string"
  )
    return
  return {
    id: value.id,
    status: value.status,
    reason: "reason" in value ? value.reason : undefined,
  }
}

type PendingCompaction = {
  inputID: string
  started: boolean
  finish: (completed: boolean) => void
}

export default Plugin.define({
  id,
  async setup(ctx) {
    const options = readOptions(ctx.options)
    const monitor = createLoopMonitor(options)
    const controller = new AbortController()
    const { signal } = controller
    const compactions = new Map<string, PendingCompaction>()
    const usage = new Map<
      string,
      {
        stepID: string
        providerID: string
        modelID: string
        measured: number | undefined
      }
    >()
    const goals = ctx.rpc(goalRPC)
    // A committed revert can remove pending input without individual inbox cancellation events.
    const reverted = new Map<string, object>()

    const nudges = new Map<string, { source: typeof id | "goal"; key: string }>()
    await ctx.session.hook("context", async (event) => {
      const revision = reverted.get(event.sessionID)
      if (revision) {
        const before = monitor.currentPrompt(event.sessionID)
        try {
          const messages = await ctx.session.context({ sessionID: event.sessionID }, { signal })
          const latest = messages.findLast(
            (message) =>
              message.type === "user" ||
              (options.compactBeforeResume &&
                message.type === "synthetic" &&
                message.metadata?.source === "goal" &&
                typeof message.metadata.goalID === "string"),
          )
          // A delivered prompt in the active context is authoritative. Do not overwrite
          // a newer delivery or another revert that arrived during the lookup.
          if (
            latest &&
            reverted.get(event.sessionID) === revision &&
            monitor.currentPrompt(event.sessionID) === before
          ) {
            monitor.reconcileDelivered(event.sessionID, latest.id)
            reverted.delete(event.sessionID)
          }
        } catch (error) {
          if (!signal.aborted)
            console.warn(
              `[${id}] could not reconcile prompt after revert in ${event.sessionID}`,
              error,
            )
        }
      }
      const nudge = nudges.get(event.sessionID)
      if (!nudge) return
      const latest = event.messages.findLast((message) => message.role === "user")
      const metadata = latest?.metadata
      if (
        metadata?.source !== nudge.source ||
        (nudge.source === "goal" ? metadata.goalID : metadata.recoveryID) !== nudge.key
      )
        return

      nudges.delete(event.sessionID)
      if (nudge.source === "goal")
        event.system.push({ type: "text", text: options.message ?? recoveryMessage })
      if (event.model.providerID === "ollama" && /^qwen4(?=[-:/]|$)/i.test(event.model.id)) {
        event.options.reasoningEffort = "low"
      }
    })

    async function dispatchRecovery(
      sessionID: string,
      nudge: { source: typeof id | "goal"; key: string },
      dispatch: () => Promise<unknown>,
    ) {
      nudges.set(sessionID, nudge)
      try {
        await dispatch()
      } catch (error) {
        if (nudges.get(sessionID) === nudge) nudges.delete(sessionID)
        throw error
      }
    }

    async function readGoal(sessionID: string) {
      try {
        return goalState(await goals.get({ sessionID }, { signal }))
      } catch {
        // Servers can run without the built-in goal plugin.
        return undefined
      }
    }

    async function shouldCompact(sessionID: string) {
      if (!options.compactBeforeResume) return false
      const last = usage.get(sessionID)
      if (last?.measured === undefined) return true
      try {
        const { data: models } = await ctx.model.list({}, { signal })
        const model = models.find(
          (entry) => entry.providerID === last.providerID && entry.id === last.modelID,
        )
        const context = model?.limit?.context
        const input = model?.limit?.input
        const limit = context && input ? Math.min(context, input) : context || input
        return !limit || last.measured >= limit / 2
      } catch {
        return true
      }
    }

    async function compactForRecovery(sessionID: string, recoveryID: string) {
      if (compactions.has(sessionID)) return false
      const inputID = `msg_doom_loop_compaction_${recoveryID}`
      const { promise, resolve } = Promise.withResolvers<boolean>()
      // Register before admission so a fast compaction cannot finish before we start listening.
      compactions.set(sessionID, { inputID, started: false, finish: resolve })
      try {
        const admitted = await ctx.session.compact({ sessionID, id: inputID }, { signal })
        // OpenCode can merge this request into an already pending compaction.
        return admitted.id === inputID && (await promise)
      } finally {
        compactions.delete(sessionID)
      }
    }

    async function interruptLoop(loop: Loop) {
      const { sessionID, channel, match } = loop
      const goalBefore =
        options.autoResume && options.compactBeforeResume ? await readGoal(sessionID) : undefined
      if (signal.aborted) return
      const { interrupted } = await ctx.session.interrupt({ sessionID, resume: false }, { signal })
      if (!interrupted || signal.aborted) return

      if (match.kind === "periodic") {
        const { length } = match
        console.warn(
          `[${id}] stopped ${sessionID} after repeated ${channel} (${length} characters x ${options.repeats})`,
        )
      } else if (match.kind === "sentence-pair") {
        console.warn(
          `[${id}] stopped ${sessionID} after a pair of reasoning sentences recurred ${options.repeats} times`,
        )
      } else {
        console.warn(
          `[${id}] stopped ${sessionID} after multiple reasoning sentences recurred across the stream`,
        )
      }
      if (!options.autoResume) {
        if (options.message !== undefined) {
          await ctx.session.synthetic(
            { sessionID, text: options.message, resume: false },
            { signal },
          )
        }
        return
      }

      // The interrupt can return while the previous execution is still draining.
      await ctx.session.wait({ sessionID }, { signal })
      if (signal.aborted) return
      const recovery = monitor.reserveRecovery(loop, options.compactBeforeResume)
      if (!recovery) {
        console.warn(
          `[${id}] left ${sessionID} stopped (no eligible recovery: ${monitor.recoveryBlockReason(loop, options.compactBeforeResume) ?? "unknown"})`,
        )
        return
      }

      const { promptID, attempt } = recovery
      const recoveryID = attempt === 1 ? promptID : `${promptID}_${attempt}`
      const compact = await shouldCompact(sessionID)
      if (signal.aborted || !monitor.canResume(loop)) return
      const resumeStep = (resume: boolean) =>
        dispatchRecovery(sessionID, { source: id, key: recoveryID }, () =>
          ctx.session.synthetic(
            {
              sessionID,
              id: `msg_doom_loop_recovery_${recoveryID}`,
              text: options.message ?? recoveryMessage,
              metadata: { source: id, promptID, recoveryID },
              delivery: "steer",
              resume,
            },
            { signal },
          ),
        )
      if (compact && (goalBefore?.status !== "active" || monitor.hasQueued(sessionID))) {
        // Manual compaction wakes the inbox. Park the recovery steer first so
        // OpenCode can run it before draining queued user input, including
        // messages admitted before this plugin instance started.
        await resumeStep(false)
        await compactForRecovery(sessionID, recoveryID)
        return
      }
      if (compact) {
        if (!(await compactForRecovery(sessionID, recoveryID))) {
          if (!signal.aborted)
            console.warn(
              `[${id}] skipped automatic continuation in ${sessionID} (compaction did not complete)`,
            )
          return
        }
        if (!monitor.canResume(loop)) return
        await ctx.session.wait({ sessionID }, { signal })
        if (signal.aborted || !monitor.canResume(loop)) return
      } else if (options.compactBeforeResume) {
        console.warn(`[${id}] resuming ${sessionID} without compaction (below 50% context)`)
      }

      if (goalBefore?.status === "active") {
        const current = await readGoal(sessionID)
        if (signal.aborted || !monitor.canResume(loop) || current?.id !== goalBefore.id) return
        if (current.status === "paused" && current.reason === "Stopped by the user") {
          // The native resume command preserves the goal ID and starts its own continuation.
          await dispatchRecovery(sessionID, { source: "goal", key: current.id }, () =>
            ctx.session.command({ sessionID, name: "goal", text: "resume" }, { signal }),
          )
          console.warn(`[${id}] resumed the active goal for ${sessionID}`)
          return
        }
        if (current.status !== "active") return
      }

      await resumeStep(true)
      console.warn(`[${id}] queued recovery ${attempt} for ${sessionID}`)
    }

    async function watch() {
      const events = ctx.event.subscribe({
        types: [
          "session.step.started",
          "session.step.ended",
          "session.text.delta",
          "session.reasoning.delta",
          "session.inbox.enqueued",
          "session.inbox.delivery.changed",
          "session.inbox.delivered",
          "session.inbox.cancelled",
          "session.compaction.started",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.execution.interrupted",
          "session.deleted",
          "session.revert.committed",
        ],
        signal,
      })
      for await (const { type, data } of events) {
        if (signal.aborted) break
        const compaction = compactions.get(data.sessionID)
        switch (type) {
          case "session.step.started": {
            const last = usage.get(data.sessionID)
            const { providerID, id: modelID } = data.model
            usage.delete(data.sessionID)
            usage.set(data.sessionID, {
              stepID: data.assistantMessageID,
              providerID,
              modelID,
              measured:
                last?.providerID === providerID && last.modelID === modelID
                  ? last.measured
                  : undefined,
            })
            if (usage.size > 500) usage.delete(usage.keys().next().value!)
            break
          }
          case "session.step.ended": {
            const last = usage.get(data.sessionID)
            const { input, output, cache } = data.tokens
            const prompt = input + cache.read + cache.write
            if (last?.stepID === data.assistantMessageID && data.finish !== "error" && prompt > 0) {
              last.measured = prompt + output
            }
            break
          }
          case "session.inbox.enqueued":
            if (data.item.type === "user" && data.item.delivery === "steer")
              nudges.delete(data.sessionID)
            if (
              data.item.type === "user" ||
              (options.compactBeforeResume &&
                data.item.type === "synthetic" &&
                data.item.payload.metadata?.source === "goal" &&
                typeof data.item.payload.metadata.goalID === "string")
            ) {
              monitor.enqueue(data.sessionID, data.inboxID, data.item.delivery)
            }
            break
          case "session.inbox.delivery.changed":
            monitor.changeDelivery(data.sessionID, data.inboxID, data.delivery)
            break
          case "session.inbox.delivered":
            monitor.deliver(data.sessionID, data.inboxID)
            break
          case "session.inbox.cancelled":
            monitor.cancel(data.sessionID, data.inboxID)
            if (compaction?.inputID === data.inboxID) compaction.finish(false)
            break
          case "session.compaction.started":
            if (compaction && data.reason === "manual")
              compaction.started = compaction.inputID === data.inputID
            break
          case "session.compaction.ended":
            usage.delete(data.sessionID)
            if (data.reason === "manual" && compaction?.started) compaction.finish(true)
            break
          case "session.compaction.failed":
            if (
              compaction &&
              data.reason === "manual" &&
              (compaction.started || compaction.inputID === data.inputID)
            ) {
              compaction.finish(false)
            }
            break
          case "session.execution.interrupted":
            if (compaction?.started) compaction.finish(false)
            break
          case "session.revert.committed":
            monitor.remove(data.sessionID)
            usage.delete(data.sessionID)
            nudges.delete(data.sessionID)
            reverted.delete(data.sessionID)
            reverted.set(data.sessionID, {})
            if (reverted.size > 500) reverted.delete(reverted.keys().next().value!)
            break
          case "session.deleted":
            reverted.delete(data.sessionID)
            usage.delete(data.sessionID)
            nudges.delete(data.sessionID)
            monitor.remove(data.sessionID)
            compaction?.finish(false)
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
                if (!signal.aborted)
                  console.warn(`[${id}] could not handle repetition in ${loop.sessionID}`, error)
              })
            }
            break
          }
        }
      }
    }

    function stop() {
      controller.abort()
      nudges.clear()
      reverted.clear()
      usage.clear()
      for (const compaction of compactions.values()) compaction.finish(false)
    }

    void watch()
      .catch((error) => {
        if (!signal.aborted) console.warn(`[${id}] event watcher stopped`, error)
      })
      .finally(stop)
    return stop
  },
})
