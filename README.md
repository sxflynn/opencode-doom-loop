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

Run the detector and recovery tests without inference.

```sh
node --test doom-loop-text/*.test.ts
```

### Test with a simulated inference server

Run the real OpenCode CLI against a deterministic, local OpenAI-compatible streaming endpoint. Python 3 and OpenCode 2 are the only requirements; no model or API key is needed.

```sh
python3 doom-loop-text/simulator.py --control  # expect normal completion without the plugin
python3 doom-loop-text/simulator.py            # expect cancellation with the plugin
python3 doom-loop-text/simulator.py --channel content  # test ordinary answer text instead
python3 doom-loop-text/simulator.py --recover  # expect interruption and one successful continuation
python3 doom-loop-text/simulator.py --repeat   # expect two interruptions and no third request
```

The simulator sends the same sentence in small SSE chunks. It would normally finish after 20 repetitions, but the detector should interrupt after four. The stop-only check requires both the plugin's stop message and a disconnected HTTP stream before the normal completion marker. OpenCode uses a temporary project and isolated config, data, cache, and state directories. The script prints the log directory and returns a nonzero exit code on failure. Run from a regular terminal if your execution sandbox blocks listening on localhost.

The recovery checks keep a real OpenCode server running across the interruption and submit exactly one user prompt through its API. They require two provider requests, the original prompt and recovery note in the second request, one synthetic message attributed to the original prompt, and the expected final session outcome. `--recover` completes with `SIMULATOR_RECOVERED`; `--repeat` checks that a second doom loop is interrupted without a third inference request.

To run just the fake API for manual experiments, use `python3 doom-loop-text/simulator.py --serve --port 8765` and point an OpenAI-compatible provider at `http://127.0.0.1:8765/v1` with model `loop`.

This plugin adapts the example posted by `opencodejr[bot]` in bronger's OpenCode 2 feature request. That request follows Heinrich-XIAO's earlier report, and neriousy documented the `resume: false` option used to return control to the user. [OpenCode issue #65603](https://github.com/anomalyco/opencode/issues/65603) · [Original plugin example](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563) · [Earlier issue #12716](https://github.com/anomalyco/opencode/issues/12716) · [Maintainer follow-up](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7478835671)
