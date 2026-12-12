# Claude integration (MCP server)

> OpenCode is the primary host for OpenCodeRAG (plugin, TUI, Web UI — see
> the [README](../ReadMe.md)). This page is the secondary integration: the
> same tools, served to Claude over MCP.

`opencode-rag mcp` is a local **stdio** MCP server. Any MCP client can spawn
it — this page covers Claude specifically: Claude Code (terminal, VS Code,
Desktop Code tab), Claude Desktop (chat app), and what does *not* apply to
the claude.ai web app.

## What the server exposes to Claude

| Surface | Details |
|---|---|
| Tools | `search_semantic`, `get_file_skeleton`, `find_usages`, `describe_image`, plus `make_decision` when `decision.enabled` is true |
| Server instructions | Short "when to use which tool" guidance, returned in `initialize` — Claude Code surfaces it to the model up front (tool search), so the core search tool is also marked `anthropic/alwaysLoad` and loads without a search round-trip |
| Skills over MCP | The `opencode-rag` skill (and `make-decision` when enabled) served via `skills/list` / `skills/get` with a SHA-256 manifest, files read as `skill://…` MCP resources. In Claude Code the skill is invoked as `/opencode-rag:opencode-rag` (server name `: ` skill name) |
| Tasks | `describe_image` is task-capable (`taskSupport: "optional"`): clients that augment the call get a pollable task handle (`tasks/get`), all others get the identical synchronous result |
| Elicitation | Describing a file **outside the workspace** first asks the user (form elicitation) when the client declared the elicitation capability — the file is about to leave the machine for the vision provider. Declining cancels the call; clients without elicitation keep the previous behaviour |
| `server/discover` | Answers the 2026 probe honestly with the supported protocol versions (`2025-11-25` and below), capabilities, and instructions |

The quirk tools (`recall_quirks`, `add_quirk`, `update_quirk`, `delete_quirk`)
remain OpenCode-plugin-only and are **not** served over MCP.

## Prerequisites

- The workspace must be indexed once (`opencode-rag index`); otherwise
  `search_semantic` reports an empty index. The server reads the same
  layered config as the plugin (`.opencode/opencode-rag.json` + global).
- The `opencode-rag` binary on `PATH`: globally installed package
  (`npm install -g opencode-rag-plugin`), or run from a clone after
  `npm run build` with an absolute path to `dist/cli/index.js`.

## Claude Code

Project scope (shared via the repo's committed `.mcp.json` — Claude Code
asks for approval the first time it sees it):

```bash
claude mcp add --transport stdio --scope project opencode-rag -- opencode-rag mcp
```

Equivalent `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "opencode-rag": {
      "command": "opencode-rag",
      "args": ["mcp"],
      "env": {}
    }
  }
}
```

User scope (available in every project):

```bash
claude mcp add --transport stdio --scope user opencode-rag -- opencode-rag mcp
```

Verify with `claude mcp list` / `claude mcp get opencode-rag`, or `/mcp`
inside a session. Notes:

- Claude Code sets `CLAUDE_PROJECT_DIR` in the spawned server's
  environment; the server resolves the workspace from it, so it indexes
  the project you launched Claude Code in even if the process cwd differs.
- MCP skills require Claude Code **v2.1.331+** and a supporting plan/setup
  (Pro/Max/Ultra by default; Team/Enterprise need the org setting). Type
  `/` and pick `opencode-rag:opencode-rag`, or just ask Claude to search
  the codebase — the tools work regardless of skill availability.
- Long `describe_image` calls: Claude Code auto-backgrounds calls running
  past two minutes on its own; server-side Tasks additionally let a
  task-aware client poll instead of blocking.
- Troubleshooting: `claude --debug=mcp`, and prefer the installed binary
  over `npx …` — a slow cold start (>3 s) makes Claude Code skip the
  newer-protocol probe, which also hides MCP skills.

## Claude Desktop (chat app)

Add the server to `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "opencode-rag": {
      "command": "opencode-rag",
      "args": ["mcp"],
      "env": {}
    }
  }
}
```

With an uninstalled clone, use the absolute Node entry point instead:
`"command": "node"`, `"args": ["/absolute/path/to/OpenCodeRAG/dist/cli/index.js", "mcp"]`,
and restart Claude Desktop. Tools and `skill://` resources work in the
chat app; Skills over MCP loading itself is a Claude Code feature.

## claude.ai (web)

Not applicable: claude.ai connectors are remote HTTP servers, and this
server is a local stdio process bound to one workspace's index. Use
Claude Code or Claude Desktop on the machine that holds the index.

## Protocol notes (2026-07-28 readiness)

The server negotiates **2025-11-25** (the TypeScript SDK 1.x line). The
2026-07-28 stateless revision (no `initialize` handshake, `server/discover`,
per-request `_meta`, Tasks as an extension) is implemented by MCP TypeScript
SDK **2.0**, which is not yet published on npm — so the sharp edges are
covered on the 2025 wire instead:

- `server/discover` is already answered (honest version list) so 2026
  clients fall back deterministically instead of timing out.
- Skills carry the 2026 wire shape (`resultType`, `ttlMs`, `cacheScope`,
  digests); Tasks use the SDK's experimental task kernel with the same
  poll-by-handle model the extension keeps.
- `tools/list` order is the registration order (deterministic), as the
  2026 spec recommends for client/prompt caching.

When SDK 2.0 lands, the upgrade is confined to `src/mcp/server.ts` +
`src/mcp/skills.ts`: the tool registrations and skill content stay, the
handshake/discover/extension wiring moves into the SDK.

Deliberately not implemented: **File Uploads** (still experimental, client
rollout pending upstream — `describe_image` takes a path today),
**MCP Apps** (no hosted UI in a stdio server; the Web UI is separate), and
OAuth/Enterprise Managed Auth (a local stdio process has no auth surface).
