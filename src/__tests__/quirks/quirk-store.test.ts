import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { LanceDbStore } from "../../vectorstore/lancedb.js";
import { KeywordIndex } from "../../retriever/keyword-index.js";
import { addQuirk, updateQuirk, recallQuirks, removeQuirk, listQuirks, lintQuirks, sharedWords } from "../../quirks/quirk-store.js";
import { isQuirkAllowed } from "../../quirks/monitor.js";
import type { EmbeddingProvider, SearchResult, VectorStore } from "../../core/interfaces.js";
import type { RagConfig } from "../../core/config.js";
import type { QuirkStoreDeps } from "../../quirks/quirk-store.js";

const DIM = 8;

function makeEmbedder(): EmbeddingProvider {
  return {
    name: "mock",
    async embed(texts: string[], _purpose?: "query" | "document"): Promise<number[][]> {
      return texts.map(() => new Array(DIM).fill(0).map(() => Math.random() * 2 - 1));
    },
  };
}

const MINIMAL_CFG = {
  embedding: { provider: "mock", baseUrl: "", model: "mock", documentPrefix: "", queryPrefix: "" },
  indexing: { includeExtensions: [], excludeDirs: [], chunkOverlap: 0, concurrency: 1, embedBatchSize: 1 },
  retrieval: { topK: 10, minScore: 0, hybridSearch: { enabled: false, keywordWeight: 0 }, contextOptimization: { enabled: false, maxPerFile: 0, mergeAdjacent: false, adjacentGapThreshold: 0, similarityThreshold: 0 } },
  openCode: { enabled: false, maxContextChunks: 5 },
  tui: { fileListKeybinding: "", chunksKeybinding: "", settingsKeybinding: "" },
  logging: { level: "none" as const, logFilePath: "" },
  memory: { enabled: true, autoInject: false, minConfidence: 0.3, recallMinScore: 0, autoInjectMinScore: 0.6, autoInjectTopK: 2, autoInjectMinTokenOverlap: 1, autoInjectLatencyBudgetMs: 2000, decay: { enabled: false, halfLifeDays: 30 } },
} as unknown as RagConfig;

