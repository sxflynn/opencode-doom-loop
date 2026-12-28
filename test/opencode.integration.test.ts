import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { isChatCompletionBody } from "@copilotkit/aimock"
import { recoveryMessage } from "../doom-loop-text/recovery.ts"
import { launchOpenCode, waitFor } from "./opencode.ts"
import {
  fixtureText,
  getReasoningFixture,
  splitIntoDeltas,
  type ReasoningFixture,
} from "./reasoning-fixtures.ts"
import { compacted, finished, recovered, sentence, startSimulator } from "./simulator.ts"

const prompt = "Doom-loop integration test. Please respond."
const customNote = "Continue the assigned task. Try the next useful action."
const quietPeriodMs = 500
const qwen = { providerID: "ollama", id: "qwen4:35b-a3b-nvfp4-256k" }
const ollamaPackage = "aisdk:@ai-sdk/openai-compatible"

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
    deltas: fixture
      ? splitIntoDeltas(
          fixtureText(fixture),
          fixture.generator ? 256 : fixture.leadInCharacters ? 128 : 24,
        )
      : undefined,
    latencyMs: fixture?.generator ? 8 : fixture?.leadInCharacters ? 12 : undefined,
  })
  t.after(() => simulator.close())

  const openCode = await launchOpenCode(t, { providerURL: simulator.baseURL, plugin })
  const session = await openCode.createSession()
  const user = await session.prompt(prompt)
  await waitFor(
    "the expected number of completed assistant messages and provider streams",
    t.signal,
    async () => {
      const journal = simulator.requests()
      assert.ok(journal.length <= requests.length, "Unexpected provider request")
      const assistants = (await session.messages()).filter(
        (message) => message.type === "assistant",
      )
      const info = await session.info()
      if (
        journal.length === requests.length &&
        assistants.length === requests.length &&
        assistants.every((message) => message.time?.completed) &&
        info.outcome === outcome
      )
        return true
      return undefined
    },
  )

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
      assert.equal(
        response.interruptReason,
        "client aborted",
        "OpenCode closed the provider stream",
      )
    } else {
      assert.ok(!response.interrupted, "The provider stream completed")
    }
  }
  assert.equal((await session.info()).outcome, outcome)
  const messages = await session.messages()
  assert.deepEqual(
    messages.filter((message) => message.type === "user").map(({ id }) => id),
    [user.id],
  )
  const assistants = messages.filter((message) => message.type === "assistant")
  assert.equal(assistants.length, requests.length)

  const notes = messages.filter((message) => message.type === "synthetic")
  assert.equal(notes.length, plugin?.autoResume ? 1 : 0)
  if (plugin?.autoResume) {
    const note = notes[0]?.text
    assert.ok(note?.trim(), "A recovery note appears in the transcript")
    if (plugin.message) assert.equal(note, plugin.message)
    const continuation = journal[1]?.body
    assert.ok(isChatCompletionBody(continuation), "The retry sent a Chat Completions request")
    assert.ok(
      continuation.messages.some(({ role, content }) => role === "user" && content === prompt),
      "The retry carries the original user prompt",
    )
    assert.ok(
      continuation.messages.some(({ content }) => content === note),
      "The retry carries the note shown in the transcript",
    )
  }

  const streamedPart = channel === "content" ? "text" : "reasoning"
  const sample = fixture?.sample ?? sentence
  for (const [index, assistant] of assistants.entries()) {
    const parts = assistant.content ?? []
    if (requests[index] === "disconnected" || !plugin || fixture) {
      assert.ok(
        parts.some(({ type, text }) => type === streamedPart && text?.includes(sample)),
        `OpenCode received the expected ${streamedPart} sample`,
      )
    }
    if (requests[index] === "disconnected") {
      assert.equal(assistant.error?.type, "aborted")
      assert.ok(
        !parts.some(({ text }) => text?.includes(finished)),
        "Cancellation precedes the completion marker",
      )
    } else {
      assert.equal(assistant.finish, "stop")
      assert.ok(
        parts.some(({ type, text }) => type === "text" && text === answer),
        "OpenCode received the final answer",
      )
    }
  }
  openCode.markPassed()
}

