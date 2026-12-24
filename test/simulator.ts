import { LLMock, type FixtureOpts } from "@copilotkit/aimock"
import { once } from "node:events"
import { parseArgs } from "node:util"

export const finished = "SIMULATOR_FINISHED"
export const recovered = "SIMULATOR_RECOVERED"
export const sentence = "I'm ending my response."

const fragments = ["I'm end", "ing my ", "response.", " "]
const repetitions = 20

type Channel = "reasoning_content" | "reasoning" | "content"
type SimulatorOptions = {
  channel?: Channel
  recover?: boolean
  holdAfterLoop?: boolean
  port?: number
}

function frame(delta: Record<string, string>, finishReason: "stop" | null = null) {
  return {
    id: "chatcmpl-simulator",
    object: "chat.completion.chunk",
    created: 0,
    model: "loop",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

export async function startSimulator({
  channel = "reasoning_content",
  recover = false,
  holdAfterLoop = false,
  port = 0,
}: SimulatorOptions = {}) {
  const mock = new LLMock({ host: "127.0.0.1", port, strict: true })
  const match = { model: "loop", endpoint: "chat" as const }
  const loop = {
    raw: {
      wire: "openai-chat" as const,
      events: [
        frame({ role: "assistant", content: "" }),
        ...Array.from({ length: repetitions }, () => fragments.map((fragment) => frame({ [channel]: fragment }))).flat(),
        frame({ content: finished }),
        frame({}, "stop"),
      ],
    },
  }
  const timing: FixtureOpts = { latency: 35 }
  if (holdAfterLoop) {
    // Leave the stream open after five repetitions so cancellation cannot race normal completion.
    timing.hold = { afterFrames: 1 + 5 * fragments.length }
  }

  if (recover) {
    mock.on({ ...match, sequenceIndex: 0 }, loop, timing)
    mock.on(match, { content: recovered })
  } else {
    mock.on(match, loop, timing)
  }
  await mock.start()

  return {
    baseURL: `${mock.url}/v1`,
    requests: () => mock.getRequests()
      .filter(({ method, path }) => method === "POST" && path === "/v1/chat/completions")
      .sort((a, b) => a.timestamp - b.timestamp),
    close: () => mock.stop(),
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      channel: { type: "string", default: "reasoning_content" },
      port: { type: "string", default: "8765" },
      recover: { type: "boolean" },
    },
  })
  const { channel } = values
  if (channel !== "reasoning_content" && channel !== "reasoning" && channel !== "content") {
    throw new Error("--channel must be reasoning_content, reasoning, or content")
  }
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port > 65535) throw new Error("--port must be between 0 and 65535")
  const simulator = await startSimulator({ channel, port, recover: values.recover })
  console.log(`Simulator listening at ${simulator.baseURL} (model: loop)`)
  await Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")])
  await simulator.close()
}
