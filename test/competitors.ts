import { LLMock } from "@copilotkit/aimock"
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { parseArgs } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { launchOpenCode, waitFor } from "./opencode.ts"
import { fixtureText, reasoningFixtures, splitIntoDeltas } from "./reasoning-fixtures.ts"
import { finished, frame, recovered, sentence } from "./simulator.ts"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { options: { type: "string", default: "{}" }, help: { type: "boolean" } },
})

const cases = [
  ...reasoningFixtures.map((fixture) => ({
    id: fixture.id,
    expected: fixture.expected,
    channel: "reasoning_content",
    deltas: splitIntoDeltas(
      fixtureText(fixture),
      fixture.generator ? 256 : fixture.leadInCharacters ? 128 : 24,
    ),
    latency: fixture.generator ? 8 : fixture.leadInCharacters ? 12 : 45,
  })),
  {
    id: "exact-answer-loop",
    expected: "interrupt",
    channel: "content",
    deltas: Array.from({ length: 24 }, () => sentence + " "),
    latency: 45,
  },
]

async function replay(
  t: TestContext,
  packageTarget: string | undefined,
  plugin: Record<string, unknown>,
) {
  const mock = new LLMock({ host: "127.0.0.1", port: 0, strict: true })
  const match = { model: "loop", endpoint: "chat" as const }
  mock.onMessage("Warm up the plugin.", { content: "READY" })
  for (const scenario of cases) {
    const events = [
      frame({ role: "assistant", content: "" }),
      ...scenario.deltas.map((delta) => frame({ [scenario.channel]: delta })),
      frame({ content: finished }),
      frame({}, "stop"),
    ]
    mock.on(
      { ...match, userMessage: "Replay " + scenario.id, sequenceIndex: 0 },
      { raw: { wire: "openai-chat", events } },
      { latency: scenario.latency },
    )
  }
  mock.on(match, { content: recovered })
  await mock.start()
  t.after(() => mock.stop())
  const app = await launchOpenCode(t, { providerURL: mock.url + "/v1", packageTarget, plugin })
  const warmup = await app.createSession()
  await warmup.prompt("Warm up the plugin.")
  await waitFor(
    "warm-up response",
    t.signal,
    async () => (await warmup.info()).outcome === "succeeded" || undefined,
  )

  const journal = () => mock.getRequests().filter(({ path }) => path === "/v1/chat/completions")
  const results = []
  for (const scenario of cases) {
    const offset = journal().length
    const session = await app.createSession()
    await session.prompt("Replay " + scenario.id)
    await waitFor(scenario.id, t.signal, async () => {
      if (!(await session.info()).outcome) return
      return (
        (await session.messages()).some(
          ({ type, time }) => type === "assistant" && time?.completed,
        ) || undefined
      )
    })
    // Give an automatic retry the same observation window for either plugin.
    await delay(750, undefined, { signal: t.signal })
    await session.wait()
    const requests = journal().slice(offset)
    assert.ok(requests[0]?.response.status === 200, "The fixture served the first request")
    const messages = await session.messages()
    const actual =
      requests[0]?.response.interruptReason === "client aborted"
        ? "interrupt"
        : messages.some(({ content }) => content?.some(({ text }) => text === finished))
          ? "complete"
          : "unexpected"
    const didRecover = messages.some(({ content }) =>
      content?.some(({ text }) => text === recovered),
    )
    results.push({
      actual,
      recovery: didRecover ? "resumed" : requests.length > 1 ? "attempted" : "none",
    })
  }
  app.markPassed()
  return results
}

async function compare(target: string, options: Record<string, unknown>) {
  const scratch = resolve("tmp/competitor-runs")
  await mkdir(scratch, { recursive: true })
  process.env.TMPDIR = scratch
  await test("OpenCode 2 plugin comparison", { timeout: 240_000 }, async (t) => {
    const baseline = await replay(t, undefined, { autoResume: true })
    const candidate = await replay(t, target, options)
    console.log(`\nCandidate: ${target}\n`)
    console.table(
      cases.map(({ id, expected }, i) => ({
        fixture: id,
        expected,
        "Doom Loop": label(baseline[i], expected),
        candidate: label(candidate[i], expected),
      })),
    )
    assert.deepEqual(
      baseline.map(({ actual }) => actual),
      cases.map(({ expected }) => expected),
      "Doom Loop baseline",
    )
    assert.deepEqual(
      candidate.map(({ actual }) => actual),
      cases.map(({ expected }) => expected),
      "Candidate",
    )
  })
}

function label(result: { actual: string; recovery: string } | undefined, expected: string) {
  assert.ok(result, "The fixture has a result")
  const verdict = result.actual === expected ? "PASS" : "FAIL"
  return `${verdict} · ${result.actual}${result.recovery === "none" ? "" : ` · ${result.recovery}`}`
}

if (values.help || positionals.length !== 1) {
  console.log("Usage: npm run test:competitors -- <package-or-path> [--options '<JSON object>']")
  if (!values.help) process.exitCode = 2
} else {
  const spec = positionals[0]
  assert.ok(spec)
  const target = spec.startsWith(".") || spec.startsWith("/") ? resolve(spec) : spec
  const options: unknown = JSON.parse(values.options)
  assert.ok(
    options && typeof options === "object" && !Array.isArray(options),
    "--options must be a JSON object",
  )
  await compare(target, options as Record<string, unknown>)
}
