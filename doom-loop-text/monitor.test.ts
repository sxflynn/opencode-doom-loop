import assert from "node:assert/strict"
import { test } from "node:test"
import { readOptions } from "./detector.ts"
import { createLoopMonitor } from "./monitor.ts"

test("an old assistant stream cannot recover a newer user prompt", () => {
  const monitor = createLoopMonitor(readOptions({}))
  const delta = { sessionID: "session", messageID: "assistant", channel: "reasoning" as const, ordinal: 0 }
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