for (const scenario of scenarios) {
  test(scenario.name, { timeout: 40_000 }, (t) => verify(t, scenario))
}

for (const compaction of ["success", "failure"] as const) {
  test(
    compaction === "success"
      ? "continues only after the session is compacted"
      : "resumes from the original context if compaction fails",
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
        (await session.messages()).find(
          ({ type, status }) =>
            type === "compaction" && status === (succeeded ? "completed" : "failed"),
        ),
      )
      if (succeeded) {
        assert.equal(checkpoint.summary, compacted)
        await waitFor("the recovered answer", t.signal, async () => {
          const messages = await session.messages()
          if (
            messages.some(
              ({ type, time, content }) =>
                type === "assistant" &&
                time?.completed &&
                content?.some(({ text }) => text === recovered),
            ) &&
            (await session.info()).outcome === "succeeded"
          )
            return true
          return undefined
        })
      } else {
        await waitFor(
          "recovery after failed compaction",
          t.signal,
          async () => simulator.requests().length === 3 || undefined,
        )
      }

      const journal = simulator.requests()
      assert.equal(journal.length, 3)
      assert.equal(journal[0]?.response.interruptReason, "client aborted")
      assert.equal(journal[1]?.response.status, succeeded ? 200 : 400)
      assert.ok(
        JSON.stringify(journal[1]?.body).includes(prompt),
        "The summarizer saw the original task",
      )
      assert.ok(
        !JSON.stringify(journal[1]?.body).includes(customNote),
        "The continuation note was held until after compaction",
      )
      const notes = (await session.messages()).filter(({ type }) => type === "synthetic")
      assert.deepEqual(
        notes.map(({ text }) => text),
        [customNote],
      )
      if (succeeded) {
        assert.ok(
          JSON.stringify(journal[2]?.body).includes(JSON.stringify(compacted).slice(1, -1)),
          "The retry reads the completed checkpoint",
        )
        assert.ok(
          JSON.stringify(journal[2]?.body).includes(customNote),
          "The retry reads the recovery note",
        )
      }
      openCode.markPassed()
    },
  )
}

for (const compact of [false, true]) {
  test(
    `recovery finishes before previously queued input (compaction: ${compact})`,
    { timeout: 40_000 },
    async (t) => {
      const simulator = await startSimulator({
        compaction: compact ? "success" : undefined,
        seedUsage: compact ? 18_000 : 8_192,
        recover: true,
        holdRecovery: true,
        holdAfterLoop: true,
        deltas: splitIntoDeltas(fixtureText(getReasoningFixture("unattended-fresh-prompt")), 256),
        latencyMs: 20,
      })
      t.after(() => simulator.close())
      const app = await launchOpenCode(t, {
        providerURL: simulator.baseURL,
        plugin: { autoResume: true, compactBeforeResume: true },
        automaticCompaction: false,
        hideQueueAdmission: true,
      })
      const session = await app.createSession()
      await session.prompt("Establish context usage before recovery.")
      await waitFor(
        "the seed request to finish",
        t.signal,
        async () => (await session.info()).outcome === "succeeded" || undefined,
      )
      const original = await session.prompt(prompt)
      const queuedText = "Run this only after the interrupted task finishes."
      const queued = await session.prompt(queuedText, { delivery: "queue", resume: false })
      assert.ok((await session.inbox()).some(({ id }) => id === queued.id))
      const held = await simulator.waitForHeld()
      const during = simulator.requests()
      const recoveryRequest = during.at(-1)
      assert.ok(JSON.stringify(recoveryRequest?.body).includes(recoveryMessage))
      assert.ok(!JSON.stringify(recoveryRequest?.body).includes(queuedText))
      assert.ok((await session.inbox()).some(({ id }) => id === queued.id))
      assert.ok(!(await session.messages()).some(({ id }) => id === queued.id))
      simulator.release(held.id)
      await waitFor(
        "the queued prompt to be delivered",
        t.signal,
        async () =>
          simulator.requests().some(({ body }) => JSON.stringify(body).includes(queuedText)) ||
          undefined,
      )

      const requests = simulator.requests()
      const recoveryIndex = requests.findIndex(({ body }) =>
        JSON.stringify(body).includes(recoveryMessage),
      )
      const queuedIndex = requests.findIndex(({ body }) =>
        JSON.stringify(body).includes(queuedText),
      )
      assert.equal(recoveryIndex, compact ? 3 : 2)
      assert.ok(queuedIndex > recoveryIndex)
      assert.ok(
        (await session.messages()).some(({ id }) => id === `msg_doom_loop_recovery_${original.id}`),
      )
      app.markPassed()
    },
  )
}

