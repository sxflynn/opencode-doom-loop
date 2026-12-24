import { scanDelta, type DetectorOptions } from "./detector.ts"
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
  length: number
  prompt: RecoveryPrompt | undefined
}

type Message = { sessionID: string; prompt: RecoveryPrompt | undefined; stopped: boolean }
type Stream = { sessionID: string; messageKey: string; tail: string }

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
    deliver: recovery.deliver,
    cancel: recovery.cancel,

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
      const match = scanDelta(streams.get(streamKey)?.tail ?? "", text, options)
      streams.delete(streamKey)
      if (!match.length) {
        streams.set(streamKey, { sessionID, messageKey, tail: match.tail })
        if (streams.size > maxStreams) streams.delete(streams.keys().next().value!)
        return
      }

      message.stopped = true
      forgetStreams(messageKey)
      return { sessionID, channel, length: match.length, prompt: message.prompt }
    },

    canResume({ sessionID, prompt }: Loop) {
      return !!prompt && recovery.canResume(sessionID, prompt)
    },

    reserveRecovery({ sessionID, prompt }: Loop): string | undefined {
      if (prompt && recovery.reserve(sessionID, prompt)) return prompt.promptID
    },
  }
}
