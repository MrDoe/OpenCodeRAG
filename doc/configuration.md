# Configuration

Configuration is defined in `opencode-rag.json` inside the workspace's `.opencode/` directory (created by `opencode-rag setup`). You only need to define values you want to override — missing sections inherit from `DEFAULT_CONFIG`.

## Configuration Layering

```
1. DEFAULT_CONFIG (hardcoded defaults)
2. $XDG_CONFIG_HOME/opencode/opencode-rag.json — machine-global base layer (falls back to ~/.config/opencode/...)
3. .opencode/opencode-rag.json (workspace overrides, deep-merged over the global layer)
4. runtime-overrides.json (live TUI changes for non-provider options, overrides everything)
```

**Where an option belongs**

- **Workspace config — `.opencode/opencode-rag.json`**: everything that describes the *repository* — indexing scope, chunking, retrieval tuning, auto-index, memory, docs/wiki modes, keybindings. A legacy root-level `opencode-rag.json` (or `.opencode/rag.json`) is still read; `opencode-rag setup` moves a root-level file into `.opencode/`. When both exist, `.opencode/opencode-rag.json` wins.
- **Global config — `~/.config/opencode/opencode-rag.json`**: machine-wide defaults *and* **provider options** — the `provider`/`model`/`baseUrl`/`apiKey`/`vectorDimension` of the `embedding`, `description`, `imageDescription`, `decision` and `reranking` sections. These describe which models *this machine* serves, so the TUI settings dialog always saves them here (and only here): they never land in a committed repo file, and the API key sits outside any repository. The plugin re-reads this layer by file mtime — changes apply without a restart.
- **Runtime overrides — `.opencode/rag_db/runtime-overrides.json`**: live TUI toggles for project-scoped options (retrieval, auto-index, chunking, …), reloaded on a 5-second TTL. Provider options are removed from this file when saved, so a stale override can never shadow the global config.

**Plugin vs. data:** the plugin *code* is installed once globally (`~/.config/opencode/plugins/opencode-rag/`), but the configuration layers above and the vector store stay per workspace. `vectorStore.path` is resolved against the repository, so each project keeps its own LanceDB (or its own ClickHouse namespace).

**Editing from the browser:** the Web UI's **Configuration** view edits both file layers through `PATCH /api/config`. It writes the project layer to the canonical `.opencode/opencode-rag.json` (or to the legacy root file when that is what the workspace already uses) and the global layer to `~/.config/opencode/opencode-rag.json`. The complete patch is validated before the file is touched, the previous content is kept as `.bak`, and matching `runtime-overrides.json` entries are cleared so a saved value is not shadowed. Secrets are write-only in the browser: the API reports only whether a key is set.

