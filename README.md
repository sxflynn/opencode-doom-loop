# OpenCode doom-loop detector

The detector interrupts a turn after four consecutive copies of a text fragment. It checks streamed answer text and reasoning separately, normalizes whitespace, and looks for fragments of 20–400 characters in the latest 4,000 characters. In reasoning, it also interrupts when the same pair of adjacent prose sentences recurs four times within that window, even if the text between pairs changes. Already displayed output stays in the conversation.

Set `autoResume: true` in the plugin entry to recover after an interruption. With compaction disabled, the plugin recovers once per newly delivered user prompt. When the detector successfully interrupts, it adds a continuation note and takes one more attempt on the same task. The note asks the assistant to build on the progress already made, take the next step that advances the task, or briefly report completion or a blocker. Without compaction, a second detected loop stops the session. Normal completion, manual stops, and provider errors do not trigger recovery. Goal-generated turns can recover when forced compaction is enabled. Queued user messages remain queued while the interrupted task recovers. When compaction is needed for a user turn, the recovery note is staged before compaction wakes the inbox. If that checkpoint fails, OpenCode can still deliver the note and attempt recovery from the original context. Newer steering input takes precedence. After a server reload, recovery is available once a new user prompt is delivered. A committed conversation revert clears obsolete recovery state. At the next primary request, the plugin checks OpenCode's active context to recover the delivered user/goal prompt if needed; newer steering input still takes precedence. Ineligible recoveries log the specific reason (missing tracking, replaced prompt, pending input, or an exhausted one-recovery limit).

## Install from GitHub

Use OpenCode 2. Add `github:sxflynn/opencode-doom-loop#main` to the `plugins` array in your OpenCode config, or install it globally:

```sh
opencode plugin add 'github:sxflynn/opencode-doom-loop#main'
```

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

### Compact before continuing

Add both settings to the plugin entry's `options` to run OpenCode's built-in compaction after a detected loop.

```json
{
  "autoResume": true,
  "compactBeforeResume": true
}
```

The plugin interrupts the stream, waits for it to stop, requests a checkpoint, and sends the continuation note after OpenCode finishes the summary. The retry reads the checkpoint and the recent conversation OpenCode keeps. If compaction fails or is cancelled, the plugin skips the automatic continuation. With compaction enabled, every detected loop can trigger another checkpoint and continuation on the same user prompt, even when no tools ran between loops.

Compaction on recovery is off by default. Enabling it adds a summary request on each eligible recovery, regardless of the session's size. The summarizer can still read a long transcript, so the biggest reduction is in the following request. OpenCode uses its configured compaction model and retention settings. [OpenCode compaction](https://opencode.ai/docs/compaction/)

## Run the tests

With Node.js 24 LTS or later, install the development dependencies and run the unit tests.

```sh
npm ci
npm test
```

### Replay captured Qwen reasoning

```sh
npm run test:fixtures
```

The Qwen fixtures preserve the reasoning text visible in OpenCode screenshots. The suite labels scripted text and synthetic lead-ins separately. All replays supply their own stream chunk boundaries because the screenshots didn't capture provider chunks or token IDs.

