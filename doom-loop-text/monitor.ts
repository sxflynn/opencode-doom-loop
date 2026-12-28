import {
  createProseFilter,
  createRecurringSentenceDetector,
  createSentencePairDetector,
  scanDelta,
  type DetectorOptions,
} from "./detector.ts"
import { createRecovery, type RecoveryPrompt } from "./recovery.ts"

const maxMessages = 500
const maxStreams = 200

type Delta = {
  sessionID: string
  messageID: string
  channel: "text" | "reasoning"
  ordinal: number
  text: string
}

export type Loop = Pick<Delta, "sessionID" | "channel"> & {
  match: { kind: "periodic"; length: number } | { kind: "sentence-pair" | "recurring-sentences" }
  prompt: RecoveryPrompt | undefined
}

type Message = { sessionID: string; prompt: RecoveryPrompt | undefined; stopped: boolean }
type Stream = {
  sessionID: string
  messageKey: string
  tail: string
  prose: ReturnType<typeof createProseFilter> | undefined
  scanSentences: ReturnType<typeof createSentencePairDetector> | undefined
  scanLongRange: ReturnType<typeof createRecurringSentenceDetector> | undefined
}

export function createLoopMonitor(options: DetectorOptions) {
  const recovery = createRecovery()
  const messages = new Map<string, Message>()
  const streams = new Map<string, Stream>()

  function forgetStreams(messageKey: string) {
    for (const [key, stream] of streams) {
      if (stream.messageKey === messageKey) streams.delete(key)
    }
  }

  return {
    enqueue: recovery.enqueue,
    hasQueued: recovery.hasQueued,
    deliver: recovery.deliver,
    changeDelivery: recovery.changeDelivery,
    cancel: recovery.cancel,
    currentPrompt: recovery.current,
    reconcileDelivered: recovery.reconcileDelivered,
    recoveryBlockReason({ sessionID, prompt }: Loop, allowRepeatedRecovery = false) {
      return recovery.blockedReason(sessionID, prompt, allowRepeatedRecovery)
    },

    remove(sessionID: string) {
      recovery.remove(sessionID)
      for (const [key, message] of messages) {
        if (message.sessionID === sessionID) messages.delete(key)
      }
      for (const [key, stream] of streams) {
        if (stream.sessionID === sessionID) streams.delete(key)
      }
    },

    observe({ sessionID, messageID, channel, ordinal, text }: Delta): Loop | undefined {
      const messageKey = JSON.stringify([sessionID, messageID])
      let message = messages.get(messageKey)
      if (!message) {
        // Bind the assistant message to the user prompt active when streaming began.
        message = { sessionID, prompt: recovery.current(sessionID), stopped: false }
        messages.set(messageKey, message)
        if (messages.size > maxMessages) {
          const oldest = messages.keys().next().value!
          messages.delete(oldest)
          forgetStreams(oldest)
        }
      }
      if (message.stopped) return

      const streamKey = JSON.stringify([sessionID, messageID, channel, ordinal])
      const stream = streams.get(streamKey) ?? {
        sessionID,
        messageKey,
        tail: "",
        prose: channel === "reasoning" ? createProseFilter() : undefined,
        scanSentences: channel === "reasoning" ? createSentencePairDetector(options) : undefined,
        scanLongRange: channel === "reasoning" ? createRecurringSentenceDetector() : undefined,
      }
      const { length, tail } = scanDelta(stream.tail, text, options)
      const prose = stream.prose?.(text) ?? text
      const match: Loop["match"] | undefined = length
        ? { kind: "periodic", length }
        : stream.scanSentences?.(prose)
          ? { kind: "sentence-pair" }
          : stream.scanLongRange?.(prose)
            ? { kind: "recurring-sentences" }
            : undefined
      streams.delete(streamKey)
      if (!match) {
        stream.tail = tail
        streams.set(streamKey, stream)
        if (streams.size > maxStreams) streams.delete(streams.keys().next().value!)
        return
      }

      message.stopped = true
      forgetStreams(messageKey)
      return { sessionID, channel, match, prompt: message.prompt }
    },

    canResume({ sessionID, prompt }: Loop) {
      return !!prompt && recovery.canResume(sessionID, prompt)
    },

    reserveRecovery({ sessionID, prompt }: Loop, allowRepeatedRecovery = false) {
      if (prompt && recovery.reserve(sessionID, prompt, allowRepeatedRecovery)) {
        return { promptID: prompt.promptID, attempt: prompt.attempts }
      }
      return undefined
    },
  }
}
