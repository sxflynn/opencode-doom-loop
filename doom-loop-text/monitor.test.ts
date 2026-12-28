import assert from "node:assert/strict"
import { test } from "node:test"
import { readOptions } from "./detector.ts"
import { createLoopMonitor } from "./monitor.ts"

test("an old assistant stream cannot recover a newer user prompt", () => {
  const monitor = createLoopMonitor(readOptions({}))
  const delta = {
    sessionID: "session",
    messageID: "assistant",
    channel: "reasoning" as const,
    ordinal: 0,
  }
  const sentence = "I'm ending my response. "

  monitor.enqueue(delta.sessionID, "first")
  monitor.deliver(delta.sessionID, "first")
  assert.equal(monitor.observe({ ...delta, text: sentence }), undefined)
  monitor.enqueue(delta.sessionID, "second")
  monitor.deliver(delta.sessionID, "second")

  const loop = monitor.observe({ ...delta, text: sentence.repeat(3) })
  assert.ok(loop)
  assert.equal(monitor.reserveRecovery(loop), undefined)
})

test("repeated telemetry arguments inside fenced reasoning do not interrupt", () => {
  const pair = "    bytes_sent=bytes_sent,\n    bytes_requested=length,\n"
  const reasoning = [
    "Here is the old stream finalization code.",
    "```python",
    "if aborted:\n" + pair + "else:\n" + pair,
    "```",
    "Here is the rewritten helper.",
    "```python",
    "if interrupted:\n" + pair + "elif completed:\n" + pair,
    // The model is still writing this block.
  ].join("\n")
  for (const size of [1, 7, 32, reasoning.length]) {
    const monitor = createLoopMonitor(readOptions({}))
    const delta = {
      sessionID: "session",
      messageID: "assistant",
      channel: "reasoning" as const,
      ordinal: 0,
    }
    for (let offset = 0; offset < reasoning.length; offset += size) {
      assert.equal(
        monitor.observe({ ...delta, text: reasoning.slice(offset, offset + size) }),
        undefined,
      )
    }
  }
})

test("prose loops after a split fence still interrupt", () => {
  const monitor = createLoopMonitor(readOptions({}))
  const delta = {
    sessionID: "session",
    messageID: "assistant",
    channel: "reasoning" as const,
    ordinal: 0,
  }
  for (const text of ["~~", "~python\nvalue = 1\n", "~~~", "\n"]) {
    assert.equal(monitor.observe({ ...delta, text }), undefined)
  }
  const pair = [
    "I should rerun the focused verification now.",
    "The next useful action is to check the exact command.",
  ]
  const separators = ["First revision.", "Second revision.", "Third revision.", "Fourth revision."]
  const text = separators.map((separator) => [...pair, separator].join("\n")).join("\n")
  assert.equal(monitor.observe({ ...delta, text })?.match.kind, "sentence-pair")
})

test("consecutive copies of a fenced code block still interrupt", () => {
  const monitor = createLoopMonitor(readOptions({}))
  const delta = {
    sessionID: "session",
    messageID: "assistant",
    channel: "reasoning" as const,
    ordinal: 0,
  }
  const block = "```python\nprint('this whole code block repeats')\n```\n"
  assert.equal(monitor.observe({ ...delta, text: block.repeat(4) })?.match.kind, "periodic")
})
