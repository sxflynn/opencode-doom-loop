export type DetectorOptions = {
  window: number
  minUnit: number
  maxUnit: number
  repeats: number
}

function integer(name: string, value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`[${name}] expected an integer between ${min} and ${max}`)
  }
  return value
}

export function readOptions(options: Readonly<Record<string, unknown>>) {
  const window = integer("window", options.window, 4000, 2, 16384)
  const minUnit = integer("minUnit", options.minUnit, 20, 1, 1024)
  const maxUnit = integer("maxUnit", options.maxUnit, 400, minUnit, 1024)
  const repeats = integer("repeats", options.repeats, 4, 2, 32)
  if (maxUnit < minUnit || minUnit * repeats > window) {
    throw new Error("Thresholds require minUnit <= maxUnit and minUnit × repeats <= window")
  }
  const message = options.message
  if (message !== undefined && (typeof message !== "string" || !message.trim())) {
    throw new Error("[message] expected a non-blank string")
  }
  const autoResume = options.autoResume ?? false
  if (typeof autoResume !== "boolean") throw new Error("[autoResume] expected a boolean")
  const compactBeforeResume = options.compactBeforeResume ?? false
  if (typeof compactBeforeResume !== "boolean")
    throw new Error("[compactBeforeResume] expected a boolean")
  return { window, minUnit, maxUnit, repeats, message, autoResume, compactBeforeResume }
}

function hasCopies(text: string, end: number, length: number, repeats: number) {
  const unit = text.slice(end - length, end)
  for (let copy = 2; copy <= repeats; copy++) {
    if (!text.startsWith(unit, end - copy * length)) return false
  }
  return true
}

export function scanDelta(previous: string, delta: string, options: DetectorOptions) {
  const text = (previous + delta).replace(/\s+/g, " ")
  const firstEnd = Math.max(previous.length + 1, options.minUnit * options.repeats)
  // Check every new endpoint so detection is independent of stream chunk boundaries.
  for (let end = firstEnd; end <= text.length; end++) {
    const limit = Math.min(
      options.maxUnit,
      Math.floor(Math.min(end, options.window) / options.repeats),
    )
    for (let length = options.minUnit; length <= limit; length++) {
      if (text[end - 1] !== text[end - 1 - length]) continue
      if (hasCopies(text, end, length, options.repeats)) return { length, tail: "" }
    }
  }
  const keep = Math.min(options.window, options.maxUnit * options.repeats) - 1
  return { length: 0, tail: text.slice(-keep) }
}

type Sentence = { text: string; start: number }

function looksLikeProse(text: string, options: DetectorOptions) {
  return (
    text.length >= options.minUnit &&
    text.length <= options.maxUnit &&
    /^\p{L}/u.test(text) &&
    (text.match(/\p{L}+/gu)?.length ?? 0) >= 3
  )
}

export function createSentencePairDetector(options: DetectorOptions) {
  const pairs = new Map<string, number[]>()
  let position = 0
  let sentence: Sentence = { text: "", start: 0 }
  let previous: Sentence | undefined

  function append(text: string) {
    sentence.text = (sentence.text + text)
      .replace(/\s+/g, " ")
      .trimStart()
      .slice(0, options.maxUnit + 2)
  }

  function finishSentence(end: number) {
    const current = { ...sentence, text: sentence.text.trimEnd() }
    sentence = { text: "", start: end }
    // Empty fragments from blank lines and consecutive punctuation don't break a pair.
    if (!current.text) return false
    const first = previous
    previous = looksLikeProse(current.text, options) ? current : undefined
    if (!first || !previous || first.text === current.text) return false

    const earliest = end - options.window
    for (const [pair, starts] of pairs) {
      while ((starts[0] ?? Infinity) < earliest) starts.shift()
      if (!starts.length) pairs.delete(pair)
    }

    const key = JSON.stringify([first.text, current.text])
    const starts = pairs.get(key) ?? []
    if (first.start >= earliest) starts.push(first.start)
    pairs.set(key, starts)
    return starts.length >= options.repeats
  }

  return (delta: string) => {
    let offset = 0
    for (const { index } of delta.matchAll(/[.!?。！？\r\n]/gu)) {
      append(delta.slice(offset, index))
      offset = index + 1
      if (finishSentence(position + offset)) return true
    }
    append(delta.slice(offset))
    position += delta.length
    return false
  }
}

// Keep prose streaming immediately once a line can no longer open a fence.
export function createProseFilter() {
  let fence: string | undefined
  let prefix = ""
  let proseLine = false

  return (delta: string) => {
    let prose = ""
    for (const part of delta.matchAll(/[^\n]+|\n/gu)) {
      const text = part[0]
      if (text === "\n") {
        if (fence) {
          const closing = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/u.exec(prefix)?.[1]
          if (closing?.startsWith(fence)) fence = undefined
        } else if (!proseLine) {
          const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(prefix)?.[1]
          if (opening) {
            fence = opening
            // Break adjacency so a pair cannot span a code block.
            prose += "```"
          } else {
            prose += prefix
          }
        }
        prefix = ""
        proseLine = false
        prose += "\n"
      } else if (proseLine) {
        prose += text
      } else {
        prefix += text
        if (
          !fence &&
          !/^ {0,3}(?:`{0,2}|~{0,2})$/u.test(prefix) &&
          !/^ {0,3}(?:`{3}|~{3})/u.test(prefix)
        ) {
          prose += prefix
          prefix = ""
          proseLine = true
        }
      }
    }
    return prose
  }
}

const blockSize = 8_000
const longWindow = 3 * blockSize

export function createRecurringSentenceDetector() {
  const occurrences = new Map<string, number[]>()
  let position = 0
  let fragment = ""

  function finish(end: number) {
    const sentence =
      fragment.length > longWindow
        ? ""
        : fragment
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .trim()
            .replace(/\s+/g, " ")
    fragment = ""
    if (sentence.split(" ").length < 4) return false

    const offsets = occurrences.get(sentence) ?? []
    offsets.push(end)
    occurrences.set(sentence, offsets)
    let repeated = 0
    for (const [key, positions] of occurrences) {
      while ((positions[0] ?? Infinity) <= end - longWindow) positions.shift()
      if (!positions.length) occurrences.delete(key)
      if (positions.length < 4) continue
      const blocks = new Set(positions.map((offset) => Math.floor(offset / blockSize)))
      if (blocks.size >= 3 && ++repeated >= 3) return true
    }
    return false
  }

  return (delta: string): number | undefined => {
    for (const { 0: part, index } of delta.matchAll(/[^.!?\n]+|[.!?\n]/gu)) {
      if (part === "\n") {
        fragment = ""
      } else if (part === "." || part === "!" || part === "?") {
        const end = position + index + 1
        if (finish(end)) return end
      } else {
        // A sentence longer than the window cannot supply useful repeat evidence.
        fragment = (fragment + part).slice(0, longWindow + 1)
      }
    }
    position += delta.length
    return undefined
  }
}
