import assert from "node:assert/strict"
import test from "node:test"
import { readOptions, scanDelta } from "./detector.ts"

const options = readOptions({})
const unit = "Try the same approach again."

test("detects a loop across irregular chunks and whitespace", () => {
  const repeated = [unit, "\n", unit, " ", unit, "\t\n", unit, "\n"].join("")
  let tail = ""
  for (let offset = 0; offset < repeated.length; offset += 7) {
    const result = scanDelta(tail, repeated.slice(offset, offset + 7), options)
    if (result.length) {
      assert.ok(offset + 7 >= repeated.length)
      return
    }
    tail = result.tail
  }
  assert.fail("Loop was missed")
})

test("detects a loop before unrelated text in one large delta", () => {
  assert.ok(scanDelta("", (unit + " ").repeat(4) + "An unrelated ending.", options).length)
})

test("lets varied output and below-threshold repetition through", () => {
  assert.equal(scanDelta("", unit.repeat(3), options).length, 0)
  assert.equal(
    scanDelta(
      "",
      "First inspect the logs, then compare the output against the expected result.",
      options,
    ).length,
    0,
  )
})

test("allows the largest detectable units across a full retained window", () => {
  const custom = readOptions({ window: 200, minUnit: 100, maxUnit: 100, repeats: 2 })
  const chunk = unit.padEnd(100, "z")
  assert.equal(scanDelta(scanDelta("", chunk, custom).tail, chunk, custom).length, 100)
})

test("rejects unsafe and unreachable settings", () => {
  for (const custom of [
    { repeats: 0 },
    { minUnit: 60, window: 100 },
    { maxUnit: 9000 },
    { message: "  " },
  ]) {
    assert.throws(() => readOptions(custom))
  }
})

test("requires explicit auto-resume opt-in", () => {
  assert.equal(readOptions({}).autoResume, false)
  assert.equal(readOptions({ autoResume: true }).autoResume, true)
  assert.throws(() => readOptions({ autoResume: "true" }))
})
