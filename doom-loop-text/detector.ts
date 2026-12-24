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
  if (typeof compactBeforeResume !== "boolean") throw new Error("[compactBeforeResume] expected a boolean")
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
    const limit = Math.min(options.maxUnit, Math.floor(Math.min(end, options.window) / options.repeats))
    for (let length = options.minUnit; length <= limit; length++) {
      if (text[end - 1] !== text[end - 1 - length]) continue
      if (hasCopies(text, end, length, options.repeats)) return { length, tail: "" }
    }
  }
  const keep = Math.min(options.window, options.maxUnit * options.repeats) - 1
  return { length: 0, tail: text.slice(-keep) }
}
