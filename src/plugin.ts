/**
 * @fileoverview OpenCode plugin integration for OpenCodeRAG. Registers semantic search,
 * file skeleton, find usages, and describe image tools; hooks into chat messages for
 * automatic context injection and documentation mode.
 */

import type { Plugin, PluginInput, Hooks, ToolDefinition } from "@opencode-ai/plugin";
import { tool, type ToolContext } from "@opencode-ai/plugin/tool";
import { CODE_SEARCH_FILTER, type EmbeddingProvider, type DescriptionProvider, type KeywordIndex, type RerankProvider, type VectorStore, type SearchResult, type MetadataFilter } from "./core/interfaces.js";
import { normalizeFileExtensions } from "./core/filters.js";
import { loadWorkspaceConfig, resolveConfigPaths, findConfigFile, DEFAULT_CONFIG, resolveLogConfig, persistProbedDimension, type RagConfig } from "./core/config.js";
import { createEmbedder, probeEmbeddingDimension } from "./embedder/factory.js";
import { readConfiguredStoreDimension } from "./vectorstore/dimension.js";
import { StateSync } from "./core/state-sync.js";
import { createDescriptionProvider } from "./describer/factory.js";
import { createVectorStore } from "./vectorstore/factory.js";
import { retrieve, type RerankStageOptions, type MinScoreMode } from "./retriever/retriever.js";
import { getRerankerFor } from "./reranker/factory.js";
import { optimizeContext, DEFAULT_CONTEXT_OPTIMIZATION } from "./retriever/context-optimizer.js";
import { loadChunkersFromConfig } from "./chunker/loader.js";
import { appendDebugLog } from "./core/fileLogger.js";
import { loadRuntimeOverrides, applyRuntimeOverrides } from "./core/runtime-overrides.js";
import { createBackgroundIndexer, createSessionIdleTracker, type SessionIdleTracker } from "./watcher.js";
import { createRagReadTool } from "./opencode/create-read-tool.js";
import {
  createFileSkeletonTool,
  createFindUsagesTool,
  createDescribeImageTool,
  createRecallQuirksTool,
  createAddQuirkTool,
  createUpdateQuirkTool,
  createDeleteQuirkTool,
  createMakeDecisionTool,
} from "./opencode/tools.js";
import { createWikiGraphTool, createWikiLintTool } from "./opencode/wiki-tools.js";
import { lintWiki, formatLintReport } from "./wiki/lint.js";
import { getWikiGraph } from "./wiki/graph.js";
import { resolveApiKey } from "./core/resolve-api-key.js";
import { consumePendingRagInjection, peekPendingRagInjection } from "./core/rag-injection-flag.js";
import { loadDocProgress, markSubdirectoryDocumented } from "./core/doc-progress.js";
import { loadManifest } from "./core/manifest.js";
import { createSessionLogger, type SessionLogger } from "./eval/session-logger.js";
import { countTokens } from "./eval/token-counter.js";
import { checkForUpdate, getCurrentVersion, installLatestUpdate, type UpdateInfo } from "./core/version-check.js";
import { loadAutoUpdateState, saveAutoUpdateState, shouldAttemptInstall } from "./core/auto-update-state.js";
import { hasNotifiedUpdate, markUpdateNotified } from "./core/update-notice-state.js";
import { destroyAllPooledConnections } from "./embedder/http.js";
import { listQuirks, lintQuirks, recallQuirks, reconcileQuirks, addQuirk, listToolErrorQuirks, sanitizeQuirks, formatSanitizeFindings, type QuirkStoreDeps } from "./quirks/quirk-store.js";
import { createAutoSanitizeRunner, readSanitizeStatus, formatSanitizeStatusLine, collectSanitizeEvidence } from "./quirks/auto-sanitize.js";
import type { Quirk } from "./quirks/types.js";
import { autoCaptureQuirks, type CaptureExchange } from "./quirks/auto-capture.js";
import {
  detectOutputError,
  detectSessionError,
  extractExitCode,
  type ErrorSource,
} from "./quirks/error-signals.js";
import {
  createToolErrorInjectionState,
  recallToolErrorQuirks,
  formatToolErrorQuirkBlock,
  toToolErrorCaptureEntry,
  type ToolErrorInfo,
  type ToolErrorInjectionState,
  type ToolErrorQuirkHit,
} from "./quirks/tool-error-recall.js";
import {
  buildToolErrorQuirkContent,
  classifyToolErrorCause,
  createToolErrorCreateState,
  createToolErrorQuirk,
  formatToolGotchaBlock,
  hasEquivalentToolGotcha,
  selectToolGotchas,
  TOOL_ERROR_CREATE_DEFAULTS,
  TOOL_ERROR_QUIRK_TAG,
  type ToolErrorCreateState,
} from "./quirks/tool-error-create.js";
import { buildSystemGuidanceLines } from "./opencode/system-guidance.js";
import { weakHitAdvisory } from "./opencode/read-format.js";
import {
  describeAutoInjectSelection,
  formatAutoInjectBlock,
  selectAutoInjectQuirksWithinBudget,
} from "./quirks/auto-inject.js";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSetupFlags, setupPhaseSkipped, SKIPPABLE_SETUP_PHASES } from "./core/setup-flags.js";

/** Maximum entries per session map before oldest entries are evicted. */
const MAX_SESSION_MAP_SIZE = 50;
/** Maximum tool results kept per session (for quirk extraction). */
const MAX_SESSION_TOOL_RESULTS = 20;
/** Session-level error blocks older than this (ms) are dropped, not delivered. */
const TOOL_ERROR_PENDING_TTL_MS = 120_000;
/** How long the tool-error quirk list is cached before it is re-read (ms). */
const TOOL_GOTCHA_CACHE_MS = 30_000;

/** Current RSS in MiB (startup phase diagnostics). */
function rssMb(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

/** File size as a short display string ("n/a" when unreadable). */
function safeFileSizeMb(filePath: string): string {
  try {
    return `${(statSync(filePath).size / (1024 * 1024)).toFixed(1)}MB`;
  } catch {
    return "n/a";
  }
}

/** Recursive directory size as a short display string ("n/a" when unreadable). */
function safeDirSizeMb(dirPath: string): string {
  let total = 0;
  try {
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try { total += statSync(full).size; } catch { /* racing delete */ }
        }
      }
    };
    walk(dirPath);
    return `${(total / (1024 * 1024)).toFixed(1)}MB`;
  } catch {
    return "n/a";
  }
}

/**
 * A cached RAG configuration together with the identity of the file it was
 * loaded from. The mtime is what makes the cache *safe*: when the config file
 * changes on disk the entry is re-read instead of being served stale.
 */
type CachedConfig = {
  /** The loaded configuration (global layer + workspace override). */
  cfg: RagConfig;
  /** Identity of the config files (paths + mtimes) at load time. */
  stamp: string;
};

/** Cache of loaded RAG configurations keyed by workspace directory. */
const configCache = new Map<string, CachedConfig>();
/** Active background indexer instances keyed by workspace directory. */
const backgroundIndexers = new Map<string, { close: () => Promise<void> }>();
/** Active vector stores keyed by workspace directory — closed on reload/shutdown. */
const ragStores = new Map<string, { close: () => Promise<void> }>();
/** Pending update notifications keyed by workspace directory. */
const pendingUpdateInfo = new Map<string, UpdateInfo>();
/** Workspace directories that have already been prompted about an update this session. */
const notifiedUpdateDirs = new Set<string>();

/** Guard flag to prevent re-entrant shutdown. */
let shutdownRegistered = false;

/** Close all active background indexers and vector stores, then destroy idle sockets. */
async function shutdownPluginResources(): Promise<void> {
  for (const [dir, indexer] of backgroundIndexers) {
    try { await indexer.close(); } catch { /* best-effort */ }
    backgroundIndexers.delete(dir);
  }
  for (const [dir, store] of ragStores) {
    try { await store.close(); } catch { /* best-effort */ }
    ragStores.delete(dir);
  }
  configCache.clear();
  pendingUpdateInfo.clear();
  notifiedUpdateDirs.clear();
  destroyAllPooledConnections();
}

/** Register a process.beforeExit handler so that resources are cleaned up
 *  when the OpenCode process exits (rather than only on plugin reload). */
function registerShutdownHandler(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  process.once("beforeExit", () => {
    void shutdownPluginResources();
  });
}

registerShutdownHandler();

/** Set a bounded Map entry, evicting the oldest key if the map exceeds maximum size. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.set(key, value);
    return;
  }
  if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Get or create a Set for a session key in the given Map, bounded by maxSize. */
/**
 * Read an event's payload.
 *
 * V2 puts it in `data` and never sets `properties`; V1 used `properties`.
 * Measured live 2026-10-21 across every event type of a full session:
 * `hasData=true, hasProperties=false` for all of them.
 */
function eventPayload(event: unknown): Record<string, unknown> | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  const data = record.data;
  if (data && typeof data === "object") return data as Record<string, unknown>;
  const properties = record.properties;
  if (properties && typeof properties === "object") return properties as Record<string, unknown>;
  return undefined;
}

function getOrCreateSessionSet(map: Map<string, Set<string>>, key: string, maxSize: number): Set<string> {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    boundedSet(map, key, set, maxSize);
  }
  return set;
}

/** Name of the semantic search tool as exposed to the LLM. */
const CONTEXT_TOOL_NAME = "search_semantic";
/** Marker string injected into context output to identify RAG-sourced content. */
const CONTEXT_MARKER = "search_semantic retrieved context";

/** Hints that refine a semantic retrieval query. */
type RetrievalQueryHints = {
  /** The natural language search query. */
  query: string;
  /** Optional directory/file path patterns to narrow results. */
  pathHints?: string[];
  /** Optional language identifiers to filter results. */
  languageHints?: string[];
  /** Maximum number of results to return. */
  topK?: number;
};

/**
 * Append a verbose log entry with an optional structured payload.
 * The payload is serialised using formatLogPayload for readability.
 */
function appendVerboseLog(
  logFilePath: string,
  scope: string,
  message: string,
  payload?: unknown,
  logLevel?: string,
): void {
  appendDebugLog(logFilePath, {
    scope,
    message: payload
      ? `${message}\n${formatLogPayload(payload)}`
      : message,
  }, logLevel);
}

/**
 * Format an arbitrary value as a human-readable indented string
 * for debug logging. Handles null, primitives, arrays, and nested objects.
 */
function formatLogPayload(value: unknown, indent = 0): string {
  const prefix = "  ".repeat(indent);

  if (value === null) {
    return `${prefix}null`;
  }

  if (typeof value === "string") {
    return indentMultiline(value, indent);
  }

  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return `${prefix}${String(value)}`;
  }

  if (typeof value === "undefined") {
    return `${prefix}undefined`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${prefix}[]`;
    }

    return value
      .map((item) => {
        if (item === null || typeof item === "number" || typeof item === "boolean" || typeof item === "bigint") {
          return `${prefix}- ${String(item)}`;
        }

        if (typeof item === "undefined") {
          return `${prefix}- undefined`;
        }

        if (typeof item === "string") {
          return `${prefix}- ${item.includes("\n") ? `\n${indentMultiline(item, indent + 1)}` : item}`;
        }

        return `${prefix}-\n${formatLogPayload(item, indent + 1)}`;
      })
      .join("\n");
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return `${prefix}{}`;
    }

    return entries
      .map(([key, nested]) => {
        if (nested === null || typeof nested === "number" || typeof nested === "boolean" || typeof nested === "bigint") {
          return `${prefix}${key}: ${String(nested)}`;
        }

        if (typeof nested === "undefined") {
          return `${prefix}${key}: undefined`;
        }

        if (typeof nested === "string") {
          return `${prefix}${key}:\n${indentMultiline(nested, indent + 1)}`;
        }

        return `${prefix}${key}:\n${formatLogPayload(nested, indent + 1)}`;
      })
      .join("\n");
  }

  return `${prefix}${String(value)}`;
}

/**
 * Indent every line of a multi-line string by the given number of
 * two-space indentation levels.
 */
function indentMultiline(text: string, indent: number): string {
  const prefix = "  ".repeat(indent);
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

/**
 * mtime of a config file in milliseconds, or -1 when it does not exist.
 */
function configFileMtime(configPath: string | undefined): number {
  if (!configPath) return -1;
  try {
    return statSync(configPath).mtimeMs;
  } catch {
    return -1;
  }
}

/** Identity of the config layers (global + workspace paths and mtimes). */
function configStamp(paths: { global?: string; workspace?: string }): string {
  return [
    paths.global ? `${paths.global}:${configFileMtime(paths.global)}` : "",
    paths.workspace ? `${paths.workspace}:${configFileMtime(paths.workspace)}` : "",
  ].join("|");
}

/**
 * Describe where a workspace's effective config is read from.
 *
 * Slash-command gates (`/doc`, `/wiki`, `/quirk`) report "not enabled" from a
 * config object, and without provenance the report is not actionable: a
 * higher-precedence layer (`.opencode/opencode-rag.json`) silently shadows the
 * root file, and a plugin that booted before an edit keeps serving its startup
 * snapshot. Printed in the command's response and in the plugin log.
 *
 * @param directory - Workspace directory the plugin was loaded for.
 * @returns One line naming the directory and both config layers (`none` when absent).
 */
export function describeConfigSource(directory: string): string {
  const paths = resolveConfigPaths(directory);
  return `directory: ${directory}; workspace: ${paths.workspace ?? "none"}; global: ${paths.global ?? "none"}`;
}

/**
 * Load the RAG configuration for a directory: DEFAULT_CONFIG, then the global
 * layer (`~/.config/opencode/opencode-rag.json`), then the first workspace
 * config found (`.opencode/opencode-rag.json`, then the legacy
 * `opencode-rag.json` / `.opencode/rag.json`).
 *
 * The result is cached per directory and re-read whenever either config file
 * changes on disk, so an edited API key, baseUrl, or global `shellGuard` switch
 * does not require a restart.
 */
export async function getConfig(directory: string): Promise<RagConfig> {
  const paths = resolveConfigPaths(directory);
  const stamp = configStamp(paths);
  const cached = configCache.get(directory);
  if (cached && cached.stamp === stamp) {
    return cached.cfg;
  }

  if (paths.global || paths.workspace) {
    try {
      const cfg = loadWorkspaceConfig(directory);
      const baseDir = paths.workspace
        ? path.dirname(paths.workspace)
        : paths.global
          ? path.dirname(paths.global)
          : directory;
      await loadChunkersFromConfig(cfg, baseDir);
      const hadKey = !!cfg.embedding.apiKey;
      resolveApiKey(cfg, directory);
      if (!hadKey && cfg.embedding.apiKey) {
        appendDebugLog(path.resolve(directory, ".opencode", "opencode-rag.log"), {
          scope: "config",
          message: `Resolved embedding API key from ${process.env.OPENAI_API_KEY ? "OPENAI_API_KEY env var" : "OpenCode provider config"}`,
        });
      }
      configCache.set(directory, { cfg, stamp });
      return cfg;
    } catch (err) {
      appendDebugLog(path.resolve(directory, ".opencode", "opencode-rag.log"), {
        scope: "config",
        message: `Failed to load config from ${paths.workspace ?? paths.global}`,
        error: err,
      });
    }
  }

  // Deep-clone so a later resolveApiKey() cannot mutate the shared
  // DEFAULT_CONFIG singleton.
  const cfg = structuredClone(DEFAULT_CONFIG);
  configCache.set(directory, { cfg, stamp });
  return cfg;
}

/**
 * Re-read a workspace's config when either the global or workspace file
 * changed on disk.
 *
 * Only a config that this module loaded from a file is refreshed — the cache
 * entry is the proof that the files are the source of truth for that
 * workspace. A caller that supplies its own configuration (tests, embedders)
 * keeps it.
 *
 * Synchronous on purpose: this runs on the hot path (every effective-config
 * lookup) and `loadWorkspaceConfig` is synchronous. The pluggable-chunker side
 * effect (`loadChunkersFromConfig`) mutates a global registry and is therefore
 * re-applied asynchronously — it is not needed by the embedding path this
 * refresh exists to fix.
 *
 * @param directory - Workspace directory whose config should be refreshed.
 * @param fallback - Config to use when the workspace has no file-backed config.
 * @returns The configuration currently in effect.
 */
export function refreshConfig(directory: string, fallback: RagConfig): RagConfig {
  const cached = configCache.get(directory);
  if (!cached) {
    // No file-backed config for this workspace — the caller's config stands.
    return fallback;
  }

  const paths = resolveConfigPaths(directory);
  const stamp = configStamp(paths);
  if (cached.stamp === stamp) {
    return cached.cfg;
  }
  if (!paths.global && !paths.workspace) {
    // The config files were removed — keep serving the last known config.
    return cached.cfg;
  }
  try {
    const cfg = loadWorkspaceConfig(directory);
    resolveApiKey(cfg, directory);
    const baseDir = paths.workspace
      ? path.dirname(paths.workspace)
      : paths.global
        ? path.dirname(paths.global)
        : directory;
    void loadChunkersFromConfig(cfg, baseDir).catch(() => { /* best-effort */ });
    configCache.set(directory, { cfg, stamp });
    return cfg;
  } catch (err) {
    appendDebugLog(path.resolve(directory, ".opencode", "opencode-rag.log"), {
      scope: "config",
      message: `Failed to reload config from ${paths.workspace ?? paths.global}`,
      error: err,
    });
    return cached.cfg;
  }
}

/**
 * Identity of the embedding-relevant configuration. A change means the
 * embedding provider has to be rebuilt (different key, baseUrl, model, …).
 */
function embeddingSignature(cfg: RagConfig): string {
  const e = cfg.embedding;
  return [
    e.provider,
    e.baseUrl ?? "",
    e.model,
    e.apiKey ?? "",
    e.timeoutMs ?? "",
    JSON.stringify(e.proxy ?? null),
  ].join("\u0000");
}

/**
 * Wrap an embedding provider so it follows the live configuration.
 *
 * The provider is rebuilt whenever the embedding-relevant config changes on
 * disk. Without this, the provider built at plugin setup kept using a stale
 * API key / baseUrl until OpenCode was restarted — which surfaced as a 401
 * that looked like an OpenAI auth error while the CLI worked fine against the
 * very same config file.
 *
 * @param getConfig - Returns the configuration currently in effect.
 * @param create - Factory that builds a provider for a configuration.
 * @param initial - Provider to use until the configuration changes.
 * @returns A provider that tracks the live configuration.
 */
export function createLiveEmbedder(
  getConfig: () => RagConfig,
  create: (cfg: RagConfig) => EmbeddingProvider,
  initial?: EmbeddingProvider,
): EmbeddingProvider {
  let provider = initial ?? create(getConfig());
  let signature = embeddingSignature(getConfig());

  function current(): EmbeddingProvider {
    const cfg = getConfig();
    const sig = embeddingSignature(cfg);
    if (sig !== signature) {
      provider = create(cfg);
      signature = sig;
    }
    return provider;
  }

  return {
    get name(): string {
      return current().name;
    },
    async embed(texts: string[], purpose?: "query" | "document"): Promise<number[][]> {
      return current().embed(texts, purpose);
    },
  };
}

/**
 * Format retrieval results into a Markdown context block for LLM injection.
 * Includes per-chunk file paths, line numbers, relevance scores, and descriptions.
 *
 * A block whose average relevance sits under `weakHitThreshold` is labelled
 * inline. Without the label a mandated search that returns near-noise reads as an
 * answer, which is how the tool earns a reputation it does not deserve (measured
 * on one workspace: 11 % of searches came back under 0.35 and the agent stopped
 * calling the tool, not because it failed but because it looked pointless).
 *
 * @param results - Retrieval results, best first.
 * @param weakHitThreshold - Average-relevance floor for the label; `0` disables it.
 */
function formatContext(
  results: Awaited<ReturnType<typeof retrieve>>,
  weakHitThreshold = 0.5
): string {
  if (results.length === 0) return "";

  const avgScore = results.reduce((sum, r) => sum + r.score, 0) / results.length;

  const parts: string[] = [];
  parts.push(`\n**${CONTEXT_MARKER}** _(context: ${results.length} chunks, avg relevance: ${avgScore.toFixed(2)})_\n`);
  const advisory = weakHitAdvisory(avgScore, weakHitThreshold);
  if (advisory) parts.push(`${advisory}\n`);
  parts.push("---\n");

  for (const r of results) {
    const m = r.chunk.metadata;
    parts.push(
      `[${m.filePath}:${m.startLine}-${m.endLine}] (${m.language}, score: ${r.score.toFixed(2)})`
    );
    if (r.chunk.description) {
      parts.push(`> ${r.chunk.description}`);
    }
    parts.push("```" + m.language);
    parts.push(r.chunk.content);
    parts.push("```\n");
  }

  parts.push("---\n");
  return parts.join("\n");
}

