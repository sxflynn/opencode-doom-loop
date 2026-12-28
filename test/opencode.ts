import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

const checkout = fileURLToPath(new URL("../", import.meta.url))
const defaultModel = { providerID: "simulator", id: "loop" }

type TestOptions = {
  providerURL: string
  providerPackage?: string
  automaticCompaction?: boolean
  model?: { providerID: string; id: string }
  plugin?: Record<string, unknown> | undefined
  packageTarget?: string | undefined
  hideQueueAdmission?: boolean
}

type Message = {
  id: string
  type: string
  time?: { completed?: number }
  finish?: string
  error?: { type?: string }
  content?: { type: string; text?: string; state?: { status?: string } }[]
  text?: string
  status?: string
  summary?: string
}

export async function waitFor<T>(
  description: string,
  signal: AbortSignal,
  check: () => Promise<T | undefined>,
) {
  const deadline = performance.now() + 15_000
  do {
    signal.throwIfAborted()
    const value = await check()
    if (value !== undefined) return value
    await delay(50, undefined, { signal })
  } while (performance.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

export async function launchOpenCode(
  t: TestContext,
  {
    providerURL,
    providerPackage = "@opencode/ai/providers/openai-compatible",
    plugin,
    packageTarget,
    model = defaultModel,
    automaticCompaction,
    hideQueueAdmission,
  }: TestOptions,
) {
  const root = await mkdtemp(join(tmpdir(), "doom-loop-check-"))
  const project = join(root, "project")
  const log = join(root, "server.log")
  let output = ""
  let passed = false
  t.after(async () => {
    await stop()
    if (passed) {
      await rm(root, { recursive: true, force: true })
    } else {
      await writeFile(log, output)
      t.diagnostic(`OpenCode log: ${log}`)
    }
  })

  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCODE_")),
  )
  env.HOME = root
  for (const name of ["CONFIG", "DATA", "STATE", "CACHE"]) {
    env[`XDG_${name}_HOME`] = join(root, name.toLowerCase())
  }
  const password = randomBytes(24).toString("hex")
  env.OPENCODE_PASSWORD = password
  env.OPENCODE_SERVER_PASSWORD = password
  const executable = process.env.OPENCODE_TEST_BIN || "opencode"
  const pluginPath = packageTarget ?? resolve(process.env.OPENCODE_TEST_PLUGIN || checkout)
  const remote = packageTarget !== undefined && !packageTarget.startsWith("/")
  const wrapper = join(root, "test-plugin")
  if (hideQueueAdmission) {
    // Simulate an inbox item persisted before this plugin began observing events.
    await mkdir(wrapper)
    await writeFile(
      join(wrapper, "package.json"),
      JSON.stringify({ name: "queue-recovery-test", type: "module", exports: "./index.mjs" }),
    )
    await writeFile(
      join(wrapper, "index.mjs"),
      `
      import plugin from ${JSON.stringify(join(pluginPath, "doom-loop-text/index.ts"))}
      export default {
        ...plugin,
        setup(ctx) {
          return plugin.setup({
            ...ctx,
            event: {
              async *subscribe(options) {
                for await (const event of ctx.event.subscribe(options)) {
                  if (event.type === "session.inbox.enqueued" && event.data.item.delivery === "queue") continue
                  yield event
                }
              },
            },
          })
        },
      }
    `,
    )
  }
  const plugins =
    plugin === undefined
      ? []
      : [{ package: hideQueueAdmission ? wrapper : pluginPath, options: plugin }]
  await mkdir(project)
  await writeFile(
    join(project, "opencode.json"),
    JSON.stringify({
      model: `${model.providerID}/${model.id}`,
      providers: {
        [model.providerID]: {
          package: providerPackage,
          settings: { baseURL: providerURL, apiKey: "fake" },
          models: {
            [model.id]: { name: "Deterministic loop", limit: { context: 32768, output: 4096 } },
          },
        },
      },
      plugins: remote ? [] : plugins,
      compaction: automaticCompaction === undefined ? undefined : { auto: automaticCompaction },
    }),
  )

  if (remote) {
    await promisify(execFile)(executable, ["plugin", "add", pluginPath], {
      cwd: project,
      env,
      signal: t.signal,
      timeout: 90_000,
    })
    await writeFile(join(root, "config", "opencode", "opencode.json"), JSON.stringify({ plugins }))
  }

  const child = spawn(
    executable,
    ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"],
    {
      cwd: project,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk
    })
  }
  let spawnError: Error | undefined
  child.once("error", (error) => {
    spawnError = error
  })
  const closed = new Promise<void>((done) => child.once("close", () => done()))
  const stop = async () => {
    child.kill("SIGTERM")
    const force = setTimeout(() => child.kill("SIGKILL"), 3000)
    try {
      await closed
    } finally {
      clearTimeout(force)
    }
  }

  function ensureRunning() {
    if (spawnError)
      throw new Error(`Could not launch OpenCode using ${executable}`, { cause: spawnError })
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`OpenCode exited early (${child.exitCode ?? child.signalCode})`)
    }
  }

  const baseURL = await waitFor("the OpenCode server to start", t.signal, async () => {
    ensureRunning()
    return /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1]
  })
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

  async function request<T>(path: string, body?: object) {
    ensureRunning()
    const response = await fetch(baseURL + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: authorization },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(5000)]),
    })
    if (!response.ok)
      throw new Error(`${path} returned ${response.status}: ${await response.text()}`)
    if (response.status === 204) return undefined as T
    const result = (await response.json()) as { data: T; output?: T }
    return path.startsWith("/api/rpc/") ? (result.output as T) : result.data
  }

  return {
    async createSession() {
      const session = await request<{ id: string }>("/api/session", {
        title: "Doom-loop integration check",
        agent: "build",
        model,
        location: { directory: project },
      })
      const path = `/api/session/${session.id}`
      return {
        interrupt: () => request<void>(`${path}/interrupt`, { resume: false }),
        goalCommand: (text: string) => request<void>(`${path}/command`, { name: "goal", text }),
        goal: () =>
          request<{ id: string; objective: string; status: string; reason?: string } | null>(
            `/api/rpc/opencode.goal/get?location[directory]=${encodeURIComponent(project)}`,
            { input: { sessionID: session.id } },
          ),
        prompt: (text: string, options: { resume?: boolean; delivery?: "queue" } = {}) =>
          request<Message>(`${path}/prompt`, { text, ...options }),
        inbox: () => request<{ id: string }[]>(`${path}/inbox`),
        stageRevert: (messageID: string) =>
          request<unknown>(`${path}/revert/stage`, { messageID, files: false }),
        commitRevert: () => request<void>(`${path}/revert/commit`, {}),
        messages: () => request<Message[]>(`${path}/message?order=asc&limit=100`),
        wait: () => request<void>(`/api/experimental/session/${session.id}/wait`, {}),
        info: () => request<{ outcome?: string }>(path),
      }
    },

    markPassed() {
      passed = true
    },
  }
}
