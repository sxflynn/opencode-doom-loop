import assert from "node:assert/strict"
import { test } from "node:test"
import { readOptions } from "../doom-loop-text/detector.ts"
import { createLoopMonitor } from "../doom-loop-text/monitor.ts"
import { fixtureText, reasoningFixtures, splitIntoDeltas } from "./reasoning-fixtures.ts"

const options = readOptions({})
const chunkWidths = [7, 32, 128]

for (const fixture of reasoningFixtures) {
  test(`${fixture.id} · expected ${fixture.expected}`, (t) => {
    const text = fixtureText(fixture)
    assert.ok(text.includes(fixture.sample), `Expected sample is missing from ${fixture.id}`)
    const outcomes = chunkWidths.map((width) => {
      const monitor = createLoopMonitor(options)
      let consumed = 0
      for (const delta of splitIntoDeltas(text, width)) {
        consumed += delta.length
        const result = monitor.observe({
          sessionID: "fixture",
          messageID: fixture.id,
          channel: "reasoning",
          ordinal: 0,
          text: delta,
        })
        if (result) return { width, outcome: "interrupt", consumed, detector: result.match.kind }
      }
      return { width, outcome: "complete", consumed }
    })

    t.diagnostic(fixture.description)
    t.diagnostic(
      `${fixture.source === "synthetic" ? "Scripted" : "Captured"} text: ${JSON.stringify(fixture.sample)}`,
    )
    t.diagnostic(
      outcomes
        .map(
          ({ width, outcome, consumed, detector }) =>
            `${width} chars/chunk: ${outcome} by ${consumed.toLocaleString("en-US")} chars${detector ? ` (${detector})` : ""}`,
        )
        .join(" | "),
    )
    assert.deepEqual(
      outcomes.map(({ outcome }) => outcome),
      chunkWidths.map(() => fixture.expected),
    )
  })
}