/** Format retrieved code chunks for injection into a user message (used by hotkey "chunks" mode). */
function formatAutoInjectContext(
  results: SearchResult[],
  worktree: string,
  maxTokens: number,
  maxChunks: number
): string {
  if (results.length === 0) return "";

  const sorted = [...results].sort((a, b) => b.score - a.score);
  const included = sorted.slice(0, maxChunks);

  const buildString = (items: SearchResult[]): string => {
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const uniqueFiles = new Set(items.map((r) => r.chunk.metadata.filePath));
    const minScore = last.score;
    const maxScore = first.score;

    const lines: string[] = [];
    lines.push(`\n**Auto-retrieved code context** _(context: ${items.length} chunk${items.length === 1 ? "" : "s"}, ${uniqueFiles.size} file${uniqueFiles.size === 1 ? "" : "s"}, relevance ${minScore.toFixed(2)}–${maxScore.toFixed(2)})_\n`);
    lines.push("---\n");

    for (const r of items) {
      const m = r.chunk.metadata;
      const relPath = path.relative(worktree, m.filePath).replace(/\\/g, "/");
      lines.push(`[${relPath}:${m.startLine}-${m.endLine}] (${m.language}, score: ${r.score.toFixed(2)})`);
      if (r.chunk.description) {
        lines.push(`> ${r.chunk.description}`);
      }
      lines.push("```" + m.language);
      lines.push(r.chunk.content);
      lines.push("```\n");
    }

    lines.push("---");
    return lines.join("\n");
  };

  let formatted = buildString(included);
  while (countTokens(formatted) > maxTokens && included.length > 1) {
    included.pop();
    formatted = buildString(included);
  }

  return formatted;
}

/**
 * Build the effective query string from a RetrievalQueryHints object,
 * appending path and language hints as additional context.
 */
function buildRetrievalQuery(hints: RetrievalQueryHints): string {
  const parts: string[] = [hints.query.trim()];

  const pathHints = hints.pathHints?.map((hint) => hint.trim()).filter((hint) => hint.length > 0) ?? [];
  if (pathHints.length > 0) {
    parts.push(`Path hints: ${pathHints.join(", ")}`);
  }

  const languageHints = hints.languageHints?.map((hint) => hint.trim()).filter((hint) => hint.length > 0) ?? [];
  if (languageHints.length > 0) {
    parts.push(`Language hints: ${languageHints.join(", ")}`);
  }

  return parts.join("\n").trim();
}

/**
 * Perform a retrieval query against the vector store with the given parameters.
 * Returns an empty array for blank queries.
 */
async function retrieveContext(
  query: string,
  embedder: EmbeddingProvider,
  store: VectorStore,
  topK: number,
  retrieveFn: typeof retrieve = retrieve,
  minScore = 0,
  keywordIndex?: KeywordIndex,
  keywordWeight?: number,
  queryPrefix?: string,
  explain = false,
  hybridEnabled?: boolean,
  filter?: MetadataFilter,
  reranker?: RerankProvider,
  reranking?: RerankStageOptions,
  minScoreMode?: MinScoreMode
): Promise<SearchResult[]> {
  if (query.trim().length === 0) return [];
  return retrieveFn(query, embedder, store, { topK, minScore, keywordIndex, keywordWeight, hybridEnabled, queryPrefix, explain, filter, reranker, reranking, minScoreMode });
}

/**
 * Load results from one or two queries (primary + optional extra), optimize
 * them via context optimization (adjacent merge, similarity dedup, file cap),
 * sort by descending score, and limit to maxContextChunks from config.
 */
async function loadRetrievedResults(
  query: string,
  embedder: EmbeddingProvider,
  store: VectorStore,
  cfg: RagConfig,
  retrieveFn: typeof retrieve = retrieve,
  topK = cfg.retrieval.topK,
  extraQuery?: string,
  keywordIndex?: KeywordIndex,
  queryPrefix?: string,
  explain = false,
  filter?: MetadataFilter,
  reranker?: RerankProvider,
  reranking?: RerankStageOptions
): Promise<SearchResult[]> {
  const minScore = cfg.retrieval.minScore;
  const minScoreMode = cfg.retrieval.minScoreMode;
  const kw = cfg.retrieval.hybridSearch?.keywordWeight;
  const hybridEnabled = cfg.retrieval.hybridSearch?.enabled;
  const primaryResults = await retrieveContext(query, embedder, store, topK, retrieveFn, minScore, keywordIndex, kw, queryPrefix, explain, hybridEnabled, filter, reranker, reranking, minScoreMode);
  const extraResults = extraQuery
    ? await retrieveContext(extraQuery, embedder, store, topK, retrieveFn, minScore, keywordIndex, kw, queryPrefix, explain, hybridEnabled, filter, reranker, reranking, minScoreMode)
    : [];

  const optCfg = cfg.retrieval.contextOptimization ?? DEFAULT_CONTEXT_OPTIMIZATION;
  return optimizeContext([...primaryResults, ...extraResults], { topK, config: optCfg })
    .sort((a, b) => b.score - a.score)
    .slice(0, cfg.openCode.maxContextChunks);
}

/** Internal dependencies that can be overridden for testing. */
type RagPluginDependencies = {
  createEmbedder: typeof createEmbedder;
  createStore: (storePath: string, dimension: number, config: RagConfig, workspaceDir: string) => VectorStore;
  retrieve: typeof retrieve;
};

/** Default set of plugin dependencies using the real implementations. */
const defaultDependencies: RagPluginDependencies = {
  createEmbedder,
  createStore: (storePath, dimension, config, workspaceDir) => createVectorStore(config, storePath, dimension, workspaceDir),
  retrieve,
};

/** Options for constructing the RAG hooks object. */
type CreateRagHooksOptions = {
  /** Loaded RAG configuration. */
  cfg: RagConfig;
  /** Absolute path to the vector store directory. */
  storePath: string;
  /** Path to the debug log file. */
  logFilePath: string;
  /** Log level for controlling verbosity. */
  logLevel?: string;
  /** The workspace root directory. */
  worktree: string;
  /** Optional dependency overrides (for testing). */
  dependencies?: Partial<RagPluginDependencies>;
  /** Pre-created vector store instance. */
  store?: VectorStore;
  /** Pre-created embedding provider instance. */
  embedder?: EmbeddingProvider;
  /** Pre-loaded keyword index for hybrid search. */
  keywordIndex?: KeywordIndex;
  /** Pre-created description provider for chunk descriptions. */
  descriptionProvider?: DescriptionProvider;
  /** Durable-state synchronizer (ClickHouse); used to flush quirk writes. */
  stateSync?: StateSync;
  /**
   * OpenCode SDK client (`input.client`), used for best-effort TUI toasts that
   * make quirk / tool-gotcha injections visible in the session. Optional:
   * headless, MCP and test contexts have no client.
   */
  client?: PluginInput["client"];
  /**
   * Session idle tracker shared with the background watcher (created by
   * `ragPlugin`). The `event()` hook feeds it; the idle gate and the
   * auto-sanitize schedule read it. Optional: standalone/test hook factories
   * have no watcher to feed.
   */
  sessionIdle?: SessionIdleTracker;
};

/**
 * Plugin tool names advertised by the mandatory guidance and granted to the
 * built-in `explore` agent. `read` is deliberately absent — the read override
 * shadows a built-in tool name and is ambiguous.
 */
export const RAG_TOOL_NAMES = [
  "search_semantic",
  "get_file_skeleton",
  "find_usages",
  "describe_image",
  "make_decision",
  "recall_quirks",
  "add_quirk",
  "update_quirk",
  "delete_quirk",
] as const;

/**
 * Built-in agents that ship with a permission policy denying every RAG tool
 * (e.g. `explore`: deny all except read/glob/grep and the web tools). When the
 * host sends no tool catalog, the guidance gate assumes they lack the tools —
 * unless the explore tool grant (openCode.exploreAgentTools) is active.
 */
const TOOLLESS_BUILTIN_AGENTS = new Set(["explore"]);

/**
 * Decide whether the mandatory RAG guidance should be injected into the
 * session's system prompt. OpenCode V2 passes the session's tool catalog to
 * the context hook: advertise the tools only when at least one RAG tool is
 * actually exposed. Restricted agents (`explore`) and custom permission
 * overrides would otherwise receive an inert mandate referencing tools they
 * cannot call. Hosts that do not send a catalog assume the legacy state —
 * tool-less built-in agents stay skipped unless the explore tool grant is on.
 */
function shouldInjectSystemGuidance(
  tools: Record<string, unknown> | undefined,
  agent: string | undefined,
  exploreToolsGranted: boolean,
): boolean {
  if (tools) {
    return RAG_TOOL_NAMES.some((name) => name in tools);
  }
  if (agent !== undefined && TOOLLESS_BUILTIN_AGENTS.has(agent)) {
    return exploreToolsGranted;
  }
  return true;
}

/**
 * Format a list of relevant files (aggregated from chunks) for display.
 * Groups chunks by file path and sorts by maximum relevance score.
 * Includes an AGENTS.md-style tool usage reminder at the end.
 */
function formatFileList(results: SearchResult[], worktree: string, maxFiles = 10): string {
  const fileMap = new Map<string, { lines: number[]; scores: number[] }>();

  for (const r of results) {
    const m = r.chunk.metadata;
    const existing = fileMap.get(m.filePath);
    if (existing) {
      existing.lines.push(m.startLine, m.endLine);
      existing.scores.push(r.score);
    } else {
      fileMap.set(m.filePath, {
        lines: [m.startLine, m.endLine],
        scores: [r.score],
      });
    }
  }

  const sorted = [...fileMap.entries()]
    .sort((a, b) => Math.max(...b[1].scores) - Math.max(...a[1].scores))
    .slice(0, maxFiles);

  if (sorted.length === 0) return "";

  const lines: string[] = [];
  lines.push("Relevant files:");
  for (const [filePath, info] of sorted) {
    const relPath = path.relative(worktree, filePath).replace(/\\/g, "/");
    const minLine = Math.min(...info.lines);
    const maxLine = Math.max(...info.lines);
    const relevance = Math.max(...info.scores).toFixed(2);
    const lang = results.find((r) => r.chunk.metadata.filePath === filePath)?.chunk.metadata.language ?? "";
    lines.push(`${relPath} (${lang}, lines ${minLine}-${maxLine}, relevance ${relevance})`);
  }
  lines.push("\nFor more context, use: `search_semantic` for code search, `find_usages` before editing, `get_file_skeleton` to orient in files.");
  let linesReturn = lines.join("\n");
  return linesReturn;
}

/**
 * Extract the user message text from chat.message hook input/output.
 *
 * Attempts to find the user's message content from output.message first
 * (via parts/text), then falls back to input fields.
 *
 * @param input - The incoming hook input containing session and message metadata.
 * @param output - The output object potentially containing the user's message parts.
 * @returns The extracted user message text, or an empty string if not found.
 */
