# OpenCode Plugin Integration

OpenCodeRAG integrates with OpenCode as a plugin, providing semantic code search, image description, experiential memory, and a local decision-model tool (tev1) directly within agent conversations.

## How the Plugin Works

The plugin (`src/plugin.ts`) registers several integration points with OpenCode:

### 1. General-Purpose Retrieval: `search_semantic`

The primary retrieval tool that any OpenCode agent can invoke to search the indexed codebase:

**Parameters:**

| Param | Required | Description |
|---|---|---|
| `query` | Yes | Narrow, specific search query |
| `pathHints` | No | Up to 10 path filters (e.g., `["src/auth/"]`) |
| `languageHints` | No | Up to 10 language filters (e.g., `["typescript"]`) |
| `fileExtensions` | No | Up to 10 dot-prefixed file extensions (e.g., `[".ts", ".py"]`) — hard filter on file suffix, case-insensitive |
| `topK` | No | Result count (1–25, default 10) |

**Returns:** Formatted markdown with file paths, line ranges, score, language, content preview, and descriptions for each relevant chunk.

### Specialized Agent Tools

For autonomous agent workflows, the plugin also registers smaller, focused tools that are more efficient than the general-purpose tool for specific tasks:

| Tool | Purpose | Args |
|------|---------|------|
| `get_file_skeleton` | Structural file overview via tree-sitter AST | `filePath` (req) |
| `find_usages` | Find all references to a symbol | `symbolName` (req), `pathHint?`, `topK?` |
| `describe_image` | Describe an image file with a vision model (live call) | `filePath` (req), `systemPrompt?` |
| `make_decision` | Classify/route/score short text with the local tev1 decision model (when `decision.enabled`) | `state` (req), `questions` (req) |

#### `search_semantic`
Conceptual code search — answers questions like *"How does authentication work?"* or *"Where is the chunking logic?"*. Uses vector + hybrid keyword search and returns the most relevant code snippets with file paths, line numbers, and relevance scores.

#### `get_file_skeleton`
Provides a quick structural overview of a source file without reading its full contents. Uses tree-sitter to parse the file's AST and extract top-level declarations:

- Functions, methods, arrow functions
- Classes, interfaces, types, enums
- Struct, trait, impl blocks (Rust), protocol declarations (Swift)
- CSS rule sets, Markdown headings

**Supported languages:** TypeScript, JavaScript, Python, Java, Go, Rust, C, C++, C#, Ruby, Swift, Kotlin, CSS, Markdown. Falls back to regex-based extraction or simple line count for unrecognized formats.

The extension → grammar mapping honors `chunking.parsers` overrides, so a file extension remapped in config (e.g. `.c` → `cpp`, or a new `.cu` → `cpp`) is parsed with the target parser's recipe here as well. The MCP `get_file_skeleton` shares the same implementation (`src/chunker/skeleton.ts`) and behaves identically. See [Chunking](chunking.md#parser-overrides-per-extension-chunkingparsers).

**Example output:**
```
Skeleton — src/plugin.ts
24 structural elements (9 function, 4 class, 3 interface, ...)

ƒ createRagHooks  L398-L605
ƒ buildRetrievalQuery  L193-L207
□ TreeSitterChunker  L22-L58
...
```

#### `find_usages`
**Essential before editing a function, type, or variable.** Searches the indexed codebase for references to a given symbol and returns line-level matches with 2 lines of surrounding context:

1. **Keyword index search** (fast, precise) — matches the symbol token in the inverted index
2. **Vector store search** (broader) — finds semantically related references
3. **Line extraction** — within each matching chunk, identifies the specific lines containing the symbol (excluding its own definition) and returns them with surrounding context

**Output format:** Table grouped by file, showing line numbers and code excerpts.

```
Usages of "createRagHooks" — 5 references across 2 files

### src/plugin.ts (typescript)
| Line | Code |
|------|------|
| 521 | const findUsagesTool = createFindUsagesTool({ ... |
| 615 | return createRagHooks({ cfg, storePath, ... |

### src/__tests__/plugin.test.ts (typescript)
| Line | Code |
|------|------|
| 178 | const hooks = createRagHooks({ ... |
```

#### `describe_image`