test(
  "unattended recovery: a fresh prompt compacts and continues",
  { timeout: 40_000 },
  async (t) => {
    const fixture = getReasoningFixture("unattended-fresh-prompt")
    const capture = process.env.UNATTENDED_REASONING_CAPTURE
    const reasoning = capture ? readFileSync(capture, "utf8") : fixtureText(fixture)
    const simulator = await startSimulator({
      compaction: "success",
      holdAfterLoop: true,
      deltas: splitIntoDeltas(reasoning, 256),
      latencyMs: 8,
    })
    t.after(() => simulator.close())
    const app = await launchOpenCode(t, {
      providerURL: simulator.baseURL,
      plugin: { autoResume: true, compactBeforeResume: true },
    })
    const session = await app.createSession()
    const user = await session.prompt(prompt)
    await waitFor(
      "the continuation to succeed",
      t.signal,
      async () =>
        (simulator.requests().length === 3 && (await session.info()).outcome === "succeeded") ||
        undefined,
    )
    assert.deepEqual(
      simulator.requests().map(({ response }) => response.interruptReason ?? "completed"),
      ["client aborted", "completed", "completed"],
    )
    const messages = await session.messages()
    assert.ok(
      messages.some(
        ({ id, type, status }) =>
          type === "compaction" &&
          status === "completed" &&
          id === `msg_doom_loop_compaction_${user.id}`,
      ),
    )
    assert.ok(
      messages.some(
        ({ type, id }) => type === "synthetic" && id === `msg_doom_loop_recovery_${user.id}`,
      ),
    )
    app.markPassed()
  },
)

