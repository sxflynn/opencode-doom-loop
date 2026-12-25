import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { isChatCompletionBody } from "@copilotkit/aimock"
import { launchOpenCode, waitFor } from "./opencode.ts"
import { fixtureText, getReasoningFixture, splitIntoDeltas, type ReasoningFixture } from "./reasoning-fixtures.ts"
import { compacted, finished, recovered, sentence, startSimulator } from "./simulator.ts"

const prompt = "Doom-loop integration test. Please respond."
const customNote = "Continue the assigned task. Try the next useful action."
const quietPeriodMs = 500

type Scenario = {
  name: string
  plugin?: { autoResume?: boolean; message?: string }
  channel?: "content"
  fixture?: ReasoningFixture
  requests: ("finished" | "disconnected")[]
  outcome: "succeeded" | "interrupted"
  answer?: string
}

const scenarios: Scenario[] = [
  {
    name: "streams reasoning and completes with the plugin disabled",
    requests: ["finished"],
    outcome: "succeeded",
    answer: finished,
  },
  {
    name: "interrupts repeated reasoning and closes the provider stream",
    plugin: {},
    requests: ["disconnected"],
    outcome: "interrupted",
  },
  {
    name: "interrupts repeated answer text and closes the provider stream",
    plugin: {},
    channel: "content",
    requests: ["disconnected"],
    outcome: "interrupted",
  },
  {
    name: "recovers once with the original prompt and the configured recovery note",
    plugin: { autoResume: true, message: customNote },
    requests: ["disconnected", "finished"],
    outcome: "succeeded",
    answer: recovered,
  },
  {
    name: "stops a second loop after one retry using the default note",
    plugin: { autoResume: true },
    requests: ["disconnected", "disconnected"],
    outcome: "interrupted",
  },
  {
    name: "Qwen fixture: interrupts repeated deliberation late in a reasoning stream",
    fixture: getReasoningFixture("late-deliberation"),
    plugin: {},
    requests: ["disconnected"],
    outcome: "interrupted",
  },
  {
    name: "Qwen fixture: interrupts a recurring tool plan late in a reasoning stream",
    fixture: getReasoningFixture("late-rephrased-tool-plan"),
    plugin: {},
    requests: ["disconnected"],
    outcome: "interrupted",
  },
  {
    name: "interrupts the generated output-budget reasoning loop by default",
    fixture: getReasoningFixture("output-budget-deliberation"),
    plugin: {},
    requests: ["disconnected"],
    outcome: "interrupted",
  },
  {
    name: "Qwen fixture: lets the progress summary finish with the plugin active",
    fixture: getReasoningFixture("progress-summary"),
    plugin: {},
    requests: ["finished"],
    outcome: "succeeded",
    answer: finished,
  },
]

