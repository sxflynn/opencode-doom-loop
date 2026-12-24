# OpenCode doom-loop detector

The detector interrupts a turn after four consecutive copies of a text fragment. It checks streamed answer text and reasoning separately, normalizes whitespace, and looks for fragments of 20–400 characters in the latest 4,000 characters. Already displayed output stays in the conversation.

Set `autoResume: true` in the plugin entry to recover once per newly delivered user prompt. When the detector successfully interrupts, it adds a continuation note and takes one more attempt on the same task. The note asks the assistant to build on the progress already made, take the next step that advances the task, or briefly report completion or a blocker. A second detected loop stops the session. Normal completion, manual stops, provider errors, and goal-generated messages do not grant another retry. A newer queued user prompt takes precedence. After a server reload, recovery is available once a new user prompt is delivered.

## Install locally

Use OpenCode 2 and point your global `opencode.json` at the absolute path to this checkout.

```json
{
  "plugins": [
    { "package": "/absolute/path/to/opencode-doom-loop" }
  ]
}
```

The default configuration stops when it detects a loop. To enable one automatic continuation or customize detection, use the options in the [example config](doom-loop-text/opencode.jsonc). With automatic continuation off, `message` queues a note for the next manual continuation. With it on, `message` overrides the default note.

If you already use the detector from `opencode-config`, replace that entry with this one so OpenCode loads one copy. Run `opencode reload` to apply the change. [OpenCode plugin loading](https://opencode.ai/docs/build/plugins/#load)

## Run the tests

With Node.js 24 LTS or later, install the development dependencies and run the unit tests.

```sh
npm ci
npm test
```

The integration tests also require OpenCode 2 on your PATH. Set `OPENCODE_TEST_BIN` to use a specific executable or `OPENCODE_TEST_PLUGIN` to test an unpacked release.

```sh
npm run test:integration
```

The tests launch real OpenCode against a local [aimock](https://github.com/CopilotKit/aimock) server with an isolated config and temporary project. They check normal completion with the plugin disabled, cancellation of both reasoning and answer streams, one successful recovery carrying the original prompt and recovery note, and a second loop that stops without a third request. The tests verify client-initiated disconnects in aimock’s request journal and check OpenCode’s session API. Failed tests print the path to the OpenCode log. The simulator uses scripted SSE chunks and requires no model or API key.

### Run the simulator manually

```sh
npm run simulate -- --port 8765
```

Point an OpenAI-compatible provider at `http://127.0.0.1:8765/v1` with model `loop`. Use `--channel content` to stream the loop as answer text, or `--channel reasoning` to use Ollama's reasoning field. Add `--recover` to return a normal answer on the second and subsequent requests.

This plugin adapts the example posted by `opencodejr[bot]` in bronger's OpenCode 2 feature request. That request follows Heinrich-XIAO's earlier report, and neriousy documented the `resume: false` option used to return control to the user. [OpenCode issue #65603](https://github.com/anomalyco/opencode/issues/65603) · [Original plugin example](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563) · [Earlier issue #12716](https://github.com/anomalyco/opencode/issues/12716) · [Maintainer follow-up](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7478835671)
