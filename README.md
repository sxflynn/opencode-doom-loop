# OpenCode doom-loop detector

## Problem

OpenCode can get stuck repeating reasoning or output.

## Solution

The plugin interrupts repetitive turns. Optional recovery resumes the task before queued messages.

## How to install

Use OpenCode 2:

```sh
opencode plugin add 'github:sxflynn/opencode-doom-loop#main'
opencode reload
```

For a local checkout, use its absolute path instead of the GitHub target in your config.

## Configuration

The plugin stops on a loop by default. Set `autoResume` to retry. Set `compactBeforeResume` to compact when context reaches 50%. See the [example config](doom-loop-text/opencode.jsonc).

## Development

Use Node.js 24 or later.

```sh
npm ci
npm run check
npm run test:integration
```

Run `npm run format` to format the code. Adapted from the [original plugin example](https://github.com/anomalyco/opencode/issues/65603#issuecomment-7083789563).