function extractUserMessageText(
  _input: { sessionID: string; agent?: string; model?: { providerID: string; modelID: string }; messageID?: string; variant?: string },
  output?: { message?: unknown; parts?: unknown[] }
): string {
  // Try to extract from output.parts first (most common path)
  if (output?.message) {
    const msg = output.message as Record<string, unknown>;
    // Check for parts array in message
    const parts = (Array.isArray(msg.parts) ? msg.parts : undefined) ?? output.parts;
    if (parts) {
      const textParts = parts
        .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
        .map((p) => (typeof p.text === "string" ? p.text : ""))
        .filter((t) => t.length > 0);
      if (textParts.length > 0) {
        return textParts.join(" ");
      }
    }
    // Check for content string in message
    if (typeof msg.content === "string" && msg.content.length > 0) {
      return msg.content;
    }
  }
  return "";
}

/**
 * Create the RAG plugin hook implementations for an OpenCode workspace.
 *
 * Wires together the vector store, embedder, keyword index, and description
 * provider into OpenCode's hook system. Handles:
 * - Automatic context injection on chat messages
 * - Documentation mode auto-kickoff
 * - Tool registration (semantic search, file skeleton, find usages, describe image)
 * - Session-level caching and evaluation logging
 *
 * @param options - Configuration and dependencies for building the hooks.
 * @returns A complete set of OpenCode hooks for RAG functionality.
 */
