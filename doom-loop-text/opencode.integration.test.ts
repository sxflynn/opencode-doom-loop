import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { finished, recovered, sentence, startSimulator } from "./simulator.ts"

const prompt = "Doom-loop integration test. Please respond."
const recoveryNote = "Continue the user’s original task from the progress already made. " +
  "Your last response was interrupted after it repeated itself. " +
  "Take the next concrete step that advances the task. " +
  "If the task is complete or you’re blocked, briefly report the result or blocker and stop."
const pluginPath = fileURLToPath(new URL("../", import.meta.url))
const executable = process.env.OPENCODE_TEST_BIN || "opencode"

type Mode = "control" | "stop" | "recover" | "repeat"
type Message = {
  id: string
  type: string
  time?: { completed?: number }
  finish?: string
  error?: { type?: string }
  content?: unknown
  metadata?: { promptID?: string }
}

async function until<T>(description: string, check: () => Promise<T | undefined>) {
  const deadline = performance.now() + 15_000
  do {
    const value = await check()
    if (value !== undefined) return value
    await delay(50)
  } while (performance.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

async function verify(t: TestContext, mode: Mode, channel: "reasoning_content" | "content" = "reasoning_content") {
  const simulator = await startSimulator({ channel, recover: mode === "recover" })
  t.after(() => simulator.close())
  const root = await mkdtemp(join(tmpdir(), "doom-loop-check-"))
  const project = join(root, "project")
  const log = join(root, "server.log")
  let passed = false
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCODE_")))
  env.HOME = root
  for (const key of ["CONFIG", "DATA", "STATE", "CACHE"]) {
    env[`XDG_${key}_HOME`] = join(root, key.toLowerCase())
  }
  const password = randomBytes(24).toString("hex")
  env.OPENCODE_PASSWORD = password
  env.OPENCODE_SERVER_PASSWORD = password
  await mkdir(project)
  const autoResume = mode === "recover" || mode === "repeat"
  await writeFile(join(project, "opencode.json"), JSON.stringify({
    model: "simulator/loop",
    providers: {
      simulator: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: simulator.baseURL, apiKey: "fake" },
        models: { loop: { name: "Deterministic loop", limit: { context: 32768, output: 4096 } } },
      },
    },
    plugins: mode === "control" ? [] : [{ package: pluginPath, options: { autoResume } }],
  }))

  const child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], {
    cwd: project,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => { output += chunk })
  }
  let spawnError: Error | undefined
  child.once("error", (error) => { spawnError = error })
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const ensureRunning = () => {
    if (spawnError) throw new Error(`Could not launch OpenCode using ${executable}`, { cause: spawnError })
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`OpenCode exited early (${child.exitCode ?? child.signalCode})`)
    }
  }

  try {
    const baseURL = await until("the OpenCode server to start", async () => {
      ensureRunning()
      return /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1]
    })
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

    async function api<T>(path: string, body?: object) {
      ensureRunning()
      const response = await fetch(baseURL + path, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", Authorization: authorization },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error(`${path} returned ${response.status}: ${await response.text()}`)
      const result = await response.json() as { data: T }
      return result.data
    }

    const session = await api<{ id: string }>("/api/session", {
      title: "Doom-loop integration check",
      agent: "build",
      model: { providerID: "simulator", id: "loop" },
      location: { directory: project },
    })
    const path = `/api/session/${session.id}`
    const user = await api<Message>(`${path}/prompt`, { text: prompt })
    const succeeds = mode === "control" || mode === "recover"
    const outcome = succeeds ? "succeeded" : "interrupted"
    const results = {
      control: ["finished"],
      stop: ["disconnected"],
      recover: ["disconnected", "finished"],
      repeat: ["disconnected", "disconnected"],
    }[mode]
    const readMessages = () => api<Message[]>(`${path}/message?order=asc&limit=100`)
    await until(`${mode} to produce ${results.length} terminal turn(s)`, async () => {
      const messages = await readMessages()
      const assistants = messages.filter((message) => message.type === "assistant")
      const info = await api<{ outcome?: string }>(path)
      assert.ok(simulator.requests.length <= results.length, "Unexpected provider request")
      if (simulator.requests.length === results.length &&
          simulator.requests.every(({ result }) => result !== undefined) &&
          assistants.length === results.length && assistants.every((message) => message.time?.completed) &&
          info.outcome === outcome) return true
      return undefined
    })

    // Keep the server live briefly so a second recovery would show up as another request.
    if (mode === "repeat") await delay(500)
    assert.deepEqual(simulator.requests.map(({ result }) => result), results)
    const messages = await readMessages()
    assert.deepEqual(messages.filter((message) => message.type === "user").map(({ id }) => id), [user.id])
    const assistants = messages.filter((message) => message.type === "assistant")
    const last = assistants.at(-1)!
    const notes = messages.filter((message) => message.type === "synthetic")
    assert.equal(notes.length, autoResume ? 1 : 0)
    if (autoResume) {
      assert.equal(notes[0].metadata?.promptID, user.id)
      const continuation = JSON.stringify(simulator.requests[1].messages)
      assert.ok(continuation.includes(prompt), "The original prompt is present on retry")
      assert.ok(continuation.includes(recoveryNote), "The exact recovery note is present on retry")
    }
    if (mode === "control") assert.ok(JSON.stringify(last.content).includes(sentence))
    if (succeeds) {
      assert.equal(last.finish, "stop")
      assert.ok(JSON.stringify(last.content).includes(mode === "recover" ? recovered : finished))
    }
    for (const assistant of succeeds ? assistants.slice(0, -1) : assistants) {
      assert.equal(assistant.error?.type, "aborted")
      assert.ok(!JSON.stringify(assistant.content).includes(finished))
    }
    const stops = [...output.matchAll(/\[doom-loop-text\] stopped .* after repeated (reasoning|text)/g)]
      .map((match) => match[1])
    assert.deepEqual(stops, Array.from({ length: results.filter((result) => result === "disconnected").length },
      () => channel === "content" ? "text" : "reasoning"))
    passed = true
  } finally {
    child.kill("SIGTERM")
    const force = setTimeout(() => child.kill("SIGKILL"), 3000)
    try {
      await closed
    } finally {
      clearTimeout(force)
    }
    if (passed) {
      await rm(root, { recursive: true, force: true })
    } else {
      await writeFile(log, output)
      t.diagnostic(`OpenCode log: ${log}`)
    }
  }
}

test("streams reasoning and completes with the plugin disabled", { timeout: 40_000 }, (t) => verify(t, "control"))
test("interrupts repeated reasoning and closes the provider stream", { timeout: 40_000 }, (t) => verify(t, "stop"))
test("interrupts repeated answer text and closes the provider stream", { timeout: 40_000 }, (t) => verify(t, "stop", "content"))
test("recovers once with the original prompt and recovery note", { timeout: 40_000 }, (t) => verify(t, "recover"))
test("stops a second loop without another recovery request", { timeout: 40_000 }, (t) => verify(t, "repeat"))
