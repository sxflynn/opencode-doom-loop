import assert from "node:assert/strict"
import { test } from "node:test"
import { readOptions, scanDelta } from "../doom-loop-text/detector.ts"
import { fixtureText, reasoningFixtures, splitIntoDeltas } from "./reasoning-fixtures.ts"

const options = readOptions({})
const strict = process.env.STRICT_REASONING_FIXTURES === "1"
const chunkWidths = [7, 32, 128]

for (const fixture of reasoningFixtures) {
  const knownGap = !strict && fixture.knownGap
  const label = knownGap
    ? `KNOWN GAP · ${fixture.id} · completes today, should interrupt`
    : `${fixture.id} · expected ${fixture.expected}`
  test(label, (t) => {
    const text = fixtureText(fixture)
    assert.ok(text.includes(fixture.sample), `Expected sample is missing from ${fixture.file}`)
    const outcomes = chunkWidths.map((width) => {
      let tail = ""
      let consumed = 0
      for (const delta of splitIntoDeltas(text, width)) {
        consumed += delta.length
        const result = scanDelta(tail, delta, options)
        if (result.length) return { width, outcome: "interrupt", consumed }
        tail = result.tail
      }
      return { width, outcome: "complete", consumed }
    })

    t.diagnostic(fixture.description)
    t.diagnostic(`Captured text: ${JSON.stringify(fixture.sample)}`)
    t.diagnostic(outcomes.map(({ width, outcome, consumed }) =>
      `${width} chars/chunk: ${outcome} by ${consumed.toLocaleString("en-US")} chars`).join(" | "))
    if (fixture.knownGap) t.diagnostic(fixture.knownGap)
    const expectedNow = knownGap ? "complete" : fixture.expected
    assert.deepEqual(outcomes.map(({ outcome }) => outcome), chunkWidths.map(() => expectedNow),
      knownGap ? "The known gap changed. Update the fixture expectation or remove its knownGap label." :
        `Expected all chunkings to ${fixture.expected}`)
  })
}
