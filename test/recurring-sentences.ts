import { readFileSync } from "node:fs"
import { fixtureText, reasoningFixtures } from "./reasoning-fixtures.ts"
import {
  createRecurringSentenceDetector,
  createSentencePairDetector,
  readOptions,
  scanDelta,
} from "../doom-loop-text/detector.ts"

function baseline(text: string) {
  const options = readOptions({})
  const scanSentences = createSentencePairDetector(options)
  let tail = ""
  for (let start = 0; start < text.length; start += 32) {
    const delta = text.slice(start, start + 32)
    const match = scanDelta(tail, delta, options)
    if (match.length || scanSentences(delta)) return Math.min(start + 32, text.length)
    tail = match.tail
  }
  return undefined
}

const cases = reasoningFixtures.map((fixture) => ({
  id: fixture.id,
  expected: fixture.expected,
  text: fixtureText(fixture),
}))
for (const path of process.argv.slice(2)) {
  cases.push({ id: "local capture", expected: "interrupt", text: readFileSync(path, "utf8") })
}

const results = cases.map(({ id, expected, text }) => {
  const current = baseline(text)
  const added = createRecurringSentenceDetector()(text)
  const firstMatch = Math.min(current ?? Infinity, added ?? Infinity)
  const actual = Number.isFinite(firstMatch) ? "interrupt" : "complete"
  return {
    fixture: id,
    expected,
    "earlier rules": current ?? "—",
    "new rule": added ?? "—",
    combined: actual === "interrupt" ? firstMatch : "complete",
    verdict: actual === expected ? "PASS" : "FAIL",
  }
})
console.table(results)
if (results.some(({ verdict }) => verdict === "FAIL")) process.exitCode = 1