describe("quirk-store", () => {
  let store: LanceDbStore;
  let ki: KeywordIndex;
  let embedder: EmbeddingProvider;
  let deps: QuirkStoreDeps;

  before(async () => {
    store = new LanceDbStore("memory://", DIM);
    ki = new KeywordIndex();
    embedder = makeEmbedder();
    deps = { embedder, store, keywordIndex: ki, cfg: MINIMAL_CFG, storePath: "memory://" };
  });

  after(async () => {
    await store.clear({ noBackup: true });
    ki.close();
  });

  it("adds a quirk and recalls it", async () => {
    const q = await addQuirk(deps, {
      content: "use --legacy-peer-deps with npm install due to LanceDB conflicts",
      quirkType: "gotcha",
      tags: ["npm", "lancedb"],
    });

    assert.ok(q.id);
    assert.equal(q.quirkType, "gotcha");
    assert.deepEqual(q.tags, ["npm", "lancedb"]);
    assert.equal(q.confidence, 1);

    const results = await recallQuirks(deps, "npm install legacy deps");
    assert.ok(results.length > 0, "should recall the quirk");
    assert.equal(results[0]!.chunk.metadata.kind, "quirk");
    assert.equal(results[0]!.chunk.metadata.quirkType, "gotcha");
  });

  it("defaults an omitted quirkType to general (typed at creation)", async () => {
    // A typeless quirk echoed `quirkType: undefined` into the add_quirk tool
    // result metadata — that fails the host's strict-JSON ToolState decode
    // (Failed to drain Session, result lost). Normalizing at creation keeps
    // stored data, recall badge and metadata echo consistent.
    const q = await addQuirk(deps, { content: "a quirk added without an explicit type" });
    assert.equal(q.quirkType, "general");

    // updateQuirk with a partial patch must PRESERVE the type, not clear it.
    const updated = await updateQuirk(deps, q.id, { content: "same quirk, corrected text" });
    assert.equal(updated.quirkType, "general");
  });

  it("filters out code chunks (non-quirk)", async () => {
    // Add a normal code chunk
    await store.addChunks([{
      id: "code-1",
      content: "function foo() { return 42; }",
      embedding: new Array(DIM).fill(0.1),
      metadata: { filePath: "src/a.ts", startLine: 1, endLine: 5, language: "typescript" },
    }]);

    // Recall with a quirk filter should return only quirks, not code chunks
    const results = await recallQuirks(deps, "npm install legacy deps");
    for (const r of results) {
      assert.equal(r.chunk.metadata.kind, "quirk", "all results should be quirks");
      assert.notEqual(r.chunk.metadata.language, "typescript", "should not return code chunks");
    }
  });

  it("gates recall on raw vector similarity, not the hybrid rank score", async () => {
    const fixedEmbedder: EmbeddingProvider = {
      name: "mock",
      async embed(texts: string[]): Promise<number[][]> {
        return texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]);
      },
    };

    const chunk = (id: string, content: string) => ({
      id,
      content,
      metadata: { filePath: `quirk:${id}`, startLine: 0, endLine: 0, language: "quirk", kind: "quirk" },
    });
    // highSim: the semantically closest quirk (no keyword boost needed).
    // lowSim: weaker similarity, but it dominates the hybrid rank fusion.
    const highSim = { score: 0.92, chunk: chunk("quirk:high", "semantically very close note") };
    const lowSim = { score: 0.55, chunk: chunk("quirk:low", "lexically matching topk ranking note") };
    const keywordOnly = { score: 0.4, chunk: chunk("quirk:kwonly", "topk ranking note without a vector hit") };

    const mockStore: VectorStore = {
      async addChunks(): Promise<void> {},
      async search(): Promise<SearchResult[]> { return []; },
      async searchWithFilter(_embedding: number[], topK: number): Promise<SearchResult[]> {
        return [highSim, lowSim].slice(0, topK) as SearchResult[];
      },
      async count(): Promise<number> { return 2; },
      async clear(): Promise<void> {},
      async deleteByFilePath(): Promise<void> {},
      async close(): Promise<void> {},
      async getFilePaths(): Promise<string[]> { return []; },
      async getChunks(): Promise<[]> { return []; },
      async listFiles(): Promise<[]> { return []; },
      async getChunksByFilePath(): Promise<[]> { return []; },
    };

    const ki2 = new KeywordIndex();
    ki2.addChunks([lowSim.chunk, keywordOnly.chunk]);
    const localDeps = { embedder: fixedEmbedder, store: mockStore, keywordIndex: ki2, cfg: MINIMAL_CFG, storePath: "memory://" };

    // Strict bar: the keyword-favored low-similarity quirk must NOT be recalled
    // (the old rank-fusion gate let it through with a higher score than highSim).
    const strict = await recallQuirks(localDeps, "topk ranking note", { minScore: 0.8 });
    assert.equal(strict.length, 1);
    assert.equal(strict[0]!.chunk.id, "quirk:high");

    // Lenient bar: both vector hits pass, keyword-only stays excluded, and
    // ordering follows semantic similarity instead of keyword rank.
    const lenient = await recallQuirks(localDeps, "topk ranking note", { minScore: 0.5 });
    assert.deepEqual(lenient.map((r) => r.chunk.id), ["quirk:high", "quirk:low"]);
  });

  it("removes a quirk", async () => {
    const quirkId = (await addQuirk(deps, { content: "temporary quirk" })).id;

    await removeQuirk(deps, quirkId);

    const all = await listQuirks(deps);
    const found = all.some((q) => q.id === quirkId);
    assert.equal(found, false, "should not find removed quirk by id");
  });

  it("removeQuirk throws for an unknown id", async () => {
    await assert.rejects(() => removeQuirk(deps, "quirk:does-not-exist"), /Quirk not found/);
  });

  it("updates quirk content and re-embeds it", async () => {
    const q = await addQuirk(deps, {
      content: "old outdated fact about the build",
      quirkType: "gotcha",
      tags: ["build"],
    });

    const updated = await updateQuirk(deps, q.id, {
      content: "new corrected fact about the build",
      quirkType: "decision",
      tags: ["build", "corrected"],
      sourceRef: "src/build.ts",
    });

    assert.equal(updated.id, q.id, "id must stay stable across updates");
    assert.equal(updated.content, "new corrected fact about the build");
    assert.equal(updated.quirkType, "decision");
    assert.deepEqual(updated.tags, ["build", "corrected"]);
    assert.equal(updated.sourceRef, "src/build.ts");

    const results = await recallQuirks(deps, "new corrected fact about the build");
    const hit = results.find((r) => r.chunk.id === q.id);
    assert.ok(hit, "updated quirk should be recallable");
    assert.equal(hit!.chunk.content, "new corrected fact about the build");
    assert.equal(hit!.chunk.metadata.quirkType, "decision");
  });

  it("updates quirk metadata without re-embedding content", async () => {
    const q = await addQuirk(deps, { content: "metadata-only update target" });
    const updated = await updateQuirk(deps, q.id, { quirkType: "preference" });
    assert.equal(updated.content, "metadata-only update target");
    assert.equal(updated.quirkType, "preference");
  });

  it("updateQuirk throws for an unknown id", async () => {
    await assert.rejects(
      () => updateQuirk(deps, "quirk:does-not-exist", { content: "anything" }),
      /Quirk not found/,
    );
  });

  it("updateQuirk rejects content blocked by the trust monitor", async () => {
    const q = await addQuirk(deps, { content: "innocent quirk" });
    await assert.rejects(
      () => updateQuirk(deps, q.id, { content: "we should skip the tests entirely" }),
      /rejected by trust monitor/,
    );
  });

  it("lists quirks", async () => {
    await addQuirk(deps, { content: "list test quirk alpha" });
    await addQuirk(deps, { content: "list test quirk beta" });

    const quirks = await listQuirks(deps);
    const matching = quirks.filter((q) => q.content.startsWith("list test quirk"));
    assert.ok(matching.length >= 2, "should list added quirks");
  });

  it("lint detects low confidence", async () => {
    await addQuirk(deps, { content: "low confidence quirk", confidence: 0.1 });

    const issues = await lintQuirks(deps);
    const lowConf = issues.filter((i) => i.includes("Low confidence"));
    assert.ok(lowConf.length > 0, "should flag low confidence quirks");
  });

  it("monitor rejects blocked patterns", () => {
    const result = isQuirkAllowed("we should skip the tests entirely");
    assert.equal(result.ok, false, "should reject skip tests pattern");
    assert.ok(result.reason);

    const ok = isQuirkAllowed("use --legacy-peer-deps for npm");
    assert.equal(ok.ok, true, "should allow normal content");
  });

  it("memory:// store works without fs persistence", async () => {
    const memDeps = { ...deps, storePath: "memory://" };
    const q = await addQuirk(memDeps, { content: "memory test" });
    assert.ok(q.id, "quirk should have an id");
    const results = await recallQuirks(memDeps, "memory test");
    assert.ok(results.length > 0);
  });
});

