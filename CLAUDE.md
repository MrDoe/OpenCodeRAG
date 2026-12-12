# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

The imported `AGENTS.md` is the canonical source for architecture, known gotchas, resource-lifecycle rules, testing, and release. Keep project knowledge there, not here. The notes below only add to it for Claude Code.

## Commands

- Single test file: `node --import tsx --test src/__tests__/path/to/file.test.ts`
- Single test by name: add `--test-name-pattern="<regex>"`
- `npm test` excludes `integration.test.ts`, `src/__tests__/plugin.test.ts`, and `src/__tests__/watcher/integration.test.ts`. Those run under `npm run test:integration`.
- Type-check the frontend separately: `npm run typecheck:ui` (`src/web/ui/tsconfig.json`)
- Run the CLI from source: `npm run cli -- <command>` (entry point is `src/cli/index.ts`)

## Claude Code notes

- The core OpenCodeRAG tools (`search_semantic`, `get_file_skeleton`, `find_usages`, `describe_image`, and `make_decision` when enabled) are also served to Claude Code by this repo's `.mcp.json` (`opencode-rag mcp`, approve it in `/mcp`) as `mcp__opencode-rag__*` tools, plus the `/opencode-rag:opencode-rag` MCP skill. The quirk tools remain OpenCode-plugin-only — in Claude Code, use Grep/Glob/Read for those workflows. See [doc/claude.md](doc/claude.md).
- Releases need a clean working tree, and creating the GitHub release publishes to npm. Run `release:*` only when the user asks.
