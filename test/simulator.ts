import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"

export const finished = "SIMULATOR_FINISHED"
export const recovered = "SIMULATOR_RECOVERED"
export const sentence = "I'm ending my response."

const fragments = ["I'm end", "ing my ", "response.", " "]

type Channel = "reasoning_content" | "reasoning" | "content"
type StreamResult = "finished" | "disconnected"
type ProviderMessage = { role?: string; content?: unknown }
type ProviderRequest = { messages: ProviderMessage[]; result?: StreamResult }

function frame(delta: Record<string, string>, finishReason: "stop" | null = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-simulator",
    object: "chat.completion.chunk",
    created: 0,
    model: "loop",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

function* deltas(channel: Channel, loop: boolean) {
  yield frame({ role: "assistant", content: "" })
  if (loop) {
    for (let repeat = 0; repeat < 20; repeat++) {
      for (const fragment of fragments) yield frame({ [channel]: fragment })
    }
  }
}

export async function startSimulator({
  channel = "reasoning_content",
  recover = false,
  intervalMs = 35,
  port = 0,
}: {
  channel?: Channel
  recover?: boolean
  intervalMs?: number
  port?: number
} = {}) {
  const requests: ProviderRequest[] = []

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({
        object: "list",
        data: [{ id: "loop", object: "model", created: 0, owned_by: "simulator" }],
      }))
      return
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }

    let body
    try {
      request.setEncoding("utf8")
      let text = ""
      for await (const chunk of request) text += chunk
      body = JSON.parse(text)
    } catch {
      response.writeHead(400).end("Expected a JSON request")
      return
    }
    if (body?.model !== "loop" || body.stream !== true || !Array.isArray(body.messages)) {
      response.writeHead(400).end("Expected model=loop, stream=true, and a messages array")
      return
    }

    const record: ProviderRequest = { messages: body.messages }
    requests.push(record)
    const loop = !recover || requests.length === 1
    const cancel = new AbortController()
    response.once("finish", () => { record.result = "finished" })
    response.once("close", () => {
      if (!response.writableFinished) record.result = "disconnected"
      cancel.abort()
    })
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    })
    try {
      for (const data of deltas(channel, loop)) {
        if (cancel.signal.aborted) return
        if (!response.write(data)) await once(response, "drain", { signal: cancel.signal })
        await delay(intervalMs, undefined, { signal: cancel.signal })
      }
      response.end(frame({ content: loop ? finished : recovered }) + frame({}, "stop") + "data: [DONE]\n\n")
    } catch (error) {
      if (!cancel.signal.aborted) throw error
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: Error) => response.destroy(error))
  })
  const listening = once(server, "listening")
  server.listen(port, "127.0.0.1")
  await listening
  const address = server.address()
  if (typeof address !== "object" || !address) throw new Error("Simulator has no TCP address")

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    },
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      channel: { type: "string", default: "reasoning_content" },
      port: { type: "string", default: "8765" },
      recover: { type: "boolean" },
    },
  })
  const { channel } = values
  if (channel !== "reasoning_content" && channel !== "reasoning" && channel !== "content") {
    throw new Error("--channel must be reasoning_content, reasoning, or content")
  }
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port > 65535) throw new Error("--port must be between 0 and 65535")
  const simulator = await startSimulator({ channel, port, recover: values.recover })
  console.log(`Simulator listening at ${simulator.baseURL} (model: loop)`)
  await Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")])
  await simulator.close()
}