Reads an image file from disk, resizes it, and sends it to the configured vision provider — the description is generated live, not retrieved from the index. The call uses the indexing settings (`imageDescription.*`) unless `imageDescription.onDemand` is configured, in which case those overrides (provider, model, prompt, …) apply — see [Configuration](configuration.md#imagedescription). An optional `systemPrompt` steers the description toward specific features.

Unlike `read` and `get_file_skeleton`, the path is **not sandboxed to the workspace**: absolute paths anywhere on disk work (e.g. a screenshot in the OS temp or home directory), relative paths resolve against the workspace root, and a leading `~` expands to the home directory. Only files with a supported image extension are read.

**Parameters:**
| Param | Required | Description |
|-------|----------|-------------|
| `filePath` | Yes | Path to the image file (relative to the workspace, absolute, or `~`-prefixed — outside the workspace is allowed) |
| `systemPrompt` | No | Optional system prompt steering the description (e.g. "focus on colors and layout") |

**Returns:** Markdown block with file path, the generated description, and the provider/model that produced it.

#### `make_decision`

Answers classification/decision questions with a local decision model ([tev1](https://ollama.com/library/tev1) via Ollama's `/v1/systemone`) — a live call, no indexing involved. Registered only when `decision.enabled` is `true`; requires Ollama ≥ 0.35 and a pulled model (`ollama pull tev1:0.8b` or `ollama pull tev1:4b`). The decision model is **not a chat model**: it scores a `state` against named questions and returns probabilities.

**Parameters:**
| Param | Required | Description |
|-------|----------|-------------|
| `state` | Yes | Text (or JSON string) to judge. Keep it short — the effective context is ~2k tokens. |
| `questions` | Yes | 1–64 questions, each `{ id, type, instructions, criteria? }`. Types: `choice` (criteria maps option → description, 2–24 options; add a `none` option when no listed option may fit), `noul` (true/false probability; optional `{ "true": "...", "false": "..." }` criteria), `score` (criteria is an ordered array of 2–24 level descriptions, lowest first). |

**Returns:** one answer per question — `choice` with `probabilities`/`confidence`, `noul` (probability true), or `score`/`legend`. `confidence` measures probability concentration, not correctness.

```json
{
  "state": "Customer says they were charged twice for the October subscription.",
  "questions": [
    {
      "id": "intent",
      "type": "choice",
      "instructions": "Which support intent best matches the message?",
      "criteria": {
        "duplicate_charge": "Charged more than once.",
        "cancel": "Wants to end the subscription.",
        "none": "None of the listed intents matches."
      }
    }
  ]
}
```

Configuration: [`decision`](configuration.md#decision). Inputs are validated before the request (question ids, 2–24 options/levels, `state` length) so malformed calls fail with an actionable message instead of a garbage answer. CLI equivalent: `opencode-rag decide` ([CLI reference](cli.md#decide)). MCP clients see the tool only when `decision.enabled` is `true`.

**Optional pre-ask routing (`decision.routeBeforeAsking`):** off by default. When enabled, the runtime system prompt, the `AGENTS.md` directive, and the `make-decision` skill instruct the agent to resolve option choices through `make_decision` before interrupting the user — proceeding when the answer is confident, and asking only when the model is undecided (low `confidence`) or the choice is preference-based.

### Tool exposure (OpenCode v2)

OpenCode v2 (2.0.x) offers plugin tools to the agent directly **only when they are
registered with `options.codemode: false`**; tools without an explicit
`codemode: false` are folded into the Code Mode catalog and become reachable
exclusively through the `execute` runtime's `tools.*` (every direct call fails
with *"No tool named … is currently available"*). The plugin therefore registers
all of its tools with `codemode: false` by default, so `search_semantic`,
`get_file_skeleton`, `find_usages`, `describe_image`, `read`, and the quirk
tools are available directly in the session.

To force the code-mode-only behavior (e.g. for restricted agents), opt out via
the plugin options in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    { "package": "opencode-rag-plugin", "options": { "codemode": true } }
  ]
}
```

Note: the setting is read at plugin load — an already running session keeps its
tool snapshot until the plugin is reloaded or OpenCode is restarted. MCP servers
use the same flag (`codemode` on the server config) if you want their tools
direct as well.

### Explore agent tool grant

By default the plugin grants its read-only RAG tools (`search_semantic`,
`get_file_skeleton`, `find_usages`, `describe_image`, the quirk tools, and —
when `decision.enabled` — `make_decision`) to the built-in **`explore`** agent,
so delegated codebase exploration can use semantic search instead of
grep/glob only. OpenCode ships `explore` with a deny-all policy (everything
except `read`, `glob`, `grep`, and the web tools); the plugin appends `allow`
rules for its tool actions via the V2 agent transform, after the shipped rules
(last match wins). An explicit user rule for a tool action — allow, ask, or
deny — is respected and never overridden.

Disable with `openCode.exploreAgentTools: false`. The grant is read at plugin
load and applies after an OpenCode restart; when disabled, runtime guidance is
also skipped for `explore` (see section 4).

### 2. `chat.message` Hook — Hotkey-Activated Injection

The plugin captures `message.part.updated` events to accumulate the **last assistant message's text**. When you trigger injection via hotkey, the search query combines:

```
[Last assistant response]
[Current user prompt]
```

This 2-message query provides the embedding model with conversation context for more relevant code retrieval. On the first turn (no prior assistant message), only the user prompt is used.

RAG context is **appended directly to the user's message text** (not pushed as a separate part), matching the `/doc` handler pattern that avoids duplication.

Use the hotkeys:
- **Ctrl+Enter** — Injects a file suggestion list
- **Ctrl+Alt+Enter** — Injects full code chunks

### 3. Agent Skill Discovery

`opencode-rag setup` creates `.opencode/skills/opencode-rag/SKILL.md` — an OpenCode skill that teaches agents the recommended tool workflow. This is the primary discovery mechanism:

- Agents see the skill listed in the `skill` tool description
- Loading it injects the workflow guidance into the conversation
- Zero ongoing token cost — only loaded when the agent chooses to load it

The skill teaches the workflow: skeleton → find_usages → search → read → edit.

`opencode-rag setup` also creates `.opencode/skills/make-decision/SKILL.md` — a dedicated skill for the decision-model tool covering when to use `make_decision`, the three question types, prerequisites, and limits. It is generated regardless of `decision.enabled` and is loaded on demand like any other skill.

### 4. System Prompt Guidance (when the tools are exposed)

The `experimental.chat.system.transform` hook prepends a tool list to the system prompt on every message, ensuring agents know the tools are available — even before the index is built. OpenCode V2 passes the session's tool catalog and agent ID to the context hook, so the plugin injects the guidance **only when at least one RAG tool is present in that catalog**. Restricted built-in agents such as `explore` (which deny everything except `read`, `glob`, `grep`, and the web tools) and custom permission overrides that hide the plugin tools no longer receive an inert mandate referencing tools they cannot call. When the host sends no catalog, injection stays unconditional except for known tool-less built-in agents. `openCode.injectSystemPrompt: false` disables the guidance entirely.

The guidance text leads with four **positional** rules (`FIRST_MOVE_LINES` in `src/opencode/system-guidance.ts`) before the tool list: the search goes *in the first tool batch*, one search per working area, an explicit exception for code whose current copy lives in another system, and a note that a weak result is a lead rather than an answer. That order is measured, not stylistic: on one workspace a flat wall of MUST/NEVER lines produced a single mandated search in turn 1 and abandonment afterwards (47 of 130 searching sessions called it exactly once; 43 % of editing sessions never called it), while the one ordering rule put 78 % of first searches into turn 1.

The text is defined in a single source at `src/opencode/system-guidance.ts`. At `setup` time it also populates the `AGENTS.md` directive, whose size is set by `openCode.agentsMdDetail` (default `"auto"`): when the runtime injector is on, the file gets the **compact** form - positional rules, a one-line tool index, and a pointer - because shipping the identical decision tree, proactive triggers and anti-patterns twice per request costs roughly 1 100 tokens and does not raise compliance. With the injector off, or with `agentsMdDetail: "full"`, the file carries the complete protocol and stays usable by agents that never load the plugin.

### 5. Documentation Mode — Slash Command (`/doc`)

When `documentationMode.enabled` is `true`, the plugin provides a `/doc` slash command for documenting the codebase. No agent tools are registered — documentation is driven entirely through the slash command.

**Configuration:**

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `false` | Enable documentation mode |
| `systemPrompt` | *(built-in)* | System prompt for the documentation agent |

**How it works:**

1. **User types `/doc`** — The `chat.message` hook intercepts the slash command and returns a list of all undocumented files, grouped by subdirectory.
   The enable-gate is evaluated against the workspace config **read fresh from disk** (`/doc`, `/wiki`, and `/quirk` are cold paths), so a just-edited `opencode-rag.json` wins even when the plugin was started earlier — OpenCode V2 keeps plugins in a shared background service that survives TUI restarts. When the mode is off, the reply names the exact file and directory that were resolved:

   ```
   Documentation mode is not enabled.

   Set `documentationMode.enabled` to `true` in `/work/proj/.opencode/opencode-rag.json`.

   Config resolution — directory: /work/proj; workspace: /work/proj/.opencode/opencode-rag.json; global: /home/me/.config/opencode/opencode-rag.json.
   ```

2. **Agent picks a subdirectory** — The agent reads the file list, chooses a subdirectory, and documents all files within it:
   - Calls `get_file_skeleton(filePath)` to understand file structure
   - Calls `read` to get full file contents
   - Adds/updates JSDoc/TSDoc comments on public symbols
   - Preserves existing comments

3. **Agent marks subdirectory complete** — When done, the agent types `/doc src/auth/` (or similar) to mark that subdirectory as documented. The plugin updates the progress tracker and shows remaining files.

4. **Progress tracking** — Documented files are recorded in `.opencode/rag_db/doc-mode-progress.json`. On subsequent sessions, the `/doc` command resumes where it left off.

**Workflow:**
```
User:     /doc
Plugin:   ## Documentation — lists all files grouped by subdirectory
Agent:    picks a subdirectory, documents files
Agent:    /doc src/auth/
Plugin:   marks src/auth/* as documented, shows remaining files
Agent:    picks next subdirectory, repeats
```

**Config example:**
```json
{
  "documentationMode": {
    "enabled": true,
    "batchSize": 5
  }
}
```

### 6. Wiki Mode — Slash Command (`/wiki`)

When `wikiMode.enabled` is `true` (default), the plugin injects a system prompt that instructs the host agent to build and maintain a persistent knowledge wiki at `.opencode/wiki/`, registers the two agent tools below, and provides the `/wiki` slash command. Wiki maintenance is collaborative: the tools compute every deterministic answer, the agent writes the prose.

**Wiki agent tools** (registered when `wikiMode.tools` is `true`, the default; gated together with the prompt on `wikiMode.enabled`):

| Tool | Purpose | Args |
|------|---------|------|
| `wiki_graph` | Link-structure queries computed from the files on every call — `overview`, `backlinks`, `outlinks`, `neighbors` (with `depth`), `orphans`, `dangling` | `mode?` (default `overview`), `page?` (required for backlinks/outlinks/neighbors; id or unique basename), `depth?` (1–3) |
| `wiki_lint` | Deterministic health report: git-verified staleness (`sourceRefs` committed after `lastReviewed`), dead refs, uncommitted drift, orphans, dangling, frontmatter, `index.md` coverage | `staleDays?`, `maxCommits?`, `format?` (`markdown` \| `json`) |

Design rules both tools follow:

- **No persisted graph.** The `.md` files are the source of truth; the graph is rebuilt on demand and cached only per-process keyed by `(path, mtime, size)`. A wiki tool can never answer from a stale index.
- **Provider-free.** They need no embedder, no vector store, no indexing — `wiki_lint` works on a cold workspace.
- **Honest floors.** `wikiMode.maxPages` caps the scan; when hit, every report says the counts are floors instead of silently under-counting.
- **Index and log are bookkeeping.** Links FROM `index.md`/`log.md` mark pages cataloged but never count as inbound evidence — an orphan is a page no *content* page links.
- **One git walk.** Staleness uses a single bounded `git log --name-only --since=<oldest review date>` (default cap 500 commits, like the `.opencode/scripts/wiki-lint.cjs` prototype it replaces), plus the working-tree diff. Review dates are day-granular (a commit on the review day counts as reviewed) and `AGENTS.md`/`README.md`/`LICENSE` churn is reported separately as low-signal, never as staleness.
- **Judgment stays human.** Contradictions between pages and "concepts needing their own page" are listed in the report footer for the agent to handle — the tool never pretends to have checked them.

**Configuration:**

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Enable wiki mode |
| `systemPrompt` | *(built-in)* | System prompt for the wiki maintainer agent |

**How it works:**

1. **System prompt injection** — When wiki mode is enabled, the plugin injects the wiki maintenance protocol into the system prompt at session start. The protocol defines the wiki layout (`.opencode/wiki/index.md`, `log.md`, `entities/`, `concepts/`), page frontmatter conventions, and the three operations: **Ingest** (extract and synthesize new knowledge), **Query** (route through the index first, fall back to `search_semantic`), and **Lint** (health-check for orphans, stale pages, contradictions).

2. **Agent writes the wiki** — The host agent creates and maintains all wiki pages during coding sessions, following the injected protocol. The user never writes wiki pages directly.

3. **`/wiki` status** — Shows the current state of `.opencode/wiki/`: recursive page count, directories, whether `index.md` and `log.md` exist, the latest log entry, and the graph health line (orphans / dangling / uncataloged).

4. **`/wiki lint`** — Runs the deterministic report (staleness, structure, frontmatter, index coverage) and injects it into the message, followed by the manual judgment checks. The agent fixes the findings and appends them to `log.md`.

5. **`/wiki seed`** — Instructs the agent to generate the initial wiki from existing sources: README, file structure via `get_file_skeleton`, common conventions from code patterns. Creates `index.md`, `log.md`, and initial entity/concept pages.

**Workflow:**
```
User:     /wiki seed
Agent:   scans README, file tree, code patterns → creates initial wiki pages
User:     /wiki
Plugin:  shows wiki status (pages, index, log, last entry)
Agent:   maintains wiki during normal coding sessions (ingest on learning)
User:     /wiki lint
Agent:   health-checks wiki → appends findings to log.md
```

**Config example:**
```json
{
  "wikiMode": {
    "enabled": true
  }
}
```

### 7. Read Tool Override

When `openCode.readOverride` is `true`:

- The plugin registers a `read` tool that shadows OpenCode's built-in read
- **Always returns full file contents** from disk
- When RAG chunks are available for the file (score ≥ threshold), they are appended as "Related code chunks" after the file content
- If retrieval fails, the file is still returned without RAG context
- If no relevant chunks are found but the file has indexed chunks, related files are suggested

### 8. Session Logging & Evaluation

The plugin automatically captures session events for token usage analysis:

- **Event hook** (`event`): Logs every OpenCode event — messages, tool calls, steps, session status
- **RAG context hook** (`chat.message`): After each retrieval, logs chunk count, context tokens (tiktoken BPE), top score, and retrieval time

Events are stored as JSONL at `${storePath}/eval-sessions/${sessionID}.jsonl`.

**Token counting:** RAG context tokens are counted per-chunk using tiktoken (cl100k_base BPE encoding) at injection time. This provides accurate counts for code, which tokenizes differently than prose (~4 chars/token is a rough heuristic, but BPE is 20-40% more accurate).

See [Evaluation documentation](evaluation.md) for CLI commands, analysis interpretation, and benchmarking.

### 9. Quirk Memory (Experiential Memory)

When `memory.enabled` is `true`, the plugin provides persistent, cross-session memory of non-obvious facts — gotchas, preferences, decisions, and environment constraints — that the agent can recall and extend over time. Quirks live in the same vector store as code chunks and are recalled via semantic search.

**Tools exposed to the agent:**

| Tool | Use when | Example |
|------|----------|---------|
| `recall_quirks` | You hit an error or need to remember a gotcha, preference, or decision from past sessions | `recall_quirks("lancedb type casting")` |
| `add_quirk` | You just discovered a non-obvious fact, workaround, or convention worth remembering | `add_quirk("npm needs --legacy-peer-deps", { type: "gotcha", tags: ["installation"] })` |
| `update_quirk` | A recalled quirk is outdated or wrong — fix its content, type, tags, confidence, or source ref | `update_quirk("quirk:abc…", { content: "corrected fact", type: "decision" })` |
| `delete_quirk` | A quirk is fixed, obsolete, or no longer applies — remove it so it stops being recalled/injected | `delete_quirk("quirk:abc…")` |

**How it works:**

1. **Add a quirk** — `add_quirk(content)` embeds the text, stores it as a `quirk`-kind chunk in the vector store + keyword index, and appends an audit entry to `quirks.jsonl`. Before writing, an immutable trust monitor (`src/quirks/monitor.ts`) rejects content matching blocked destructive patterns (e.g. `rm -rf`, `force push`, `bypass security`, `disable lint`). Quirk types: `gotcha`, `preference`, `decision`, `environment-constraint`.

2. **Recall a quirk** — `recall_quirks(query)` runs a hybrid (vector + keyword) search filtered to `quirk` chunks, then re-weights results by confidence and returns the top matches. Results respect `memory.minConfidence` and `memory.recallMinScore` (default `0.72`). When `memory.autoInject` is `true`, relevant quirks are automatically injected into the prompt on every user message (via the `chat.message` hook — the block is appended to the message, never to the system prompt, so the provider's cached prompt prefix survives), gated by the stricter `memory.autoInjectMinScore` (default `0.75`) - injected quirks occupy context every turn, so only strongly relevant ones qualify. Scores are raw vector similarities ((cosine + 1) / 2, 0-1), so the threshold acts as a semantic gate - e.g. `0.85` admits only strongly related notes. The recall query combines the agent's previous response with the current user message for maximum relevance. A latency budget (`memory.autoInjectLatencyBudgetMs`, default 2000ms) prevents slow embedders from blocking message processing. To avoid polluting the context window, each quirk is injected **at most once per session** — once recalled, it is filtered out from all subsequent auto-injections across both hooks, and at most `memory.autoInjectTopK` (default `1`) quirks are injected per turn. Each result shows its quirk ID — the ID is the argument for `update_quirk` and `delete_quirk`.

3. **Update a quirk** — `update_quirk(id, patch)` replaces the stored content/type/tags/confidence/source ref. When `content` changes, the new text must pass the trust monitor, the quirk is re-embedded, and the vector-store chunk + keyword index entry are replaced under the same ID; the `quirks.jsonl` audit entry is rewritten in place. Metadata-only patches (type/tags/confidence/source ref) skip re-embedding.

4. **Delete a quirk** — `delete_quirk(id)` removes the quirk chunk from the vector store + keyword index and its audit entry from `quirks.jsonl`, so it is no longer recalled or auto-injected. Deleting (rather than updating) is the right call when a quirk is simply wrong or superseded — it keeps memory free of contradictions.

5. **Decay & lint** — Optional confidence decay ages quirks over time (`memory.decay.halfLifeDays`). `opencode-rag quirk lint` flags low-confidence, stale, and near-duplicate quirks; `opencode-rag quirk test "<text>"` reports whether a similar quirk has already been appended.

6. **Auto-capture (three modes)** — Reduce reliance on agent discipline by enabling automatic quirk extraction:
   - **Passive capture** (`memory.passiveCapture`): After each completed agent turn, the description LLM scans the exchange (user request + assistant response + tool results) for error signals and extracts concise quirks. Uses `detectErrorSignal` regex to gate extraction and `recallQuirks` + `lexicalSimilarity` to skip near-duplicates.
   - **Prompt enforcement** (`memory.promptEnforcement`): Replaces the soft "add_quirk when you discover a non-obvious fact" nudge with mandatory rules listing concrete triggers (build/test/type errors fixed, undocumented constraints, workarounds, etc.) — including mandatory `update_quirk` / `delete_quirk` hygiene for outdated stored quirks.
   - **Session-end extraction** (`memory.sessionEndExtraction`): On non-message lifecycle events (session close), runs a full-transcript extraction pass. Both passive capture and session-end extraction require `description.enabled: true` and reuse the same LLM model with a quirk-specific system prompt.
   - **Dedup**: Candidate quirks are deduped against existing ones via lexical similarity (`memory.autoCaptureDedupThreshold`, default 0.85). All auto-captured quirks pass the immutable trust monitor before storage.

7. **Relevance gate for auto-injection** — After vector recall, each candidate quirk must share at least `memory.autoInjectMinTokenOverlap` (default `2`) word tokens (≥3 chars) with the user's *current* message alone — not merely the combined assistant+user recall query. This stops meta-quirks (quirks about quirks themselves, e.g. "Quirk content length is guided by…") from being injected into unrelated tasks where they only matched the prior assistant text in the recall query. Set `autoInjectMinTokenOverlap` to `0` to disable the gate (restores the old behavior of pure semantic matching).

8. **Tool-error memory (recall + auto-create)** — When a tool call fails, the plugin turns the failure into memory:
   - **Recall & inject** (`memory.injectOnToolError`, default `true`): The failure is turned into a recall query (`Tool "<name>" failed: <error>`) and matched against stored quirks. Matches that clear `memory.toolErrorMinScore` (default `0.7` — the "confident match" bar) are **appended to the failing call's own delivered result**, so the model reads them in the next request. They are never flushed into the system prompt: a per-turn block there changes the first bytes of every request and makes the provider drop its prompt cache for the whole conversation (issue #47). A session-level failure (a failed model/provider call — no tool result to carry the block) queues it briefly for the session's next tool result or user message, both cache-safe tails. The failure is also appended to the auto-capture pipeline, so recurring errors can be picked up by the LLM-based extraction modes.
   - **Auto-create** (`memory.autoCreateOnToolError`, default `true`): When **no** stored quirk covers the failure, the plugin writes one. The content is a deterministic template — `Tool \`write\` failed: <error>` plus a short classified cause for well-known error classes (unknown tool, missing path, permissions, schema mismatch, rate limit, timeout) and a deterministic **fix hint** (`Fix: …`) so the recorded lesson is actionable, not just a diagnosis — so no LLM is involved and the path works even with `description.enabled: false`. The new quirk is tagged `tool-error` / `auto-created` / `tool:<name>`, typed `gotcha`, and stored with a lower confidence (0.6).
   - **Two bars, one recall**: The recall runs once at the *floor* (`memory.toolErrorCreateMinScore`, default `0.7`). A hit that clears the injection bar (`memory.toolErrorMinScore`, default `0.7`) is injected. Only when the recall yields **no** candidate at all is a new quirk created.
   - **The duplicate check is exact, not fuzzy**: A new quirk is written only when nothing in memory covers the failure. The check is (a) a semantic match at or above the floor, or (b) a *metadata* match — a tool-error quirk with the same `tool:<name>` and `cause:<class>` tags. A loose similarity floor cannot do this job: measured on a real workspace, an error query scores **0.55–0.63** against arbitrary stored quirks, so any floor low enough to catch a genuine duplicate also catches noise — which suppressed creation on every real failure.
   - **Cause classes**: The error is classified into one of six deterministic classes (unknown tool · schema mismatch · permissions · path · rate limit · timeout), recorded as the `cause:<class>` tag and appended to the quirk as a one-line cause. Unclassified errors get the raw text only.
   - **Persisted, not injected**: The created quirk is recorded for *future* sessions. It is not injected into the turn that produced the failure — the agent already saw the raw error. Set `memory.toolErrorInjectCreated` to `true` to change that.
   - **Bounded**: A per-session budget (`memory.toolErrorCreateMaxPerSession`, default `2`) and a per-signature cooldown (`memory.toolErrorCreateCooldownMs`, default 10 min) cap how much a failing session can write. The create step runs under a latency budget (`memory.toolErrorCreateLatencyBudgetMs`, default `2000`).
   - **Trust monitor**: Creation goes through the same immutable trust monitor as `add_quirk`. An error text containing a blocked pattern (e.g. a shell error echoing `rm -rf …`) is **not** stored — the rejection is logged and the session continues.
   - **No context pollution**: Quirks tagged `tool-error` are excluded from the generic auto-injection paths, so a raw error dump never leaks into an unrelated turn. They surface only when a matching tool failure occurs.

9. **Proactive tool gotchas (prevention)** — The recall above only helps *after* a failure. To stop the failure from happening at all, the plugin injects the known tool gotchas into the **system prompt, before the model picks a tool**:
   - **Where**: `experimental.chat.system.transform` (OpenCode V2: `ctx.session.hook("context")`). This is the only pre-decision injection surface — `tool.execute.before` can only mutate the tool arguments and is not even forwarded by the V2 adapter, and `tool.transform` can only *add* tools, not modify a built-in tool's description.
   - **What**: The gotchas whose tool is in the **session's tool catalog** — the exact set of tools the model may call (measured live: 27 tools incl. `write`, `edit`, `shell`, `read`). A gotcha about a tool that is not callable is not actionable, so it is left out.
   - **Only durable causes**: `unknown-tool`, `schema`, `permissions` and `path` are surfaced proactively. A transient failure (rate limit, timeout) is **never** warned about in advance — the next call would not fail the same way, and the warning would be misleading.
   - **Bounded**: At most `memory.toolErrorProactiveMaxItems` (default `5`) gotchas. The block is **frozen per session** — it sits at the very front of the prompt prefix, so recomputing it per request would invalidate the provider's prompt-prefix cache (issue #43); a gotcha created mid-session is surfaced in the next session. Toggle with `memory.toolErrorProactiveInject` (default `true`).
   - **The exception, not the rule**: because it is frozen per session, this block is the ONLY per-turn-ish content allowed in the system prompt. Everything genuinely ephemeral — recalled tool-error quirks, the long-shell nudge — rides on the newest content instead (the failing tool call's own result, the next tool result, or the user message), because anything that changes between requests drops the provider's prompt cache for the whole conversation (issue #47).
   - **Net effect**: the first occurrence of a failure is unavoidable (no knowledge exists yet) — but it is recorded, and every later session is warned *before* the call.

10. **Sanitize outdated quirks (`/quirk sanitize`)** — `quirk lint` reports; sanitize *enforces*. `/quirk sanitize` (dry-run) and `/quirk sanitize apply` detect outdated memory by deterministic signals — confidence at/below `memory.sanitize.deleteBelowConfidence` (such quirks never get recalled anyway), greedy near-duplicate supersession at `duplicateSimilarity` (the strongest member of a cluster survives), and a `sourceRef` whose file no longer exists. Apply tombstones them via the same durable deletion path as `delete_quirk` (embedder-free); set `memory.sanitize.action` to `"reduce"` to halve confidence instead (needs a live embedder) or `"report"` to never mutate. A fourth signal — **contradiction candidates** — is evidence, not a verdict: the quirk's `sourceRef` was committed after the quirk was created, or a wiki page covering the same `sourceRefs`/tags was reviewed later. Whether the newer ground truly contradicts the note is judgment, so the command only prints the quirk next to the commit subject / wiki page and lets the agent decide via `update_quirk`/`delete_quirk` — exactly like wiki-lint delegates contradictions to the agent. `memory.sanitize.protectTags` exempts tags; `memory.sanitize.enabled: false` disables apply (preview keeps working). CLI twin: `opencode-rag quirk sanitize [--apply] [--no-evidence]`.

11. **Auto-sanitize while idle (opt-in)** — `memory.sanitize.auto.enabled: false` by default: unlike the explicit command, a background pass mutates durable memory with nobody typing, so it must be opted into. When on, the plugin's session-idle watchdog (shared with the idle-gated indexer, see [Background Auto-Indexing](#background-auto-indexing)) runs a sanitize pass after `auto.idleMinutes` minutes without a single `session.*` event, at most once per `auto.minIntervalHours`, and NEVER more than `auto.maxDeletionsPerRun` tombstones per run — overflow stays pending for the next pass, so a misconfigured threshold cannot wipe the store in one go. It acts on the deterministic subset only (contradiction candidates are recorded into `{storePath}/sanitize-status.json` for the next interactive sanitize to surface; the file also carries the cooldown timestamp and survives full rebuilds). Every run logs with scope `autoSanitize`; `/quirk` prints the last-run summary.

**Config example:**
```json
{
  "memory": {
    "enabled": true,
    "autoInject": true,
    "minConfidence": 0.5,
    "recallMinScore": 0.72,
    "autoInjectMinScore": 0.75,
    "autoInjectTopK": 1,
    "autoInjectMinTokenOverlap": 2,
    "injectOnToolError": true,
    "toolErrorMinScore": 0.7,
    "autoCreateOnToolError": true,
    "toolErrorCreateMaxPerSession": 2,
    "toolErrorCreateCooldownMs": 600000,
    "toolErrorCreateMinScore": 0.7,
    "toolErrorProactiveInject": true,
    "toolErrorProactiveMaxItems": 5,
    "decay": { "enabled": true, "halfLifeDays": 30 }
  }
}
```

See [Configuration: `memory`](configuration.md#memory) and [CLI Reference: `quirk`](cli.md#quirk).

## Plugin Architecture

```
                    OpenCode Runtime
                           │
            ┌──────────────┴──────────────┐
            │                             │
    ragPlugin()                    BackgroundIndexer
            │                             │
    createRagHooks()                file watcher
            │                        (chokidar/git)
    ┌───────┼───────────┐         debounced scheduler
    │       │           │                 │
  Tool   chat.message  read          periodic timer
  hook    hook        override        (git only)
```

## Plugin Export Pattern

OpenCode **V2** (≥2.0) validates every plugin module's `default` export against the schema
`{ id, effect }` **or** `{ id, setup }`. A V1-only shape (`{ id, server }` or `{ id, tui }`)
fails the load with:

```
Plugin must export a default definition with an id and an effect or setup function
(SchemaError: Missing key at ["default"]["effect"], Missing key at ["default"]["setup"])
```

The plugin therefore default-exports the V2 shape — `id` + `setup` (OpenCode 1.x
support was dropped in v2.0.0):

```typescript
// src/plugin-entry.ts (server plugin)
import { Plugin } from "@opencode/plugin";

export const id = "opencode-rag-plugin";
async function setup(ctx: Plugin.Context) {
  return registerRagPluginV2(ctx); // registers V1-factory hooks via the context adapter
}
export default Plugin.define({ id, setup });
```

```typescript
// src/tui.ts (TUI plugin)
const plugin = {
  id: "opencode-rag-plugin:tui",
  setup, // registers sidebar/keybindings when the TUI role loads it; no-op for the server role
};
export default plugin;
```

Key requirements:
- The `default` export MUST be an object with `id` **and** `setup` (or `effect`) — V2 rejects
  bare functions and V1-era `{ id, server }` / `{ id, tui }` shapes
- `setup` must be safe under the **server role**: the server loads the entrypoints it
  discovers under `.opencode/plugins/` and calls `setup` with a server context that has no `ui`/`keymap`;
  the TUI-only module detects this and returns without registering anything

> **Migration note:** OpenCode 1.x (`{ id, server }` / `{ id, tui }` entrypoints) is no longer
> supported as of v2.0.0. On V2, an old shape produces the schema error above.

## Plugin Registration

Do NOT register the plugin via `"plugin": ["opencode-rag-plugin"]` in OpenCode config. Instead, rely on plugin-directory auto-discovery. `opencode-rag setup` installs the plugin **once, globally**:

1. `~/.config/opencode/plugins/opencode-rag/index.js` — server role
2. `~/.config/opencode/plugins/opencode-rag/tui.js` — TUI role

Both are bare re-exports from the runtime (`~/.opencode/node_modules/opencode-rag-plugin/dist/`):

```javascript
// ~/.config/opencode/plugins/opencode-rag/index.js — server (business) entrypoint
import plugin from "../../../../.opencode/node_modules/opencode-rag-plugin/dist/plugin-entry.js";
export default plugin;
```

```javascript
// ~/.config/opencode/plugins/opencode-rag/tui.js — CLI (TUI) entrypoint
import plugin from "../../../../.opencode/node_modules/opencode-rag-plugin/dist/tui.js";
export default plugin;
```

OpenCode 2 resolves a plugin *directory* as `index.*` (server entrypoint) + `tui.*` (CLI
entrypoint beside it), and the terminal UI only discovers directories — a flat
`.opencode/plugins/rag-tui.js` would only ever load in the server role, which is why the
sidebar disappeared on V2.

Because the plugin is global, a repository only needs its config, skills, `AGENTS.md` and
the `.gitignore` that protects its local `rag_db/`. The plugin also auto-scaffolds those
files on first load (`setup.autoScaffold`, create-only).

`--workspace-plugin` restores the per-repository layout (`.opencode/plugins/opencode-rag/`)
for version pinning per repository. `setup` removes the V1-era flat files
(`rag-plugin.js`, `rag-tui.js`, `.opencode/tui.json`) only when their content is exactly what an
earlier `init`/`setup` generated; hand-written files and custom configs are left untouched.

A bare default re-export satisfies both loaders because the shape (`{ id, setup }`) lives in
the built module. `dist/tui.js` imports `@opentui/solid` lazily, **only** when the TUI role
calls `setup()` — a plain registry install without the (optional) OpenTUI peers still loads
the module fine in the server role.

## Background Auto-Indexing

The plugin spawns one `BackgroundIndexer` per workspace directory (via `src/watcher.ts`):

- **File watcher**: Monitors file changes in the workspace (backend configurable via `autoIndex.watcher`)
  - **chokidar** (default): Real-time filesystem events, minimal overhead
  - **git**: Poll-based diff against last indexed commit
- **Debounced scheduler**: Waits `autoIndex.debounceMs` (2000ms) after changes before re-indexing (disabled by default; enable via `autoIndex.enabled`)
- **Periodic timer**: Only for `git` backend — runs a full pass every `autoIndex.intervalMs` (default 5 min). Not used with `chokidar` (real FS events are sufficient)
- **Error recovery**: Detects LanceDB corruption and triggers auto-rebuild
- **Status file**: Writes `watcher-status.json` to the store path for observability — running state, last successful/failed pass, consecutive failures, pending-change timestamp, and the last error. `status` and the TUI show a stale warning when passes fail or changes arrived after the last successful pass.

**One watcher per workspace:** the plugin claims a cross-process lock at
`{storePath}/watcher.lock` before starting a watcher. If another process
already runs the watcher (a second OpenCode session, or `opencode-rag index
--watch`), the new instance stays dormant - no chokidar watcher, no initial
pass - and takes over ~60s after the owning process exits. This prevents
multiple watchers from racing on the same store.

**Session idle gating (2.15+):** the plugin-owned watcher acts only while
sessions are idle - an index pass hammering the shared embedding endpoint
competes with the very model calls the working session depends on. Every
`session.*` event bumps one activity timestamp; the pass machinery reads it
through a session probe:

- Passes are deferred while active (`autoIndex.idleMinutes`, default 2, `0`
  disables gating entirely); a burst of edits during a working session
  coalesces into ONE pass at the idle boundary. The periodic git tick is
  skipped while active.
- A session becoming active AGAIN mid-pass **cooperatively aborts** it at the
  next file boundary (`autoIndex.onActivity: "abort"`; `"finish"` lets the
  pass complete) - the backlog survives and re-runs next idle. A pause is
  status, not failure: it never bumps `consecutiveFailures` and shows up in
  `watcher-status.json` as `pausedReason: "session-active"`.
- The startup/initial pass is gated too, with a **bootstrap override**: a
  never-indexed workspace indexes immediately regardless of activity, and a
  deferral never exceeds `initialPassMaxDelayMs` (default 10 min) - an
  un-searchable index silently breaks every `search_semantic` call, which is
  worse than brief contention.
- One unref'd watchdog timer per owner process (`autoIndex.checkIntervalMs`,
  default 30 s) re-arms deferred passes and evaluates the schedule - and
  doubles as the clock for the opt-in **auto-sanitize** pass (section 9.11),
  which shares the lock's single-owner guarantee. The CLI `index --watch`
  passes no probe: it stays ungated, as before.
- Thresholds are re-read from disk at every fire, so TUI/config edits to the
  idle knobs apply without a restart; only the *existence* of the schedule
  is load-time (same caveat as `autoIndex.enabled` itself).

## Shell Auto-Background (Long-Running Commands)

OpenCode's TUI keybind `session.background` (default `Ctrl+B`) moves a blocking
session tool — most often a long `shell` call — into the background so the
prompt returns. OpenCodeRAG cannot trigger that action itself (it is a plugin;
its hooks are observational/injective), so it ships the closest feasible
in-plugin behaviour:

- **Guidance** (`openCode.shell.backgroundGuidance`, default `true`): injects a
  system-prompt directive telling the agent to set `background: true` (or an
  explicit `timeout`) on any `shell` call expected to exceed
  `longRunningThresholdMs` (default 30000 ms). The recommended default
  foreground timeout is `foregroundTimeoutMs` (default 120000 ms).
- **Measurement**: the plugin records a start timestamp in `tool.execute.before`
  and, in `tool.execute.after`, computes the foreground duration. The
  `execute.before` hook is now forwarded by the V2 adapter (previously
  dropped).
- **Reactive nudge + quirk**: when a foreground shell call exceeds the
  threshold, OpenCodeRAG appends a nudge to that command's own delivered
  result (never the system prompt — the old one-turn system-prompt nudge
  rewrote the cached prompt prefix after every slow call, issue #47) and
  (when `captureLongRunningQuirk` is true) records a quirk tagged
  `tool:shell` + `cause:long-foreground` (bounded to 3 per session).

**Upstream dependency for true automation:** actual automatic backgrounding
requires an OpenCode core change — e.g. `shell.backgroundAfterMs` in
`opencode.json` (0 = off) plus a TUI auto-background timer, and a
plugin-exposed `session.background(callID)`. Until then, Ctrl+B remains the
manual escape hatch. See
[`.opencode/wiki/concepts/shell-auto-background.md`](../.opencode/wiki/concepts/shell-auto-background.md).

## Shell Guard (Command Vetting)

`shellGuard` (config `shellGuard`, **disabled by default**) classifies every
`shell`/`bash` command with the local decision model *before* it executes. A
command whose `destructive` or `malicious` probability reaches
`shellGuard.threshold` is escalated to OpenCode's confirmation prompt; a clean
command runs unchanged.

**Registration.** The guard hooks OpenCode V2's permission evaluator
(`ctx.permission.hook("evaluate", …)`), which runs after the configured
permission rules resolve and before the action executes — for both `allow` and
`ask`. A flagged command keeps its resolved effect but switches to `ask` and
sets the prompt message to the verdict:

```
ShellGuard flagged this command with ollama/tev1:4b:
destructive p=0.93, malicious p=0.02 (category: delete_files).
Confirm before running.
```

**Why not `tool.execute.before`?** That hook cannot block a call — the V2
adapter swallows throws from the V1 factory hooks. Only the permission
evaluator can turn an allowed action into a prompt.

**Design constraints:**

- **`deny` is final** — the evaluator never runs for commands a rule already
  denied, so the guard cannot downgrade an explicit policy.
- **Saved "Allow always" approvals do not suppress it** — native approvals are
  keyed by permission rule, not by this dynamic check, so a flagged command is
  confirmed every time it appears.
- **Fail-open by default** (`shellGuard.onError: "allow"`): a timeout, a down
  endpoint, or a malformed answer executes the command and writes a warning to
  the debug log. `onError: "ask"` requires confirmation instead.
- **Bounded latency**: the classifier has a short timeout (default 10 s),
  verdicts are cached for `cacheTtlMs` (default 10 min, max 256 entries,
  keyed by provider+model signature + exact command), and failures are cached
  for at most 30 s so a dead endpoint is not re-probed for every command.
  Cached probabilities are re-scored against the **current** `threshold` and
  `onError`, so editing either takes effect immediately.
- **No restart needed**: the guard re-reads the global and workspace config
  files when their mtime/size changes, so toggling `enabled`, changing the
  threshold, or switching the model applies on the next command. A provider is
  re-created only when the provider/URL/model signature changes.
- **Inert without a permission surface** — older V2 hosts that expose no
  `ctx.permission` keep the rest of the plugin working; the guard simply does
  nothing.

**Backend.** By default the guard reuses `decision.provider` / `baseUrl` /
`model` and does **not** require `decision.enabled` — it has its own gate. Any
`/v1/systemone` endpoint works, including a llama-swap proxy serving Clef/Jev.
Put the block in the [global config](configuration.md#config-file-discovery)
(`~/.config/opencode/opencode-rag.json`) to vet commands machine-wide; a
workspace `opencode-rag.json` still overrides it.

```json
{
  "shellGuard": {
    "enabled": true,
    "baseUrl": "http://localhost:11437",
    "model": "Clef-Flash",
    "threshold": 0.5
  }
}
```

**Observability.** Every verdict is logged with scope `shell.guard` —
`allow`/`FLAG`, both probabilities, category, model, latency, and a truncated
command preview — so the threshold can be tuned from real data. Classifier
failures log a warning with the error. See
[Configuration](configuration.md#shellguard) for all options.

## TUI Settings Menu

The TUI plugin (`src/tui.ts`) registers a settings panel in the OpenCode sidebar:

### Categories

| Category | Settings |
|---|---|
| Retrieval | `topK`, `minScore`, `maxChunks`, hybrid search toggle |
| Auto-Indexing | Watcher enable/disable, debounce delay, backend selection |
| Chunking | `chunkOverlap`, `maxSvgSizeBytes`, `nodeTypes` JSON editor |
| Embedding | Model picker dropdown (populated from OpenCode's registered providers) |
| LLM Descriptions | Enable/disable toggle, model picker dropdown |
| Keybindings | `settingsKeybinding`, `fileListKeybinding`, `chunksKeybinding` |

### Features

- **Model picker**: Groups models by provider name, sorted alphabetically, with "Custom…" option for manual entry
- **Auto-sets provider and base URL** when a model is selected
- **Runtime overrides**: Settings are persisted to `${storePath}/runtime-overrides.json` and take precedence over `opencode-rag.json`
- **Status sidebar**: Shows chunk count, provider/model info, last indexed time, watcher state
- **Keyboard shortcut**: `Alt+S` (configurable via `tui.settingsKeybinding`) opens the settings dialog
- **Slash command**: `/rag-settings` (alias `/rag`) opens the same dialog from prompt slash completion — no keyboard encoding involved, so it works on every terminal
- **Auto-refresh**: Status refreshes every 30 seconds

### TUI Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| **Ctrl+Enter** | Retrieve and append a relevant file list to the prompt |
| **Ctrl+Alt+Enter** | Retrieve and append full code chunks to the prompt |
| **Alt+S** | Open the settings dialog (configurable) |
| **/rag-settings** | Open the settings dialog from the prompt (alias `/rag`) |

The two injection shortcuts read the current prompt text combined with the previous assistant response (if any) as the search query. If the prompt is empty, a toast reminds you to type first — no dialogs are opened. Keybindings are configurable in the settings menu under "Keybindings".

## Plugin Troubleshooting

### "Plugin export is not a function" Error

This occurs when OpenCode's Bun runtime tries to load the plugin via the `"plugin"` key in OpenCode config, causing module resolution issues.

**Fix:**
1. Ensure the plugin is loaded from `~/.config/opencode/plugins/opencode-rag/` (global, default) or `.opencode/plugins/opencode-rag/` (legacy) auto-discovery, NOT via `"plugin"` config key
2. Run `opencode-rag setup` to refresh the plugin entrypoints
3. Remove stale `"plugin"` entries from all OpenCode config files

### Debugging Plugin Loading

```bash
node --input-type=module -e \
  "const m = await import('opencode-rag-plugin'); console.log(typeof m.default?.setup)"
```

`function`. For the TUI module substitute
`.opencode/plugins/opencode-rag/tui.js`; its default must expose `id` and `setup`.

Plugin load failures (with a `ref=err_…` reference) are logged to
`~/.local/share/opencode/log/opencode.log` — grep for `failed to load plugin` and read the
`cause=` field; import-time errors surface before schema validation, so the logged cause is
authoritative (a schema error can hide behind an earlier import error).

## API Key Auto-Resolution

When using OpenAI as the embedding or description provider, the plugin auto-resolves the API key from OpenCode's own provider configuration if not specified in `opencode-rag.json`:

- Searches `.opencode/opencode.json`, `opencode.json`, `~/.config/opencode/opencode.jsonc`
- Strips JSONC comments before parsing
- Finds the `apiKey` for the `openai` provider