| Fixture | What it's testing | Current result |
| --- | --- | --- |
| [Repeated deliberation](test/fixtures/reasoning/repeated-deliberation.txt) | The model repeats the same sentence, sometimes followed by an extra clause. | Interrupts |
| [Late deliberation](test/fixtures/reasoning/catalog.json) | The same real excerpt follows a 33,961-character synthetic lead-in. | Interrupts |
| [Progress summary](test/fixtures/reasoning/progress-summary.txt) | The model starts listing concrete findings and a blocker. | Completes |
| [Alternating deliberation](test/fixtures/reasoning/alternating-deliberation.txt) | Two versions of the same stalled plan alternate. | Interrupts |
| [Rephrased tool plan](test/fixtures/reasoning/rephrased-tool-plan.txt) | The model repeatedly announces a tool call and changes the surrounding wording. | Interrupts |
| [Late rephrased tool plan](test/fixtures/reasoning/catalog.json) | The same captured tool-plan loop follows a 51,531-character synthetic lead-in. | Interrupts |
| [Repeated status with progress](test/fixtures/reasoning/repeated-status-with-progress.txt) | A scripted status sentence repeats while the findings keep changing. | Completes |
| [Rephrased diagnosis plan](test/fixtures/reasoning/rephrased-diagnosis-plan.txt) | Two joined excerpts show Qwen repeatedly promising to write a diagnosis and start the fix. | Interrupts |
| [Output-budget deliberation](test/synthetic-reasoning.ts) | Generated 137,661-character turn that revisits the same decisions without acting. | Interrupts |
| [Repeated clean-build plan](test/fixtures/reasoning/repeated-clean-build-plan.txt) | Exact live reasoning from a loop that triggered a checkpoint and continuation. | Interrupts |
| [Repeated subagent and probe plan](test/fixtures/reasoning/repeated-subagent-probe-plan.txt) | Qwen repeatedly decides to delegate research and launch a probe, then reconsiders. | Interrupts |
| [Repeated audio-probe handoff](test/fixtures/reasoning/repeated-audio-probe-handoff.txt) | Useful probe analysis gives way to repeated plans to delegate the same work. | Interrupts |

The output shows each expected result, where three different chunk sizes interrupted or completed, and which detector matched. To replay one fixture:

```sh
node --test --test-name-pattern=late-deliberation test/reasoning-fixtures.test.ts
```

To add a capture, save the reasoning text under `test/fixtures/reasoning/` and add its expected result and a short sample to the [catalog](test/fixtures/reasoning/catalog.json).

Doom Loop requests a checkpoint when the last completed primary model step used at least **50%** of the selected model’s effective context window. Below that, recovery resumes directly. If a usable token measurement or model limit is unavailable, Doom Loop requests a checkpoint as a fallback. OpenCode’s own automatic compaction follows its normal policy.

If Doom Loop interrupted an active OpenCode goal, recovery resumes that same goal through OpenCode’s native goal command, after a checkpoint when one is needed. The native continuation starts the goal again and carries the recovery instruction for its first model request. A goal that was already paused, or was replaced during compaction, is left alone.

### Nudge the first recovery request toward action

The recovery instruction asks for one concrete next action, one targeted check if evidence is missing, or a brief report if the task is finished or blocked. An existing custom `message` still overrides the default instruction. When the selected model is Qwen4 under the `ollama` provider, the first primary request carrying the recovery instruction uses low reasoning effort. Compaction, goal review, and subsequent model steps keep their usual effort.

### Detect long-range reasoning loops

The plugin checks streamed reasoning for multiple recurring sentences even when the surrounding wording changes. The rule requires repeat evidence and has no time or output-length cutoff.

### Compare long-range sentence recurrence

```sh
npm run experiment:recurring-sentences
```

The experiment shows what the earlier rules detect and what the long-range rule adds. The long-range rule finds three distinct sentences recurring at least four times each, across at least three 8,000-character blocks of the latest 24,000 characters. It reports the character offset reached by either detector. Pass a plain-text local capture after `--` to include it as an expected interruption. The comparison is separate from the regular tests and uses the same long-range detector as the plugin.

### Run OpenCode integration tests

The integration tests also require OpenCode 2 on your PATH. Set `OPENCODE_TEST_BIN` to use a specific executable or `OPENCODE_TEST_PLUGIN` to test an unpacked release.

```sh
npm run test:integration
```

