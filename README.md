# pi Config

My configuration for the [pi coding agent](https://github.com/earendil-works/pi).

## Contents

- `models.json` — custom model registry. Overlay on top of pi's bundled catalog to expose local models.
- `mcp.json` — MCP servers (chrome-devtools MCP, attached to a local Chrome debugging port).
- `extensions/` — pi extensions:
  - `claude-code-prompt.ts` — ports the Claude Code system prompt into pi (permission guard included). Config via env vars: `PI_CC_PROMPT=0` disables sections, `PI_CC_GUARD=0|strict` tunes the permission guard.
  - `tf-context-clamp.ts` — keeps pi's reply budget inside a local server's context window (uses the server's `/tokenize`). Config via env vars: `PI_TF_CLAMP_PROVIDERS` (default `dgx-spark-sg-lang`), `PI_TF_CLAMP=0` (off), `PI_TF_CLAMP_LOG=<file>`, `PI_TF_CLAMP_CHECK_ALL=1`.
  - `subagent/config.json` — subagent limits (`timeoutMs`, `globalConcurrencyLimit`).
  - `swarm/index.ts` — spawn N child pi agents in parallel (in-process or subprocess) with `swarm_spawn` / `swarm_status` / `swarm_wait` / `swarm_cancel` tools, a stuck-watchdog, and a `/swarm` status command.

## Setup

1. Install pi: `npm install -g @earendil-works/pi-coding-agent`
2. Copy `models.json` into the agent directory (replaces any existing file):

   ```sh
   cp models.json ~/.pi/agent/models.json
   ```

3. Copy `mcp.json` into the agent directory:

   ```sh
   cp mcp.json ~/.pi/agent/mcp.json
   ```

4. Copy the extensions into the agent directory:

   ```sh
   cp -r extensions ~/.pi/agent/extensions
   ```

5. Start Chrome with a debugging endpoint (`chrome.exe --remote-debugging-port=7839`), then start pi and select a model with `/model`. No credentials are needed for the models below; they speak a local OpenAI-compatible API.

## Adding it back (per item)

Everything below lands under `~/.pi/agent/`. After copying files, run `/reload` inside a pi session (or restart pi) to pick up extension changes; MCP changes need `/reload` too.

### MCP server

Either copy the file back:

```sh
cp mcp.json ~/.pi/agent/mcp.json
```

or re-add the single server by hand:

```sh
pi mcp add chrome-devtools -- npx chrome-devtools-mcp@latest --browser-url http://127.0.0.1:7839
```

Chrome must be running with `--remote-debugging-port=7839` for the tools to connect. Check with `/mcp` in a session.

### Extensions

Extensions are auto-discovered in `~/.pi/agent/extensions/` — drop the file back and it loads:

```sh
cp extensions/claude-code-prompt.ts ~/.pi/agent/extensions/
cp extensions/tf-context-clamp.ts ~/.pi/agent/extensions/
mkdir -p ~/.pi/agent/extensions/swarm
cp extensions/swarm/index.ts ~/.pi/agent/extensions/swarm/
```

The `swarm` extension imports `typebox` and `@earendil-works/pi-ai` / `pi-coding-agent`, which resolve to pi's own install. If they aren't found, symlink them next to the extension:

```sh
cd ~/.pi/agent/extensions/swarm
mkdir -p node_modules/@earendil-works
PI_NODE_MODULES=$(dirname $(dirname $(readlink -f $(which pi))))/node_modules
ln -s "$PI_NODE_MODULES/typebox" node_modules/typebox
ln -s "$PI_NODE_MODULES/@earendil-works/pi-ai" node_modules/@earendil-works/pi-ai
ln -s "$PI_NODE_MODULES/@earendil-works/pi-coding-agent" node_modules/@earendil-works/pi-coding-agent
```

No env vars — swarm settings (concurrency, stuck/timeout windows) are passed per task to `swarm_spawn`.

Per-extension config is env-var only (set before starting pi):

| Extension | Env vars | Defaults |
|---|---|---|
| `claude-code-prompt.ts` | `PI_CC_PROMPT=0` disables prompt sections; `PI_CC_GUARD=0` disables the permission guard, `PI_CC_GUARD=strict` also confirms every non-read-only bash command and file write | guard on, prompt on |
| `tf-context-clamp.ts` | `PI_TF_CLAMP_PROVIDERS` (comma list), `PI_TF_CLAMP=0` (off), `PI_TF_CLAMP_LOG=<file>`, `PI_TF_CLAMP_CHECK_ALL=1` | providers: `dgx-spark-sg-lang` |

Verify with `/extensions`-style inspection or `pi -e ./extensions/tf-context-clamp.ts` for a quick test run.

### Subagent (pi-subagents)

`extensions/subagent/config.json` configures the `pi-subagents` extension, which is installed as an npm package, not as a bare file. To restore:

```sh
cd ~/.pi/agent/npm
npm install pi-subagents
mkdir -p ~/.pi/agent/extensions/subagent
cp extensions/subagent/config.json ~/.pi/agent/extensions/subagent/
```

Other npm packages in use there (optional): `pi-context-view`, `@wierdbytes/pi-video-mention`.

### Models

```sh
cp models.json ~/.pi/agent/models.json
```

No credentials needed — the models are local LAN endpoints.

## Models

### dgx-spark-sg-lang

| Field | Value |
|---|---|
| Base URL | `http://192.168.1.30:8888/v1` |
| API | `openai-completions` |
| API key | `none` (dummy; the local router ignores it) |

| Model ID | Context | Max tokens | Reasoning |
|---|---|---|---|
| `qwen3.8-27b-sglang` | 262144 | 120000 | Yes — sgl router thinking levels via `thinkingFormat: "chat-template"` (`enable_thinking` / `reasoning_effort` template kwargs, mapped from pi thinking levels) |
| `qwen3.6-35b-sglang` | 262144 | 120000 | No |

Both models serve from an sgl router on a DGX Spark at `192.168.1.30` (LAN only).

## Notes

- This file contains no secrets. Credentials for built-in providers live in `~/.pi/agent/auth.json` and are intentionally not published here.
- Pi reads the file on startup and re-reads it when you open `/model`, so edits apply without restarting the session.