test(
  "unattended recovery: repeated loops after tool progress and without intervening tools",
  { timeout: 40_000 },
  async (t) => {
    const fixture = getReasoningFixture("unattended-after-recovery")
    const simulator = await startSimulator({
      modelID: qwen.id,
      compaction: "success",
      afterCompaction: "loop-after-tool",
      holdAfterLoop: true,
      deltas: splitIntoDeltas(fixtureText(fixture), 256),
      latencyMs: 8,
    })
    t.after(() => simulator.close())
    const app = await launchOpenCode(t, {
      providerURL: simulator.baseURL,
      automaticCompaction: false,
      providerPackage: ollamaPackage,
      model: qwen,
      plugin: { autoResume: true, compactBeforeResume: true },
    })
    const session = await app.createSession()
    const user = await session.prompt(prompt)
    await waitFor(
      "three checkpoints and a successful final continuation",
      t.signal,
      async () =>
        (simulator.requests().length === 8 && (await session.info()).outcome === "succeeded") ||
        undefined,
    )
    assert.deepEqual(
      simulator.requests().map(({ response }) => response.interruptReason ?? "completed"),
      [
        "client aborted",
        "completed",
        "completed",
        "client aborted",
        "completed",
        "client aborted",
        "completed",
        "completed",
      ],
    )

    const messages = await session.messages()
    const checkpoints = messages.filter(
      ({ type, status }) => type === "compaction" && status === "completed",
    )
    const continuations = messages.filter(
      ({ type, id }) => type === "synthetic" && id.startsWith("msg_doom_loop_recovery_"),
    )
    assert.ok(
      messages.some(({ content }) =>
        content?.some((part) => part.type === "tool" && part.state?.status === "completed"),
      ),
      "The first continuation completed a tool call",
    )
    const recoveryIDs = [user.id, `${user.id}_2`, `${user.id}_3`]
    assert.deepEqual(
      checkpoints.map(({ id }) => id),
      recoveryIDs.map((id) => `msg_doom_loop_compaction_${id}`),
    )
    assert.deepEqual(
      continuations.map(({ id }) => id),
      recoveryIDs.map((id) => `msg_doom_loop_recovery_${id}`),
    )
    app.markPassed()
    assert.deepEqual(
      simulator
        .requests()
        .map(({ body }) => (body as { reasoning_effort?: string }).reasoning_effort),
      [undefined, undefined, "low", undefined, undefined, "low", undefined, "low"],
    )
    assert.ok(JSON.stringify(simulator.requests()[2]?.body).includes(recoveryMessage))
  },
)

for (const providerPackage of [
  "@opencode/ai/providers/openai-compatible",
  "aisdk:@ai-sdk/openai-compatible",
]) {
  test(
    `reasoning on the wire during recovery (${providerPackage})`,
    { timeout: 40_000 },
    async (t) => {
      const fixture = getReasoningFixture("repeated-clean-build-plan")
      const marker = "DOOM_LOOP_REASONING_WIRE_MARKER_73F9"
      const latePhrase = "But to be thorough, let me do a clean build."
      const reasoning = `${marker}\n\n${fixtureText(fixture)}`
      const simulator = await startSimulator({
        channel: "reasoning",
        compaction: "success",
        holdAfterLoop: true,
        deltas: splitIntoDeltas(reasoning, 256),
        latencyMs: 12,
      })
      t.after(() => simulator.close())
      const app = await launchOpenCode(t, {
        providerURL: simulator.baseURL,
        providerPackage,
        plugin: { autoResume: true, compactBeforeResume: true, message: customNote },
      })
      const session = await app.createSession()
      await session.prompt(prompt)
      await waitFor("the recovered answer", t.signal, async () => {
        return (
          (await session.messages()).some(
            ({ type, time, content }) =>
              type === "assistant" &&
              time?.completed &&
              content?.some(({ text }) => text === recovered),
          ) || undefined
        )
      })

      const requests = simulator.requests()
      assert.deepEqual(
        requests.map(({ response }) => response.interruptReason ?? "completed"),
        ["client aborted", "completed", "completed"],
      )
      const messages = await session.messages()
      const interrupted = messages.find(({ error }) => error?.type === "aborted")
      const storedReasoning =
        interrupted?.content?.find(({ type }) => type === "reasoning")?.text ?? ""
      assert.ok(
        storedReasoning.includes(marker),
        "OpenCode stored the marker in the interrupted reasoning",
      )
      assert.ok(
        storedReasoning.includes(latePhrase),
        "OpenCode stored reasoning near the interruption",
      )
      assert.ok(
        messages.some(({ type, status }) => type === "compaction" && status === "completed"),
      )
      const summaryRequest = JSON.stringify(requests[1]?.body)
      const continuationRequest = JSON.stringify(requests[2]?.body)
      assert.ok(summaryRequest.includes(prompt), "The summary request contains the original task")
      assert.ok(
        continuationRequest.includes(JSON.stringify(compacted).slice(1, -1)),
        "The continuation reads the checkpoint",
      )
      assert.ok(
        continuationRequest.includes(customNote),
        "The continuation reads the recovery note",
      )
      for (const phrase of [marker, latePhrase]) {
        assert.ok(
          !summaryRequest.includes(phrase),
          "The summary request omits the interrupted reasoning",
        )
        assert.ok(
          !continuationRequest.includes(phrase),
          "The continuation request omits the interrupted reasoning",
        )
      }
      t.diagnostic(
        "Interrupted reasoning was stored in the transcript and omitted from both provider requests.",
      )
      app.markPassed()
    },
  )
}

