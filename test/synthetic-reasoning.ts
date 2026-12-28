// A reproducible surrogate for a turn that exhausted its 32,000-token output
// budget without making a tool call. Length is measured in characters.
export function longDeliberation(length = 137_661) {
  const components = [
    "editor",
    "sidebar",
    "preview",
    "toolbar",
    "search panel",
    "inspector",
    "detail view",
    "outline",
  ]
  const triggers = [
    "refresh",
    "selection",
    "save",
    "resize",
    "filter",
    "navigation",
    "focus",
    "restore",
  ]
  const approaches = ["defer", "batch", "coalesce", "isolate", "guard", "serialize"]
  const promises = [
    "Let me implement it.",
    "I will verify with static checks.",
    "First I should explain the tradeoff.",
    "I can do the first edit next.",
    "Let me weigh the options again.",
    "Now I need to pick one.",
  ]
  let state = 1977
  function pick<T>(choices: readonly T[]) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return choices[Math.floor((state * choices.length) / 2 ** 32)]
  }
  let text = ""
  for (let step = 1; text.length < length; step++) {
    const component = pick(components)
    const trigger = pick(triggers)
    const alternative = pick(components)
    const event = pick(triggers)
    text +=
      `On pass ${step}, I am weighing whether to ${pick(approaches)} the ${trigger} ` +
      `in the ${component} or change the ${alternative} ${event} path. ` +
      `The ${component} may observe the ${event} before ${alternative} finishes its ${trigger}. ` +
      `I could ${pick(approaches)} ${event} in ${component} and trace ${trigger} past ${alternative}. ` +
      `${pick(promises)}\n\n`
  }
  return text.slice(0, length)
}