The tests launch real OpenCode against a local [aimock](https://github.com/CopilotKit/aimock) server with an isolated config and temporary project. They check normal completion with the plugin disabled, cancellation of both reasoning and answer streams, one successful recovery carrying the original prompt and recovery note, and a second loop that stops without a third request. Three tests also replay captured Qwen text, covering the progress summary and both late-stream loops. Compaction tests verify that a successful checkpoint reaches the continuation request and a failed summary leaves the session stopped. The tests verify client-initiated disconnects in aimock’s request journal and check OpenCode’s session API. Failed tests print the path to the OpenCode log. The simulator uses scripted SSE chunks and requires no model or API key.

### Compare another OpenCode 2 plugin

```sh
npm run test:competitors -- opencode-loop-recover@0.2.4
npm run test:competitors -- opencode-loop-recover@0.2.4 --options '{"mode":"cut","bufferChars":65536}'
npm run test:competitors -- /absolute/path/to/another-plugin
```

The comparison starts an isolated server for each plugin and replays the same captured and scripted reasoning fixtures plus an answer-text loop. It prints the expected outcome, each plugin's pass or fail, and any recovery it observes. A candidate mismatch exits nonzero after displaying the whole comparison. The Doom Loop baseline enables automatic continuation. The candidate uses its defaults unless you pass `--options`. The suite reports recovery separately from detection. This command stays outside `npm test` and the regular integration suite.

Use a version or commit to make package selection reproducible. A package spec is installed into the isolated OpenCode test profile. Local paths load directly. Only run plugin code you trust. The simulator uses fixed text, chunk boundaries, and pacing. OpenCode still processes events asynchronously. Failed harness runs retain server logs under `tmp/competitor-runs/`.

### Check what compaction sends to the model

```sh
node --test --test-name-pattern='reasoning on the wire' test/opencode.integration.test.ts
```

This test replays the captured clean-build loop with a unique marker and checks the request bodies OpenCode sends to the simulator. It verifies that the interrupted reasoning stays in the transcript while both the summary request and the continuation omit it. The summary still receives the original task, and the continuation receives the completed checkpoint and recovery note. The test covers both OpenCode's native OpenAI-compatible route and the AI SDK route.

### Reproduce an unattended stop

Two synthetic reasoning fixtures match the character lengths of captured interruptions. The full session captures are kept out of Git. The integration tests check both a fresh prompt and a second interruption after a successful recovery and tool call.

The fresh-prompt case represents the loop before the later manual stop. Replay a local capture in that case by setting `UNATTENDED_REASONING_CAPTURE` to its plain-text file and passing `--test-name-pattern='unattended recovery: a fresh prompt'` to the Node test runner.

The repeated-loop case verifies three checkpoints and continuations on one prompt. It covers a loop after a successful tool call and another loop before any tool runs.

### Run the simulator manually

```sh
npm run simulate -- --list-fixtures
npm run simulate -- --fixture repeated-deliberation --port 8765
```

Point an OpenAI-compatible provider at `http://127.0.0.1:8765/v1` with model `loop`. Omit `--fixture` for the built-in scripted loop. Use `--channel content` to stream the loop as answer text, or `--channel reasoning` to use Ollama's reasoning field. Add `--recover` to return a normal answer after the first request, or `--compact` to serve a checkpoint between the loop and the recovered reply.

This plugin adapts the example posted by `opencodejr[bot]` in bronger's OpenCode 2 feature request. That request follows Heinrich-XIAO's earlier report, and neriousy documented the `resume: false` option used to return control to the user. [OpenCode issue #65603](https://github.com/anomalyco/opencode/issues/65603) · [Original plugin example](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563) · [Earlier issue #12716](https://github.com/anomalyco/opencode/issues/12716) · [Maintainer follow-up](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7478835671)

## Development checks

Run `npm ci` to install the pinned development tools. `npm run check` runs strict
TypeScript checking, Oxlint, the Oxfmt check, Fallow, and the unit and replay tests.
TypeScript checks the plugin and test sources without emitting JavaScript.
`erasableSyntaxOnly` requires syntax compatible with Node's type stripping.

- `npm run format` applies Oxfmt to the source and tool configs.
- `npm run analyze` checks dead code and complexity. Existing complexity findings
  are recorded in `.fallow-health-baseline.json`. The gate rejects new findings,
  and entries should be removed or tightened when their functions improve.
- `npm run test:integration` runs the separate OpenCode integration suite.