export function createRagHooks(options: CreateRagHooksOptions): Hooks {
  const dependencies: RagPluginDependencies = {
    ...defaultDependencies,
    ...options.dependencies,
  };
  const configuredDimension = options.cfg.embedding.vectorDimension;
  const store = options.store ?? dependencies.createStore(
    options.storePath,
    configuredDimension && configuredDimension > 0 ? configuredDimension : 384,
    options.cfg,
    options.worktree,
  );
  const keywordIndex = options.keywordIndex;
  const flushState = options.stateSync
    ? () => options.stateSync!.flush(["quirks"])
    : undefined;

  // Runtime overrides for live config editing from TUI
  let cachedOverrides = loadRuntimeOverrides(options.storePath);
  let overridesLastCheck = 0;
  // How often the override file is re-read from disk. The documented value
  // was 5s; the code had drifted to 1h, which made every "live" TUI edit
  // (including `chunking.parsers`) take up to an hour to take effect — the
  // edit looked broken. Override with OPENCODE_RAG_OVERRIDES_TTL_MS.
  const OVERRIDES_TTL_MS = Number(process.env.OPENCODE_RAG_OVERRIDES_TTL_MS) || 5000;
  let lastEffectiveCfg: RagConfig | null = null;
  let lastEffectiveCfgTime = 0;

  function getEffectiveCfg(): RagConfig {
    if (Date.now() - overridesLastCheck > OVERRIDES_TTL_MS) {
      cachedOverrides = loadRuntimeOverrides(options.storePath);
      overridesLastCheck = Date.now();
      lastEffectiveCfg = null;
    }
    if (lastEffectiveCfg && Date.now() - lastEffectiveCfgTime < 1000) {
      return lastEffectiveCfg;
    }
    // Re-read the config file when it changed on disk, so an edited API key /
    // baseUrl / model takes effect without restarting OpenCode.
    lastEffectiveCfg = applyRuntimeOverrides(refreshConfig(options.worktree, options.cfg), cachedOverrides);
    lastEffectiveCfgTime = Date.now();
    return lastEffectiveCfg;
  }

  /**
   * Config used by the slash-command gates (`/doc`, `/wiki`, `/quirk`).
   *
   * These are cold paths, so read the workspace config straight from disk
   * instead of trusting the cached startup snapshot: the gate must agree with
   * the file the user just edited, even when the plugin started before that
   * edit. This matters because OpenCode V2 runs plugins inside a shared
   * background service that survives TUI restarts, so "restart OpenCode" does
   * not necessarily reload the plugin.
   *
   * Falls back to the effective config when the workspace has no config file
   * or the file cannot be parsed (the last known config keeps serving).
   */
  function slashCommandConfig(): RagConfig {
    try {
      const paths = resolveConfigPaths(options.worktree);
      if (paths.workspace || paths.global) {
        return applyRuntimeOverrides(loadWorkspaceConfig(options.worktree, false), cachedOverrides);
      }
    } catch {
      // Unreadable/malformed config — fall through to the last known config.
    }
    return getEffectiveCfg();
  }

  // The embedder follows the live configuration: when the config file changes
  // (new API key, baseUrl or model) the provider is rebuilt instead of
  // keeping the one built at plugin setup.
  //
  // Created *after* the override state above on purpose — the facade resolves
  // the effective config eagerly, which would otherwise hit the temporal dead
  // zone of those `let` bindings.
  const embedder = options.embedder ?? createLiveEmbedder(
    () => getEffectiveCfg(),
    (cfg) => dependencies.createEmbedder(cfg),
  );

  // Session-level caches for lazy retrieval
  const sessionLastMessage = new Map<string, string>();
  const sessionRetrievalCache = new Map<string, { messageText: string; rawResults: SearchResult[] }>();
  // Track the current assistant message text per session for 2-message search queries.
  const sessionAssistantMessageId = new Map<string, string>();
  const sessionAssistantText = new Map<string, string>();

  // Auto-capture maps: previous user request per session, tool results, and full transcript
  const sessionPrevUserReq = new Map<string, string>();
  const sessionToolResults = new Map<string, { tool: string; output: string }[]>();
  // Foreground shell-call timing for the long-running-command feature.
  const sessionShellStart = new Map<string, { sessionID: string; start: number; command: string }>();
  const sessionShellLongCount = new Map<string, number>();
  const sessionTranscript = new Map<string, CaptureExchange[]>();
  // Track quirk IDs already injected per session to avoid duplicate injection
  const sessionInjectedQuirks = new Map<string, Set<string>>();
  // Tool-error quirk path: per-session injection state (cooldown/budget).
  // Recalled blocks are delivered from `tool.execute.after` onto the failing
  // call's own result (see issue #47).
  const sessionToolErrorState = new Map<string, ToolErrorInjectionState>();
  // Tool-error quirk creation: per-session budget/cooldown for the quirks the
  // plugin writes itself when a failure has no matching memory.
  const sessionToolErrorCreateState = new Map<string, ToolErrorCreateState>();
  // Blocks recalled for SESSION-level failures (a failed model/provider call —
  // no tool result to ride on). They wait briefly for the next tool result or
  // user message of their session, which is cache-safe: appending to the NEWEST
  // content never rewrites the provider's cached prompt prefix (issue #47).
  // They must never be flushed into the system prompt — that is what dropped
  // the cache on every request around an intercepted error.
  const sessionPendingToolErrorQuirk = new Map<string, { block: string; ts: number }>();
  // Tool-gotcha cache: the tool-error quirks change rarely, so the audit log is
  // read at most every TOOL_GOTCHA_CACHE_MS instead of on every model request.
  const toolGotchaCache = new Map<string, { quirks: Quirk[]; fetchedAt: number }>();
  // The tool-gotcha block injected into the system prompt is FROZEN per
  // session. It sits at the front of the provider's cached prompt prefix, so a
  // block that changes between requests invalidates the whole prefix and forces
  // a full re-prefill (issue #43). A gotcha created mid-session surfaces in the
  // next session; the per-turn `injectOnToolError` path still covers the
  // failure that just happened.
  const sessionToolGotchaBlocks = new Map<string, { block: string; tools: string[] }>();

  // Evaluation session logger — captures OpenCode events for analysis
  const sessionLogger: SessionLogger = createSessionLogger(options.storePath);

  appendDebugLog(options.logFilePath, {
    scope: "plugin",
    message: "OpenCode plugin initialized",
  });

  const readOverride = getEffectiveCfg().openCode.readOverride === true;

  /**
   * Read the auto-created tool-error quirks, cached briefly.
   *
   * Runs on the first model request of a session (the proactive tool-gotcha
   * block is frozen per session) and on the tool-error path, so it must not hit
   * the disk every time. The cache is invalidated explicitly when a new
   * tool-error quirk is created.
   */
  async function getToolErrorQuirks(deps: QuirkStoreDeps): Promise<Quirk[]> {
    const key = options.storePath;
    const now = Date.now();
    const cached = toolGotchaCache.get(key);
    if (cached && now - cached.fetchedAt < TOOL_GOTCHA_CACHE_MS) return cached.quirks;
    const quirks = await listToolErrorQuirks(deps);
    toolGotchaCache.set(key, { quirks, fetchedAt: now });
    return quirks;
  }

  /**
   * Best-effort TUI toast so the user can SEE what the plugin injects into the
   * system prompt. Never throws and never blocks the request path: `client` is
   * absent in headless/MCP/test contexts, and the TUI may be closed — both are
   * silent no-ops. Fire-and-forget: the HTTP call is not awaited.
   */
  function toastInjection(message: string): void {
    try {
      const tui = options.client?.tui;
      if (!tui?.showToast) return;
      void Promise.resolve(
        tui.showToast({
          body: { title: "OpenCodeRAG", message, variant: "info" },
          query: { directory: options.worktree },
        }),
      ).catch(() => {});
    } catch {
      // best-effort visibility — a toast must never break a request
    }
  }

  const retrievalTool = tool({
    description:
      "Search the indexed codebase by meaning, not just keywords. " +
      "Call it IN the first tool batch of any code task - before planning, reading, or answering - and again when the working area changes. " +
      "Prefer it over grep for 'where is X' / 'how does X work' questions; grep stays right for an exact identifier you already have. " +
      "Exception: when another system owns the current copy (source control, an MCP server, a database, an API), fetch it there first - this index covers the local mirror. " +
      "Returns the most relevant code snippets with file paths, line numbers, and relevance scores; a low average score means the query was wrong, not that the code is missing.",
    args: {
      query: tool.schema.string().min(1, "A retrieval query is required."),
      pathHints: tool.schema.array(tool.schema.string().min(1)).max(10).optional(),
      languageHints: tool.schema.array(tool.schema.string().min(1)).max(10).optional(),
      fileExtensions: tool.schema.array(tool.schema.string().min(1)).max(10).optional(),
      topK: tool.schema.number().int().min(1).max(25).optional(),
      explain: tool.schema.boolean().optional(),
    },
    async execute(args, _context: ToolContext) {
      try {
        const count = await store.count();
        if (count === 0) {
          appendVerboseLog(options.logFilePath, CONTEXT_TOOL_NAME, "retrieval requested but no chunks are indexed", {
            query: args.query,
            pathHints: args.pathHints ?? [],
            languageHints: args.languageHints ?? [],
            fileExtensions: args.fileExtensions ?? [],
            topK: args.topK ?? getEffectiveCfg().retrieval.topK,
          });

          return {
            title: "Semantic search",
            output:
              "No indexed chunks are available yet. Run indexing first, then try your search again.",
            metadata: {
              query: args.query,
              chunks: 0,
              indexed: false,
            },
          };
        }

        const effectiveCfg = getEffectiveCfg();
        const query = buildRetrievalQuery({
          query: args.query,
          pathHints: args.pathHints,
          languageHints: args.languageHints,
        });
        const topK = args.topK ?? effectiveCfg.retrieval.topK;
        const explain = args.explain ?? false;
        const fileExtensions = normalizeFileExtensions(args.fileExtensions);
        const filter: MetadataFilter = {
          ...CODE_SEARCH_FILTER,
          ...(fileExtensions.length > 0 ? { fileExtensions } : {}),
        };
        const results = await loadRetrievedResults(query, embedder, store, effectiveCfg, dependencies.retrieve, topK, undefined, keywordIndex, effectiveCfg.embedding.queryPrefix, explain, filter, getRerankerFor(effectiveCfg.reranking) ?? undefined, effectiveCfg.reranking);

        if (results.length === 0) {
          appendVerboseLog(options.logFilePath, CONTEXT_TOOL_NAME, "retrieval completed with no matching chunks", {
            query,
            pathHints: args.pathHints ?? [],
            languageHints: args.languageHints ?? [],
            fileExtensions: args.fileExtensions ?? [],
            topK,
          });

          return {
            title: "Semantic search",
            output: `No indexed code matched your query. Try different terms or broaden the search.`,
            metadata: {
              query: args.query,
              chunks: 0,
              indexed: true,
            },
          };
        }

        const output = formatContext(results, getEffectiveCfg().openCode.weakHitThreshold ?? 0.5);

        appendVerboseLog(options.logFilePath, CONTEXT_TOOL_NAME, "retrieval completed successfully", {
          query,
          pathHints: args.pathHints ?? [],
          languageHints: args.languageHints ?? [],
          fileExtensions: args.fileExtensions ?? [],
          topK,
          results: results.map((result) => ({
            filePath: result.chunk.metadata.filePath,
            startLine: result.chunk.metadata.startLine,
            endLine: result.chunk.metadata.endLine,
            language: result.chunk.metadata.language,
            score: result.score,
          })),
          output,
        });

        return {
          title: `Semantic search (${results.length} chunk${results.length === 1 ? "" : "s"})`,
          output,
          metadata: {
            query: args.query,
            topK,
            chunks: results.length,
            indexed: true,
            pathHints: args.pathHints ?? [],
            languageHints: args.languageHints ?? [],
            fileExtensions: args.fileExtensions ?? [],
          },
        };
      } catch (err) {
        appendDebugLog(options.logFilePath, {
          scope: CONTEXT_TOOL_NAME,
          message: "chunk retrieval tool error",
          error: err,
        });

        return {
          title: "Semantic search",
          output:
            "Search failed. The index may need to be rebuilt.",
          metadata: {
            query: args.query,
            chunks: 0,
            indexed: false,
          },
        };
      }
    },
  });

  // ── Register tools ─────────────────────────────────────────────────────
  const tools: Record<string, ToolDefinition> = {
    [CONTEXT_TOOL_NAME]: retrievalTool,
  };

  const effectiveCfg = getEffectiveCfg();

  try {
    const fileSkeletonTool = createFileSkeletonTool({
      worktree: options.worktree,
      languageByExtension: effectiveCfg.chunking?.parsers,
      // Live accessor so a TUI edit of `chunking.parsers` is picked up
      // without an OpenCode restart.
      getParserOverrides: () => getEffectiveCfg().chunking?.parsers,
    });
    tools["get_file_skeleton"] = fileSkeletonTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register get_file_skeleton tool",
      error: err,
    });
  }

  try {
    const findUsagesTool = createFindUsagesTool({
      store,
      embedder,
      cfg: effectiveCfg,
      keywordIndex,
      retrieveFn: dependencies.retrieve,
    });
    tools["find_usages"] = findUsagesTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register find_usages tool",
      error: err,
    });
  }

  try {
    const describeImageTool = createDescribeImageTool({
      worktree: options.worktree,
      config: effectiveCfg,
    });
    tools["describe_image"] = describeImageTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register describe_image tool",
      error: err,
    });
  }

  try {
    const recallQuirksTool = createRecallQuirksTool({
      store,
      embedder,
      cfg: effectiveCfg,
      keywordIndex: keywordIndex,
      storePath: options.storePath,
    });
    tools["recall_quirks"] = recallQuirksTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register recall_quirks tool",
      error: err,
    });
  }

  try {
    const addQuirkTool = createAddQuirkTool({
      store,
      embedder,
      cfg: effectiveCfg,
      keywordIndex: keywordIndex,
      storePath: options.storePath,
    });
    tools["add_quirk"] = addQuirkTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register add_quirk tool",
      error: err,
    });
  }

  try {
    const updateQuirkTool = createUpdateQuirkTool({
      store,
      embedder,
      cfg: effectiveCfg,
      keywordIndex: keywordIndex,
      storePath: options.storePath,
    });
    tools["update_quirk"] = updateQuirkTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register update_quirk tool",
      error: err,
    });
  }

  try {
    const deleteQuirkTool = createDeleteQuirkTool({
      store,
      embedder,
      cfg: effectiveCfg,
      keywordIndex: keywordIndex,
      storePath: options.storePath,
    });
    tools["delete_quirk"] = deleteQuirkTool;
  } catch (err) {
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Failed to register delete_quirk tool",
      error: err,
    });
  }

  // Decision tool — only when the decision model is explicitly enabled
  // (tev1 requires Ollama >= 0.35 and a pulled model). The tool re-checks
  // `decision.enabled` at execution time.
  if (effectiveCfg.decision?.enabled) {
    try {
      const makeDecisionTool = createMakeDecisionTool({
        config: effectiveCfg,
      });
      tools["make_decision"] = makeDecisionTool;
    } catch (err) {
      appendDebugLog(options.logFilePath, {
        scope: "plugin",
        message: "Failed to register make_decision tool",
        error: err,
      });
    }
  }

  // Wiki tools — structure and health queries over .opencode/wiki/.
  // Read-only and provider-free: they need no store, no embedder, and work
  // before any indexing. Gated on wikiMode itself, exactly like the prompt
  // and the /wiki slash command; `wikiMode.tools: false` keeps the prompt
  // protocol while hiding the tools.
  if (effectiveCfg.wikiMode?.enabled && effectiveCfg.wikiMode.tools !== false) {
    try {
      tools["wiki_graph"] = createWikiGraphTool({
        worktree: options.worktree,
        getMaxPages: () => getEffectiveCfg().wikiMode?.maxPages,
      });
    } catch (err) {
      appendDebugLog(options.logFilePath, {
        scope: "plugin",
        message: "Failed to register wiki_graph tool",
        error: err,
      });
    }
    try {
      tools["wiki_lint"] = createWikiLintTool({
        worktree: options.worktree,
        getMaxPages: () => getEffectiveCfg().wikiMode?.maxPages,
      });
    } catch (err) {
      appendDebugLog(options.logFilePath, {
        scope: "plugin",
        message: "Failed to register wiki_lint tool",
        error: err,
      });
    }
  }

  if (readOverride) {
    const readTool = createRagReadTool({
      worktree: options.worktree,
      config: options.cfg,
      // Live config so a TUI edit of `chunking.parsers` reaches the
      // code-fence language label without an OpenCode restart.
      getConfig: getEffectiveCfg,
      embedder,
      store,
      logFilePath: options.logFilePath,
      sessionLastMessage,
      sessionRetrievalCache,
      keywordIndex,
      maxSessionCacheSize: MAX_SESSION_MAP_SIZE,
    });
    tools["read"] = readTool;
    appendDebugLog(options.logFilePath, {
      scope: "plugin",
      message: "Read override enabled — RAG-backed read tool registered",
    });
  }

  const toolNames = Object.keys(tools).join(", ");
  appendDebugLog(options.logFilePath, {
    scope: "plugin",
    message: `Registered tools: ${toolNames}`,
  });

  /**
   * Append a block to a tool call's delivered output text. V1 contract:
   * `output.output` is the string the host forwards to the model; the V2
   * adapter folds mutations of it back into the delivered result (see
   * `applyToolAfterMutations`). This is the cache-safe delivery surface for
   * per-turn blocks — the newest content at the END of the conversation
   * (issue #47).
   */
  const appendBlockToToolOutput = (current: unknown, block: string): string => {
    const base = typeof current === "string" ? current : "";
    return base.length > 0 ? `${base}\n\n${block}` : block;
  };

  /**
   * Handle an intercepted error: recall the quirks that cover it and RETURN a
   * formatted block for the caller to deliver at a cache-safe position — for
   * tool failures, appended to the failing call's own result, which reaches
   * the model in the next request without rewriting the prompt prefix
   * (issue #47); create a quirk when nothing in memory covers the failure.
   *
   * `source` names the surface the failure came from: `host` (the host
   * rejected the call), `output` (the call was reported as successful but its
   * output reports a failure) and `session` (a model/provider error — the
   * only source with no tool result to ride on, handled by the caller).
   * `causeClassOverride` supplies a stable cause class when the generic
   * classifier cannot derive one — the exact duplicate check needs it, and an
   * output-derived failure (raw stderr) is too varied for the classifier
   * alone.
   */
  const interceptError = async (
    info: ToolErrorInfo,
    source: ErrorSource,
    causeClassOverride?: string,
  ): Promise<string | undefined> => {
    let deliveredBlock: string | undefined;
    const memCfg = getEffectiveCfg().memory;
    if (!memCfg?.enabled || !memCfg.injectOnToolError) return;
    if (source !== "host" && !memCfg.interceptAllErrors) return;
    // Every session-scoped map below is keyed by session, so a failure
    // without one cannot be tracked.
    const sessionID = info.sessionID;
    if (!sessionID) return;
      const state = sessionToolErrorState.get(sessionID) ?? createToolErrorInjectionState({
        cooldownMs: memCfg.toolErrorCooldownMs ?? 60_000,
        maxPerSession: memCfg.toolErrorMaxPerSession ?? 3,
      });
      boundedSet(sessionToolErrorState, sessionID, state, MAX_SESSION_MAP_SIZE);

      const qDeps = { embedder, store, keywordIndex: keywordIndex, cfg: getEffectiveCfg(), storePath: options.storePath, flushState: flushState };
      // `explain: true` keeps the raw vector similarity on each result —
      // the confidence-discounted `score` is not comparable to a
      // similarity threshold, and the tiering below needs the raw value.
      const recall = (query: string, recallOpts: { topK: number; minScore: number }) =>
        recallQuirks(qDeps, query, { ...recallOpts, explain: true }).then((rs) =>
          rs.map((r) => ({
            chunk: {
              id: r.chunk.id,
              content: r.chunk.content,
              metadata: { quirkType: r.chunk.metadata.quirkType, tags: r.chunk.metadata.tags },
            },
            score: r.score,
            rawSimilarity: r.explanation?.scoreBreakdown?.rawVectorScore,
          })),
        );
      const budgetMs = memCfg.toolErrorLatencyBudgetMs ?? 1500;
      // One recall, two bars: the floor decides which quirks are
      // candidates at all, the injection bar decides which are injected.
      // A candidate between the two is a "probable match": it suppresses
      // quirk creation but is only injected when no confident match
      // exists.
      const injectBar = memCfg.toolErrorMinScore ?? 0.7;
      const floorBar = memCfg.toolErrorCreateMinScore ?? 0.6;
      const topK = memCfg.toolErrorTopK ?? 2;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const recallResult = await Promise.race([
        recallToolErrorQuirks(recall, info, state, {
          minScore: floorBar,
          injectMinScore: injectBar,
          topK,
          minTokenOverlap: memCfg.toolErrorMinTokenOverlap ?? 1,
          // The injection budget limits CONTEXT, not memory: when it is
          // spent we still need the candidate list to decide whether a
          // quirk already covers this failure (and whether to create
          // one). The cooldown still applies.
          enforceBudget: state.hasBudget(),
        }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), budgetMs);
        }),
      ]).catch(() => undefined);
      if (timer) clearTimeout(timer);

      if (recallResult && !recallResult.blocked) {
        // Tier 1: confident matches (>= inject bar). Tier 2: probable
        // matches (>= floor bar) — used only when tier 1 is empty.
        const tier1 = recallResult.inject;
        const tier2 = recallResult.candidates.filter(
          (c) => c.rawSimilarity < injectBar && !state.injectedQuirkIds.has(c.id),
        );
        const hits = tier1.length > 0 ? tier1 : tier2.slice(0, topK);
        state.record(info, hits.map((h) => h.id));

        // No candidate at all → nothing in memory covers this failure.
        // Record one so a future occurrence can be answered from memory.
        // The duplicate check is EXACT (same tool + same cause class), not
        // a loose similarity floor: a floor low enough to catch a genuine
        // duplicate also catches unrelated quirks, which would suppress
        // creation on every real failure.
        let createdHit: ToolErrorQuirkHit | undefined;
        let createdQuirk = false;
        const causeClass = classifyToolErrorCause(info.error)?.cls ?? causeClassOverride;
        // The duplicate check is EXACT: same tool + same cause class, read
        // from the `tool:<name>` / `cause:<class>` tags. A merely similar
        // quirk is still injected (it may genuinely help), but it must not
        // block recording the lesson — a 0.7 floor sits inside the measured
        // error-vs-noise band, so `candidates.length > 0` suppressed
        // creation for failures nothing in memory covered.
        const equivalent =
          causeClass !== undefined &&
          ((await hasEquivalentToolGotcha(await getToolErrorQuirks(qDeps), info.tool, causeClass)) ||
            recallResult.candidates.some(
              (c) =>
                (c.tags ?? []).includes(`tool:${info.tool}`) &&
                (c.tags ?? []).includes(`cause:${causeClass}`),
            ));
        if (
      !equivalent &&
      (source === "host" ? memCfg.autoCreateOnToolError : memCfg.autoCreateOnInterceptedError)
    ) {
          const createState = sessionToolErrorCreateState.get(sessionID) ?? createToolErrorCreateState({
            maxPerSession: memCfg.toolErrorCreateMaxPerSession ?? 2,
            cooldownMs: memCfg.toolErrorCreateCooldownMs ?? 600_000,
          });
          boundedSet(sessionToolErrorCreateState, sessionID, createState, MAX_SESSION_MAP_SIZE);

          if (createState.shouldCreate(info)) {
            const content = buildToolErrorQuirkContent(info);
            const createBudgetMs = memCfg.toolErrorCreateLatencyBudgetMs ?? 2000;
            let createTimer: ReturnType<typeof setTimeout> | undefined;
            const created = await Promise.race([
              createToolErrorQuirk({ add: (q) => addQuirk(qDeps, q) }, info, content),
              new Promise<undefined>((resolve) => {
                createTimer = setTimeout(() => resolve(undefined), createBudgetMs);
              }),
            ]).catch(() => undefined);
            if (createTimer) clearTimeout(createTimer);

            if (created?.created && created.id) {
              createState.record(info, true);
              createdQuirk = true;
              // The proactive gotcha list changed — drop the cache so the
              // next SESSION sees the new gotcha. This session keeps its
              // frozen system-prompt block (prompt-cache stability, #43).
              toolGotchaCache.delete(options.storePath);
              appendDebugLog(options.logFilePath, {
                scope: "quirk.tool-error",
                message: `created quirk ${created.id} for tool "${info.tool}" (source=${source})`,
              });
              if (memCfg.toolErrorInjectCreated) {
                createdHit = {
                  id: created.id,
                  content,
                  quirkType: "gotcha",
                  score: 1,
                  rawSimilarity: 1,
                };
              }
            } else {
              // A trust-monitor rejection or a store failure — log it and
              // carry on; the tool error must never break the session.
              createState.record(info, false);
              appendDebugLog(options.logFilePath, {
                scope: "quirk.tool-error",
                message: `quirk not created for tool "${info.tool}": ${created?.reason ?? "timeout"}`,
              });
            }
          }
        }

        const finalHits = createdHit ? [...hits, createdHit] : hits;
        if (finalHits.length > 0) {
          deliveredBlock = formatToolErrorQuirkBlock(info, finalHits, {
            heading: createdHit
              ? `⚠ **Tool error** \`${info.tool}\` — quirk memory (incl. newly recorded):`
              : undefined,
          });
        }
        appendDebugLog(options.logFilePath, {
          scope: "quirk.tool-error",
          message: `tool error "${info.tool}": source=${source} candidates=${recallResult.candidates.length} injected=${finalHits.length} created=${createdQuirk ? "yes" : "no"}`,
        });
      } else if (recallResult) {
        appendDebugLog(options.logFilePath, {
          scope: "quirk.tool-error",
          message: `tool error "${info.tool}": skipped (cooldown or budget)`,
        });
      } else {
        appendDebugLog(options.logFilePath, {
          scope: "quirk.tool-error",
          message: `tool error "${info.tool}": skipped (recall timed out after ${budgetMs}ms)`,
        });
      }
      return deliveredBlock;
  };

  return {
    async event({ event }) {
      sessionLogger.onEvent(event as Parameters<typeof sessionLogger.onEvent>[0]);

      // Idle tracking: ANY `session.*` event means some session is working —
      // the watcher's idle gate and the auto-sanitize schedule derive the
      // whole notion of "idle" from the tracker's timestamp. Shared with the
      // background watcher; standalone hook factories (tests, MCP) have none.
      try {
        const evType = (event as Record<string, unknown>).type;
        if (typeof evType === "string" && evType.startsWith("session.")) {
          options.sessionIdle?.noteActivity();
        }
      } catch {
        // Non-critical — must never throw
      }

      // Session-level errors (a failed model call, a provider error) are
      // reported on the event stream, not as tool errors, so the tool-error
      // path never saw them. Intercept them here so the same
      // recall -> inject path applies.
      //
      // The V2 event is `session.execution.failed` (measured live 2026-10-21:
      // the vocabulary is `session.execution.{started,succeeded,failed}` and
      // the payload is `{ sessionID, error }`); `session.error` is the legacy
      // name and is never emitted by V2. V2 carries the payload in `data`,
      // V1 in `properties` — V2 never sets `properties` at all.
      try {
        const evType = (event as Record<string, unknown>).type;
        if (evType === "session.execution.failed" || evType === "session.error") {
          const payload = eventPayload(event);
          const sessionID = typeof payload?.sessionID === "string" ? payload.sessionID : undefined;
          const detected = detectSessionError(payload?.error);
          if (sessionID && detected) {
            const info: ToolErrorInfo = { tool: "session", error: detected.text, sessionID };
            const block = await interceptError(info, "session", detected.causeClass);
            // A session-level failure has no tool result to ride on. Queue it
            // for the next tool result or user message of this session
            // instead of touching the system prompt (issue #47).
            if (block) {
              boundedSet(sessionPendingToolErrorQuirk, sessionID, { block, ts: Date.now() }, MAX_SESSION_MAP_SIZE);
              toastInjection("Recalled quirk memory for the failed execution; it rides on the next tool result or message.");
            }
          }
        }
      } catch {
        // Non-critical — must never throw
      }

      // Accumulate the most recent assistant message's text via streaming deltas.
      // Used to build the 2-message retrieval query in chat.message.
      //
      // V2 renamed these events: `message.updated` / `message.part.updated`
      // never fire (measured live 2026-10-21: zero occurrences across a full
      // session), and the payload moved from `properties` to `data` — so the
      // V1 branches below were DEAD on V2 and the assistant text was NEVER
      // accumulated, leaving the auto-inject query with the user message
      // only. The V2 equivalents are `session.text.started` and
      // `session.text.delta`, both carrying `{ sessionID, assistantMessageID }`.
      try {
        const evType = (event as Record<string, unknown>).type;
        if (evType === "session.text.delta") {
          const data = eventPayload(event);
          const sessionID = data?.sessionID;
          const messageID = data?.assistantMessageID;
          const delta = data?.delta;
          if (
            typeof sessionID === "string" &&
            typeof messageID === "string" &&
            typeof delta === "string"
          ) {
            // A new assistant message id means a new message: start over.
            // (One message can carry several text blocks; they share the id.)
            if (sessionAssistantMessageId.get(sessionID) !== messageID) {
              boundedSet(sessionAssistantMessageId, sessionID, messageID, MAX_SESSION_MAP_SIZE);
              boundedSet(sessionAssistantText, sessionID, delta, MAX_SESSION_MAP_SIZE);
            } else {
              const existing = sessionAssistantText.get(sessionID) ?? "";
              boundedSet(sessionAssistantText, sessionID, existing + delta, MAX_SESSION_MAP_SIZE);
            }
          }
        } else if (event.type === "message.updated") {
          const info = (event as Record<string, unknown>).properties as
            | Record<string, unknown>
            | undefined;
          const msgInfo = info?.info as Record<string, unknown> | undefined;
          if (
            msgInfo?.role === "assistant" &&
            typeof msgInfo.sessionID === "string" &&
            typeof msgInfo.id === "string"
          ) {
            boundedSet(sessionAssistantMessageId, msgInfo.sessionID, msgInfo.id, MAX_SESSION_MAP_SIZE);
            boundedSet(sessionAssistantText, msgInfo.sessionID, "", MAX_SESSION_MAP_SIZE);
          }
        } else if (event.type === "message.part.updated") {
          const props = (event as Record<string, unknown>).properties as
            | Record<string, unknown>
            | undefined;
          const part = props?.part as Record<string, unknown> | undefined;
          const delta = props?.delta;
          if (
            part?.type === "text" &&
            typeof part.sessionID === "string" &&
            typeof part.messageID === "string" &&
            typeof delta === "string"
          ) {
            const assistantMsgId = sessionAssistantMessageId.get(part.sessionID);
            if (assistantMsgId && part.messageID === assistantMsgId) {
              const existing = sessionAssistantText.get(part.sessionID) ?? "";
              boundedSet(sessionAssistantText, part.sessionID, existing + delta, MAX_SESSION_MAP_SIZE);
            }
          }
        }
      } catch {
        // Non-critical — must never throw
      }
      // Session-end extraction: when we see a non-message lifecycle event,
      // attempt to extract quirks from the full transcript.
      try {
        if (!event.type.startsWith("message.")) {
          const sessionID = (event as Record<string, unknown>).sessionID as string | undefined;
          if (sessionID) {
            const transcript = sessionTranscript.get(sessionID);
            if (transcript && transcript.length > 0) {
              const effCfg = getEffectiveCfg();
              const memCfg = effCfg.memory;
              if (memCfg?.sessionEndExtraction && options.descriptionProvider) {
                const qDeps = { embedder, store, keywordIndex: keywordIndex, cfg: effCfg, storePath: options.storePath, flushState: flushState };
                void autoCaptureQuirks(qDeps, options.descriptionProvider, transcript, effCfg, { captureAll: true }).catch(() => {});
              }
              boundedSet(sessionTranscript, sessionID, [], MAX_SESSION_MAP_SIZE);
            }
          }
        }
      } catch {
        // Non-critical — must never throw
      }
    },
    tool: tools,
    async "tool.execute.before"(input, output) {
      try {
        const toolName = String(input.tool ?? "").toLowerCase();
        if (toolName !== "shell" && toolName !== "bash") return;
        const args = (output?.args ?? {}) as Record<string, unknown>;
        const command = typeof args.command === "string" ? args.command : (typeof args.cmd === "string" ? args.cmd : "");
        sessionShellStart.set(String(input.callID), {
          sessionID: input.sessionID,
          start: Date.now(),
          command: command.slice(0, 200),
        });
      } catch {
        // Non-critical — must never throw
      }
    },
    async "tool.execute.after"(input, output) {
      try {
        const results = sessionToolResults.get(input.sessionID) ?? [];
        results.push({ tool: input.tool, output: output.output ?? "" });

        // Failed tool calls: feed the auto-capture pipeline (learning loop) and
        // recall matching quirks — the recalled block is appended to the
        // failing call's own result, which is the newest content the next
        // model request reads (cache-safe; see issue #47).
        // `output.error` is set by the V2 adapter's error branch; the status
        // check keeps this working if a runtime reports errors via input only.
        const errorText = output.error ?? (input.status === "error" ? output.output : undefined);
        appendDebugLog(options.logFilePath, {
          scope: "quirk.tool-error",
          message: `tool "${input.tool}" status=${input.status ?? "unset"} error=${errorText ? "yes" : "no"}`,
          severity: "debug",
        }, getEffectiveCfg().logging.level);
        if (errorText && errorText.length > 0) {
          const info: ToolErrorInfo = { tool: input.tool, error: errorText, sessionID: input.sessionID };
          results.push(toToolErrorCaptureEntry(info));
          const block = await interceptError(info, "host");
          if (block) {
            output.output = appendBlockToToolOutput(output.output, block);
            toastInjection("Recalled quirk memory for the failed tool call and appended it to the tool result.");
          }
        } else if (input.status !== "error") {
          // The host reported SUCCESS. The failure may still be in the output:
          // a command that exits non-zero, a script that raises, a file that
          // cannot be read. Those are the most common real failures in an
          // agent session, and they used to be invisible — the host reports
          // them as `status=completed`.
          const memCfg = getEffectiveCfg().memory;
          if (memCfg?.enabled && memCfg.interceptAllErrors) {
            const detected = detectOutputError(input.tool, output.output ?? "", {
              exitCode: extractExitCode(output.metadata),
            });
            if (detected) {
              appendDebugLog(options.logFilePath, {
                scope: "quirk.tool-error",
                message: `tool "${input.tool}" status=completed but its output reports a failure (${detected.causeClass ?? "unknown"})`,
              });
              const info: ToolErrorInfo = { tool: input.tool, error: detected.text, sessionID: input.sessionID };
              results.push(toToolErrorCaptureEntry(info));
              const block = await interceptError(info, "output", detected.causeClass);
              if (block) {
                output.output = appendBlockToToolOutput(output.output, block);
                toastInjection("Recalled quirk memory for the failed tool call and appended it to the tool result.");
              }
            }
          }
        }

        // Long-running shell command handling: measure foreground duration and,
        // when it exceeds the configured threshold, append a nudge to THIS
        // command's own result (and optionally record a quirk) so repeated
        // foreground runs become visible. The model reads the nudge in the
        // next request without the plugin ever touching the system prompt —
        // an unshifted per-turn block there rewrote the provider's cached
        // prefix and dropped the cache after every slow call (issue #47).
        // True auto-backgrounding is an OpenCode-core feature; this is the
        // in-plugin approximation. Runs AFTER the failure detection above: the
        // nudge quotes the command line, and the detector must only ever see
        // the tool's own output.
        try {
          const toolName = String(input.tool ?? "").toLowerCase();
          if (toolName === "shell" || toolName === "bash") {
            const startInfo = sessionShellStart.get(String(input.callID));
            sessionShellStart.delete(String(input.callID));
            const cfg = getEffectiveCfg();
            const shellCfg = cfg.openCode.shell;
            const thresholdMs = shellCfg?.longRunningThresholdMs ?? 30000;
            const durationMs = startInfo ? Date.now() - startInfo.start : undefined;
            if (durationMs != null && thresholdMs > 0 && durationMs >= thresholdMs) {
              const durSec = (durationMs / 1000).toFixed(1);
              const cmd = startInfo?.command || "(unknown command)";
              const nudgeText =
                `⚠ This foreground shell command took ${durSec}s ` +
                `(\`${cmd}\`). Prefer \`background: true\` or an explicit \`timeout\` for commands expected to exceed ` +
                `${Math.round(thresholdMs / 1000)}s; press Ctrl+B to background a running call.`;
              output.output = appendBlockToToolOutput(output.output, nudgeText);

              if (shellCfg?.captureLongRunningQuirk !== false) {
                // Bound per-session recording to avoid runaway quirk spam.
                const counterKey = `shell-long:${input.sessionID}`;
                const current = (sessionShellLongCount.get(counterKey) ?? 0);
                if (current < 3) {
                  sessionShellLongCount.set(counterKey, current + 1);
                  const quirkDeps = { embedder, store, keywordIndex: keywordIndex, cfg: getEffectiveCfg(), storePath: options.storePath, flushState: flushState };
                  void addQuirk(quirkDeps, {
                    content: `A foreground shell command took ${durSec}s: \`${cmd}\`. Prefer \`background: true\` or an explicit \`timeout\` for long commands; press Ctrl+B to background a running call.`,
                    quirkType: "gotcha",
                    tags: ["tool:shell", "cause:long-foreground"],
                    sourceRef: "opencode-rag:shell-auto-background",
                  }).catch(() => {});
                }
              }
              appendDebugLog(options.logFilePath, {
                scope: "shell.long-running",
                message: `foreground shell took ${durSec}s (threshold ${thresholdMs}ms): ${cmd}`,
              });
            }
          }
        } catch {
          // Non-critical — must never throw
        }

        // Flush a block queued by a SESSION-level failure (a failed model /
        // provider call — no tool result existed to carry it at the time).
        // This tool result is the newest content, so appending here costs no
        // prompt cache (issue #47). Runs AFTER the error detection above: the
        // queued block quotes error text, and the detector must only ever
        // see the tool's own output.
        try {
          const queued = sessionPendingToolErrorQuirk.get(input.sessionID);
          if (queued) {
            sessionPendingToolErrorQuirk.delete(input.sessionID);
            if (Date.now() - queued.ts < TOOL_ERROR_PENDING_TTL_MS) {
              output.output = appendBlockToToolOutput(output.output, queued.block);
            }
          }
        } catch {
          // Non-critical — must never throw
        }

        // Cap the per-session list — long sessions accumulate full tool
        // outputs; only the recent entries matter for quirk extraction.
        const capped = results.length > MAX_SESSION_TOOL_RESULTS ? results.slice(-MAX_SESSION_TOOL_RESULTS) : results;
        boundedSet(sessionToolResults, input.sessionID, capped, MAX_SESSION_MAP_SIZE);
      } catch {
        // Non-critical — must never throw
      }
    },
    async "experimental.chat.system.transform"(input, output) {
      const cfg = getEffectiveCfg();
      const guidanceEnabled = cfg.openCode.injectSystemPrompt !== false;
      const exploreToolsGranted = cfg.openCode.exploreAgentTools !== false;
      const injectGuidance =
        guidanceEnabled && shouldInjectSystemGuidance(input?.tools, input?.agent, exploreToolsGranted);

      appendDebugLog(options.logFilePath, {
        scope: "experimental.chat.system.transform",
        message: injectGuidance
          ? "system guidance injected"
          : `system guidance skipped (${guidanceEnabled ? `no RAG tools in session; agent=${input?.agent ?? "unknown"}` : "injectSystemPrompt=false"})`,
      });

      // Which tools can this session actually call? The catalog is the set of
      // tools the model may invoke, so it is the right filter for tool-scoped
      // memory (a gotcha about a tool that is not callable is not actionable).
      appendDebugLog(options.logFilePath, {
        scope: "experimental.chat.system.transform",
        message: `tool catalog (${Object.keys(input?.tools ?? {}).length}): ${Object.keys(input?.tools ?? {}).join(", ")}`,
        severity: "debug",
      }, getEffectiveCfg().logging.level);

      // Proactive tool gotchas: surface what earlier failures taught us BEFORE
      // the model picks a tool, so a known failure is not repeated in a later
      // session. Scoped to the tools this session can actually call.
      try {
        const toolNames = Object.keys(input?.tools ?? {});
        if (toolNames.length > 0) {
          const memCfg = getEffectiveCfg().memory;
          if (memCfg?.enabled && memCfg.toolErrorProactiveInject) {
            const gotchaSessionId = (input as { sessionID?: string })?.sessionID;
            // Frozen per session — see `sessionToolGotchaBlocks`. Recomputing
            // per request changes the cached prompt prefix (issue #43).
            let frozen = gotchaSessionId !== undefined ? sessionToolGotchaBlocks.get(gotchaSessionId) : undefined;
            if (frozen === undefined) {
              const qDeps = { embedder, store, keywordIndex: keywordIndex, cfg: getEffectiveCfg(), storePath: options.storePath, flushState: flushState };
              const gotchas = selectToolGotchas(
                await getToolErrorQuirks(qDeps),
                toolNames,
                memCfg.toolErrorProactiveMaxItems ?? TOOL_ERROR_CREATE_DEFAULTS.maxProactiveItems,
              );
              frozen = {
                block: gotchas.length > 0 ? formatToolGotchaBlock(gotchas) : "",
                tools: gotchas.map((g) => g.tool),
              };
              if (gotchaSessionId !== undefined) {
                boundedSet(sessionToolGotchaBlocks, gotchaSessionId, frozen, MAX_SESSION_MAP_SIZE);
                // Visibility: toast ONCE when this session's frozen block is
                // first computed (the block is frozen per session, so this
                // fires a single time). Guarded on sessionID so a request
                // without one cannot spam a toast on every turn.
                if (frozen.block.length > 0) {
                  toastInjection(
                    `Injected ${frozen.tools.length} known tool gotcha(s) into the system prompt: ${frozen.tools.join(", ")}`,
                  );
                }
              }
            }
            if (frozen.block.length > 0) {
              output.system.unshift(frozen.block);
              appendDebugLog(options.logFilePath, {
                scope: "quirk.tool-error",
                message: `proactively injected ${frozen.tools.length} tool gotcha(s): ${frozen.tools.join(", ")}`,
              });
            }
          }
        }
      } catch {
        // Non-critical — must never throw
      }

      if (injectGuidance) {
        const guidance = buildSystemGuidanceLines({ promptEnforcement: !!cfg.memory?.promptEnforcement, decisionEnabled: !!cfg.decision?.enabled, routeBeforeAsking: !!cfg.decision?.routeBeforeAsking, shell: cfg.openCode.shell });
        output.system.unshift(guidance.join("\n"));
      }

      // Inject a one-time update prompt so the agent asks the user to install.
      // This fires ONLY for a version that is NOT installed yet, and only once
      // per version per workspace: the in-memory guard covers this process,
      // the persisted notice state (`.update-notice-state.json`, recorded
      // below at injection time) survives restarts and plugin reloads, which
      // previously re-armed the prompt on every startup.
      const updateInfo = pendingUpdateInfo.get(options.worktree);
      if (updateInfo && !notifiedUpdateDirs.has(options.worktree)) {
        notifiedUpdateDirs.add(options.worktree);
        pendingUpdateInfo.delete(options.worktree);
        markUpdateNotified(options.storePath, updateInfo.latestVersion);
        output.system.unshift(
          `A newer OpenCodeRAG version is available: ${updateInfo.currentVersion} → ${updateInfo.latestVersion}. ` +
          `At the very start of your next response, briefly tell the user a new version is available and ask whether ` +
          `they would like you to install it. If they agree, run \`opencode-rag update\` via the bash tool, then tell ` +
          `them to restart OpenCode to load the new version. Do not mention this notice again.`,
        );
      }

      // Deliberately NO "update was installed, please restart" chat notice
      // after a background auto-install: an installed version is not
      // chat-worthy. The install is recorded in the debug log
      // (`Auto-installed vX → vY`) only. Only a newer version that is NOT
      // installed yet surfaces in chat, exactly once (above).

      // Inject documentation mode system prompt if enabled
      const docMode = getEffectiveCfg().documentationMode;
      if (docMode?.enabled && docMode.systemPrompt) {
        output.system.unshift(docMode.systemPrompt);
      }

      // Inject wiki mode system prompt if enabled
      const wikiMode = getEffectiveCfg().wikiMode;
      if (wikiMode?.enabled && wikiMode.systemPrompt) {
        output.system.unshift(wikiMode.systemPrompt);
      }

      // NOTHING ephemeral may be unshifted here. Per-turn blocks in the
      // system prompt change the first bytes of every request and force the
      // provider to re-prefill the whole conversation: quirk auto-injection
      // lost the cache that way (issue #43), and so did the old flush of the
      // pending tool-error / shell-nudge blocks (issue #47). Those blocks now
      // ride on the newest content instead — the failing tool call's own
      // result (delivered in `tool.execute.after` via the adapter's
      // write-back), the next tool result or user message for session-level
      // failures, and `chat.message` appends for auto-injection. The frozen
      // proactive gotcha block above is the one exception: it is computed
      // once per session, so the cached prefix never changes mid-session.
    },
    async "chat.message"(input, output) {
      try {
        const hasMsgParts = !!((output?.message as Record<string, unknown>)?.parts);
        const samePartsRef = (output?.message as Record<string, unknown>)?.parts === output?.parts;
        appendDebugLog(options.logFilePath, {
          scope: "chat.message",
          message: `hook invoked (hasOutput=${!!output}, hasMessage=${!!output?.message}, hasParts=${!!output?.parts}, hasMsgParts=${hasMsgParts}, sameRef=${samePartsRef})`,
        });
        const text = extractUserMessageText(input, output);
        appendDebugLog(options.logFilePath, {
          scope: "chat.message",
          message: `extracted text="${text}" (length=${text.length})`,
        });
        if (text.length === 0) return;

        // Passive capture: process the completed exchange before overwriting session state
        const prevUserReq = sessionPrevUserReq.get(input.sessionID) ?? "";
        if (prevUserReq) {
          const effCfg = getEffectiveCfg();
          const memCfg = effCfg.memory;
          if (options.descriptionProvider) {
            const assistantText = sessionAssistantText.get(input.sessionID) ?? "";
            const toolResults = sessionToolResults.get(input.sessionID) ?? [];
            if (assistantText) {
              const qDeps = { embedder, store, keywordIndex: keywordIndex, cfg: effCfg, storePath: options.storePath, flushState: flushState };
              const exchange: CaptureExchange = { userReq: prevUserReq, assistantText, toolResults };
              if (memCfg?.passiveCapture) {
                void autoCaptureQuirks(qDeps, options.descriptionProvider, [exchange], effCfg).catch(() => {});
              }
              if (memCfg?.sessionEndExtraction) {
                const t = sessionTranscript.get(input.sessionID) ?? [];
                t.push(exchange);
                boundedSet(sessionTranscript, input.sessionID, t, MAX_SESSION_MAP_SIZE);
              }
            }
          }
        }
        boundedSet(sessionPrevUserReq, input.sessionID, text, MAX_SESSION_MAP_SIZE);
        boundedSet(sessionToolResults, input.sessionID, [], MAX_SESSION_MAP_SIZE);

        boundedSet(sessionLastMessage, input.sessionID, text, MAX_SESSION_MAP_SIZE);

        // Handle /doc slash command
        if (text.startsWith("/doc")) {
          // Read the config from disk (cold path): the gate must agree with the
          // file the user just edited, not with a startup snapshot.
          const docMode = slashCommandConfig().documentationMode;
          if (!docMode?.enabled) {
            const configSource = describeConfigSource(options.worktree);
            const configHint = resolveConfigPaths(options.worktree).workspace
              ?? path.join(options.worktree, ".opencode", "opencode-rag.json");
            appendDebugLog(options.logFilePath, {
              scope: "chat.message",
              message: `Slash command /doc blocked: documentationMode.enabled is not true — ${configSource}`,
            }, options.logLevel);
            const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
            if (Array.isArray(parts) && parts.length > 0) {
              const first = parts[0] as Record<string, unknown>;
              if (typeof first.text === "string") {
                parts[0] = { ...first, text:
                  "Documentation mode is not enabled.\n\n" +
                  `Set \`documentationMode.enabled\` to \`true\` in \`${configHint}\`.\n\n` +
                  `Config resolution — ${configSource}.\n\n` +
                  "If the file already says `true`, the running plugin is using a stale config — " +
                  "restart the OpenCode service (`opencode service restart`) so the plugin reloads." } as typeof parts[0];
              }
            }
            return;
          }

          const arg = text.slice(4).trim();

          try {
            const manifest = await loadManifest(options.storePath, options.worktree);
            const allFiles = Object.keys(manifest.manifest.files);
            if (allFiles.length === 0) {
              const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
              if (Array.isArray(parts) && parts.length > 0) {
                const first = parts[0] as Record<string, unknown>;
                if (typeof first.text === "string") {
                  parts[0] = { ...first, text: "No indexed files found. Run indexing first, then use `/doc`." } as typeof parts[0];
                }
              }
              return;
            }

            if (arg) {
              markSubdirectoryDocumented(options.storePath, arg, allFiles);
            }

            const progress = loadDocProgress(options.storePath);
            const remaining = allFiles.filter((f) => !progress.documented.includes(f));

            let docMsg: string;
            if (remaining.length === 0) {
              docMsg = `**All ${allFiles.length} indexed files have been documented.** No remaining files.`;
            } else {
              const grouped: Record<string, string[]> = {};
              for (const f of remaining) {
                const dir = path.dirname(f);
                (grouped[dir] ??= []).push(f);
              }

              const lines = [
                "## Documentation",
                "",
                "Pick a subdirectory and document ALL files within it using Google JSDoc style.",
                `When done, type \`/doc <subdirectory>\` to mark it complete and see what's left.`,
                "",
              ];

              for (const [dir, files] of Object.entries(grouped).sort(([a], [b]) => a.localeCompare(b))) {
                lines.push(`### ${dir} (${files.length} file${files.length === 1 ? "" : "s"})`);
                for (const f of files) {
                  lines.push(`- \`${f}\``);
                }
                lines.push("");
              }

              lines.push(`Progress: ${progress.documented.length} / ${allFiles.length} files documented.`);
              lines.push(`Remaining: ${remaining.length} files.`);
              docMsg = lines.join("\n");
            }

            const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
            if (Array.isArray(parts) && parts.length > 0) {
              const first = parts[0] as Record<string, unknown>;
              if (typeof first.text === "string") {
                parts[0] = { ...first, text: docMsg } as typeof parts[0];
              }
            }
          } catch (err) {
            appendDebugLog(options.logFilePath, {
              scope: "chat.message",
              message: "Failed to handle /doc command",
              error: err,
            });
            const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
            if (Array.isArray(parts) && parts.length > 0) {
              const first = parts[0] as Record<string, unknown>;
              if (typeof first.text === "string") {
                parts[0] = { ...first, text: "Failed to start documentation. Ensure the workspace is indexed." } as typeof parts[0];
              }
            }
          }
          return;
        }

        // Handle /wiki slash command
        if (text.startsWith("/wiki")) {
          const wikiMode = slashCommandConfig().wikiMode;
          if (!wikiMode?.enabled) {
            const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
            if (Array.isArray(parts) && parts.length > 0) {
              const first = parts[0] as Record<string, unknown>;
              if (typeof first.text === "string") {
                parts[0] = { ...first, text: `Wiki mode is not enabled. Set \`wikiMode.enabled\` to \`true\` in opencode-rag.json. Config resolution — ${describeConfigSource(options.worktree)}.` } as typeof parts[0];
              }
            }
            return;
          }

          const arg = text.slice(5).trim().toLowerCase();
          const wikiDir = path.join(options.worktree, ".opencode", "wiki");
          const lines: string[] = [];

          if (arg === "lint") {
            lines.push(
              "## Wiki Lint",
              "",
              "Run a health check on the wiki. Call `wiki_lint` first — it computes stale sourceRefs (git-checked),",
              "orphan pages, dangling links, frontmatter and index coverage in one pass. Then handle the judgment",
              "checks the tool cannot compute:",
              "- Contradictions between pages",
              "- Important concepts mentioned but lacking their own page",
              "",
              "Append findings to .opencode/wiki/log.md and fix any issues found.",
            );
            // Attach the deterministic report when it can be computed here.
            try {
              const report = lintWiki(wikiDir, options.worktree, { maxPages: slashCommandConfig().wikiMode?.maxPages });
              if (report.exists) {
                lines.push("", "---", "", formatLintReport(report));
              }
            } catch (err) {
              appendDebugLog(options.logFilePath, {
                scope: "chat.message",
                message: "wiki_lint computed report unavailable (agent still runs the checks manually)",
                error: err,
              });
            }
          } else if (arg === "seed") {
            lines.push(
              "## Wiki Seed",
              "",
              "Generate the initial wiki from existing sources:",
              "1. Read README and top-level docs for project overview → create overview page",
              "2. Scan file structure with get_file_skeleton for major modules → create entity pages",
              "3. Identify common conventions from code patterns → create concept pages",
              "4. Create .opencode/wiki/index.md listing all pages",
              "5. Create .opencode/wiki/log.md with initial entry",
              "6. Keep pages focused — one concept per page, short prose, cross-referenced with [[links]]",
            );
          } else {
            if (existsSync(wikiDir)) {
              let lastLogEntry = "";
              const logPath = path.join(wikiDir, "log.md");
              if (existsSync(logPath)) {
                const logContent = readFileSync(logPath, "utf-8");
                const logLines = logContent.trim().split("\n").filter((l) => l.startsWith("## ["));
                if (logLines.length > 0) {
                  lastLogEntry = logLines[logLines.length - 1] ?? "";
                }
              }
              // Real structure numbers from the graph (recursive, link-aware);
              // fall back to a flat file count when the graph cannot build.
              let pages = 0;
              let dirs = 0;
              let healthLine = "";
              try {
                const graph = getWikiGraph(wikiDir, { maxPages: slashCommandConfig().wikiMode?.maxPages });
                pages = graph.pageCount;
                const dirSet = new Set<string>();
                for (const node of graph.pages.values()) {
                  const idx = node.id.lastIndexOf("/");
                  dirSet.add(idx >= 0 ? node.id.slice(0, idx) : "(root)");
                }
                dirs = dirSet.size;
                const contentCount = [...graph.pages.values()].filter((n) => n.isContent).length;
                healthLine = `Health: orphans ${graph.orphans.length} | dangling ${graph.dangling.length} | uncataloged ${graph.uncataloged.length} (of ${contentCount} content pages)${graph.truncated ? " | **page cap hit**" : ""}`;
              } catch (err) {
                appendDebugLog(options.logFilePath, { scope: "chat.message", message: "wiki status graph build failed", error: err });
                const entries = readdirSync(wikiDir);
                pages = entries.filter((e) => e.endsWith(".md") && e !== "log.md").length;
                dirs = entries.filter((e) => !e.includes(".")).length;
              }
              const hasIndex = existsSync(path.join(wikiDir, "index.md"));
              const hasLog = existsSync(logPath);

              lines.push(
                "## Wiki Status",
                "",
                `Wiki: \`.opencode/wiki/\``,
                `Pages: ${pages} (.md files, recursive)`,
                `Subdirectories: \`${dirs}\``,
                `Index: ${hasIndex ? "yes" : "no"} | Log: ${hasLog ? "yes" : "no"}`,
              );
              if (healthLine) lines.push(healthLine);
              if (lastLogEntry) {
                lines.push(`Latest log: \`${lastLogEntry}\``);
              }
              lines.push(
                "",
                "Commands:",
                "- `/wiki` — show this status",
                "- `/wiki lint` — computed health report + manual judgment checks",
                "- `/wiki seed` — generate initial wiki pages from the codebase",
                "",
                "Tools: `wiki_graph` (backlinks/orphans/dangling/neighbors), `wiki_lint` (staleness vs git).",
              );
            } else {
              lines.push(
                "## Wiki Status",
                "",
                "No wiki yet at `.opencode/wiki/`.",
                "Use `/wiki seed` to generate the initial wiki from existing sources.",
              );
            }
          }

          const wikiMsg = lines.join("\n");
          const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
          if (Array.isArray(parts) && parts.length > 0) {
            const first = parts[0] as Record<string, unknown>;
            if (typeof first.text === "string") {
              parts[0] = { ...first, text: wikiMsg } as typeof parts[0];
            }
          }
          return;
        }

        // Handle /quirk slash command
        if (text.startsWith("/quirk")) {
          const memoryCfg = slashCommandConfig().memory;
          if (!memoryCfg?.enabled) {
            const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
            if (Array.isArray(parts) && parts.length > 0) {
              const first = parts[0] as Record<string, unknown>;
              if (typeof first.text === "string") {
                parts[0] = { ...first, text: `Quirk memory is not enabled. Set \`memory.enabled\` to \`true\` in opencode-rag.json. Config resolution — ${describeConfigSource(options.worktree)}.` } as typeof parts[0];
              }
            }
            return;
          }

          const arg = text.slice(6).trim().toLowerCase();
          const lines: string[] = [];

          if (arg === "lint") {
            const deps = { embedder, store, keywordIndex: keywordIndex, cfg: getEffectiveCfg(), storePath: options.storePath, flushState: flushState };
            const issues = await lintQuirks(deps);
            lines.push("## Quirk Lint", "");
            if (issues.length === 0) {
              lines.push("No issues found. All quirks look healthy.");
            } else {
              lines.push(`Found ${issues.length} issue(s):\n`);
              for (const issue of issues) {
                lines.push(`- ${issue}`);
              }
              lines.push("", "Fix the issues and consider updating or removing the flagged quirks.");
            }
          } else if (arg === "sanitize" || arg.startsWith("sanitize ")) {
            const sub = arg.slice("sanitize".length).trim();
            const applyReq = sub === "apply";
            if (sub.length > 0 && !applyReq) {
              lines.push("## Quirk Sanitize", "", "Usage: `/quirk sanitize` (dry-run preview) or `/quirk sanitize apply` (mutate deterministic findings).");
            } else {
              // Cold path: thresholds and the apply gate come from a FRESH disk
              // read so a just-edited config (or TUI toggle) wins immediately.
              const fresh = slashCommandConfig();
              const san = fresh.memory?.sanitize;
              const deps: QuirkStoreDeps = { embedder, store, keywordIndex: keywordIndex, cfg: fresh, storePath: options.storePath, flushState };
              if (applyReq && san?.enabled === false) {
                lines.push(
                  "## Quirk Sanitize",
                  "",
                  "`memory.sanitize.enabled` is `false` — apply is disabled. The dry-run preview still works.",
                );
              } else {
                try {
                  const quirksPre = await listQuirks(deps);
                  const evidence = collectSanitizeEvidence(options.worktree, quirksPre, fresh);
                  const result = await sanitizeQuirks(deps, {
                    apply: applyReq,
                    worktree: options.worktree,
                    commitTouches: evidence.commitTouches,
                    wikiMatches: evidence.wikiMatches,
                  });
                  lines.push("## Quirk Sanitize", "", ...formatSanitizeFindings(result, applyReq));
                  const autoLine = formatSanitizeStatusLine(readSanitizeStatus(options.storePath));
                  if (autoLine) lines.push("", autoLine);
                } catch (err) {
                  appendDebugLog(options.logFilePath, {
                    scope: "chat.message",
                    message: "Failed to run quirk sanitize",
                    error: err,
                  });
                  lines.push("## Quirk Sanitize", "", "Sanitize failed — ensure the workspace is indexed, then see the plugin log for details.");
                }
              }
            }
          } else if (arg.startsWith("add ")) {
            lines.push(
              "## Add Quirk",
              "",
              "Use the `add_quirk` tool to store a new experiential memory entry. Example:",
              "",
              '`content`: "npm install needs --legacy-peer-deps due to LanceDB peer dep conflicts"',
              '`quirkType`: "gotcha"',
              "`tags`: [\"npm\", \"lancedb\", \"installation\"]",
            );
          } else {
            // Status / list
            const deps = { embedder, store, keywordIndex: keywordIndex, cfg: getEffectiveCfg(), storePath: options.storePath, flushState: flushState };
            const quirks = await listQuirks(deps);
            lines.push("## Quirk Memory", "");
            if (quirks.length === 0) {
              lines.push("No quirks stored yet.");
            } else {
              lines.push(`${quirks.length} quirk(s) stored:\n`);
              for (const q of quirks) {
                const badge = q.quirkType ? `[\`${q.quirkType}\`] ` : "";
                const tags = q.tags.length > 0 ? ` _(${q.tags.join(", ")})_` : "";
                lines.push(`- ${badge}${q.content}${tags}  `);
              }
            }

            const memCfg = getEffectiveCfg().memory;
            const flags = [
              memCfg?.autoInject ? "auto-inject" : "",
              memCfg?.passiveCapture ? "passive-capture" : "",
              memCfg?.promptEnforcement ? "prompt-enforce" : "",
              memCfg?.sessionEndExtraction ? "session-end" : "",
              memCfg?.injectOnToolError ? "tool-error-inject" : "",
              memCfg?.autoCreateOnToolError ? "tool-error-create" : "",
            ].filter(Boolean);
            if (flags.length > 0) {
              lines.push(`Flags: ${flags.join(", ")}`);
            }
            const autoSanitizeLine = formatSanitizeStatusLine(readSanitizeStatus(options.storePath));
            if (autoSanitizeLine) {
              lines.push(autoSanitizeLine);
            }

            lines.push("", "Commands:", "- `/quirk` — show this status", "- `/quirk lint` — health-check quirks", "- `/quirk sanitize` — preview outdated quirks (dry-run)", "- `/quirk sanitize apply` — remove deterministic findings", "- `/quirk add <text>` — instructions to use the add_quirk tool");
          }

          const quirkMsg = lines.join("\n");
          const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
          if (Array.isArray(parts) && parts.length > 0) {
            const first = parts[0] as Record<string, unknown>;
            if (typeof first.text === "string") {
              parts[0] = { ...first, text: quirkMsg } as typeof parts[0];
            }
          }
          return;
        }

        // Always-on quirk injection when memory.autoInject is enabled
        // (runs on every non-slash message, not just hotkey injection)
        const quirkMemoryCfg = getEffectiveCfg().memory;
        if (quirkMemoryCfg?.enabled && quirkMemoryCfg?.autoInject) {
          try {
            const assistantText = sessionAssistantText.get(input.sessionID) ?? "";
            const quirkQuery = [assistantText, text].filter((t) => t.length > 0).join("\n");
            if (quirkQuery.length > 0) {
              const quirkDeps = { embedder, store, keywordIndex: keywordIndex, cfg: getEffectiveCfg(), storePath: options.storePath, flushState: flushState };
              const injectedSet = getOrCreateSessionSet(sessionInjectedQuirks, input.sessionID, MAX_SESSION_MAP_SIZE);
              const selection = await selectAutoInjectQuirksWithinBudget(
                (q, o) => recallQuirks(quirkDeps, q, { ...o, excludeTags: [TOOL_ERROR_QUIRK_TAG] }),
                {
                  query: quirkQuery,
                  userText: text,
                  options: {
                    topK: quirkMemoryCfg.autoInjectTopK ?? 1,
                    minTokenOverlap: quirkMemoryCfg.autoInjectMinTokenOverlap ?? 2,
                    minScore: quirkMemoryCfg.autoInjectMinScore ?? 0.75,
                    injectedIds: injectedSet,
                  },
                },
                quirkMemoryCfg.autoInjectLatencyBudgetMs ?? 2000,
              );
              appendDebugLog(options.logFilePath, {
                scope: "quirk.auto-inject",
                message: `chat.message: ${describeAutoInjectSelection(selection)} text="${text.slice(0, 120)}"`,
              });
              if (selection.hits.length > 0) {
                for (const hit of selection.hits) injectedSet.add(hit.id);
                const quirkBlock = formatAutoInjectBlock(selection.hits);
                const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
                if (Array.isArray(parts) && parts.length > 0) {
                  const first = parts[0] as Record<string, unknown>;
                  if (typeof first.text === "string") {
                    parts[0] = { ...first, text: first.text + "\n\n" + quirkBlock } as typeof parts[0];
                  }
                  const msgParts = (output?.message as Record<string, unknown>)?.parts;
                  if (Array.isArray(msgParts) && msgParts !== parts) {
                    const mfirst = msgParts[0] as Record<string, unknown>;
                    if (typeof mfirst.text === "string") {
                      msgParts[0] = { ...mfirst, text: mfirst.text + "\n\n" + quirkBlock } as typeof msgParts[0];
                    }
                  }
                }
              }
            }
          } catch {
            // Non-critical — must never throw
          }
        }

        // A quirk-recall block queued by a session-level failure rides on
        // this user message: `chat.message` appends to the newest content, so
        // the provider's cached prompt prefix survives (issue #47). Placed
        // AFTER the `/doc`, `/wiki` and `/quirk` handlers — those REPLACE
        // `parts[0].text` wholesale, which would silently delete a block
        // appended here (they `return` early, so on slash commands the block
        // simply stays queued for the next carrier). Runs BEFORE the hotkey
        // RAG append below so the two compose instead of overwrite.
        try {
          const queued = sessionPendingToolErrorQuirk.get(input.sessionID);
          if (queued) {
            sessionPendingToolErrorQuirk.delete(input.sessionID);
            if (Date.now() - queued.ts < TOOL_ERROR_PENDING_TTL_MS) {
              const parts = (output?.parts ?? (output?.message as Record<string, unknown>)?.parts) as
                | Array<Record<string, unknown>>
                | undefined;
              if (Array.isArray(parts) && parts.length > 0 && typeof parts[0]?.text === "string") {
                parts[0] = { ...parts[0], text: `${parts[0].text}\n\n${queued.block}` };
                const msgParts = (output?.message as Record<string, unknown>)?.parts;
                if (Array.isArray(msgParts) && msgParts !== parts) {
                  const mfirst = msgParts[0] as Record<string, unknown> | undefined;
                  if (mfirst && typeof mfirst.text === "string") {
                    msgParts[0] = { ...mfirst, text: `${mfirst.text}\n\n${queued.block}` };
                  }
                }
              }
            }
          }
        } catch {
          // Non-critical — must never throw
        }

        // Handle hotkey-triggered RAG injection (Ctrl+Enter / Ctrl+Alt+Enter)
        // Peek FIRST and only consume once we know the index is usable —
        // otherwise the flag is dropped on an empty index and the hotkey
        // press is silently lost.
        const pendingInjection = peekPendingRagInjection(options.storePath);
        if (pendingInjection) {
          const count = await store.count();
          if (count === 0) return;

          consumePendingRagInjection(options.storePath);
          appendDebugLog(options.logFilePath, {
            scope: "chat.message",
            message: `pending injection: ${pendingInjection}`,
          });

          const effectiveCfg = getEffectiveCfg();
          const hybridCfg = effectiveCfg.retrieval.hybridSearch;
          const retrievalStart = Date.now();

          // Build 2-message query: previous assistant response + current user prompt.
          // Falls back to user-only text on the first turn (no prior assistant message).
          const assistantText = sessionAssistantText.get(input.sessionID);
          const searchQuery = assistantText ? assistantText + "\n" + text : text;

          const results = await dependencies.retrieve(searchQuery, embedder, store, {
            topK: effectiveCfg.retrieval.topK,
            minScore: 0,
            keywordIndex,
            keywordWeight: hybridCfg?.keywordWeight,
            hybridEnabled: hybridCfg?.enabled,
            queryPrefix: effectiveCfg.embedding.queryPrefix,
            reranker: getRerankerFor(effectiveCfg.reranking) ?? undefined,
            reranking: effectiveCfg.reranking,
            // Never surface quirk chunks in hotkey file lists / chunk injections.
            filter: CODE_SEARCH_FILTER,
          });
          const retrievalTimeMs = Date.now() - retrievalStart;

          // rag.context telemetry: onRagContext is the ONLY producer of the
          // `rag.context` events that every "RAG ctx" display aggregates (TUI
          // sidebar, `eval:analyze`, Web UI). Its sole caller died with the
          // autoInject removal (75f4184), which left those surfaces reading 0
          // forever — see .opencode/wiki/concepts/rag-context-telemetry-zero.md.
          // NOTE: `input.messageID` is the USER message's id; token-analysis
          // pairs these events onto assistant messages positionally.
          const logRagTelemetry = (chunks: SearchResult[], contextTokens: number): void => {
            try {
              sessionLogger.onRagContext(input.sessionID, input.messageID, {
                chunkCount: chunks.length,
                uniqueFiles: new Set(chunks.map((r) => r.chunk.metadata.filePath)).size,
                contextTokens,
                topScore: chunks[0]?.score ?? 0,
                retrievalTimeMs,
              });
            } catch {
              // Telemetry must never break injection.
            }
          };
          if (results.length === 0) logRagTelemetry([], 0);

          if (results.length > 0) {
            let ragContext: string;
            if (pendingInjection === "files") {
              ragContext = formatFileList(results, options.worktree, effectiveCfg.retrieval.topK);
            } else {
              ragContext = formatAutoInjectContext(
                results,
                options.worktree,
                3000,
                effectiveCfg.retrieval.topK
              );
            }

            if (ragContext) {
              const parts = output?.parts ?? (output?.message as Record<string, unknown>)?.parts;
              if (Array.isArray(parts) && parts.length > 0) {
                const first = parts[0] as Record<string, unknown>;
                if (typeof first.text === "string") {
                  // Append RAG context directly to the user's text part instead of
                  // pushing a new part. Matches the /doc handler pattern — avoids the
                  // duplicate-output bug caused by parts.push() in some render paths.
                  parts[0] = { ...first, text: first.text + "\n\n" + ragContext } as typeof parts[0];
                }

                const msgParts = (output?.message as Record<string, unknown>)?.parts;
                if (Array.isArray(msgParts) && msgParts !== parts) {
                  const mfirst = msgParts[0] as Record<string, unknown>;
                  if (typeof mfirst.text === "string") {
                    msgParts[0] = { ...mfirst, text: mfirst.text + "\n\n" + ragContext } as typeof msgParts[0];
                  }
                }

                appendDebugLog(options.logFilePath, {
                  scope: "chat.message",
                  message: `injected ${pendingInjection} context into parts[0].text (text.length=${ragContext.length})`,
                });
                logRagTelemetry(results, countTokens(ragContext));
              }
            }

          }

          appendDebugLog(options.logFilePath, {
            scope: "chat.message",
            message: `injected ${pendingInjection} context (results=${results.length}, retrieval=${retrievalTimeMs}ms)`,
          });

          const postParts = output?.parts;
          const postMsgParts = (output?.message as Record<string, unknown>)?.parts;
          const postPartsText = Array.isArray(postParts) ? (postParts[0] as Record<string, unknown>)?.text : undefined;
          const postMsgPartsText = Array.isArray(postMsgParts) ? (postMsgParts[0] as Record<string, unknown>)?.text : undefined;
          appendDebugLog(options.logFilePath, {
            scope: "chat.message",
            message: `post-injection parts[0].text="${typeof postPartsText === 'string' ? postPartsText.substring(0, 80) : 'n/a'}" msgParts[0].text="${typeof postMsgPartsText === 'string' ? postMsgPartsText.substring(0, 80) : 'n/a'}"`,
          });
          return;
        }

      } catch (err) {
        appendDebugLog(options.logFilePath, {
          scope: "chat.message",
          message: "failed to suggest related files",
          error: err,
        });
      }
    },
  };
}

