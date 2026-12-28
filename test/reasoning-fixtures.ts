import { readFileSync } from "node:fs"
import { longDeliberation } from "./synthetic-reasoning.ts"

export type ReasoningFixture = (
  | { file: string; generator?: never }
  | { file?: never; generator: "long-deliberation" }
) & {
  id: string
  description: string
  sample: string
  expected: "interrupt" | "complete"
  source?: "synthetic"
  leadInCharacters?: number
  length?: number
}

const fixtureDirectory = new URL("./fixtures/reasoning/", import.meta.url)
export const reasoningFixtures: readonly ReasoningFixture[] = JSON.parse(
  readFileSync(new URL("catalog.json", fixtureDirectory), "utf8"),
)

export function getReasoningFixture(id: string): ReasoningFixture {
  const fixture = reasoningFixtures.find((entry) => entry.id === id)
  if (!fixture)
    throw new Error(
      `Unknown fixture "${id}". Available: ${reasoningFixtures.map((entry) => entry.id).join(", ")}`,
    )
  return fixture
}

export function fixtureText(fixture: ReasoningFixture): string {
  if (fixture.generator === "long-deliberation") return longDeliberation(fixture.length)
  const captured = readFileSync(new URL(fixture.file, fixtureDirectory), "utf8").trimEnd()
  if (!fixture.leadInCharacters) return captured

  // A reproducible lead-in exercises the rolling window without copying unrelated reasoning.
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 "
  let state = 1977
  const prefix = Array.from({ length: fixture.leadInCharacters }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return alphabet[Math.floor((state * alphabet.length) / 2 ** 32)]
  }).join("")
  return prefix + "\n\n" + captured
}

export function splitIntoDeltas(text: string, width: number): string[] {
  const deltas: string[] = []
  for (let offset = 0; offset < text.length; offset += width) {
    deltas.push(text.slice(offset, offset + width))
  }
  return deltas
}
