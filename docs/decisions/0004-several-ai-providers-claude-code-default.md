# 4. Several AI providers, with Claude Code as the default

## Context

The AI report turns the captured steps, errors, failed requests, environment and the tester's own words into a bug report in the team's template (`server/src/ai.js`). Users differ in what they can use: some have a Claude plan but no API key, some have an OpenAI or Gemini key, and some cannot send data off their computer.

## Decision

`server/src/ai.js` supports six providers behind one `call()` method:

- **Claude Code** (default, `provider: 'claude-code'`). The server runs the local `claude` CLI in print mode, with no tools, no MCP servers and no saved session, in an empty temporary folder. It uses the user's Claude plan, with no API key.
- **Anthropic** through its SDK, loaded only when used (`import('@anthropic-ai/sdk')`).
- **OpenAI, Google Gemini, OpenRouter and Ollama** through one OpenAI-compatible adapter (`kind: 'openai'`). Gemini uses Google's OpenAI-compatible endpoint; Ollama uses its local `/v1`.

All providers get the same system prompt and the same built prompt (`buildPrompt`).

## Alternatives considered

- One hard-wired provider. The provider table and the migration from the older Anthropic-only setting (`saved.provider === 'api'`) show the code started that way and moved on.
- A separate client per vendor. Using the OpenAI-compatible format for four providers avoids that.

## Consequences

- Users can pick by cost and privacy. Ollama keeps everything on the computer.
- Running Claude Code without tools cut the prompt from about 14k to about 650 tokens (commit aa2c3af).
- The CLI is an interface BugSnap does not control. Older versions reject newer flags, so the server drops any unknown optional flag and retries, and asks for `claude update` if a required one is missing (`OPTIONAL_CLI_FLAGS`, `callCli`, commit 8868918).
- One prompt for every model means quality varies by provider. The code does not tune prompts per model.
- The report text goes to whichever provider is chosen, after the server's redaction pass (`server/src/redact.js`).