See [Architecture](architecture.md#configuration-layering).

## Full Configuration Reference

### `embedding`

Controls how code chunks are converted to vector embeddings.

```json
{
  "embedding": {
    "provider": "ollama",
    "baseUrl": "http://localhost:11434/api",
    "apiKey": null,
    "model": "qwen2.5:3b:latest",
    "timeoutMs": 30000,
    "proxy": {
      "url": "http://proxy.example.com:8080",
      "username": "user",
      "password": "pass",
      "noProxy": "localhost,127.0.0.1,.local"
    },
    "documentPrefix": "search_document: ",
    "queryPrefix": "search_query: "
  }
}
```

| Option | Default | Description |
|---|---|---|
| `provider` | `"ollama"` | `"ollama"`, `"openai"`, or `"cohere"` |
| `baseUrl` | `http://127.0.0.1:11434/api` | API endpoint |
| `apiKey` | `null` | API key (auto-resolved from OpenCode provider config for OpenAI) |
| `model` | `"qwen2.5:3b:latest"` | Model name |
| `timeoutMs` | `30000` | Request timeout (increase for cold starts) |
| `proxy.url` | — | Proxy URL (env vars take precedence) - only needed when need to connect to an external provider behind a firewall /corporatre network |
| `proxy.username` | — | Proxy auth username |
| `proxy.password` | — | Proxy auth password |
| `proxy.noProxy` | — | Comma-separated bypass list |
| `documentPrefix` | — | Prepended to document text before embedding (e.g., `search_document:`) |
| `queryPrefix` | — | Prepended to query text before embedding (e.g., `search_query:`) |
| `vectorDimension` | *(probed once)* | Cached embedding dimension. Honored by the CLI and plugin; when unset the provider is probed and the result is persisted. On probe failure the existing store's schema dimension is used before falling back to 384 |

See [Embedding](embedding.md) for model recommendations and proxy details.

### `indexing`

Controls file discovery and chunking behavior.

```json
{
  "indexing": {
    "includeExtensions": [
      ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
      ".py", ".java", ".go", ".md", ".mdx",
      ".c", ".h", ".cpp", ".hpp",
      ".cs", ".razor", ".cshtml",
      ".json", ".html", ".css", ".xml", ".sln",
      ".rs", ".rb", ".kt", ".kts", ".swift",
      ".tex", ".pdf", ".docx", ".doc", ".xls", ".xlsx"
    ],
    "excludeDirs": [
      "node_modules", ".git", ".opencode", "dist", "build",
      "__pycache__", ".venv"
    ],
    "includeDirs": [],
    "chunkOverlap": 0,
    "minFileSizeBytes": 0,
    "concurrency": 4,
    "embedBatchSize": 100,
    "embedConcurrency": 3,
    "descriptionConcurrency": 4,
    "embedDescriptions": true
  }
}
```

| Option | Default | Description |
|---|---|---|
| `includeExtensions` | *(40+ extensions)* | File extensions to index |
| `excludeDirs` | *(7 dirs)* | Directories to skip |
| `excludeFiles` | — | File-name patterns to skip (plain names match any file with that basename at any depth; `/`-anchored patterns are matched against the workspace root) |
| `includeDirs` | `[]` | Restrict indexing to workspace-relative folders (including their subfolders). Entries are anchored to the workspace root (`"docs"` = `<root>/docs`); globs are supported (`docs/**`, `src/{a,b}`). When non-empty, **files directly in the workspace root are NOT indexed**. `excludeDirs`/`excludeFiles` still apply inside the included folders. Empty or omitted = whole workspace. Editable from the Web UI sidebar ("Indexing scope") |
| `chunkOverlap` | `0` | Overlap between adjacent chunks |
| `minFileSizeBytes` | `0` | Skip files smaller than this (files below threshold are also removed from index) |
| `concurrency` | `4` | Max files processed in parallel during indexing. Higher values speed up indexing but increase memory and embedding API pressure |
| `embedBatchSize` | `100` | Texts per embedding API call. Larger batches reduce round-trips. Ollama supports up to ~100 |
| `embedConcurrency` | `3` | Number of embedding batch requests sent in parallel. Higher values speed up embedding but increase API pressure |
| `descriptionConcurrency` | `4` | Number of files processed in parallel during description generation. Higher values speed up descriptions but increase LLM pressure |
| `embedDescriptions` | `true` | Include LLM-generated chunk descriptions in the embedded text. Descriptions help general-purpose embedding models align natural-language queries with code. Set to `false` for code-specialized models (e.g. `jina-code-embeddings`, whose passage prompt expects a code snippet): descriptions are still generated and shown in search results/Web UI, but only path/meta header/content are embedded |
| `optimizeIntervalWindows` | `8` | Run vector-store compaction + version pruning every N processing windows during a long index pass. LanceDB keeps every committed version on disk, so without periodic maintenance the store phase slows down as the index grows (version-manifest accumulation). `0` disables mid-run optimization (the store is still optimized once at the end of a pass) |
| `descriptionCache.maxEntries` | `50000` | Chunk descriptions kept in `.desc-cache.json` before eviction starts. Raise it for workspaces with more chunks, or evicted descriptions are generated again |
| `descriptionCache.maxAgeDays` | `30` | Once over `maxEntries`, entries older than this are evicted first |

### `vectorStore`

```json
{
  "vectorStore": {
    "path": "./.opencode/rag_db",
    "lancedb": {
      "indexCacheSizeBytes": 268435456,
      "metadataCacheSizeBytes": 134217728,
      "buildIndex": true
    }
  }
}
```

| Option | Default | Description |
|---|---|---|
| `path` | `"./.opencode/rag_db"` | Path to the LanceDB database directory. With `provider: "clickhouse"` this is only a **disposable local cache** for the manifest, keyword index, quirks and other workspace state |
| `provider` | `"lancedb"` | Backend: `"lancedb"` (local, default), `"memory"` (ephemeral), or `"clickhouse"` (central server) |
| `lancedb.indexCacheSizeBytes` | `268435456` (256 MiB) | Cap for LanceDB's native index cache. The SDK default is **6 GiB** — far beyond a code-index store, and it grows inside the host process (the OpenCode server). `LanceDbStore` passes an explicit cache-bounded `Session` to `lancedb.connect` |
| `lancedb.metadataCacheSizeBytes` | `134217728` (128 MiB) | Cap for the native metadata cache. SDK default: **1 GiB** |
| `lancedb.buildIndex` | `true` | Build/maintain the IVF vector index. `false` keeps every query on the brute-force scan path — slower queries on large stores, but flat native memory (no KMeans training pass) |
| `clickhouse.url` | `"http://localhost:8123"` | ClickHouse HTTP endpoint |
| `clickhouse.database` | `"OpenCodeRAG"` | Database holding the per-project tables (created on first use) |
| `clickhouse.username` | `"default"` | ClickHouse user |
| `clickhouse.passwordEnv` | `"OPENCODERAG_CLICKHOUSE_PASSWORD"` | Env var holding the password. Prefer this over `clickhouse.password` so the secret stays out of the repo file |
| `clickhouse.namespace` | derived | Table suffix (`chunks_<ns>`, `state_<ns>`). Defaults to the sanitized workspace directory name plus a path hash; set it explicitly when several machines share one project index |
| `clickhouse.ann` | `"off"` | `"off"` = exact cosine scans (works on every supported server). `"hnsw"` = `vector_similarity` index (requires ClickHouse >= 25.8; bound to the embedding dimension) |
| `clickhouse.annFetchMultiplier` | `4` | Over-fetch factor for filtered ANN searches (1–1000) |
| `clickhouse.annWithRescoring` | `true` | Recompute final distances from the full-precision vectors (ClickHouse 26.x defaults this off) |
| `clickhouse.state.syncDescCache` | `false` | Also sync `.desc-cache.json` into `state_<ns>` (chunk/image LLM descriptions), so a fresh client reuses them instead of regenerating. Enabled on this machine |
| `clickhouse.lease.ttlSeconds` | `90` | Advisory single-writer lease shared by all machines using the namespace |
| `clickhouse.diskFreeFloorBytes` | 5 GiB | Refuse a full rebuild when the server has less free space |

The central backend, its state bundle, epoch rebuilds and operational limits are documented
in [ClickHouse vector store](clickhouse.md). LanceDB remains the default and needs no server.

### `retrieval`

Controls how queries are matched against the index.

```json
{
  "retrieval": {
    "topK": 10,
    "minScore": 0.35,
    "minScoreMode": "fused",
    "hybridSearch": {
      "enabled": true,
      "keywordWeight": 0.4
    },
    "contextOptimization": {
      "enabled": true,
      "maxPerFile": 3,
      "mergeAdjacent": true,
      "adjacentGapThreshold": 5,
      "similarityThreshold": 0.8
    }
  }
}
```

| Option | Default | Description |
|---|---|---|
| `topK` | `10` | Default number of chunks fetched per query |
| `minScore` | `0.35` | Minimum relevance score (0–1) |
| `minScoreMode` | `"fused"` | How `minScore` reads the score: `"fused"` (today's behaviour) or `"normalized"` (scale-free). The fused RRF score's scale depends on `hybridSearch.keywordWeight` — a vector-only hit can never exceed `1 - kw`, so at `kw = 0.4` a fixed `minScore` of 0.65 silently demands a *dual* hit (13.5 of 20 results survive vs 17.7 at `kw = 0`). `"normalized"` divides the score by the maximum that result could reach, so the threshold keeps its meaning at every keyword weight. The default does **not** change silently — flipping it needs a bigger golden set. **Opting in costs context**: at `kw = 0.4` about 20 results pass the gate instead of 12.6 (~60% more injected context), and the reported score scale changes (it becomes relative to the maximum that result could reach). See [Retrieval: Score Scale](retrieval.md#score-scale-and-the-minscore-gate). |
| `hybridSearch.enabled` | `true` | Enable combined TF×IDF + vector search. When `false`, plugin/Web startup skips loading `keyword-index.json`, and ClickHouse state sync skips that file. Changing this setting while OpenCode is running requires a plugin/service restart; until then the already-loaded startup mode remains active. |
| `hybridSearch.keywordWeight` | `0.4` | Keyword weight in RRF fusion: `vContrib = (1-kw)×(K+1)/(K+vRank+1)` |
| `contextOptimization.enabled` | `true` | Enable post-retrieval optimization pipeline |
| `contextOptimization.maxPerFile` | `3` | Max chunks per file in final result (0 = unlimited) |
| `contextOptimization.mergeAdjacent` | `true` | Merge consecutive same-file chunks separated by ≤ gap |
| `contextOptimization.adjacentGapThreshold` | `5` | Max line gap for adjacent merge (lines between end and next start) |
| `contextOptimization.similarityThreshold` | `0.8` | Jaccard similarity threshold (0–1) for same-file dedup |

### `reranking`

Optional cross-encoder re-scoring of fused retrieval results (**off by default**).
When enabled, the top fused candidates (after the `retrieval.minScore` gate) are
re-scored by a reranker model served by llama-server's `/v1/rerank` endpoint and
reordered; provider failures, timeouts, and cooldowns always degrade to the plain
hybrid order. See [Retrieval: Cross-Encoder Reranking](retrieval.md#cross-encoder-reranking-optional)
for the stage semantics.

```json
{
  "reranking": {
    "enabled": false,
    "provider": "llama-server",
    "baseUrl": "http://127.0.0.1:8080/v1",
    "model": "qwen3-reranker-0.6b",
    "candidates": 20,
    "maxDocChars": 1200,
    "minScore": 0,
    "timeoutMs": 4000,
    "queryTemplate": "",
    "docField": "content+description"
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `false` | Master switch — nothing is created or called when off |
| `provider` | `"llama-server"` | Only llama-server (`/v1/rerank`, Cohere-style) for now |
| `baseUrl` | `http://127.0.0.1:8080/v1` | Rerank endpoint base (llama-swap proxies route `v1/rerank`) |
| `apiKey` | — | Optional bearer token (e.g. llama-swap auth) |
| `model` | `qwen3-reranker-0.6b` | Model name sent to the server |
| `candidates` | `20` | Candidates sent per query (pool = `max(topK, candidates)`, never below `topK`) |
| `maxDocChars` | `1200` | Per-candidate document truncation |
| `minScore` | `0` | Extra gate on the rerank score; `0` = pure reorder. Rerank scores are **not** calibrated — calibrate via the eval module |
| `timeoutMs` | `4000` | Per-call timeout (2026-10-02 eval: p95 ≈ 3.8 s for 20 candidates); on expiry the fusion order is kept |
| `queryTemplate` | `""` | `{query}` placeholder (or prefix) for instruct-style rerankers; do NOT reuse `embedding.queryPrefix` |
| `docField` | `"content+description"` | `"content"` or `"content+description"`; the description variant was the best arm in the eval |
| `proxy` | — | Proxy config, same shape as `embedding.proxy` |

Server requirements: llama-server started with `--reranking --pooling rank`, and the
reranker sharing a llama-swap *group* with the embedding model (or a separate port) to
avoid model-swap thrashing per query. Health checks report the reranker as type `rerank`.

### `description`

Controls LLM-based description generation for code chunks.

```json
{
  "description": {
    "enabled": true,
    "provider": "ollama",
    "baseUrl": "http://localhost:11434/api",
    "apiKey": null,
    "model": "qwen2.5:3b",
    "timeoutMs": 60000,
    "systemPrompt": "Describe this code in ONE concise sentence (max 20 words): purpose, key inputs/outputs. No code repetition.",
    "batchEnabled": false,
    "batchMaxChunks": 25,
    "batchTimeoutMs": 120000,
    "batchConcurrency": 3,
    "retryMax": 3,
    "retryBaseDelayMs": 1000
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Enable description-based embedding. Disable to embed raw code. |
| `provider` | `"ollama"` | LLM provider (`"ollama"`, `"openai"`, `"anthropic"`, `"gemini"`, `"aiapi-network"`) |
| `model` | `"qwen2.5:3b"` | Model for description generation |
| `systemPrompt` | *(see above)* | Customizable prompt for the LLM. **Keep it brief** — the prompt caps output length, and output tokens are the dominant cost of the description phase. A one-sentence (≤ 20 word) instruction roughly halves generation time and improves batch-format adherence on small models. Changing it re-describes files (it is part of the manifest fingerprint). |
| `timeoutMs` | `60000` | Timeout per LLM call |
| `batchEnabled` | `false` | **EXPERIMENTAL.** Multi-chunk batch description requests (Ollama provider only). Off by default — every chunk gets its own request, which is more reliable. When enabled, up to `batchMaxChunks` chunks share one request; see `batchMaxChunks` for failure handling. Part of the manifest fingerprint — toggling it re-describes files. |
| `batchMaxChunks` | `25` | Maximum chunks per batch description call. Only applies when `batchEnabled` is `true`. Multi-chunk batches are parsed per ordinal label; chunks a batch misses are fetched individually, and batching auto-disables after 2 consecutive unparseable batches. |
| `batchTimeoutMs` | `120000` | Timeout for batch description calls. Only applies when `batchEnabled` is `true`. |
| `batchConcurrency` | `3` | Number of LLM description requests sent in parallel. Higher values speed up description generation but increase LLM pressure. When `batchEnabled` is `false`, this controls concurrent per-chunk requests. |
| `retryMax` | `3` | Retry attempts on failure |
| `retryBaseDelayMs` | `1000` | Base delay for exponential backoff |
| `keepAlive` | — | Ollama `keep_alive` value sent with `/api/chat` requests (e.g. `"-1"` keeps the model resident in memory between phases/runs). |
| `maxContentChars` | `4000` | Maximum content characters sent to the LLM. Chunks exceeding this limit receive fallback descriptions (line range + language) instead of LLM-generated descriptions. Prevents timeouts on large/minified files. |

When enabled, the embedded text is `filePath + "\n\n" + description + "\n\n" + code content`. Even when disabled, descriptions include the line range and language (e.g., `lines 10-42, typescript`). On LLM failure, falls back to embedding filePath + raw content. Files where description generation failed are flagged in the manifest (`descriptionFailed: true`) and automatically retried on the next `opencode-rag index` run.

> **Recommendation:** Disable (`description.enabled: false`) if you don't have a dedicated GPU or want faster indexing.

### `imageDescription`

Controls image-to-text description generation via vision-capable LLMs. Enabled by default; disable it to skip image files. The `setup` wizard writes `enabled: false` when you decline the vision model (the built-in default is `true`).

```json
{
  "imageDescription": {
    "enabled": true,
    "provider": "ollama",
    "baseUrl": "http://127.0.0.1:11434/api",
    "apiKey": null,
    "model": "minicpm-v4.6",
    "timeoutMs": 60000,
    "proxy": {
      "url": null,
      "username": null,
      "password": null,
      "noProxy": "localhost,127.0.0.1,.local"
    },
    "prompt": "Describe this image in detail for a codebase search index.",
    "concurrency": 2,
    "maxImageBytes": 10485760
  }
}
```

| Option | Default | Description |
|--------|---------|-------------|
| `enabled` | `true` | Enable image description indexing. Defaults to `true`; `setup` writes `false` when the vision model is skipped |
| `provider` | `"ollama"` | Vision provider: `"ollama"`, `"openai"`, `"anthropic"`, `"gemini"`, `"opencode"`, `"opencode-go"`, `"aiapi-network"` |
| `baseUrl` | `http://127.0.0.1:11434/api` | Provider API endpoint |
| `apiKey` | `null` | API key; auto-resolved from env vars, OpenCode provider config, or the OpenCode auth store (`~/.local/share/opencode/auth.json`) |
| `model` | `"minicpm-v4.6"` | Vision model name |
| `timeoutMs` | `60000` | Request timeout (vision calls can be slower) |
| `proxy` | — | Proxy settings (same shape as `embedding.proxy`) |
| `prompt` | `"Describe this image..."` | System prompt sent to the vision model |
| `concurrency` | `2` | Number of parallel description requests during indexing |
| `maxImageBytes` | `10485760` | Skip images larger than this (bytes) |
| `onDemand` | — | Optional overrides for on-demand `describe_image` calls (see below) |

**On-demand overrides (`imageDescription.onDemand`):** the `describe_image` tool (OpenCode plugin, MCP server) and the `opencode-rag describe-image` CLI command can use a different vision backend than the indexing pipeline — e.g. a stronger cloud model for interactive questions while indexing keeps using a local model.

```json
{
  "imageDescription": {
    "enabled": true,
    "provider": "ollama",
    "model": "minicpm-v4.6:latest",
    "baseUrl": "http://127.0.0.1:11434/api",
    "prompt": "Describe this image in detail for a codebase search index.",
    "onDemand": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-5",
      "timeoutMs": 90000
    }
  }
}
```

Every field of the base section except `enabled` can be overridden (`provider`, `model`, `baseUrl`, `apiKey`, `timeoutMs`, `prompt`, `think`, `numCtx`, `keepAlive`, `proxy`, `resizeMaxDimension`); omitted fields fall back to the indexing values. `imageDescription.enabled` stays the master switch — on-demand descriptions require it to be `true`. `apiKey` is auto-resolved for the on-demand provider the same way as for the indexing section. `onDemand` does **not** affect the index, so no re-index is needed when changing it. `opencode-rag setup` health checks report the alternate model as `image description (on-demand)`.

**OpenCode Zen providers (`opencode`, `opencode-go`):** target the Zen chat-completions endpoints (`https://opencode.ai/zen/v1` and `https://opencode.ai/zen/go/v1`) and reuse the API key OpenCode stored via `/connect` (`$XDG_DATA_HOME/opencode/auth.json`, default `~/.local/share/opencode/auth.json`). Both send a stable per-process `x-opencode-session` header and an `opencode-rag/<version>` user agent, as required for Go routing (https://opencode.ai/docs/go/). A `baseUrl` inherited from the indexing section is replaced by the Zen default unless it already points at an `opencode.ai` host. Example on-demand override using the Go subscription:

```json
"onDemand": {
  "provider": "opencode-go",
  "model": "mimo-v2.5",
  "timeoutMs": 180000
}
```

**Notes:**

- Supported raster image extensions: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`. SVG is handled by the XML chunker, not the vision pipeline.
- Descriptions are embedded using the standard embedding provider and stored as vector chunks. Re-index after enabling or changing vision settings.

### `decision`

Controls the local decision-model tool (`make_decision`) — fast classification, routing, policy checks, and rubrics over short text via Ollama decision models ([tev1](https://ollama.com/library/tev1)). **Disabled by default:** tev1 requires Ollama ≥ 0.35 and an explicitly pulled model. Only `provider: "ollama"` is supported.

```json
{
  "decision": {
    "enabled": false,
    "provider": "ollama",
    "baseUrl": "http://127.0.0.1:11434/api",
    "model": "tev1:4b",
    "apiKey": null,
    "timeoutMs": 120000,
    "keepAlive": "30m",
    "maxStateChars": 8000,
    "routeBeforeAsking": false
  }
}
```

| Option | Default | Description |
|--------|---------|-------------|
| `enabled` | `false` | Register the `make_decision` tool (plugin + MCP) and expose `opencode-rag decide` |
| `provider` | `"ollama"` | Decision provider - only `"ollama"` (tev1 via `/v1/systemone`) is supported for now |
| `baseUrl` | `http://127.0.0.1:11434/api` | Decision server URL. Root, `/api`-suffixed, and `/v1`-suffixed URLs are accepted - both suffixes are stripped because decision models are served at `/v1/systemone` |
| `model` | `"tev1:4b"` | Decision model (`tev1`/`tev1:4b`, or `tev1:0.8b` for tight memory budgets); on llama-swap use the model ID (e.g. `"Clef-Flash"`) |
| `apiKey` | `null` | Optional bearer key for key-protected servers (e.g. llama-swap); sent as `Authorization: Bearer <key>` |
| `timeoutMs` | `120000` | Request timeout — the first call may load the model into memory |
| `keepAlive` | `"30m"` | Ollama `keep_alive` value (e.g. `"-1"` to keep the model resident) |
| `maxStateChars` | `8000` | Reject `state` texts longer than this (the model's effective context is ~2k tokens) |
| `routeBeforeAsking` | `false` | When true, the injected agent guidance routes option choices through `make_decision` before asking the user — proceed on a confident answer; ask only when the model is undecided or the choice is preference-based |
| `retryMax` / `retryBaseDelayMs` | `2` / `500` | Retry policy for retryable HTTP statuses and network errors |
| `proxy` | — | Proxy settings (same shape as `embedding.proxy`) |

**Pre-ask routing (`routeBeforeAsking`):** off by default. When enabled, the runtime system prompt, the `AGENTS.md` directive, and the `make-decision` skill tell the agent to resolve option choices with the decision model first, and to ask the user only when the model reports low `confidence` (treat below ~0.3 as undecided) or the decision depends on personal preference. This reduces interruptions without making the model the authority on high-stakes or preference-based choices.

**Prerequisites:** Ollama ≥ 0.35 and a pulled model: `ollama pull tev1:0.8b` (812 MB) or `ollama pull tev1:4b` (4.4 GB). See [Plugin documentation](plugin.md#make_decision) for the tool contract.

### `shellGuard`

Optional safety guard for shell commands. Every `shell`/`bash` command is classified by the local decision model **before it runs**; a command whose `destructive` or `malicious` probability reaches `threshold` is escalated to OpenCode's confirmation prompt, while a clean command executes unchanged. **Disabled by default** — when enabled, every shell command waits for the local model first.

```json
{
  "shellGuard": {
    "enabled": false,
    "threshold": 0.5,
    "timeoutMs": 10000,
    "onError": "allow",
    "cacheTtlMs": 600000,
    "maxCacheEntries": 256
  }
}
```

| Option | Default | Description |
|--------|---------|-------------|
| `enabled` | `false` | Master switch. Independent of `decision.enabled` — the guard has its own gate |
| `threshold` | `0.5` | Flag when `p(destructive)` **or** `p(malicious)` reaches this probability. Lower = more prompts |
| `timeoutMs` | `10000` | Abort a classification after this many ms and apply `onError`. Kept short because the check sits on the critical path of every shell command |
| `onError` | `"allow"` | Classifier failure (timeout, endpoint down, malformed answer): `"allow"` executes the command and logs a warning (fail-open); `"ask"` escalates to the confirmation prompt |
| `cacheTtlMs` | `600000` | Verdict cache TTL in ms (`0` disables the cache). Repeated identical commands are answered instantly |
| `maxCacheEntries` | `256` | Maximum cached verdicts before the oldest are evicted |
| `provider` / `baseUrl` / `model` / `apiKey` | - | Optional backend overrides. Omitted values fall back to the `decision` section (`provider: "ollama"`, `baseUrl: "http://127.0.0.1:11434/api"`, `model: "tev1:4b"`, `apiKey`) |

**How it works:** the guard runs in OpenCode V2's permission `evaluate` hook, which fires after the configured rules are evaluated and before the action runs — for both `allow` and `ask` decisions (`deny` is final and never reaches the evaluator). A flagged command keeps its resolved effect but is upgraded to `ask`, and the confirmation prompt shows the full verdict: model name, both probabilities, and the risk category (`delete_files`, `format_disk`, `process_kill`, `network`, `config_tamper`, `privilege`, or `none`).

**Machine-wide:** put the `shellGuard` block in the [global config](#config-file-discovery) (`~/.config/opencode/opencode-rag.json`) to vet commands in every workspace; a workspace `.opencode/opencode-rag.json` can still override the threshold or switch it off.

**Prompting behaviour:** a flagged command is confirmed **every time**. OpenCode's native "Allow always" saved approvals are keyed by rule, not by this dynamic check, so they cannot suppress it. Commands that classify as clean are not prompted again.

**Backend overrides:** any endpoint that speaks the `/v1/systemone` protocol works. For a llama-swap proxy running Clef/Jev:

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

With the override above, a trailing `/api` is stripped and the request goes to `http://localhost:11437/v1/systemone`. Verdicts are cached by provider+model signature and exact command, so switching the model rebuilds the classifier instead of reusing stale answers. Cached probabilities are re-scored against the current `threshold` and `onError` on every call, so tuning either needs no restart and no cache flush. `shellGuard` edits are picked up on the next shell command (the config file is re-read when its mtime/size changes), so no restart is needed.

**Notes:**

- V2 only: the hook needs the host's permission surface. On hosts without it the guard stays inert; the rest of the plugin works normally.
- Debug log lines (`scope: shell.guard`) record every verdict — `allow`/`FLAG` with both probabilities, category, model, latency, and a command preview — so the threshold can be tuned against real data. Classifier failures are logged as warnings and, under the default `onError: "allow"`, still execute the command.
- Oversized commands are truncated to `decision.maxStateChars` (head 60% + tail), because the decision model's effective context is ~2k tokens.

### `openCode`

Controls the OpenCode plugin integration.

```json
{
  "openCode": {
    "enabled": true,
    "maxContextChunks": 10,
    "readOverride": true,
    "readNoResultsBehavior": "hint",
    "maxReadOutputChars": 50000,
    "readRelatedFilesMax": 5,
    "autoIndex": {
      "enabled": false,
      "debounceMs": 2000,
      "intervalMs": 300000,
      "watcher": "chokidar",
      "idleMinutes": 2,
      "onActivity": "abort",
      "initialPassMaxDelayMs": 600000,
      "checkIntervalMs": 30000
    }
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Enable the plugin |
| `maxContextChunks` | `10` | Max chunks passed to context tool |
| `readOverride` | `true` | Override OpenCode's built-in read to append RAG context |
| `maxReadOutputChars` | `50000` | Max characters for read output |
| `readRelatedFilesMax` | `5` | Max related file suggestions per read |
| `autoIndex.enabled` | `false` | Auto-index changed files in background |
| `autoIndex.debounceMs` | `2000` | Debounce delay for file change events |
| `autoIndex.intervalMs` | `300000` | Periodic full-index interval, only used by git backend (ignored with chokidar) |
| `autoIndex.watcher` | `"chokidar"` | File-change detection backend: `"chokidar"` (real-time FS events) or `"git"` (poll-based diff) |
| `autoIndex.idleMinutes` | `2` | Session must be quiet this long before the plugin-owned watcher acts. Deferred passes coalesce into one at the idle boundary. `0` disables idle gating (pass on change, as before) |
| `autoIndex.onActivity` | `"abort"` | When a session becomes active again mid-pass: `"abort"` stops the pass at the next file boundary (backlog preserved, pause is not counted as a failure), `"finish"` lets the pass complete and only gates new passes |
| `autoIndex.initialPassMaxDelayMs` | `600000` | Cap on deferring the startup/initial pass; a NEVER-indexed workspace runs it regardless of activity (bootstrap override - an un-searchable index is worse than brief contention) |
| `autoIndex.checkIntervalMs` | `30000` | Shared idle-watchdog cadence: re-arms deferred passes, reflects the pause in `watcher-status.json`, and evaluates the auto-sanitize schedule |
| `readNoResultsBehavior` | `"hint"` | Behavior when read returns no results: `"hint"` (suggest related files), `"empty"`, or `"error"` |
| `injectSystemPrompt` | `true` | Inject RAG tool guidance into the system prompt when the session's tool catalog exposes the RAG tools (skipped automatically for tool-less agents such as `explore`; disable to save tokens once agents know the tools) |
| `agentsMdDetail` | `"auto"` | How much of the protocol `AGENTS.md` carries: `"auto"` writes the compact form while `injectSystemPrompt` delivers the full one (one carrier, one copy - the same 40 lines in both cost ~1 100 tokens per turn and measured compliance did not improve), `"full"` always writes the complete protocol (standalone repos, agents without the plugin), `"compact"` always the short form |
| `weakHitThreshold` | `0.5` | Average relevance below which a `search_semantic` result block is labelled weak, so a mandated search that returns near-noise is not read as an answer. `0` disables the label |
| `exploreAgentTools` | `true` | Grant the read-only RAG tools to the built-in `explore` agent (disable to keep explore limited to read/glob/grep) |

### `documentationMode`

Controls the automated documentation mode that drives the agent to add JSDoc/TSDoc comments to undocumented source files via the `/doc` slash command. Disabled by default. No agent tools are registered — documentation is driven entirely through the slash command and the injected system prompt.

```json
{
  "documentationMode": {
    "enabled": false,
    "autoStart": true,
    "batchSize": 5,
    "systemPrompt": "You are a code documentation expert..."
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `false` | Enable the `/doc` slash command and documentation system prompt |
| `autoStart` | `true` | Start documentation mode automatically on launch |
| `batchSize` | `5` | Number of files to process per batch |
| `systemPrompt` | *(built-in)* | System prompt for the documentation agent. Explains how to document public symbols, preserve existing comments, and avoid restating the obvious. |

Progress is persisted in `.opencode/rag_db/doc-mode-progress.json` so subsequent sessions resume where you left off. See [Plugin documentation](plugin.md#5-documentation-mode--slash-command-doc).

### `wikiMode`

Controls the wiki mode that instructs the AI agent to build and maintain a persistent knowledge wiki at `.opencode/wiki/`. **Enabled by default.** Registers the `wiki_graph` / `wiki_lint` agent tools (see `wikiMode.tools`) and drives maintenance through the injected system prompt and the `/wiki` slash command.

```json
{
  "wikiMode": {
    "enabled": true,
    "tools": true,
    "maxPages": 500,
    "systemPrompt": "You are a wiki maintainer for this codebase..."
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Enable the `/wiki` slash command, the wiki maintainer system prompt, and the wiki tools |
| `tools` | `true` | Register `wiki_graph` and `wiki_lint`. `false` keeps the prompt protocol for agents that should only use `read`/`grep` |
| `maxPages` | `500` | Safety cap on pages scanned per report. When exceeded the scan stops and every report flags the counts as floors |
| `systemPrompt` | *(built-in)* | System prompt defining the wiki layout, frontmatter conventions, and the Ingest/Query/Lint/Seed operations |

The built-in system prompt defines the wiki layout (`.opencode/wiki/index.md`, `log.md`, `entities/`, `concepts/`, `sources/`), page frontmatter (`title`, `tags`, `sourceRefs`, `lastReviewed`), and cross-references via `[[wiki/page-name]]` links. See [Plugin documentation](plugin.md#6-wiki-mode--slash-command-wiki).

### `memory`

Controls the quirk/experiential memory system — persistent storage of gotchas, preferences, decisions, and environment constraints that are recalled across sessions. Quirks are embedded and stored in the vector store alongside code chunks, then recalled via semantic search.

```json
{
  "memory": {
    "enabled": true,
    "autoInject": false,
    "minConfidence": 0.5,
    "recallMinScore": 0.72,
    "autoInjectMinScore": 0.75,
    "autoInjectTopK": 1,
    "autoInjectMinTokenOverlap": 2,
    "autoInjectLatencyBudgetMs": 2000,
    "injectOnToolError": true,
    "toolErrorMinScore": 0.7,
    "toolErrorTopK": 2,
    "toolErrorMinTokenOverlap": 1,
    "toolErrorCooldownMs": 60000,
    "toolErrorMaxPerSession": 3,
    "toolErrorLatencyBudgetMs": 1500,
    "autoCreateOnToolError": true,
    "toolErrorCreateMaxPerSession": 2,
    "toolErrorCreateCooldownMs": 600000,
    "toolErrorCreateMinScore": 0.7,
    "toolErrorCreateLatencyBudgetMs": 2000,
    "toolErrorInjectCreated": false,
    "toolErrorProactiveInject": true,
    "toolErrorProactiveMaxItems": 5,
    "decay": {
      "enabled": false,
      "halfLifeDays": 30
    },
    "sanitize": {
      "enabled": true,
      "action": "delete",
      "deleteBelowConfidence": 0.5,
      "duplicateSimilarity": 0.85,
      "protectTags": [],
      "auto": {
        "enabled": false,
        "idleMinutes": 15,
        "minIntervalHours": 24,
        "maxDeletionsPerRun": 25
      }
    }
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Enable quirk memory. When `false`, the `add_quirk` / `recall_quirks` tools are inert and quirks are not recalled. |
| `autoInject` | `false` | Auto-inject relevant quirks on every user message. Quirks are delivered on the `chat.message` surface — appended to the user message — so the provider's cached prompt prefix stays intact (the old system-prompt surface changed the first bytes every turn, issue #43). Gated by `autoInjectMinScore`. The recall query combines the agent's previous response with the current user message. |
| `minConfidence` | `0.5` | Minimum confidence (0–1) for a quirk to be returned by recall. |
| `recallMinScore` | `0.72` | Minimum raw vector similarity (0–1) for a quirk to be returned by manual `recall_quirks` calls. |
| `autoInjectMinScore` | `0.75` | Minimum raw vector similarity (0–1) for quirks to be **auto-injected** (into the user message). Deliberately a high bar — injected quirks occupy context on every turn, so only strongly relevant ones reach the prompt. Set it high (e.g. `0.85`) for a strict semantic gate; lower it to tune how eager injection is. |
| `autoInjectTopK` | `1` | Maximum number of quirks to auto-inject per turn. Lower = fewer irrelevant quirks. |
| `autoInjectMinTokenOverlap` | `2` | Lexical relevance gate for auto-injection. A candidate quirk is dropped unless its content shares at least this many word tokens (≥3 chars) with the user's *current* message — not just the prior assistant text. Prevents meta-quirks (quirks about quirks themselves) from being injected into unrelated tasks where they only matched the combined recall query. Set to `0` to disable. |
| `autoInjectLatencyBudgetMs` | `2000` | Maximum latency (ms) for auto-inject quirk recall. If the embedder is slower than this, injection is skipped for that message. Set to `0` to disable the timeout. |
| `decay.enabled` | `false` | Enable confidence decay over time for aging quirks. |
| `decay.halfLifeDays` | `30` | Number of days after which a quirk's confidence halves (only when decay is enabled). |
| `sanitize.enabled` | `true` | Gate for applying sanitize (`/quirk sanitize apply`, `opencode-rag quirk sanitize --apply`). `false` keeps the dry-run preview working but refuses every mutation. |
| `sanitize.action` | `"delete"` | What an applied deterministic finding does: `"delete"` tombstones the quirk (embedder-free), `"reduce"` halves its confidence (needs a live embedder; next run may delete it), `"report"` mutates nothing. |
| `sanitize.deleteBelowConfidence` | `0.5` | Quirks with confidence at/below this value count as outdated. Defaults to `minConfidence` - such quirks already never surface through recall, so removing them cannot lose reachable knowledge. |
| `sanitize.duplicateSimilarity` | `0.85` | Lexical similarity above which two quirks are near-duplicates. The cluster winner (highest confidence, then newest) is kept; losers are flagged. Same metric as the auto-capture dedup. |
| `sanitize.protectTags` | `[]` | Quirks carrying any of these tags are never removed or reduced (e.g. `["decision"]`). Surfaced as informational `protected` findings in the preview. |
| `sanitize.auto.enabled` | `false` | Opt-in background sanitize while all sessions are idle. Mutates durable memory with nobody typing, hence strictly opt-in; judgment-free subset only, capped per run. See `openCode.autoIndex` docs for the shared watchdog. |
| `sanitize.auto.idleMinutes` | `15` | Quiet minutes required before an auto pass runs (the indexer's gate is separate and shorter - cleanup should wait out real work). |
| `sanitize.auto.minIntervalHours` | `24` | Minimum hours between auto passes (cooldown persisted in `{storePath}/sanitize-status.json`, survives rebuilds and restarts). |
| `sanitize.auto.maxDeletionsPerRun` | `25` | Hard cap per auto pass; overflow findings stay pending for a later run, so a misconfigured threshold can never wipe the store in one go. |
| `passiveCapture` | `false` | Automatically extract quirks from each completed agent turn by running the description LLM on the exchange text (error signals only). Requires `description.enabled`. |
| `promptEnforcement` | `true` | Upgrade the system-prompt quirk nudge into a mandatory trigger with explicit rules (build/test/type errors fixed, undocumented constraints discovered, etc.). |
| `sessionEndExtraction` | `true` | Summarize the full session transcript into quirks on session end (via event hook). Requires `description.enabled`. |
| `autoCaptureMaxPerTurn` | `2` | Maximum number of quirks to auto-capture per turn or session-end pass. |
| `autoCaptureDedupThreshold` | `0.85` | Lexical similarity threshold (0–1) above which a candidate quirk is considered a duplicate of an existing quirk and skipped. |
| `injectOnToolError` | `true` | After a **failed** tool call, recall quirks that match the failure and inject them into the next model request. The failure is also appended to the auto-capture pipeline, so recurring errors can become quirks. |
| `toolErrorMinScore` | `0.7` | Minimum raw vector similarity (0–1) for a quirk to be **injected** after a tool error. This is the "confident match" bar. |
| `toolErrorTopK` | `2` | Maximum number of quirks injected per tool error. |
| `toolErrorMinTokenOverlap` | `1` | Minimum shared word tokens (≥3 chars) between a quirk and the error text. `0` disables the lexical gate. |
| `toolErrorCooldownMs` | `60000` | Cooldown per normalized tool-error signature. The same failure only triggers a recall once per window. |
| `toolErrorMaxPerSession` | `3` | Maximum number of tool-error quirk injections per session. |
| `toolErrorLatencyBudgetMs` | `1500` | Latency budget (ms) for the tool-error recall. If the embedder is slower, no quirk is injected for that failure. |
| `autoCreateOnToolError` | `true` | **Create** a quirk when a failed tool call has no matching memory. The new quirk is a deterministic template built from the tool name and the error text — plus, for a classified cause, the deterministic **fix hint** (`Fix: …`) so the lesson carries an actionable remedy and not only the diagnosis — no LLM involved, so it works even with `description.enabled: false`. It is recorded for *future* sessions; it is not injected into the turn that produced the failure (see `toolErrorInjectCreated`). |
| `toolErrorCreateMaxPerSession` | `2` | Maximum number of tool-error quirks **created** per session. Bounds how much a failing session can write to memory. |
| `toolErrorCreateCooldownMs` | `600000` | Cooldown per normalized tool-error signature for creation (10 min). |
| `toolErrorCreateMinScore` | `0.7` | Minimum raw vector similarity (0–1) for an existing quirk to count as "an equivalent quirk already exists" and therefore **suppress** creation. Deliberately EQUAL to `toolErrorMinScore`: measured on a real workspace, an error query scores 0.55–0.63 against *arbitrary* stored quirks, so a lower floor sits inside the noise band and matches unrelated quirks — which suppressed creation on every real failure. The exact duplicate check (same tool + same cause class) is done by metadata, not by similarity. |
| `toolErrorCreateLatencyBudgetMs` | `2000` | Latency budget (ms) for the creation path (embed + store write). If exceeded, the quirk is still written in the background but not confirmed within the budget. |
| `toolErrorInjectCreated` | `false` | Also inject a freshly created tool-error quirk into the turn that produced the failure. Off by default: the agent already saw the raw error, so the created quirk carries no new information for that turn. |
| `toolErrorProactiveInject` | `true` | Surface known tool gotchas in the **system prompt, before the model picks a tool** — so a failure that already happened in an earlier session is not repeated. Only gotchas whose tool is in the session's tool catalog are injected, and only for *durable* cause classes (unknown tool, schema mismatch, permissions, path). A transient failure (rate limit, timeout) is never warned about in advance — the next call would not fail the same way. The block is **frozen per session** so the provider's prompt-prefix cache survives; a gotcha created mid-session surfaces in the next session. When a gotcha block is injected — or a recalled tool-error block is flushed into the prompt — the plugin also raises a best-effort **TUI toast** (`client.tui.showToast`, once per session for the frozen block) so the user can see what was injected; it is a silent no-op when no client or TUI is present. |
| `toolErrorProactiveMaxItems` | `5` | Maximum number of tool gotchas injected into the system prompt (the block is computed once per session). |
| `interceptAllErrors` | `true` | Intercept failures the host does **not** report as tool errors. A command that exits non-zero, a script that raises, a file that cannot be read, a failed model call — OpenCode reports all of them as `status=completed`, so without this the quirk path never saw them. Detection is high-precision on purpose: only real failure markers qualify (OpenCode's own `Exited with code N`, Node errno codes, Python tracebacks, `npm ERR!`, uncaught JS exceptions, process crashes). A generic `Error:` anywhere or a localized "not found" is deliberately **not** matched — a false positive costs a recall, a possible quirk write, and an injected block in the next model request. |
| `autoCreateOnInterceptedError` | `true` | Allow a failure detected that way to **create** a quirk. The exact duplicate check (same tool + same cause class) keeps it bounded to one quirk per failure kind, so a command that fails differently each time still yields a single entry. Set to `false` to keep the interception recall-only. |

Quirks can also be managed from the CLI — see [CLI Reference: `quirk`](cli.md#quirk). Every `addQuirk` call is vetted by an immutable trust monitor (`src/quirks/monitor.ts`) that rejects content matching blocked destructive patterns (e.g. `rm -rf`, `force push`, `bypass security`). Auto-captured quirks pass through the same trust boundary before storage. Auto-created tool-error quirks are no exception: an error text that contains a blocked pattern (e.g. a shell error echoing `rm -rf …`) is **not** stored — the rejection is logged to the plugin log and the session continues.

### `mcp`

Controls the standalone MCP (Model Context Protocol) server.

```json
{
  "mcp": {
    "enabled": false
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `false` | Auto-start the standalone MCP server on plugin load. Agent tools (`search_semantic`, `get_file_skeleton`, `find_usages`, `describe_image`) and the `chat.message` hook run in-process regardless. Set to `true` only when an external MCP client needs to connect via `opencode-rag mcp`. |

See the [MCP Server](../ReadMe.md#mcp-server) section in the README and [CLI Reference](cli.md#mcp).

### `setup`

Controls workspace setup behaviour. The OpenCode plugin is installed once in
OpenCode's global plugin directory (`~/.config/opencode/plugins/opencode-rag/`),
so a repository does not need plugin files of its own.

```json
{
  "setup": {
    "autoScaffold": true
  }
}
```

| Option | Default | Description |
|---|---|---|
| `autoScaffold` | `true` | Create missing workspace files (`.opencode/opencode-rag.json`, skills, `AGENTS.md`, `.gitignore`) when the plugin loads in a repository that has not been set up yet. Create-only: existing files are never overwritten. Set to `false` to require an explicit `opencode-rag setup`. |

The vector store is **not** affected: `vectorStore.path` is resolved against the workspace, so every repository keeps its own local LanceDB (default `.opencode/rag_db`). Use `--workspace-plugin` if you prefer the per-repository plugin layout instead of the global install.

### `ui`

Controls the web dashboard UI server.

```json
{
  "ui": {
    "port": 3210,
    "host": "127.0.0.1",
    "openBrowser": true,
    "theme": "dark"
  }
}
```

| Option | Default | Description |
|---|---|---|
| `port` | `3210` | HTTP port for the UI server |
| `host` | `"127.0.0.1"` | Bind address. `0.0.0.0` exposes the dashboard beyond the machine (containers, port forwards); the per-run token is the only protection then |
| `openBrowser` | `true` | Automatically open the browser on startup |
| `theme` | `"dark"` | Dashboard theme: `"dark"`, `"light"`, `"plasma"` or `"drama"`. Machine-wide preference — always saved to the global config, editable in the Web UI Config view or via the header toggle (which writes it back). |

Launch with `opencode-rag ui` — or let an interactive `opencode-rag setup` open it on the Configuration view. See [Web UI documentation](webui.md).

### `tui`

Controls the terminal UI (TUI) keybindings for RAG context injection.

```json
{
  "tui": {
    "fileListKeybinding": "ctrl+enter",
    "chunksKeybinding": "ctrl+alt+enter",
    "settingsKeybinding": "alt+s"
  }
}
```

| Option | Default | Description |
|---|---|---|
| `fileListKeybinding` | `"ctrl+enter"` | Hotkey to append a relevant file list to the prompt |
| `chunksKeybinding` | `"ctrl+alt+enter"` | Hotkey to append full code chunks to the prompt |
| `settingsKeybinding` | `"alt+s"` | Hotkey to open the RAG settings dialog. One chord; must be encodable by the terminal (see below) |

All keybindings read the current prompt text combined with the previous assistant response (if any) as the search query. Configurable in the TUI settings menu under "Keybindings" (open with the configured `settingsKeybinding`).

**Why `alt+s`:** legacy terminal encodings cannot represent `ctrl+shift+<letter>` distinctly. In VS Code's integrated terminal (xterm.js) such a chord is **swallowed entirely** — no bytes reach OpenCode — until the terminal and application negotiate the Kitty keyboard protocol; gnome-terminal/VTE instead collapses it to the plain control byte (`ctrl+shift+r` → `0x12`, i.e. `ctrl+r`). `alt+s` travels as `ESC` + `s` (`\x1b s`), the same shape as OpenCode's `alt+f`/`alt+b` bindings, so it works everywhere, including the PowerShell prompt inside VS Code.

The settings dialog binds **exactly one chord** — there is no fallback binding. If you configure a `ctrl+shift+<letter>` chord yourself, it will not fire on terminals without Kitty keyboard support; pick a legacy-safe chord instead (`alt+<letter>`, or `ctrl+alt+<letter>` — note `ctrl+alt` *is* AltGr on Windows, so some layouts/IMs swallow it). Avoid `ctrl+alt+r` if you also use it for `session_rename` in OpenCode's TUI config (`tui.json`).

**Slash-command alternative:** the dialog is also registered in prompt slash completion as **`/rag-settings`** (alias `/rag`). This path goes through ordinary text input, so it works on every terminal irrespective of keyboard-protocol support — use it when a configured chord is swallowed. The command is registered by the TUI plugin role; if OpenCode loads OpenCodeRAG only as a server plugin (a flat `.opencode/plugins/rag-tui.js`), neither the slash command nor the sidebar exists (see [plugin layout](plugin.md#tui-settings-menu)).

### `autoUpdate`

Controls automatic update checking for OpenCodeRAG. When enabled, the plugin
checks GitHub for a newer release on startup and, if one is found, asks the
agent to inform you and offer to install it via `opencode-rag update`.

```json
{
  "autoUpdate": {
    "enabled": true,
    "autoInstall": false,
    "cooldownMs": 3600000,
    "maxConsecutiveFailures": 3
  }
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Check for updates on plugin startup and prompt to install |
| `autoInstall` | `false` | Automatically install the update in the background instead of asking. When true, the plugin runs `npm install -g` and re-syncs the runtime on startup without prompting. A successful install is recorded in the debug log only — it never appears in chat. |
| `cooldownMs` | `3600000` | Minimum time (ms) between auto-install attempts for the same version. Prevents re-installing on every plugin reload. |
| `maxConsecutiveFailures` | `3` | Back off after this many consecutive auto-install failures within the cooldown window. Reset on success. |

When `autoInstall` is `false` (default), the plugin checks GitHub Releases API for new versions on startup. If an update is available (i.e. the newer version is **not installed yet**), a notification is added to the system prompt — exactly once per version: the shown version is persisted in `.update-notice-state.json` in the store path, so restarts and plugin reloads do not re-surface it. You can then run `npm update -g opencode-rag-plugin && opencode-rag setup` to install the update.

When `autoInstall` is `true`, the install runs silently in the background on startup. A cooldown file (`.auto-update-state.json`) in the store path prevents redundant attempts. After a successful install there is **no chat notice** ("vX is installed" never appears in chat); the install is recorded in the debug log only.

### `logging`

```json
{
  "logging": {
    "level": "info",
    "logFilePath": "./.opencode/opencode-rag.log"
  }
}
```

| Option | Default | Description |
|---|---|---|
| `level` | `"info"` | `"debug"`, `"info"`, `"error"`, or `"none"` |
| `logFilePath` | `"./.opencode/opencode-rag.log"` | Path to log file |

### `chunking`

Overrides which parser handles each file extension (`parsers`) and which AST node types are chunked per language (`nodeTypes`). By default, chunkers use function-level node types and a fixed extension → parser mapping.

```json
{
  "chunking": {
    "nodeTypes": {
      "typescript": ["function_declaration", "method_definition", "class_declaration", "arrow_function"],
      "python": ["function_definition", "decorated_definition", "class_definition"]
    },
    "parsers": {
      ".c": "cpp",
      ".cu": "cpp"
    }
  }
}
```

| Field | Type | Description |
|---|---|---|
| `nodeTypes` | `Record<string, string[]>` | Map of language name to AST node types to chunk on |
| `parsers` | `Record<string, string>` | Map of file extension to parser language, overriding the built-in mapping (e.g. `.c` → `cpp`, or a new `.cu` → `cpp`) |

`parsers` keys are normalized (lowercased, leading dot added); values must be a registered parser language (`typescript`, `cpp`, `python`, … or `text`) — invalid entries are reported as config warnings. Mapped extensions are implicitly indexed (no need to repeat them in `indexing.includeExtensions`), and the override applies to chunking, `get_file_skeleton` (tool + MCP), read-tool language labels, and the embedding metadata header. See [chunking.md](chunking.md#parser-overrides-per-extension-chunkingparsers) for details.

`nodeTypes` applies to indexing only (it does not change `get_file_skeleton` output — that uses its own per-extension recipe).

See [chunking.md](chunking.md) for the full strategy and per-language node type details.

These settings are also editable via the **OpenCodeRAG TUI** (`Alt+S` — or `/rag-settings` — → Chunking). The `nodeTypes` and `parsers` fields use a JSON editor — changes apply live (no OpenCode restart) but require re-indexing (`opencode-rag index --force`). The dashboard API accepts the same section via `PUT /api/config`.

### Custom Chunkers

External chunkers can be injected without modifying the source:

```json
{
  "chunkers": [
    { "module": "./path/to/my-chunker.js", "extensions": [".xyz"] }
  ]
}
```

## Config File Discovery

The CLI and plugin resolve configuration as three layers (later layers win):

1. `DEFAULT_CONFIG` (built-in defaults)
2. **Global config** — `$XDG_CONFIG_HOME/opencode/opencode-rag.json`, falling back to `~/.config/opencode/opencode-rag.json`
3. **Workspace config** — the first match of `./.opencode/opencode-rag.json` (canonical), `./opencode-rag.json` (legacy root location), `./.opencode/rag.json` (legacy alias)

Layers are deep-merged section by section, so the global file can carry machine-wide defaults (for example `shellGuard.enabled` or a decision model) that every workspace inherits; a workspace value always overrides the global one. A workspace still works with only the global file present. `--config <path>` makes that file authoritative and bypasses both layers.

Writers (TUI settings dialog, `setup`, `clickhouse setup`, `PUT /api/config`) create and update the **canonical** `.opencode/opencode-rag.json` — never the repository root. `opencode-rag setup` moves a legacy root-level `opencode-rag.json` into `.opencode/`. **Exception — provider options:** the TUI always saves the `provider`/`model`/`baseUrl`/`apiKey`/`vectorDimension` of the `embedding`, `description`, `imageDescription`, `decision` and `reranking` sections to the *global* file only, because those describe the machine, not the repository (and the global file is never committed).

> The global file is new in this release. Existing setups are unaffected until the file exists.

## API Key Auto-Resolution

If `embedding.provider` or `description.provider` is `"openai"` but no `apiKey` is set in `opencode-rag.json`, the plugin auto-resolves the key from OpenCode's own provider configuration:
- `.opencode/opencode.json`
- `opencode.json`
- `~/.config/opencode/opencode.jsonc`

JSONC comments are stripped before parsing.