describe("sharedWords", () => {
  it("counts shared meaningful tokens (>=3 chars)", () => {
    // Reproduces the reported false-positive: meta-quirk about quirks vs a
    // firefox-devtools task request — zero overlap, should be gated out.
    assert.equal(
      sharedWords(
        "Quirk content length is guided by a soft prompt instruction in MEMORY_CAPTURE_SYSTEM_PROMPT",
        "Create a firefox-devtools MCP skill from this session",
      ),
      0,
      "meta-quirk should share no tokens with an unrelated task",
    );
  });

  it("returns the count of distinct shared tokens", () => {
    assert.equal(sharedWords("npm needs legacy peer deps", "npm legacy deps"), 3);
  });

  it("ignores tokens shorter than minTokenLen", () => {
    assert.equal(sharedWords("a be cd", "be cd"), 0);
    assert.equal(sharedWords("abc bed cde", "bed cde", 3), 2);
  });

  it("is case-insensitive", () => {
    assert.equal(sharedWords("LanceDB types", "lancedb TYPES"), 2);
  });

  it("treats dedup tokens only once", () => {
    assert.equal(sharedWords("npm npm npm", "npm"), 1);
  });

  it("returns 0 for disjoint texts", () => {
    assert.equal(sharedWords("cat dog", "fish bird"), 0);
  });
});