for (const compact of [true, false]) {
  test(
    `restores the same active OpenCode goal ${compact ? "after forced compaction" : "below the compaction gate"}`,
    { timeout: 40_000 },
    async (t) => {
      const simulator = await startSimulator({
        modelID: qwen.id,
        compaction: compact ? "success" : undefined,
        seedUsage: compact ? undefined : 8192,
        recover: true,
        holdAfterLoop: true,
        holdRecovery: true,
      })
      t.after(() => simulator.close())
      const app = await launchOpenCode(t, {
        providerURL: simulator.baseURL,
        providerPackage: ollamaPackage,
        model: qwen,
        plugin: { autoResume: true, compactBeforeResume: true },
      })
      const session = await app.createSession()
      const objective = "Verify the deterministic recovery checkpoint."
      if (!compact) {
        await session.prompt("Establish low context usage before setting the goal.")
        await waitFor(
          "the seed prompt to finish",
          t.signal,
          async () => (await session.info()).outcome === "succeeded" || undefined,
        )
      }
      await session.goalCommand(objective)
      const before = await session.goal()
      assert.equal(before?.status, "active")
      assert.equal(before.objective, objective)
      await waitFor(
        "the goal's first provider stream to be interrupted",
        t.signal,
        async () =>
          simulator.requests()[compact ? 0 : 1]?.response.interruptReason === "client aborted" ||
          undefined,
      )
      try {
        await waitFor(
          "compaction and the original goal to resume",
          t.signal,
          async () =>
            (simulator.requests().length >= 3 && (await session.goal())?.status === "active") ||
            undefined,
        )
      } catch (error) {
        const current = await session.goal()
        assert.equal(
          current?.status,
          "active",
          `The original goal must resume. OpenCode reported: ${current?.reason}`,
        )
        throw error
      }
      const after = await session.goal()
      assert.equal(after?.id, before.id)
      assert.equal(after?.objective, objective)
      assert.equal(after?.status, "active")
      const messages = await session.messages()
      assert.equal(
        messages.some(({ type, status }) => type === "compaction" && status === "completed"),
        compact,
      )
      const continuation = JSON.stringify(simulator.requests()[2]?.body)
      assert.ok(
        continuation.includes(objective),
        "The resumed request still carries the original goal",
      )
      if (compact)
        assert.ok(
          continuation.includes(JSON.stringify(compacted).slice(1, -1)),
          "The resumed request reads the checkpoint",
        )
      app.markPassed()
      assert.ok(
        continuation.includes(recoveryMessage),
        "An active goal gets the same first-step nudge",
      )
      assert.deepEqual(
        simulator
          .requests()
          .map(({ body }) => (body as { reasoning_effort?: string }).reasoning_effort),
        [undefined, undefined, "low"],
      )
    },
  )
}

test("leaves an OpenCode goal paused after a manual stop", { timeout: 40_000 }, async (t) => {
  const simulator = await startSimulator({
    deltas: ["Inspecting the current state before choosing the next step."],
    holdAfterLoop: true,
  })
  t.after(() => simulator.close())
  const app = await launchOpenCode(t, {
    providerURL: simulator.baseURL,
    plugin: { autoResume: true, compactBeforeResume: true },
  })
  const session = await app.createSession()
  await session.goalCommand("Verify a manual stop leaves the goal paused.")
  await waitFor(
    "the active goal request",
    t.signal,
    async () =>
      (simulator.requests().length === 1 && (await session.goal())?.status === "active") ||
      undefined,
  )
  await session.interrupt()
  await waitFor(
    "the manually paused goal",
    t.signal,
    async () => (await session.goal())?.status === "paused" || undefined,
  )
  await delay(quietPeriodMs, undefined, { signal: t.signal })
  assert.equal((await session.goal())?.status, "paused")
  assert.deepEqual(
    simulator.requests().map(({ response }) => response.interruptReason),
    ["client aborted"],
  )
  assert.ok(!(await session.messages()).some(({ type }) => type === "compaction"))
  app.markPassed()
})

