import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginInput } from "@opencode-ai/plugin";
import type { ToolDefinition } from "@opencode-ai/plugin/tool";
import { createRagHooks, ragPlugin } from "../plugin.js";
import { DEFAULT_CONFIG, type MemoryConfig, type RagConfig } from "../core/config.js";
import type { EmbeddingProvider, SearchResult, VectorStore, MetadataFilter } from "../core/interfaces.js";
import type { RetrieveOptions } from "../retriever/retriever.js";
import { InMemoryVectorStore } from "../vectorstore/memory.js";
import { KeywordIndex } from "../retriever/keyword-index.js";
import { addQuirk } from "../quirks/quirk-store.js";

function makeConfig(
  overrides: Partial<Omit<RagConfig, "memory">> & { memory?: Partial<MemoryConfig> } = {},
): RagConfig {
  return {
    ...DEFAULT_CONFIG,
    embedding: {
      ...DEFAULT_CONFIG.embedding,
      ...overrides.embedding,
    },
    indexing: {
      ...DEFAULT_CONFIG.indexing,
      ...overrides.indexing,
    },
    vectorStore: {
      ...DEFAULT_CONFIG.vectorStore,
      ...overrides.vectorStore,
    },
    retrieval: {
      ...DEFAULT_CONFIG.retrieval,
      ...overrides.retrieval,
    },
    openCode: {
      ...DEFAULT_CONFIG.openCode,
      ...overrides.openCode,
    },
    chunkers: overrides.chunkers ?? DEFAULT_CONFIG.chunkers,
    // `DEFAULT_CONFIG.memory` is typed `MemoryConfig | undefined` on RagConfig,
    // so the spread widens every property to optional. The cast restores the
    // required-field contract.
    memory: { ...DEFAULT_CONFIG.memory, ...overrides.memory } as NonNullable<RagConfig["memory"]>,
  };
}

function makeResult(
  id: string,
  filePath: string,
  startLine: number,
  endLine: number,
  language: string,
  content: string,
  score: number,
  description?: string
): SearchResult {
  return {
    score,
    chunk: {
      id,
      content,
      description,
      metadata: { filePath, startLine, endLine, language },
    },
  };
}

const testWorktree = process.cwd();

const populatedStore: VectorStore = {
  addChunks: async () => {},
  search: async () => [],
      async searchWithFilter(embedding: number[], topK: number, _filter?: any): Promise<SearchResult[]> {
    return this.search(embedding, topK);
  },
  count: async () => 5,
  clear: async () => {},
  deleteByFilePath: async () => {},
  close: async () => {},
  getFilePaths: async () => [],
  getChunks: async () => [],
  listFiles: async () => [],
  getChunksByFilePath: async () => [],
};

type SeenRetrieveCall = {
  query: string;
  topK: number;
};

function makeDependencies(
  results: SearchResult[],
  _count: number
): {
  dependencies: { retrieve: typeof retrieve };
  getSeen: () => SeenRetrieveCall;
} {
  let seen: SeenRetrieveCall = { query: "", topK: 0 };

  const retrieve = async (
    query: string,
    _embedder: EmbeddingProvider,
    _store: VectorStore,
    options?: { topK?: number }
  ): Promise<SearchResult[]> => {
    seen = { query, topK: options?.topK ?? 0 };
    return results;
  };

  return {
    dependencies: { retrieve },
    getSeen: () => seen,
  };
}

function makeToolContext(): Record<string, unknown> {
  return {
    sessionID: "session-test",
    callID: "call-test",
    agent: "test",
  };
}