async function verify(t: TestContext, scenario: Scenario) {
  const { channel, fixture, plugin, requests, outcome, answer } = scenario
  const simulator = await startSimulator({
    channel,
    recover: answer === recovered,
    holdAfterLoop: requests[0] === "disconnected",
    deltas: fixture ? splitIntoDeltas(fixtureText(fixture), fixture.generator ? 256 : fixture.leadInCharacters ? 128 : 24) : undefined,
    latencyMs: fixture?.generator ? 8 : fixture?.leadInCharacters ? 12 : undefined,
  })
  t.after(() => simulator.close())

  const openCode = await launchOpenCode(t, { providerURL: simulator.baseURL, plugin })
  const session = await openCode.createSession()
  const user = await session.prompt(prompt)
  await waitFor("the expected number of completed assistant messages and provider streams", t.signal, async () => {
    const journal = simulator.requests()
    assert.ok(journal.length <= requests.length, "Unexpected provider request")
    const assistants = (await session.messages()).filter((message) => message.type === "assistant")
    const info = await session.info()
    if (journal.length === requests.length &&
        assistants.length === requests.length && assistants.every((message) => message.time?.completed) &&
        info.outcome === outcome) return true
  })

  // The server stays live after the second interruption to catch an unintended third request.
  if (plugin?.autoResume && outcome === "interrupted") {
    await delay(quietPeriodMs, undefined, { signal: t.signal })
  }
  const journal = simulator.requests()
  assert.equal(journal.length, requests.length)
  for (const [index, { response }] of journal.entries()) {
    assert.equal(response.status, 200, "A fixture served the provider request")
    if (requests[index] === "disconnected") {
      assert.equal(response.interrupted, true)
      assert.equal(response.interruptReason, "client aborted", "OpenCode closed the provider stream")
    } else {
      assert.ok(!response.interrupted, "The provider stream completed")
    }
  }
  assert.equal((await session.info()).outcome, outcome)
  const messages = await session.messages()
  assert.deepEqual(messages.filter((message) => message.type === "user").map(({ id }) => id), [user.id])
  const assistants = messages.filter((message) => message.type === "assistant")
  assert.equal(assistants.length, requests.length)

  const notes = messages.filter((message) => message.type === "synthetic")
  assert.equal(notes.length, plugin?.autoResume ? 1 : 0)
  if (plugin?.autoResume) {
    const note = notes[0].text
    assert.ok(note?.trim(), "A recovery note appears in the transcript")
    if (plugin.message) assert.equal(note, plugin.message)
    const continuation = journal[1].body
    assert.ok(isChatCompletionBody(continuation), "The retry sent a Chat Completions request")
    assert.ok(continuation.messages.some(({ role, content }) => role === "user" && content === prompt),
      "The retry carries the original user prompt")
    assert.ok(continuation.messages.some(({ content }) => content === note),
      "The retry carries the note shown in the transcript")
  }

  const streamedPart = channel === "content" ? "text" : "reasoning"
  const sample = fixture?.sample ?? sentence
  for (const [index, assistant] of assistants.entries()) {
    const parts = assistant.content ?? []
    if (requests[index] === "disconnected" || !plugin || fixture) {
      assert.ok(parts.some(({ type, text }) => type === streamedPart && text?.includes(sample)),
        `OpenCode received the expected ${streamedPart} sample`)
    }
    if (requests[index] === "disconnected") {
      assert.equal(assistant.error?.type, "aborted")
      assert.ok(!parts.some(({ text }) => text?.includes(finished)), "Cancellation precedes the completion marker")
    } else {
      assert.equal(assistant.finish, "stop")
      assert.ok(parts.some(({ type, text }) => type === "text" && text === answer),
        "OpenCode received the final answer")
    }
  }
  openCode.markPassed()
}

for (const scenario of scenarios) {
  test(scenario.name, { timeout: 40_000 }, (t) => verify(t, scenario))
}

for (const compaction of ["success", "failure"] as const) {
  test(
    compaction === "success" ? "continues only after the session is compacted" : "leaves the session stopped if compaction fails",
    { timeout: 40_000 },
    async (t) => {
      const simulator = await startSimulator({ compaction, holdAfterLoop: true })
      t.after(() => simulator.close())
      const openCode = await launchOpenCode(t, {
        providerURL: simulator.baseURL,
        plugin: { autoResume: true, compactBeforeResume: true, message: customNote },
      })
      const session = await openCode.createSession()
      await session.prompt(prompt)

      const succeeded = compaction === "success"
      const checkpoint = await waitFor("the compaction result", t.signal, async () =>
        (await session.messages()).find(({ type, status }) =>
          type === "compaction" && status === (succeeded ? "completed" : "failed")),
      )
      if (succeeded) {
        assert.equal(checkpoint.summary, compacted)
        await waitFor("the recovered answer", t.signal, async () => {
          const messages = await session.messages()
          if (messages.some(({ type, time, content }) =>
            type === "assistant" && time?.completed && content?.some(({ text }) => text === recovered)
          ) && (await session.info()).outcome === "succeeded") return true
        })
      } else {
        await delay(quietPeriodMs, undefined, { signal: t.signal })
      }

      const journal = simulator.requests()
      assert.equal(journal.length, succeeded ? 3 : 2)
      assert.equal(journal[0].response.interruptReason, "client aborted")
      assert.equal(journal[1].response.status, succeeded ? 200 : 400)
      assert.ok(JSON.stringify(journal[1].body).includes(prompt), "The summarizer saw the original task")
      assert.ok(!JSON.stringify(journal[1].body).includes(customNote), "The continuation note was held until after compaction")
      const notes = (await session.messages()).filter(({ type }) => type === "synthetic")
      assert.deepEqual(notes.map(({ text }) => text), succeeded ? [customNote] : [])
      if (succeeded) {
        assert.ok(JSON.stringify(journal[2].body).includes(JSON.stringify(compacted).slice(1, -1)), "The retry reads the completed checkpoint")
        assert.ok(JSON.stringify(journal[2].body).includes(customNote), "The retry reads the recovery note")
      }
      openCode.markPassed()
    },
  )
}