/**
 * Load the persistent keyword index from disk, falling back to an empty
 * index if loading fails.
 */
async function loadKeywordIndex(
  storePath: string,
  workspaceDir: string,
  logFilePath: string,
  logLevel?: string,
): Promise<KeywordIndex> {
  const { KeywordIndex } = await import("./retriever/keyword-index.js");
  try {
    const index = await KeywordIndex.load(storePath, workspaceDir);
    appendDebugLog(logFilePath, {
      scope: "plugin",
      message: `Keyword index loaded (${index.count()} chunks, ${index.postingCount()} postings)`,
    }, logLevel);
    // One-time migration from the legacy v3 (Map-era) serialization: the
    // freshly parsed file was the fat sidecar, so persist once in the compact
    // v4 format and later boots skip the multi-hundred-MB v3 parse spike.
    // Fire-and-forget — startup must never block on the disk write.
    if (index.needsFormatMigration()) {
      void index.save()
        .then(() => {
          appendDebugLog(logFilePath, {
            scope: "plugin",
            message: "Keyword index migrated to v4 format",
          }, logLevel);
        })
        .catch((err) => {
          appendDebugLog(logFilePath, {
            scope: "plugin",
            message: "Keyword index v4 migration save failed",
            error: err,
          }, logLevel);
        });
    }
    return index;
  } catch (err) {
    appendDebugLog(logFilePath, {
      scope: "plugin",
      message: "Failed to load keyword index, creating empty",
      error: err,
    }, logLevel);
    return new KeywordIndex(storePath, workspaceDir);
  }
}