describe("ragPlugin", () => {
  it("loads config per workspace directory", async () => {
    const disabledDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-disabled-"));
    const enabledDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-enabled-"));

    try {
      writeFileSync(
        path.join(disabledDir, "opencode-rag.json"),
        JSON.stringify({ openCode: { enabled: false } })
      );
      writeFileSync(
        path.join(enabledDir, "opencode-rag.json"),
        JSON.stringify({ openCode: { enabled: true } })
      );

      const disabledHooks = await ragPlugin({ directory: disabledDir } as PluginInput, {});
      assert.deepStrictEqual(disabledHooks, {});

      const enabledHooks = await ragPlugin({ directory: enabledDir } as PluginInput, {});
      assert.equal(typeof enabledHooks["chat.message"], "function");
      assert.ok(enabledHooks.tool?.["search_semantic"]);
      assert.ok(enabledHooks.tool?.["search_semantic"], "expected search_semantic tool");
      assert.ok(enabledHooks.tool?.["get_file_skeleton"], "expected get_file_skeleton tool");
      assert.ok(enabledHooks.tool?.["find_usages"], "expected find_usages tool");
    } finally {
      rmSync(disabledDir, { recursive: true, force: true });
      rmSync(enabledDir, { recursive: true, force: true });
    }
  });

  it("does not load the keyword index when hybrid search is disabled", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opencode-rag-vector-only-"));
    const storePath = path.join(dir, ".opencode", "rag_db");

    try {
      writeFileSync(
        path.join(dir, "opencode-rag.json"),
        JSON.stringify({
          openCode: { enabled: true, autoIndex: { enabled: false } },
          embedding: { provider: "ollama", vectorDimension: 384 },
          description: { enabled: false },
          autoUpdate: { enabled: false },
          vectorStore: { provider: "memory", path: ".opencode/rag_db" },
          retrieval: { hybridSearch: { enabled: false, keywordWeight: 0.4 } },
        }),
      );
      // If startup attempts KeywordIndex.load(), this file produces a
      // diagnostic and demonstrates that the disabled feature was still read.
      mkdirSync(storePath, { recursive: true });
      writeFileSync(path.join(storePath, "keyword-index.json"), "not valid json", { flag: "w" });
      const hooks = await ragPlugin({ directory: dir } as PluginInput, {});
      assert.ok(hooks.tool?.["search_semantic"]);

      const log = readFileSync(path.join(dir, ".opencode", "opencode-rag.log"), "utf-8");
      assert.doesNotMatch(log, /Keyword index loaded/);
      assert.doesNotMatch(log, /Failed to load keyword index/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honours a documentationMode enabled after the plugin booted (issue #36)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "opencode-rag-doc-reload-"));
    const configPath = path.join(dir, "opencode-rag.json");
    const config = (documentationEnabled: boolean): string =>
      JSON.stringify({
        openCode: { enabled: true, autoIndex: { enabled: false } },
        embedding: { provider: "ollama", vectorDimension: 384 },
        description: { enabled: false },
        autoUpdate: { enabled: false },
        documentationMode: { enabled: documentationEnabled },
      });
    const runDoc = async (hooks: Record<string, unknown>): Promise<string> => {
      const output = {
        message: { parts: [{ type: "text", text: "/doc" }] },
        parts: [{ type: "text", text: "/doc" }],
      };
      await (hooks["chat.message"] as (i: never, o: never) => Promise<void>)(
        { sessionID: "session-doc" } as never,
        output as never,
      );
      return (output.parts[0] as { text: string }).text;
    };

    try {
      writeFileSync(configPath, config(false));
      // Force `getEffectiveCfg` to re-check the config on every call (the
      // production 1s memo would otherwise mask a stale cache in this test).
      process.env.OPENCODE_RAG_OVERRIDES_TTL_MS = "-1";
      const hooks = (await ragPlugin({ directory: dir } as PluginInput, {})) as Record<string, unknown>;
      assert.match(await runDoc(hooks), /Documentation mode is not enabled/);
      const systemBefore = { system: [] as string[] };
      await (hooks["experimental.chat.system.transform"] as (i: never, o: never) => Promise<void>)(
        { model: { providerID: "test", modelID: "test" } } as never,
        systemBefore as never,
      );
      assert.ok(
        !systemBefore.system.some((line) => line.includes("code documentation expert")),
        "documentation prompt must not be injected while the mode is off",
      );

      // The user enables documentation mode while OpenCode keeps running.
      // The shared V2 service (and with it this plugin instance) survives a
      // TUI restart, so the gate must follow the file, not a startup snapshot.
      writeFileSync(configPath, config(true));
      const future = new Date(Date.now() + 10_000);
      utimesSync(configPath, future, future);

      const text = await runDoc(hooks);
      assert.doesNotMatch(text, /Documentation mode is not enabled/);
      assert.match(text, /No indexed files found/);

      const systemAfter = { system: [] as string[] };
      await (hooks["experimental.chat.system.transform"] as (i: never, o: never) => Promise<void>)(
        { model: { providerID: "test", modelID: "test" } } as never,
        systemAfter as never,
      );
      assert.ok(
        systemAfter.system.some((line) => line.includes("code documentation expert")),
        "documentation prompt must be injected once the file enables it",
      );
    } finally {
      delete process.env.OPENCODE_RAG_OVERRIDES_TTL_MS;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes an explicit chunk retrieval tool", async () => {
    const results = [
      makeResult(
        "chunk-1",
        "src/plugin.ts",
        12,
        20,
        "typescript",
        "export function chunkEntryPoint() { return true; }",
        0.93
      ),
      makeResult(
        "chunk-2",
        "src/retriever/retriever.ts",
        1,
        30,
        "typescript",
        "export async function retrieve() { /* ... */ }",
        0.82
      ),
    ];

    const { dependencies, getSeen } = makeDependencies(results, 2);
    const hooks = createRagHooks({
      cfg: makeConfig({
        retrieval: { topK: 7, minScore: 0 },
        openCode: { enabled: true, maxContextChunks: 5 },
      }),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const retrievalTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    assert.ok(retrievalTool, "expected chunk retrieval tool to be registered");

    const result = await retrievalTool.execute(
      {
        query: "Locate the chunking entry point",
        pathHints: ["src/plugin.ts"],
        languageHints: ["typescript"],
        topK: 4,
      },
      makeToolContext() as never
    );

    assert.notEqual(typeof result, "string");
    const structured = result as {
      title?: string;
      output: string;
      metadata?: Record<string, unknown>;
    };

    assert.equal(structured.title, "Semantic search (2 chunks)");
    assert.match(structured.output, /search_semantic retrieved context/);
    assert.match(structured.output, /src\/plugin\.ts:12-20/);
    assert.match(structured.output, /src\/retriever\/retriever\.ts:1-30/);
    assert.match(structured.output, /chunkEntryPoint/);
    assert.equal(structured.metadata?.chunks, 2);
    assert.deepStrictEqual(structured.metadata?.pathHints, ["src/plugin.ts"]);
    assert.deepStrictEqual(structured.metadata?.languageHints, ["typescript"]);

    const seen = getSeen();
    assert.match(seen.query, /Locate the chunking entry point/);
    assert.match(seen.query, /Path hints: src\/plugin\.ts/);
    assert.match(seen.query, /Language hints: typescript/);
    assert.equal(seen.topK, 4);
  });

  it("writes multiline chunk contents to the log file", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-log-"));

    try {
      const results = [
        makeResult(
          "chunk-1",
          "src/plugin.ts",
          12,
          20,
          "typescript",
          "export function chunkEntryPoint() {\n  return true;\n}\n",
          0.93
        ),
      ];

      const { dependencies } = makeDependencies(results, 1);
      const logFilePath = path.join(tempDir, ".opencode", "opencode-rag.log");
      const hooks = createRagHooks({
      cfg: makeConfig({
        retrieval: { topK: 7, minScore: 0 },
        openCode: { enabled: true, maxContextChunks: 5 },
      }),
      storePath: "memory://",
      logFilePath,
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const retrievalTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    assert.ok(retrievalTool, "expected chunk retrieval tool to be registered");

    await retrievalTool.execute(
      {
        query: "Locate the chunking entry point",
        pathHints: ["src/plugin.ts"],
        languageHints: ["typescript"],
        topK: 4,
      },
      makeToolContext() as never
    );

    const logContent = readFileSync(logFilePath, "utf8");
      assert.ok(logContent.includes("  export function chunkEntryPoint() {\n    return true;\n  }"));
      assert.ok(!logContent.includes("export function chunkEntryPoint() {\\n  return true;\\n}"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("includes description in formatted context when present", async () => {
    const results = [
      makeResult(
        "chunk-1",
        "src/plugin.ts",
        12,
        20,
        "typescript",
        "export function chunkEntryPoint() { return true; }",
        0.93,
        "A function that serves as the entry point for chunking operations."
      ),
      makeResult(
        "chunk-2",
        "src/retriever.ts",
        1,
        10,
        "typescript",
        "export async function retrieve() {}",
        0.82
      ),
    ];

    const { dependencies } = makeDependencies(results, 2);
    const hooks = createRagHooks({
      cfg: makeConfig({
        retrieval: { topK: 7, minScore: 0 },
        openCode: { enabled: true, maxContextChunks: 5 },
      }),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const retrievalTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    const result = await retrievalTool.execute(
      { query: "chunk entry point" },
      makeToolContext() as never
    );

    const structured = result as { output: string };
    assert.match(structured.output, /A function that serves as the entry point/);
    assert.match(structured.output, /export function chunkEntryPoint/);
    // Second chunk has no description, so no blockquote for it
    assert.match(structured.output, /export async function retrieve/);
  });

  it("returns a helpful message when the index is empty", async () => {
    const { dependencies } = makeDependencies([], 0);
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      dependencies: {
        ...dependencies,
        retrieve: async () => {
          assert.fail("retrieve should not run when the index is empty");
        },
      },
      worktree: testWorktree,
    });

    const retrievalTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    assert.ok(retrievalTool);

    const result = await retrievalTool!.execute(
      { query: "anything" },
      makeToolContext() as never
    );

    assert.notEqual(typeof result, "string");
    const structured = result as {
      title?: string;
      output: string;
      metadata?: Record<string, unknown>;
    };

    assert.equal(structured.title, "Semantic search");
    assert.match(structured.output, /No indexed chunks are available yet/);
    assert.equal(structured.metadata?.indexed, false);
    assert.equal(structured.metadata?.chunks, 0);
  });

  it("registers search_semantic tool that returns results", async () => {
    const results = [
      makeResult(
        "chunk-1",
        "src/auth.ts",
        10,
        25,
        "typescript",
        "export function login() { return 'token'; }",
        0.91
      ),
    ];

    const { dependencies } = makeDependencies(results, 1);
    const hooks = createRagHooks({
      cfg: makeConfig({
        retrieval: { topK: 7, minScore: 0 },
        openCode: { enabled: true, maxContextChunks: 5 },
      }),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const semTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    assert.ok(semTool, "expected search_semantic tool to be registered");

    const result = await semTool.execute(
      { query: "How does authentication work?" },
      makeToolContext() as never
    );

    assert.notEqual(typeof result, "string");
    const structured = result as { title?: string; output: string };
    assert.match(structured.title ?? "", /Semantic search/);
    assert.match(structured.output, /auth\.ts:10-25/);
    assert.match(structured.output, /login/);
  });

  it("applies code-search and normalized extension filters to retrieval", async () => {
    const results = [
      makeResult("chunk-1", "src/auth.ts", 10, 25, "typescript", "export function login() { return 'token'; }", 0.91),
      makeResult("chunk-2", "src/app.py", 1, 10, "python", "def login(): pass", 0.82),
    ];

    const seenFilters: MetadataFilter[] = [];
    const retrieve = async (
      _query: string,
      _embedder: EmbeddingProvider,
      _store: VectorStore,
      options?: RetrieveOptions
    ): Promise<SearchResult[]> => {
      if (options?.filter) seenFilters.push(options.filter);
      return results;
    };

    const hooks = createRagHooks({
      cfg: makeConfig({
        retrieval: { topK: 7, minScore: 0 },
        openCode: { enabled: true, maxContextChunks: 5 },
      }),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies: { retrieve },
      worktree: testWorktree,
    });

    const semTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    assert.ok(semTool);

    const result = await semTool.execute(
      { query: "login", fileExtensions: ["ts", ".PY"] },
      makeToolContext() as never
    );
    await semTool.execute(
      { query: "login" },
      makeToolContext() as never
    );

    assert.equal(seenFilters.length, 2);
    assert.deepEqual(seenFilters[0]?.kinds, [""]);
    assert.deepEqual(seenFilters[0]?.fileExtensions, [".ts", ".py"]);
    assert.deepEqual(seenFilters[1]?.kinds, [""]);
    assert.equal(seenFilters[1]?.fileExtensions, undefined);
    const structured = result as { metadata?: Record<string, unknown> };
    assert.deepEqual(structured.metadata?.fileExtensions, ["ts", ".PY"]);
  });

  it("returns empty result when search_semantic finds no matches", async () => {
    const { dependencies } = makeDependencies([], 0);
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      dependencies,
      worktree: testWorktree,
    });

    const semTool = hooks.tool?.["search_semantic"] as ToolDefinition;
    assert.ok(semTool);

    const result = await semTool.execute(
      { query: "something not in the index" },
      makeToolContext() as never
    );

    const structured = result as { output: string; metadata?: Record<string, unknown> };
    assert.match(structured.output, /index is empty|No indexed chunks/);
    assert.equal(structured.metadata?.indexed, false);
  });

  it("registers get_file_skeleton tool and reads current file", async () => {
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      dependencies: makeDependencies([], 0).dependencies,
      worktree: testWorktree,
    });

    const skeletonTool = hooks.tool?.["get_file_skeleton"] as ToolDefinition;
    assert.ok(skeletonTool, "expected get_file_skeleton tool");

    // Read plugin.ts's own skeleton
    const result = await skeletonTool.execute(
      { filePath: "src/plugin.ts" },
      makeToolContext() as never
    );

    const structured = result as { title?: string; output: string };
    assert.match(structured.title ?? "", /Skeleton/);
    // Should include known symbols from plugin.ts
    assert.match(structured.output, /createRagHooks/);
    assert.match(structured.output, /extractUserMessageText/);
  });

  it("registers find_usages tool", async () => {
    const results = [
      makeResult(
        "chunk-1",
        "src/auth.ts",
        10,
        25,
        "typescript",
        "export function login() {\n  const token = authenticate();\n  return token;\n}",
        0.93
      ),
    ];

    const storeWithResults: VectorStore = {
      addChunks: async () => {},
      search: async () => [],
  async searchWithFilter(embedding: number[], topK: number, _filter?: any): Promise<SearchResult[]> {
        return this.search(embedding, topK);
      },
      count: async () => 5,
      clear: async () => {},
      deleteByFilePath: async () => {},
      close: async () => {},
      getFilePaths: async () => [],
      getChunks: async () => [],
      listFiles: async () => [],
      getChunksByFilePath: async () => [],
    };

    const { dependencies } = makeDependencies(results, 1);
    const hooks = createRagHooks({
      cfg: makeConfig({
        retrieval: { topK: 7, minScore: 0 },
        openCode: { enabled: true, maxContextChunks: 5 },
      }),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: storeWithResults,
      dependencies,
      worktree: testWorktree,
    });

    const usageTool = hooks.tool?.["find_usages"] as ToolDefinition;
    assert.ok(usageTool, "expected find_usages tool to be registered");

    const result = await usageTool.execute(
      { symbolName: "authenticate" },
      makeToolContext() as never
    );

    const structured = result as { title?: string; output: string; metadata?: Record<string, unknown> };
    assert.match(structured.title ?? "", /Usages/);
    // Even though results come from the mock, the tool should process them
    assert.ok(structured.metadata !== undefined);
  });

  it("adds system guidance mentioning all tools", async () => {
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);

    const output = { system: [] as string[] };
    await systemHook?.({ model: { providerID: "test", modelID: "test" } } as never, output as never);

    assert.ok(output.system.length > 0);
    const guidance = output.system.find((s) => /BEFORE planning/.test(s));
    assert.ok(guidance, "System guidance should mention BEFORE planning");
    assert.match(guidance!, /search_semantic/);
    assert.match(guidance, /get_file_skeleton/);
    assert.match(guidance, /find_usages/);
    assert.match(guidance, /BEFORE planning/);
    assert.match(guidance, /find_usages.*before editing/i);
  });

  it("skips the system guidance when the session tool catalog has no RAG tools", async () => {
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);

    const output = { system: [] as string[] };
    // Mirrors the shipped `explore` agent: read/glob/grep are allowed, every
    // plugin tool is filtered out of the session catalog.
    await systemHook?.(
      {
        model: { providerID: "test", modelID: "test" },
        agent: "explore",
        tools: {
          read: { description: "read", input: {} },
          glob: { description: "glob", input: {} },
          grep: { description: "grep", input: {} },
        },
      } as never,
      output as never,
    );

    assert.equal(
      output.system.find((s) => s.includes("MANDATORY: OpenCodeRAG tools")),
      undefined,
      "no guidance may be injected when the RAG tools are not exposed",
    );
  });

  it("injects the guidance for explore when the tool grant is active and no catalog is sent", async () => {
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);

    const output = { system: [] as string[] };
    await systemHook?.(
      { model: { providerID: "test", modelID: "test" }, agent: "explore" } as never,
      output as never,
    );

    const guidance = output.system.find((s) => s.includes("MANDATORY: OpenCodeRAG tools"));
    assert.ok(guidance, "explore is granted the RAG tools by default");
  });

  it("skips the guidance for explore when the tool grant is disabled and no catalog is sent", async () => {
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg: makeConfig({
        openCode: { enabled: true, maxContextChunks: 10, injectSystemPrompt: true, exploreAgentTools: false },
      }),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);

    const output = { system: [] as string[] };
    await systemHook?.(
      { model: { providerID: "test", modelID: "test" }, agent: "explore" } as never,
      output as never,
    );

    assert.equal(
      output.system.find((s) => s.includes("MANDATORY: OpenCodeRAG tools")),
      undefined,
      "explore must not receive the guidance when the grant is disabled",
    );
  });

  it("injects the system guidance when the tool catalog exposes RAG tools", async () => {
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg: makeConfig(),
      storePath: "memory://",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store: populatedStore,
      dependencies,
      worktree: testWorktree,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);

    const output = { system: [] as string[] };
    await systemHook?.(
      {
        model: { providerID: "test", modelID: "test" },
        agent: "build",
        tools: {
          read: { description: "read", input: {} },
          search_semantic: { description: "semantic search", input: {} },
        },
      } as never,
      output as never,
    );

    const guidance = output.system.find((s) => s.includes("MANDATORY: OpenCodeRAG tools"));
    assert.ok(guidance, "guidance should be injected when search_semantic is exposed");
    assert.match(guidance!, /search_semantic/);
  });

  it("uses combined assistant+user query for hotkey injection", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-test-"));
    try {
      const results = [
        makeResult("c1", "/p/src/auth.ts", 10, 25, "typescript", "export function login() {}", 0.95),
      ];
      const { dependencies, getSeen } = makeDependencies(results, 1);
      const hooks = createRagHooks({
        cfg: makeConfig({
          openCode: { enabled: true, maxContextChunks: 5 },
          retrieval: { topK: 7, minScore: 0 },
        }),
        storePath: tmpDir,
        logFilePath: path.join(tmpDir, "opencode-rag.log"),
        store: { ...populatedStore, search: async () => results, count: async () => 1 },
        dependencies,
        worktree: testWorktree,
      });

      const eventHook = hooks.event;
      assert.ok(eventHook);

      await eventHook({ event: { type: "message.updated", properties: { info: { role: "assistant", sessionID: "session-test", id: "assist-1" } } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-test", messageID: "assist-1" }, delta: "The relevant code is in " } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-test", messageID: "assist-1" }, delta: "auth.ts" } } as never });

      writeFileSync(path.join(tmpDir, ".pending-injection"), "files", "utf-8");

      const chatMessageHook = hooks["chat.message"];
      assert.ok(chatMessageHook);

      const output = {
        message: { id: "msg-1", role: "user", sessionID: "session-test", parts: [{ type: "text", text: "show me auth" }] },
        parts: [{ type: "text", text: "show me auth", id: "prt-1", messageID: "msg-1", sessionID: "session-test" }],
      };
      await chatMessageHook({ sessionID: "session-test" } as never, output as never);

      const seen = getSeen();
      assert.match(seen.query, /The relevant code is in auth\.ts/);
      assert.match(seen.query, /show me auth/);
      assert.equal(output.parts.length, 1, "should NOT push a new part");
      const resultText = (output.parts[0] as Record<string, unknown>).text as string;
      assert.match(resultText, /show me auth/);
      assert.match(resultText, /Relevant files:/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses only user text for injection when no prior assistant message exists", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-test-"));
    try {
      const results = [
        makeResult("c1", "/p/src/auth.ts", 10, 25, "typescript", "export function login() {}", 0.95),
      ];
      const { dependencies, getSeen } = makeDependencies(results, 1);
      const hooks = createRagHooks({
        cfg: makeConfig({
          openCode: { enabled: true, maxContextChunks: 5 },
          retrieval: { topK: 7, minScore: 0 },
        }),
        storePath: tmpDir,
        logFilePath: path.join(tmpDir, "opencode-rag.log"),
        store: { ...populatedStore, search: async () => results, count: async () => 1 },
        dependencies,
        worktree: testWorktree,
      });

      writeFileSync(path.join(tmpDir, ".pending-injection"), "files", "utf-8");

      const chatMessageHook = hooks["chat.message"];
      assert.ok(chatMessageHook);

      const output = {
        message: { id: "msg-1", role: "user", sessionID: "session-no-assist", parts: [{ type: "text", text: "show me auth" }] },
        parts: [{ type: "text", text: "show me auth", id: "prt-1", messageID: "msg-1", sessionID: "session-no-assist" }],
      };
      await chatMessageHook({ sessionID: "session-no-assist" } as never, output as never);

      const seen = getSeen();
      assert.equal(seen.query, "show me auth");
      assert.equal(output.parts.length, 1);
      const resultText = (output.parts[0] as Record<string, unknown>).text as string;
      assert.match(resultText, /show me auth/);
      assert.match(resultText, /Relevant files:/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("assembles assistant text from multiple part deltas and resets on new assistant message", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-test-"));
    try {
      const results = [
        makeResult("c1", "/p/src/auth.ts", 10, 25, "typescript", "export function login() {}", 0.95),
      ];
      const { dependencies, getSeen } = makeDependencies(results, 1);
      const hooks = createRagHooks({
        cfg: makeConfig({
          openCode: { enabled: true, maxContextChunks: 5 },
          retrieval: { topK: 7, minScore: 0 },
        }),
        storePath: tmpDir,
        logFilePath: path.join(tmpDir, "opencode-rag.log"),
        store: { ...populatedStore, search: async () => results, count: async () => 1 },
        dependencies,
        worktree: testWorktree,
      });

      const eventHook = hooks.event;
      assert.ok(eventHook);

      await eventHook({ event: { type: "message.updated", properties: { info: { role: "assistant", sessionID: "session-delta", id: "assist-msg" } } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-delta", messageID: "assist-msg" }, delta: "Look at " } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-delta", messageID: "assist-msg" }, delta: "the " } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-delta", messageID: "assist-msg" }, delta: "config file." } } as never });

      await eventHook({ event: { type: "message.updated", properties: { info: { role: "assistant", sessionID: "session-delta", id: "assist-msg-2" } } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-delta", messageID: "assist-msg-2" }, delta: "The answer " } } as never });
      await eventHook({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "session-delta", messageID: "assist-msg-2" }, delta: "is 42." } } as never });

      writeFileSync(path.join(tmpDir, ".pending-injection"), "files", "utf-8");

      const chatMessageHook = hooks["chat.message"];
      assert.ok(chatMessageHook);

      const output = {
        message: { id: "msg-1", role: "user", sessionID: "session-delta", parts: [{ type: "text", text: "what is the meaning" }] },
        parts: [{ type: "text", text: "what is the meaning", id: "prt-1", messageID: "msg-1", sessionID: "session-delta" }],
      };
      await chatMessageHook({ sessionID: "session-delta" } as never, output as never);

      const seen = getSeen();
      assert.match(seen.query, /The answer is 42\./);
      assert.match(seen.query, /what is the meaning/);
      assert.doesNotMatch(seen.query, /Look at/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("assembles assistant text from the V2 session.text.delta events", async () => {
    // V2 renamed the streaming events and moved the payload from
    // `properties` to `data` (measured live 2026-10-21). The V1 branches
    // never fire on V2, so the assistant text was never accumulated and the
    // auto-inject query fell back to the user message only.
    const tmpDir = mkdtempSync(path.join(tmpdir(), "opencode-rag-test-"));
    try {
      const results = [
        makeResult("c1", "/p/src/auth.ts", 10, 25, "typescript", "export function login() {}", 0.95),
      ];
      const { dependencies, getSeen } = makeDependencies(results, 1);
      const hooks = createRagHooks({
        cfg: makeConfig({
          openCode: { enabled: true, maxContextChunks: 5 },
          retrieval: { topK: 7, minScore: 0 },
        }),
        storePath: tmpDir,
        logFilePath: path.join(tmpDir, "opencode-rag.log"),
        store: { ...populatedStore, search: async () => results, count: async () => 1 },
        dependencies,
        worktree: testWorktree,
      });

      const eventHook = hooks.event;
      assert.ok(eventHook);

      const delta = (messageID: string, text: string) =>
        eventHook({
          event: { type: "session.text.delta", data: { sessionID: "session-v2", assistantMessageID: messageID, delta: text } },
        } as never);

      await delta("assist-v2", "Look at ");
      await delta("assist-v2", "the ");
      await delta("assist-v2", "config file.");
      // A new assistant message resets the accumulation.
      await delta("assist-v2b", "The answer ");
      await delta("assist-v2b", "is 42.");

      writeFileSync(path.join(tmpDir, ".pending-injection"), "files", "utf-8");

      const chatMessageHook = hooks["chat.message"];
      assert.ok(chatMessageHook);
      const output = {
        message: { id: "msg-1", role: "user", sessionID: "session-v2", parts: [{ type: "text", text: "what is the meaning" }] },
        parts: [{ type: "text", text: "what is the meaning", id: "prt-1", messageID: "msg-1", sessionID: "session-v2" }],
      };
      await chatMessageHook({ sessionID: "session-v2" } as never, output as never);

      const seen = getSeen();
      assert.match(seen.query, /The answer is 42\./, "the V2 assistant text must reach the query");
      assert.match(seen.query, /what is the meaning/);
      assert.doesNotMatch(seen.query, /Look at/, "a new assistant message resets the accumulation");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("creates a quirk when a failed tool call has no matching memory", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    // A constant embedding: the query and the stored quirk are identical
    // vectors, so the recall sees a perfect similarity.
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };

    const hooks = createRagHooks({
      cfg: makeConfig({
        memory: {
          ...DEFAULT_CONFIG.memory,
          enabled: true,
          injectOnToolError: true,
          autoCreateOnToolError: true,
          toolErrorCreateMaxPerSession: 2,
          toolErrorCreateCooldownMs: 0,
        },
      }),
      storePath: "memory://toolerr-create-1",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      worktree: testWorktree,
    });

    const after = hooks["tool.execute.after"];
    assert.ok(after);

    const error = "Unknown tool 'write'. Did you mean something else?";
    await after(
      { tool: "write", sessionID: "session-tooltip", callID: "call-1", status: "error" } as never,
      { title: "write", output: "", metadata: {}, error } as never,
    );

    const chunks = await store.getChunks(0, 10);
    const quirks = chunks.filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1, "expected exactly one auto-created quirk");
    const quirk = quirks[0]!;
    assert.match(quirk.content, /write/);
    assert.match(quirk.content, /Unknown tool/);
    assert.ok(quirk.tags?.includes("tool-error"), "expected the tool-error tag");
    assert.ok(quirk.tags?.includes("auto-created"), "expected the auto-created tag");
    assert.equal(quirk.quirkType, "gotcha");

    // The same failure again: the quirk just created covers it, so no second
    // quirk may be written.
    await after(
      { tool: "write", sessionID: "session-tooltip", callID: "call-2", status: "error" } as never,
      { title: "write", output: "", metadata: {}, error } as never,
    );

    const after2 = await store.getChunks(0, 10);
    assert.equal(after2.filter((c) => c.kind === "quirk").length, 1, "an existing quirk must suppress a duplicate");
  });

  it("keeps creating quirks after the injection budget is spent", async () => {
    // The store never returns search hits, so every failure looks uncovered
    // and each one must create a quirk. The injection budget is 1 — the
    // creation path must not be blocked by it (it limits context, not memory).
    const added: { content: string; tags?: string[] }[] = [];
    const store: VectorStore = {
      ...populatedStore,
      addChunks: async (chunks) => {
        for (const c of chunks) {
          added.push({ content: c.content, tags: c.metadata.tags });
        }
      },
    };
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };

    const hooks = createRagHooks({
      cfg: makeConfig({
        memory: {
          ...DEFAULT_CONFIG.memory,
          enabled: true,
          injectOnToolError: true,
          autoCreateOnToolError: true,
          toolErrorMaxPerSession: 1,
          toolErrorCreateMaxPerSession: 3,
          toolErrorCreateCooldownMs: 0,
        },
      }),
      storePath: "memory://toolerr-create-2",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex: new KeywordIndex(),
      worktree: testWorktree,
    });

    const after = hooks["tool.execute.after"];
    assert.ok(after);

    const errors = [
      "Unknown tool 'alpha'. Did you mean something else?",
      "ENOENT: no such file or directory, open 'src/beta.ts'",
      "EACCES: permission denied, open '/etc/gamma'",
    ];
    for (let i = 0; i < errors.length; i++) {
      await after(
        { tool: "write", sessionID: "session-budget", callID: `call-${i}`, status: "error" } as never,
        { title: "write", output: "", metadata: {}, error: errors[i]! } as never,
      );
    }

    const quirks = added.filter((c) => c.tags?.includes("tool-error"));
    assert.equal(quirks.length, 3, "each failure must create a quirk even after the injection budget is spent");
    assert.match(quirks[0]!.content, /Unknown tool/);
    assert.match(quirks[1]!.content, /no such file/);
    assert.match(quirks[2]!.content, /permission denied/);
  });

  it("appends the long-running-shell nudge to the command's own result, not the system prompt", async () => {
    // Issue #47: the nudge used to be unshifted onto the system prompt of the
    // NEXT request — rewriting the provider's cached prompt prefix after
    // every slow foreground command and forcing a full re-prefill. It now
    // rides on the command's own delivered result (the newest content), which
    // the V2 adapter folds back into the event.
    const store = new InMemoryVectorStore();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const hooks = createRagHooks({
      cfg: makeConfig({
        openCode: {
          ...DEFAULT_CONFIG.openCode,
          shell: {
            ...(DEFAULT_CONFIG.openCode.shell ?? {}),
            longRunningThresholdMs: 5,
            captureLongRunningQuirk: false,
          },
        },
      }),
      storePath: "memory://shell-nudge-1",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex: new KeywordIndex(),
      worktree: testWorktree,
    });

    const before = hooks["tool.execute.before"];
    const after = hooks["tool.execute.after"];
    assert.ok(before && after);

    const command = "npm run build";
    await before(
      { tool: "bash", sessionID: "session-nudge", callID: "call-1" } as never,
      { args: { command } } as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));

    const delivered = { title: "bash", output: "built ok\n", metadata: {} };
    await after(
      { tool: "bash", sessionID: "session-nudge", callID: "call-1", status: "completed" } as never,
      delivered as never,
    );

    assert.ok(delivered.output.startsWith("built ok\n"), "the command's own output must be preserved");
    assert.match(delivered.output, /foreground shell command took \d+(\.\d)?s/);
    assert.match(delivered.output, /background: true/);

    // The next model request must NOT see the nudge in the system prompt.
    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);
    const output = { system: [] as string[] };
    await systemHook(
      {
        sessionID: "session-nudge",
        model: { providerID: "test", modelID: "test" },
        tools: { search_semantic: { description: "d", input: {} } },
      } as never,
      output as never,
    );
    assert.equal(
      output.system.find((s) => /foreground shell command took/.test(s)),
      undefined,
      "the nudge must never ride on the system prompt (prompt-cache stability)",
    );
  });

  it("auto-injects the quirk matching the user's message and logs the decision", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const storePath = "memory://autoinject-1";
    const logFile = path.join(tmpdir(), `opencode-rag-autoinject-${process.pid}.log`);
    const cfg = makeConfig({
      memory: {
        ...DEFAULT_CONFIG.memory,
        enabled: true,
        autoInject: true,
        autoInjectMinTokenOverlap: 2,
        injectOnToolError: false,
      },
    });
    const { dependencies } = makeDependencies([], 0);
    const hooks = createRagHooks({
      cfg,
      storePath,
      logFilePath: logFile,
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
    });

    const qDeps = { embedder, store, keywordIndex, cfg, storePath };
    const quirk = await addQuirk(qDeps, {
      content: "npm install needs --legacy-peer-deps because the LanceDB peer range conflicts",
      quirkType: "gotcha",
    });

    const chat = hooks["chat.message"];
    assert.ok(chat);
    const makeOutput = (sessionID: string, text: string) => ({
      message: { id: "m1", role: "user", sessionID, parts: [{ type: "text", text }] },
      parts: [{ type: "text", text, id: "p1", messageID: "m1", sessionID }],
    });

    const output = makeOutput("session-auto", "npm install fails with legacy peer deps");
    await chat({ sessionID: "session-auto" } as never, output as never);

    const text = (output.parts[0] as Record<string, unknown>).text as string;
    assert.match(text, /Quirk memory/, "the matching quirk must be appended to the user message");
    assert.match(text, /legacy-peer-deps/);
    const log = readFileSync(logFile, "utf-8");
    assert.match(log, new RegExp(`quirk\\.auto-inject.*${quirk.id}`), "the decision must be logged with the quirk id");

    // Same session, same message: already injected — no second block.
    const output2 = makeOutput("session-auto", "npm install fails with legacy peer deps");
    await chat({ sessionID: "session-auto" } as never, output2 as never);
    const text2 = (output2.parts[0] as Record<string, unknown>).text as string;
    assert.doesNotMatch(text2, /Quirk memory/, "a quirk is injected at most once per session");
  });

  it("does not let a merely similar, untagged quirk suppress tool-error creation", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const storePath = "memory://toolerr-exact-1";
    const cfg = makeConfig({
      memory: {
        ...DEFAULT_CONFIG.memory,
        enabled: true,
        autoInject: false,
        injectOnToolError: true,
        autoCreateOnToolError: true,
        toolErrorCreateCooldownMs: 0,
      },
    });
    const { dependencies } = makeDependencies([], 0);
    const hooks = createRagHooks({
      cfg,
      storePath,
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
    });

    const qDeps = { embedder, store, keywordIndex, cfg, storePath };
    await addQuirk(qDeps, {
      content: 'Tool `edit` failed: Invalid arguments for tool "edit": path: Missing key',
      quirkType: "gotcha",
    });

    const after = hooks["tool.execute.after"];
    assert.ok(after);
    await after(
      { tool: "edit", sessionID: "session-exact", callID: "call-1", status: "error" } as never,
      {
        title: "edit",
        output: "",
        metadata: {},
        error: 'Invalid arguments for tool "edit":\n- oldString: Missing key\n- newString: Missing key',
      } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter(
      (c) => c.kind === "quirk" && c.tags.includes("tool-error"),
    );
    assert.equal(
      quirks.length,
      1,
      "the untagged quirk is a different lesson; the failure must still be recorded",
    );
    assert.match(quirks[0]!.content, /oldString/);
  });

  it("injects known tool gotchas into the system prompt before the model picks a tool", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const cfg = makeConfig({
      memory: { ...DEFAULT_CONFIG.memory, enabled: true, autoInject: false, toolErrorProactiveInject: true },
    });
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg,
      storePath: "memory://gotcha-inject-1",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
    });

    const qDeps = { embedder, store, keywordIndex, cfg, storePath: "memory://gotcha-inject-1" };
    await addQuirk(qDeps, {
      content: "Tool `write` failed: Unknown tool 'write'",
      quirkType: "gotcha",
      tags: ["tool-error", "auto-created", "tool:write", "cause:unknown-tool"],
      confidence: 0.6,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);
    const output = { system: [] as string[] };
    await systemHook?.(
      {
        sessionID: "session-gotcha",
        model: { providerID: "test", modelID: "test" },
        tools: { write: { description: "write", input: {} }, read: { description: "read", input: {} } },
      } as never,
      output as never,
    );

    const block = output.system.find((s) => /Known tool gotchas/.test(s));
    assert.ok(block, "expected the tool-gotcha block in the system prompt");
    assert.match(block!, /Unknown tool/);
  });

  it("toasts the user once when the frozen tool-gotcha block is first injected", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const toasts: { body?: { message?: string; variant?: string } }[] = [];
    // Structural mock of the SDK client's toast surface (client.tui.showToast).
    const client = {
      tui: {
        showToast: async (opts: unknown) => {
          toasts.push(opts as { body?: { message?: string; variant?: string } });
          return true;
        },
      },
    };
    const cfg = makeConfig({
      memory: { ...DEFAULT_CONFIG.memory, enabled: true, autoInject: false, toolErrorProactiveInject: true },
    });
    const { dependencies } = makeDependencies([], 1);
    const storePath = "memory://gotcha-toast-1";
    const hooks = createRagHooks({
      cfg,
      storePath,
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
      client: client as never,
    });

    const qDeps = { embedder, store, keywordIndex, cfg, storePath };
    await addQuirk(qDeps, {
      content: "Tool `write` failed: Unknown tool 'write'",
      quirkType: "gotcha",
      tags: ["tool-error", "auto-created", "tool:write", "cause:unknown-tool"],
      confidence: 0.6,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);
    const input = {
      sessionID: "session-toast",
      model: { providerID: "test", modelID: "test" },
      tools: { write: { description: "write", input: {} } },
    };
    await systemHook?.(input as never, { system: [] as string[] } as never);
    // Second request in the same session: the block is frozen — no second toast.
    await systemHook?.(input as never, { system: [] as string[] } as never);

    assert.equal(toasts.length, 1, "the toast fires once per session, not once per request");
    assert.match(toasts[0]!.body?.message ?? "", /gotcha/i);
    assert.equal(toasts[0]!.body?.variant, "info");
  });

  it("does not inject a gotcha for a tool the session cannot call", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const cfg = makeConfig({
      memory: { ...DEFAULT_CONFIG.memory, enabled: true, autoInject: false, toolErrorProactiveInject: true },
    });
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg,
      storePath: "memory://gotcha-inject-2",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
    });

    await addQuirk(
      { embedder, store, keywordIndex, cfg, storePath: "memory://gotcha-inject-2" },
      {
        content: "Tool `deploy` failed: Unknown tool 'deploy'",
        quirkType: "gotcha",
        tags: ["tool-error", "auto-created", "tool:deploy", "cause:unknown-tool"],
        confidence: 0.6,
      },
    );

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);
    const output = { system: [] as string[] };
    await systemHook?.(
      {
        sessionID: "session-gotcha-2",
        model: { providerID: "test", modelID: "test" },
        tools: { write: { description: "write", input: {} } },
      } as never,
      output as never,
    );

    assert.equal(output.system.find((s) => /Known tool gotchas/.test(s)), undefined);
  });

  it("does not inject a gotcha for a transient cause", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const cfg = makeConfig({
      memory: { ...DEFAULT_CONFIG.memory, enabled: true, autoInject: false, toolErrorProactiveInject: true },
    });
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg,
      storePath: "memory://gotcha-inject-3",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
    });

    await addQuirk(
      { embedder, store, keywordIndex, cfg, storePath: "memory://gotcha-inject-3" },
      {
        content: "Tool `bash` failed: 429 Too Many Requests — the request was rate limited",
        quirkType: "gotcha",
        tags: ["tool-error", "auto-created", "tool:bash", "cause:rate-limit"],
        confidence: 0.6,
      },
    );

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);
    const output = { system: [] as string[] };
    await systemHook?.(
      {
        sessionID: "session-gotcha-3",
        model: { providerID: "test", modelID: "test" },
        tools: { bash: { description: "bash", input: {} } },
      } as never,
      output as never,
    );

    assert.equal(
      output.system.find((s) => /Known tool gotchas/.test(s)),
      undefined,
      "a rate limit is transient — warning about it in advance is misleading",
    );
  });

  it("freezes the system-prompt gotcha block per session so the prompt prefix stays cacheable", async () => {
    const store = new InMemoryVectorStore();
    const keywordIndex = new KeywordIndex();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };
    const storePath = "memory://gotcha-freeze-1";
    const cfg = makeConfig({
      memory: {
        ...DEFAULT_CONFIG.memory,
        enabled: true,
        autoInject: false,
        injectOnToolError: true,
        toolErrorProactiveInject: true,
        autoCreateOnToolError: true,
        toolErrorCreateCooldownMs: 0,
      },
    });
    const { dependencies } = makeDependencies([], 1);
    const hooks = createRagHooks({
      cfg,
      storePath,
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex,
      dependencies,
      worktree: testWorktree,
    });
    const qDeps = { embedder, store, keywordIndex, cfg, storePath };
    await addQuirk(qDeps, {
      content: "Tool `write` failed: Unknown tool 'write'",
      quirkType: "gotcha",
      tags: ["tool-error", "auto-created", "tool:write", "cause:unknown-tool"],
      confidence: 0.6,
    });

    const systemHook = hooks["experimental.chat.system.transform"];
    assert.ok(systemHook);
    const input = {
      sessionID: "session-freeze",
      model: { providerID: "test", modelID: "test" },
      tools: { write: { description: "write", input: {} }, bash: { description: "bash", input: {} } },
    };
    const first = { system: [] as string[] };
    await systemHook?.(input as never, first as never);
    assert.ok(
      first.system.find((s) => /Known tool gotchas/.test(s)),
      "the known gotcha must be injected on the first request",
    );

    // A failure in ANOTHER session creates a new gotcha mid-way and drops the
    // 30 s quirk cache — the worst case for prompt-prefix stability.
    const after = hooks["tool.execute.after"];
    assert.ok(after);
    await after(
      { tool: "bash", sessionID: "session-other", callID: "call-1", status: "error" } as never,
      {
        title: "bash",
        output: "",
        metadata: {},
        error: 'Invalid arguments for tool "bash":\n- command: Missing key',
      } as never,
    );
    const created = (await store.getChunks(0, 50)).filter(
      (c) => c.kind === "quirk" && c.tags.includes("tool-error") && c.tags.includes("tool:bash"),
    );
    assert.equal(created.length, 1, "the mid-session failure must create a new gotcha");

    // Same session: the injected system prompt must be byte-identical — a
    // changed prefix would invalidate the provider's cache for the whole
    // conversation (issue #43).
    const second = { system: [] as string[] };
    await systemHook?.(input as never, second as never);
    assert.deepEqual(
      second.system,
      first.system,
      "the system prompt must not change within a session (prompt-cache safety)",
    );

    // A new session picks up the gotcha created in between.
    const other = { system: [] as string[] };
    await systemHook?.({ ...input, sessionID: "session-freeze-2" } as never, other as never);
    assert.match(other.system.join("\n"), /bash/, "a new session sees the new gotcha");
  });

  it("does not create a quirk when the tool-error path is disabled", async () => {    const store = new InMemoryVectorStore();
    const embedder: EmbeddingProvider = {
      name: "test",
      embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
    };

    const hooks = createRagHooks({
      cfg: makeConfig({
        memory: { ...DEFAULT_CONFIG.memory, enabled: true, injectOnToolError: false },
      }),
      storePath: "memory://toolerr-create-3",
      logFilePath: path.join(tmpdir(), "opencode-rag.log"),
      store,
      embedder,
      keywordIndex: new KeywordIndex(),
      worktree: testWorktree,
    });

    const after = hooks["tool.execute.after"];
    assert.ok(after);
    await after(
      { tool: "write", sessionID: "session-off", callID: "call-1", status: "error" } as never,
      { title: "write", output: "", metadata: {}, error: "Unknown tool 'write'. Did you mean something else?" } as never,
    );

    const chunks = await store.getChunks(0, 10);
    assert.equal(chunks.filter((c) => c.kind === "quirk").length, 0);
  });

});
