import { LLMock, type FixtureOpts } from "@copilotkit/aimock"
import { once } from "node:events"
import { parseArgs } from "node:util"
import {
  fixtureText,
  getReasoningFixture,
  reasoningFixtures,
  splitIntoDeltas,
} from "./reasoning-fixtures.ts"

export const finished = "SIMULATOR_FINISHED"
export const recovered = "SIMULATOR_RECOVERED"
export const compacted = [
  "## Objective",
  "Respond to the user's original request.",
  "",
  "## Important Context",
  "The previous reply was interrupted after repeating its reasoning.",
].join("\n")
export const sentence = "I'm ending my response."

const fragments = ["I'm end", "ing my ", "response.", " "]
const repetitions = 20

type Channel = "reasoning_content" | "reasoning" | "content"
type SimulatorOptions = {
  channel?: Channel | undefined
  modelID?: string
  recover?: boolean | undefined
  compaction?: "success" | "failure" | undefined
  afterCompaction?: "loop-after-tool"
  holdAfterLoop?: boolean
  holdRecovery?: boolean
  seedUsage?: number | undefined
  port?: number
  deltas?: readonly string[] | undefined
  latencyMs?: number | undefined
}

export function frame(delta: Record<string, string>, finishReason: "stop" | null = null) {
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
  modelID = "loop",
  recover = false,
  compaction,
  afterCompaction,
  holdAfterLoop = false,
  holdRecovery = false,
  seedUsage,
  port = 0,
  deltas,
  latencyMs = 35,
}: SimulatorOptions = {}) {
  const mock = new LLMock({ host: "127.0.0.1", port, strict: true })
  const match = { model: modelID, endpoint: "chat" as const }
  const stream = deltas ?? Array.from({ length: repetitions }, () => fragments).flat()
  const loop = {
    raw: {
      wire: "openai-chat" as const,
      events: [
        frame({ role: "assistant", content: "" }),
        ...stream.map((delta) => frame({ [channel]: delta })),
        frame({ content: finished }),
        frame({}, "stop"),
      ],
    },
  }
  const timing: FixtureOpts = { latency: latencyMs }
  if (holdAfterLoop) {
    // Leave the stream open before the finish marker so normal completion cannot race cancellation.
    timing.hold = { afterFrames: 1 + (deltas?.length ?? 5 * fragments.length) }
  }

  if (compaction || recover) {
    const firstLoop = seedUsage === undefined ? 0 : 1
    if (seedUsage !== undefined) {
      mock.on(
        { ...match, sequenceIndex: 0 },
        {
          content: finished,
          usage: { prompt_tokens: seedUsage, completion_tokens: 1, total_tokens: seedUsage + 1 },
        },
      )
    }
    mock.on({ ...match, sequenceIndex: firstLoop }, loop, timing)
    if (compaction === "success") {
      mock.on({ ...match, sequenceIndex: firstLoop + 1 }, { content: compacted })
    } else if (compaction === "failure") {
      mock.on(
        { ...match, sequenceIndex: 1 },
        {
          status: 400,
          error: {
            message: "Simulator rejected the compaction request",
            type: "invalid_request_error",
          },
        },
      )
    }
    if (afterCompaction === "loop-after-tool") {
      mock.on(
        { ...match, sequenceIndex: 2 },
        {
          toolCalls: [{ name: "read", arguments: JSON.stringify({ path: "opencode.json" }) }],
          usage: { prompt_tokens: 18_000, completion_tokens: 1, total_tokens: 18_001 },
        },
      )
      mock.on({ ...match, sequenceIndex: 3 }, loop, timing)
      mock.on({ ...match, sequenceIndex: 4 }, { content: compacted })
      mock.on({ ...match, sequenceIndex: 5 }, loop, timing)
      mock.on({ ...match, sequenceIndex: 6 }, { content: compacted })
    }
    if (holdRecovery) {
      mock.on(
        match,
        {
          raw: { wire: "openai-chat", events: [frame({ content: recovered }), frame({}, "stop")] },
        },
        { hold: { afterFrames: 1 } },
      )
    } else {
      mock.on(match, { content: recovered })
    }
  } else {
    mock.on(match, loop, timing)
  }
  await mock.start()

  return {
    baseURL: `${mock.url}/v1`,
    requests: () =>
      mock
        .getRequests()
        .filter(({ method, path }) => method === "POST" && path === "/v1/chat/completions")
        .toSorted((a, b) => a.timestamp - b.timestamp),
    waitForHeld: () => mock.waitForHeld(),
    release: (id: string) => mock.releaseStream(id, { all: true }),
    close: () => mock.stop(),
  }
}

async function serveFromCommandLine(values: {
  channel: string
  port: string
  recover?: boolean | undefined
  compact?: boolean
  fixture?: string
}) {
  const { channel } = values
  if (channel !== "reasoning_content" && channel !== "reasoning" && channel !== "content") {
    throw new Error("--channel must be reasoning_content, reasoning, or content")
  }
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port > 65535)
    throw new Error("--port must be between 0 and 65535")
  const fixture = values.fixture ? getReasoningFixture(values.fixture) : undefined
  const deltas = fixture
    ? splitIntoDeltas(
        fixtureText(fixture),
        fixture.generator ? 256 : fixture.leadInCharacters ? 128 : 24,
      )
    : undefined
  const simulator = await startSimulator({
    channel,
    port,
    recover: values.recover,
    compaction: values.compact ? "success" : undefined,
    deltas,
    latencyMs: fixture?.generator ? 8 : fixture?.leadInCharacters ? 12 : undefined,
  })
  console.log(`Simulator listening at ${simulator.baseURL} (model: loop)`)
  if (fixture) console.log(`Fixture: ${fixture.id} · expected ${fixture.expected}`)
  await Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")])
  await simulator.close()
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      channel: { type: "string", default: "reasoning_content" },
      port: { type: "string", default: "8765" },
      recover: { type: "boolean" },
      compact: { type: "boolean" },
      fixture: { type: "string" },
      "list-fixtures": { type: "boolean" },
    },
  })
  if (values["list-fixtures"]) {
    console.table(
      reasoningFixtures.map(({ id, expected, source, leadInCharacters }) => ({
        fixture: id,
        expected,
        source: source ?? (leadInCharacters ? "Qwen + synthetic lead-in" : "Qwen"),
      })),
    )
  } else {
    await serveFromCommandLine(values)
  }
}