// NOTE: There is deliberately NO autostart of an MCP child process here.
// A stdio MCP server can only be reached by the client that spawns it —
// a plugin-spawned child with an unwired stdin would sit idle forever,
// holding its own LanceDB connection (and locking the store directory on
// Windows). External MCP clients must run `opencode-rag mcp` themselves;
// the plugin's agent tools run in-process regardless.


/**
 * OpenCodeRAG plugin factory — invoked by OpenCode's plugin system for each workspace.
 *
 * Bootstraps the full RAG pipeline: loads config, probes vector dimensions,
 * creates embedder/store, starts the background auto-indexer (if enabled),
 * launches the MCP server (if enabled), checks for updates, and returns
 * the RAG hooks that power tools and automatic context injection.
 *
 * @param input - Plugin input containing the workspace directory and runtime context.
 * @param _options - Optional additional plugin options (unused).
 * @returns A complete set of OpenCode hooks for RAG functionality.
 */
export const ragPlugin: Plugin = async (
  input: PluginInput,
  _options?: Record<string, unknown>
): Promise<Hooks> => {
  // Drop the cached config before loading: a plugin reload must pick up a
  // changed config file, and the fresh cache entry is what enables the live
  // refresh (refreshConfig only refreshes file-backed configs).
  configCache.delete(input.directory);

  const cfg = await getConfig(input.directory);
  const logFilePath = path.resolve(input.directory, resolveLogConfig(cfg).logFilePath);
  const logLevel = resolveLogConfig(cfg).level;

  if (!cfg.openCode.enabled) {
    return {};
  }

  // Record WHICH config file produced this instance. Without it, a report like
  // "the config says documentationMode.enabled = true but /doc says it is off"
  // cannot be diagnosed from the log: the answer is either a different file
  // (layer shadowing) or a stale snapshot (plugin never reloaded).
  appendDebugLog(logFilePath, {
    scope: "config",
    message:
      `Config: ${describeConfigSource(input.directory)}; ` +
      `documentationMode.enabled=${cfg.documentationMode?.enabled === true}; ` +
      `wikiMode.enabled=${cfg.wikiMode?.enabled === true}`,
  }, logLevel);

  const storePath = path.resolve(input.directory, cfg.vectorStore.path);

  // Setup gating + phase markers (see src/core/setup-flags.ts).
  //
  // A crash during plugin setup leaves no JS error to read — the process just
  // dies (native crash or OOM). These lines are written BEFORE each phase, so
  // the last `phase begin` line in the log names the phase that killed the
  // host. `OPENCODE_RAG_SAFE_MODE=1` / `OPENCODE_RAG_SETUP_SKIP=...` let a
  // user bisect from the environment without rebuilding anything.
  const setupFlags = parseSetupFlags();
  // Setup diagnostics are written at "warn" severity so they survive ANY
  // configured logging level except an explicit "none": when the process dies
  // during setup there is no other trace, and a reporter may run at "error".
  const setupLog = (message: string): void => {
    appendDebugLog(logFilePath, { scope: "setup", message, severity: "warn" }, logLevel);
  };
  const setupPhase = (phase: string, state: "begin" | "end"): void => {
    setupLog(`phase ${state}: ${phase} rss=${rssMb()}MB`);
  };
  setupLog(
    `start: v${getCurrentVersion()} bun=${process.versions.bun ?? "n/a"} node=${process.versions.node} ` +
    `${process.platform}/${process.arch} cpu="${os.cpus()[0]?.model?.trim() ?? "unknown"}" ` +
    `dir=${input.directory} rag_db=${safeDirSizeMb(storePath)} ` +
    `keyword-index=${safeFileSizeMb(path.join(storePath, "keyword-index.json"))}`,
  );
  if (setupFlags.safeMode) {
    setupLog(`Safe mode active (OPENCODE_RAG_SAFE_MODE) — skipping: ${SKIPPABLE_SETUP_PHASES.join(", ")}`);
  } else if (setupFlags.skip.size > 0) {
    setupLog(`Setup phases skipped via OPENCODE_RAG_SETUP_SKIP: ${[...setupFlags.skip].join(", ")}`);
  }

  // Apply runtime overrides before creating services
  const overrides = loadRuntimeOverrides(storePath);
  const effectiveCfg = applyRuntimeOverrides(cfg, overrides);

  // Resolve API keys from env vars or OpenCode provider config if not set in opencode-rag.json
  setupPhase("keys", "begin");
  const hadEmbeddingKey = !!effectiveCfg.embedding.apiKey;
  const hadDescriptionKey = !!effectiveCfg.description?.apiKey;
  resolveApiKey(effectiveCfg, input.directory);
  if (!hadEmbeddingKey && effectiveCfg.embedding.apiKey) {
    appendDebugLog(logFilePath, {
      scope: "plugin",
      message: `Resolved OpenAI API key for embedding from ${process.env.OPENAI_API_KEY ? "OPENAI_API_KEY env var" : "OpenCode provider config"}`,
    }, logLevel);
  }
  if (!hadDescriptionKey && effectiveCfg.description?.apiKey) {
    appendDebugLog(logFilePath, {
      scope: "plugin",
      message: `Resolved OpenAI API key for description from ${process.env.OPENAI_API_KEY ? "OPENAI_API_KEY env var" : "OpenCode provider config"}`,
    }, logLevel);
  }

  setupPhase("keys", "end");

  // Close existing indexer for this directory if one exists (e.g. on plugin reload)
  const existingIndexer = backgroundIndexers.get(input.directory);
  if (existingIndexer) {
    try {
      await existingIndexer.close();
    } catch (err) {
      appendDebugLog(logFilePath, {
        scope: "plugin",
        message: "Failed to close existing background indexer",
        error: err,
      }, logLevel);
    }
    backgroundIndexers.delete(input.directory);
  }

  // Close the previous plugin instance's vector store — without this every
  // reload leaks a LanceDB connection (and on Windows holds the store
  // directory open, breaking the atomic swap on `index --force`).
  const existingStore = ragStores.get(input.directory);
  if (existingStore) {
    try {
      await existingStore.close();
    } catch (err) {
      appendDebugLog(logFilePath, {
        scope: "plugin",
        message: "Failed to close existing vector store",
        error: err,
      }, logLevel);
    }
    ragStores.delete(input.directory);
  }

  // Clean up pending update info for this directory.
  //
  // Do NOT drop the config cache entry here: `getConfig` above just stored it,
  // and that entry is what makes `refreshConfig` re-read the file on every
  // later mtime change. Deleting it pinned the whole plugin to its startup
  // snapshot for the lifetime of the (long-lived, shared) OpenCode service —
  // a config edit was then never picked up, not even by `getEffectiveCfg()`.
  pendingUpdateInfo.delete(input.directory);
  notifiedUpdateDirs.delete(input.directory);
  // Clean up idle HTTP sockets from previous provider connections
  destroyAllPooledConnections();

  appendDebugLog(logFilePath, {
    scope: "plugin",
    message: `OpenCode plugin enabled for ${input.directory}`,
  }, logLevel);

  // Use cached dimension from config if available (avoids blocking startup with an API call)
  // If not set, probe the embedding provider once and persist the result.
  // When the probe fails, prefer the existing store's schema over the 384
  // default — a transient outage must not downgrade the store's dimension.
  const embedder = createEmbedder(effectiveCfg);
  // The hooks and the background watcher share one embedder that follows the
  // live config: when the config file changes (new API key, baseUrl or model)
  // the provider is rebuilt instead of keeping the one built at startup. The
  // raw `embedder` above stays the probe target — it is used once.
  const liveEmbedder = createLiveEmbedder(
    () => refreshConfig(input.directory, effectiveCfg),
    (cfg) => createEmbedder(cfg),
    embedder,
  );
  setupPhase("probe", "begin");
  let vectorDimension = effectiveCfg.embedding.vectorDimension;
  if (vectorDimension && vectorDimension > 0) {
    appendDebugLog(logFilePath, {
      scope: "plugin",
      message: `Vector dimension: ${vectorDimension} (cached in config)`,
    }, logLevel);
  } else if (setupPhaseSkipped(setupFlags, "probe")) {
    // Safe mode / explicit skip: avoid the provider round-trip. The store
    // schema (when present) keeps the dimension correct without a probe.
    vectorDimension = (await readConfiguredStoreDimension(effectiveCfg, storePath, input.directory)) ?? 384;
    setupLog(`phase skipped: probe — dimension falls back to ${vectorDimension}`);
  } else {
    const probe = await probeEmbeddingDimension(embedder);
    if (probe.dimension !== undefined) {
      vectorDimension = probe.dimension;
      const configPath = findConfigFile(input.directory);
      if (configPath) {
        try { persistProbedDimension(configPath, vectorDimension); } catch { /* best-effort */ }
      }
      appendDebugLog(logFilePath, {
        scope: "plugin",
        message: `Vector dimension: ${vectorDimension}`,
      }, logLevel);
    } else {
      vectorDimension = (await readConfiguredStoreDimension(effectiveCfg, storePath, input.directory)) ?? 384;
      appendDebugLog(logFilePath, {
        scope: "plugin",
        message: `Dimension probe failed, falling back to ${vectorDimension}`,
        error: probe.error,
      }, logLevel);
    }
  }

  setupPhase("probe", "end");
  setupPhase("store", "begin");

  const store = createVectorStore(effectiveCfg, storePath, vectorDimension, input.directory);
  ragStores.set(input.directory, store);

  // ClickHouse: pull the durable manifest/keyword index/quirks/overrides into
  // the disposable local cache before anything reads them.
  const stateSync = new StateSync({ store, storePath, config: effectiveCfg, cwd: input.directory });
  try {
    await stateSync.hydrate();
  } catch (err) {
    appendDebugLog(logFilePath, {
      scope: "plugin",
      message: "State hydration failed",
      error: err,
    }, logLevel);
  }

  // NOTE: no eager dimension introspection here. Calling
  // store.getVectorDimension() at setup forced the FIRST native LanceDB call
  // (connect + openTable) into plugin load — the most dangerous window for a
  // silent process death. It was informational only: searchWithFilter()
  // validates the query dimension against the live table schema on first use
  // and warns there instead.
  setupPhase("store", "end");

  // The keyword index is only needed for hybrid retrieval and keyword-aware
  // index maintenance. Avoid parsing the potentially huge local cache when
  // the workspace explicitly selects vector-only search — or when setup
  // gating (safe mode) skips the phase.
  setupPhase("keyword", "begin");
  const hybridSearchEnabled = effectiveCfg.retrieval.hybridSearch?.enabled !== false;
  const skipKeywordIndex = setupPhaseSkipped(setupFlags, "keyword");
  const keywordIndex = hybridSearchEnabled && !skipKeywordIndex
    ? await loadKeywordIndex(storePath, input.directory, logFilePath, logLevel)
    : undefined;
  setupPhase("keyword", "end");
  if (skipKeywordIndex) {
    setupLog("phase skipped: keyword — hybrid search degrades to vector-only for this session");
  }

  // Restore quirks that are in quirks.jsonl but missing from the vector store
  // or keyword index (full rebuilds drop quirk chunks — see reconcileQuirks).
  // Fire-and-forget: must never block plugin startup, and the embedder may be
  // offline. The background watcher re-runs this at every pass end.
  if (setupPhaseSkipped(setupFlags, "quirks")) {
    setupLog("phase skipped: quirks — quirk reconcile deferred to the next normal start");
  } else {
    void reconcileQuirks({ embedder: liveEmbedder, store, keywordIndex, cfg: effectiveCfg, storePath, flushState: () => stateSync.flush(["quirks"]) })
      .then((r) => {
        if (r.restoredToStore > 0 || r.addedToKeywordIndex > 0 || r.removedOrphans > 0) {
          appendDebugLog(logFilePath, {
            scope: "plugin",
            message: `Quirk reconcile: restored ${r.restoredToStore} to store, deduplicated ${r.deduplicated}, added ${r.addedToKeywordIndex} to keyword index, removed ${r.removedOrphans} orphans`,
          }, logLevel);
        }
      })
      .catch((err) => {
        appendDebugLog(logFilePath, {
          scope: "plugin",
          message: "Quirk reconcile failed",
          error: err,
        }, logLevel);
      });
  }

  // Create description provider (enabled by default)
  const descriptionConfig = effectiveCfg.description ?? { enabled: true, provider: "ollama" as const, baseUrl: "http://127.0.0.1:11434/api", model: "qwen2.5:3b", systemPrompt: "" };
  const descriptionProvider = descriptionConfig.enabled
    ? createDescriptionProvider(descriptionConfig)
    : undefined;

  setupPhase("hooks", "begin");
  // One idle tracker per plugin instance: the event hook feeds it, the
  // background watcher (idle gate) and the auto-sanitize schedule read it.
  const idleTracker = createSessionIdleTracker();
  const hooks = createRagHooks({
    cfg: effectiveCfg,
    storePath,
    logFilePath,
    logLevel,
    worktree: input.directory,
    embedder: liveEmbedder,
    store,
    keywordIndex,
    descriptionProvider,
    stateSync,
    client: input.client,
    sessionIdle: idleTracker,
  });

  setupPhase("hooks", "end");

  // Start background auto-indexer if enabled
  setupPhase("watcher", "begin");
  const autoIndexCfg = effectiveCfg.openCode.autoIndex ?? { enabled: false, debounceMs: 5000, intervalMs: 300000 };
  // The watcher lock doubles as the SINGLE-OWNER guarantee for the whole
  // background schedule — index passes AND auto-sanitize. The plugin
  // therefore creates the indexer even when autoIndex is off but
  // `memory.sanitize.auto.enabled` is on (sanitize-only mode: watchdog and
  // lock only, no chokidar, no passes). Toggling BOTH flags on at load-time
  // off still needs a plugin reload — the documented autoIndex caveat.
  const sanitizeAutoOn = effectiveCfg.memory?.sanitize?.auto?.enabled === true;
  if (setupPhaseSkipped(setupFlags, "watcher")) {
    setupLog("phase skipped: watcher — background auto-index disabled for this session");
  } else if (autoIndexCfg.enabled || sanitizeAutoOn) {
    // Auto-sanitize: opt-in, idle-gated, capped, judgment-free subset only.
    // Every gate lives inside the runner and consults a FRESH disk read, so
    // thresholds and the enable flag apply without a plugin reload (the
    // watcher itself is a load-time object).
    const freshConfigAtFire = () => refreshConfig(input.directory, effectiveCfg);
    const sanitizeRunner = createAutoSanitizeRunner({
      makeDeps: () => ({
        embedder: liveEmbedder,
        store,
        keywordIndex,
        cfg: freshConfigAtFire(),
        storePath,
        flushState: () => stateSync.flush(["quirks"]),
      }),
      storePath,
      worktree: input.directory,
      logFilePath,
      logLevel,
      getFreshConfig: freshConfigAtFire,
    });
    const indexer = createBackgroundIndexer({
      cwd: input.directory,
      storePath,
      config: effectiveCfg,
      store,
      embedder: liveEmbedder,
      logFilePath,
      logLevel,
      keywordIndex,
      descriptionProvider,
      stateSync,
      dimension: vectorDimension,
      sessionProbe: idleTracker.probe,
      getFreshConfig: freshConfigAtFire,
      indexingEnabled: autoIndexCfg.enabled,
      onIdleTick: (idleMs) => {
        void sanitizeRunner.evaluate(idleMs);
      },
    });

    backgroundIndexers.set(input.directory, indexer);
  } else {
    // Clean up stale watcher status from a previous session (e.g. after a crash
    // while the watcher was running). Without this the TUI would keep showing
    // "Watcher running…" even though auto-index is disabled.
    const statusPath = path.join(storePath, "watcher-status.json");
    if (existsSync(statusPath)) {
      try { unlinkSync(statusPath); } catch { /* ignore */ }
    }
  }

  setupPhase("watcher", "end");

  // NOTE: no MCP child-process autostart — a stdio MCP server is only
  // reachable by the client that spawns it. External MCP clients run
  // `opencode-rag mcp` themselves; agent tools run in-process regardless.
  if (effectiveCfg.mcp?.enabled) {
    appendDebugLog(logFilePath, {
      scope: "mcp",
      message: "mcp.enabled is set, but the plugin does not autostart a child server — run `opencode-rag mcp` from your MCP client",
    }, logLevel);
  }

  // Auto-update check (non-blocking, best-effort). On by default; can be
  // disabled via `autoUpdate.enabled: false` in opencode-rag.json. When a newer
  // release is found it is either surfaced as a one-time install prompt via
  // the system transform hook (default) or automatically installed in the
  // background when `autoUpdate.autoInstall: true` is configured.
  setupPhase("update", "begin");
  const autoUpdateCfg = effectiveCfg.autoUpdate;
  if (setupPhaseSkipped(setupFlags, "update")) {
    setupLog("phase skipped: update — auto-update check disabled for this session");
  } else if (autoUpdateCfg?.enabled) {
    const currentVersion = getCurrentVersion();
    checkForUpdate(currentVersion)
      .then((info: UpdateInfo) => {
        if (!info.updateAvailable) return;

        if (autoUpdateCfg?.autoInstall) {
          // Background auto-install branch (opt-in). Persist a cooldown file
          // so we don't re-install on every plugin reload or after failures.
          const cooldownMs = autoUpdateCfg.cooldownMs ?? 3_600_000;
          const maxFailures = autoUpdateCfg.maxConsecutiveFailures ?? 3;
          const state = loadAutoUpdateState(storePath);
          const { attempt, reason } = shouldAttemptInstall(state, info.latestVersion, cooldownMs, maxFailures);
          if (!attempt) {
            appendDebugLog(logFilePath, {
              scope: "updater",
              message: `Auto-install skipped: ${reason}`,
            }, logLevel);
            return;
          }

          saveAutoUpdateState(storePath, {
            lastAttemptAt: Date.now(),
            lastAttemptedVersion: info.latestVersion,
            lastResult: "failure",
            consecutiveFailures: 1,
          });

          installLatestUpdate({ verbose: false })
            .then((result: import("./core/version-check.js").InstallUpdateResult) => {
              if (result.success && result.toVersion && result.toVersion !== currentVersion) {
                // No chat notice for a successful install (see the system
                // transform): "vX is installed" must not appear in chat.
                saveAutoUpdateState(storePath, {
                  lastAttemptAt: Date.now(),
                  lastAttemptedVersion: info.latestVersion,
                  lastResult: "success",
                  consecutiveFailures: 0,
                });
                appendDebugLog(logFilePath, {
                  scope: "updater",
                  message: `Auto-installed v${currentVersion} → v${result.toVersion}`,
                }, logLevel);
              } else {
                saveAutoUpdateState(storePath, {
                  lastAttemptAt: Date.now(),
                  lastAttemptedVersion: info.latestVersion,
                  lastResult: "success",
                  consecutiveFailures: 0,
                });
              }
            })
            .catch(() => {
              const existing = loadAutoUpdateState(storePath);
              saveAutoUpdateState(storePath, {
                lastAttemptAt: Date.now(),
                lastAttemptedVersion: info.latestVersion,
                lastResult: "failure",
                consecutiveFailures: (existing?.consecutiveFailures ?? 0) + 1,
              });
            });
        } else if (hasNotifiedUpdate(storePath, info.latestVersion)) {
          // This exact not-yet-installed version was already surfaced in an
          // earlier session (persisted state) — the notice fires only once
          // per version, not on every startup until it gets installed.
          appendDebugLog(logFilePath, {
            scope: "updater",
            message: `Update notice already shown for v${info.latestVersion}; suppressing repeat`,
          }, logLevel);
        } else {
          // Notify-only: surface as a one-time agent prompt
          pendingUpdateInfo.set(input.directory, info);
          appendDebugLog(logFilePath, {
            scope: "updater",
            message: `Update available: ${info.currentVersion} → ${info.latestVersion}`,
          }, logLevel);
        }
      })
      .catch(() => { /* best-effort */ });
  }

  setupPhase("update", "end");
  setupLog(`setup complete rss=${rssMb()}MB`);

  return hooks;
};

export default ragPlugin;