for (const { tokens, compact } of [
  { tokens: 8192, compact: false },
  { tokens: 18000, compact: true },
]) {
  test(
    `forced compaction gate at ${tokens} of 32768 context tokens`,
    { timeout: 40_000 },
    async (t) => {
      const simulator = await startSimulator({
        seedUsage: tokens,
        recover: true,
        holdAfterLoop: true,
        compaction: compact ? "success" : undefined,
      })
      t.after(() => simulator.close())
      const app = await launchOpenCode(t, {
        providerURL: simulator.baseURL,
        automaticCompaction: false,
        plugin: { autoResume: true, compactBeforeResume: true },
      })
      const session = await app.createSession()
      await session.prompt("Establish context usage for the next turn.")
      await waitFor(
        "the seed request to finish",
        t.signal,
        async () => (await session.info()).outcome === "succeeded" || undefined,
      )
      await session.prompt(prompt)
      await waitFor(
        "the resumed answer",
        t.signal,
        async () =>
          (await session.messages()).some(
            ({ content, time }) =>
              time?.completed && content?.some(({ text }) => text === recovered),
          ) || undefined,
      )
      const messages = await session.messages()
      const checkpoints = messages.filter(
        ({ type, status }) => type === "compaction" && status === "completed",
      )
      assert.equal(checkpoints.length, compact ? 1 : 0)
      assert.deepEqual(
        simulator.requests().map(({ response }) => response.interruptReason ?? "completed"),
        compact
          ? ["completed", "client aborted", "completed", "completed"]
          : ["completed", "client aborted", "completed"],
      )
      app.markPassed()
    },
  )
}

test("recovers an edited user prompt after a committed revert", { timeout: 40_000 }, async (t) => {
  const simulator = await startSimulator({ recover: true, holdAfterLoop: true, seedUsage: 1000 })
  t.after(() => simulator.close())
  const app = await launchOpenCode(t, {
    providerURL: simulator.baseURL,
    automaticCompaction: false,
    plugin: { autoResume: true },
  })
  const session = await app.createSession()
  const original = await session.prompt("Original prompt to be replaced.")
  await waitFor(
    "first prompt to finish",
    t.signal,
    async () => (await session.info()).outcome === "succeeded" || undefined,
  )
  const abandoned = await session.prompt("Abandoned queued prompt.", {
    resume: false,
    delivery: "queue",
  })
  assert.ok(
    (await session.inbox()).some(({ id }) => id === abandoned.id),
    "The abandoned prompt is queued",
  )
  await session.stageRevert(original.id)
  await session.commitRevert()
  assert.deepEqual(await session.inbox(), [], "The revert clears the abandoned input")
  const edited = await session.prompt("Edited prompt; resume this task if interrupted.")
  await waitFor(
    "edited prompt to recover",
    t.signal,
    async () =>
      (simulator.requests().length === 3 && (await session.info()).outcome === "succeeded") ||
      undefined,
  )
  const messages = await session.messages()
  assert.ok(
    messages.some(
      ({ type, id }) => type === "synthetic" && id === `msg_doom_loop_recovery_${edited.id}`,
    ),
  )
  assert.ok(!messages.some(({ id }) => id === original.id))
  assert.equal(simulator.requests()[1]?.response.interrupted, true)
  app.markPassed()
})
