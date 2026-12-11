/**
 * @fileoverview sanitizeQuirks — outdated-quirk detection + enforcement.
 *
 * Uses the in-memory store (memory://) exactly like quirk-store.test.ts:
 * all deterministic signals run on the Quirk records themselves, no git and
 * no wiki on disk — evidence objects are injected. The `memory.sanitize`
 * config merge/validation path rides along here because it guards the same
 * feature.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LanceDbStore } from "../../vectorstore/lancedb.js";
import { addQuirk, listQuirks, getQuirk, sanitizeQuirks, formatSanitizeFindings } from "../../quirks/quirk-store.js";
import type { QuirkStoreDeps, SanitizeOptions } from "../../quirks/quirk-store.js";
import type { EmbeddingProvider } from "../../core/interfaces.js";
import type { RagConfig } from "../../core/config.js";
import { loadConfig, validateConfig, DEFAULT_CONFIG } from "../../core/config.js";

const DIM = 8;

function makeEmbedder(): EmbeddingProvider {
  return {
    name: "mock",
    async embed(texts: string[]): Promise<number[][]> {
      // Deterministic pseudo-embedding — the duplicate signal is lexical, so
      // nothing here must depend on vector distance.
      return texts.map((_t, i) => {
        const v = new Array(DIM).fill(0.1);
        v[i % DIM] = 0.9;
        return v;
      });
    },
  };
}

const BASE_CFG = {
  embedding: { provider: "mock", baseUrl: "", model: "mock", documentPrefix: "", queryPrefix: "" },
  indexing: { includeExtensions: [], excludeDirs: [], chunkOverlap: 0, concurrency: 1, embedBatchSize: 1 },
  retrieval: { topK: 10, minScore: 0, hybridSearch: { enabled: false, keywordWeight: 0 } },
  openCode: { enabled: false, maxContextChunks: 5 },
  logging: { level: "none" as const, logFilePath: "" },
  memory: { enabled: true, autoInject: false, minConfidence: 0.5, recallMinScore: 0, decay: { enabled: false, halfLifeDays: 30 } },
} as unknown as RagConfig;

const SAN = {
  enabled: true,
  action: "delete" as const,
  deleteBelowConfidence: 0.5,
  duplicateSimilarity: 0.85,
  protectTags: [] as string[],
  auto: { enabled: false, idleMinutes: 15, minIntervalHours: 24, maxDeletionsPerRun: 25 },
};

describe("sanitizeQuirks", () => {
  let store: LanceDbStore;
  let deps: QuirkStoreDeps;
  let worktree: string;
  let seq = 0;

  before(async () => {
    store = new LanceDbStore("memory://sanitize", DIM);
    worktree = mkdtempSync(join(tmpdir(), "sanitize-wt-"));
  });

  after(async () => {
    await store.clear({ noBackup: true });
    try { rmSync(worktree, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // Fresh memory-store quirks map per test (keyed by storePath per docs of
  // memQuirksFor) — bump the key instead of fighting the shared map.
  beforeEach(() => {
    deps = { embedder: makeEmbedder(), store, cfg: BASE_CFG, storePath: `memory://sanitize-${seq++}` };
  });

  const preview = (opts: Partial<SanitizeOptions> = {}) =>
    sanitizeQuirks(deps, { apply: false, cfgOverride: SAN, ...opts });
  const apply = (opts: Partial<SanitizeOptions> = {}) =>
    sanitizeQuirks(deps, { apply: true, cfgOverride: SAN, ...opts });

  it("dry-run flags low-confidence quirks without mutating", async () => {
    await addQuirk(deps, { content: "alpha fact about builds", confidence: 0.4 });
    await addQuirk(deps, { content: "beta fact about tests", confidence: 1 });

    const result = await preview();
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]!.reason, "low-confidence");
    assert.equal(result.findings[0]!.actionable, true);
    assert.equal(result.removed, 0);
    assert.equal((await listQuirks(deps)).length, 2, "preview must not mutate");
  });

  it("apply tombstones low-confidence quirks and keeps healthy ones", async () => {
    const weak = await addQuirk(deps, { content: "weak note", confidence: 0.2 });
    const strong = await addQuirk(deps, { content: "strong note", confidence: 1 });

    const result = await apply();
    assert.equal(result.removed, 1);
    const remaining = await listQuirks(deps);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.id, strong.id);
    assert.equal(await getQuirk(deps, weak.id), undefined);
  });

  it("greedy duplicate pass keeps the strongest cluster member", async () => {
    const winner = await addQuirk(deps, { content: "npm install needs --legacy-peer-deps on this machine", confidence: 1 });
    const loser = await addQuirk(deps, { content: "npm install needs --legacy-peer-deps on this machine", confidence: 0.9 });

    const result = await preview();
    const dup = result.findings.find((f) => f.id === loser.id);
    assert.equal(dup?.reason, "duplicate");
    assert.equal(dup?.actionable, true);
    assert.equal(result.findings.some((f) => f.id === winner.id && f.reason === "duplicate"), false, "winner must not be flagged");

    const applied = await apply();
    assert.equal(applied.removed, 1);
    assert.equal((await listQuirks(deps)).length, 1);
  });

  it("flags dead sourceRefs and leaves existing ones alone", async () => {
    mkdirSync(join(worktree, "src"), { recursive: true });
    writeFileSync(join(worktree, "src", "live.ts"), "export const x = 1;\n");
    await addQuirk(deps, { content: "quirk about a removed file", confidence: 1, sourceRef: "src/gone.ts" });
    await addQuirk(deps, { content: "quirk about a live file", confidence: 1, sourceRef: "src/live.ts" });

    const result = await preview({ worktree });
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]!.reason, "dead-source-ref");
    assert.match(result.findings[0]!.detail, /src\/gone\.ts/);
  });

  it("protectTags exempts quirks from any action", async () => {
    await addQuirk(deps, { content: "protected at low confidence", confidence: 0.1, tags: ["keepme"] });
    const result = await apply({ cfgOverride: { ...SAN, protectTags: ["keepme"] } });
    assert.equal(result.removed, 0);
    assert.equal(result.findings[0]!.reason, "protected");
    assert.equal(result.findings[0]!.actionable, false);
    assert.equal((await listQuirks(deps)).length, 1);
  });

  it("cap bounds an applied run and flips the overflow to pending", async () => {
    for (let i = 0; i < 3; i++) {
      await addQuirk(deps, { content: `low note number ${i}`, confidence: 0.1 });
    }
    const result = await apply({ cap: 2 });
    assert.equal(result.removed, 2);
    assert.equal(result.pending, true);
    assert.equal((await listQuirks(deps)).length, 1);
    const next = await apply({ cap: 2 });
    assert.equal(next.removed, 1);
    assert.equal((await listQuirks(deps)).length, 0);
  });

  it("commit evidence newer than the quirk yields a REPORT-ONLY contradiction candidate", async () => {
    mkdirSync(join(worktree, "src"), { recursive: true });
    writeFileSync(join(worktree, "src", "live.ts"), "x");
    const q = await addQuirk(deps, { content: "quirk pinned to a live file", confidence: 1, sourceRef: "src/live.ts" });
    const futureSec = Math.floor((Date.parse(q.lastObserved) + 86_400_000) / 1000);

    const result = await apply({
      commitTouches: {
        timestamps: new Map([["src/live.ts", futureSec]]),
        subjects: new Map([["src/live.ts", "refactor: changed the thing the quirk describes"]]),
        commitCount: 1,
        truncated: false,
      },
    });
    const finding = result.findings.find((f) => f.id === q.id);
    assert.equal(finding?.reason, "contradiction-candidate");
    assert.equal(finding?.actionable, false);
    assert.match(finding?.evidence ?? "", /refactor: changed the thing/);
    assert.equal(result.removed, 0);
    assert.equal((await listQuirks(deps)).length, 1, "contradiction candidates must never be removed by apply");
  });

  it("newer wiki coverage yields a contradiction candidate via tags", async () => {
    const q = await addQuirk(deps, { content: "quirk with a wiki-covered tag", confidence: 1, tags: ["npm"] });
    const result = await apply({
      wikiMatches: (quirk) =>
        quirk.id === q.id ? [{ pageId: "concepts/pkg", title: "Packages", lastReviewedRaw: new Date().toISOString() }] : [],
    });
    const finding = result.findings.find((f) => f.id === q.id);
    assert.equal(finding?.reason, "contradiction-candidate");
    assert.match(finding?.evidence ?? "", /concepts\/pkg/);
    assert.equal((await listQuirks(deps)).length, 1);
  });

  it("action reduce lowers confidence instead of deleting", async () => {
    const q = await addQuirk(deps, { content: "reducible note", confidence: 0.4 });
    const result = await apply({ cfgOverride: { ...SAN, action: "reduce" } });
    assert.equal(result.removed, 0);
    assert.equal(result.reduced, 1);
    const after = await getQuirk(deps, q.id);
    assert.ok(after);
    assert.ok(after.confidence < 0.4, `confidence lowered, got ${after.confidence}`);
    assert.equal((await listQuirks(deps)).length, 1);
  });

  it("action report never mutates even with apply", async () => {
    await addQuirk(deps, { content: "would-be deleted", confidence: 0.1 });
    const result = await apply({ cfgOverride: { ...SAN, action: "report" } });
    assert.equal(result.removed, 0);
    assert.equal(result.findings[0]!.actionable, false);
    assert.equal((await listQuirks(deps)).length, 1);
  });

  it("formatter renders findings and the dry-run hint", async () => {
    await addQuirk(deps, { content: "note to flag", confidence: 0.1 });
    const lines = formatSanitizeFindings(await preview(), false);
    assert.ok(lines.some((l) => l.includes("dry-run")));
    assert.ok(lines.some((l) => l.includes("low confidence")));
    const clean = formatSanitizeFindings({ scanned: 0, findings: [], removed: 0, reduced: 0, reported: 0, pending: false }, true);
    assert.match(clean[0]!, /clean/);
  });
});

describe("memory.sanitize config merge + validation", () => {
  let dir: string;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "sanitize-cfg-"));
  });

  after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("a partial sanitize block keeps every sibling default (nested + auto)", () => {
    const p = join(dir, "partial.json");
    writeFileSync(p, JSON.stringify({ memory: { sanitize: { auto: { enabled: true } } } }), "utf-8");
    const san = loadConfig(p).memory!.sanitize;
    assert.equal(san.auto.enabled, true);
    assert.equal(san.auto.idleMinutes, 15, "auto sibling default survived");
    assert.equal(san.action, "delete", "parent sibling default survived");
    assert.equal(loadConfig(p).memory!.decay.halfLifeDays, 30, "decay untouched");
  });

  it("a partial auto block keeps auto sibling defaults", () => {
    const p = join(dir, "partial-auto.json");
    writeFileSync(p, JSON.stringify({ memory: { sanitize: { action: "report", auto: { maxDeletionsPerRun: 5 } } } }), "utf-8");
    const san = loadConfig(p).memory!.sanitize;
    assert.equal(san.action, "report");
    assert.equal(san.auto.maxDeletionsPerRun, 5);
    assert.equal(san.auto.minIntervalHours, DEFAULT_CONFIG.memory!.sanitize.auto.minIntervalHours);
    assert.equal(san.enabled, true);
  });

  it("new autoIndex idle defaults ship in DEFAULT_CONFIG", () => {
    const ai = DEFAULT_CONFIG.openCode.autoIndex!;
    assert.equal(ai.idleMinutes, 2);
    assert.equal(ai.onActivity, "abort");
    assert.equal(ai.initialPassMaxDelayMs, 600_000);
    assert.equal(ai.checkIntervalMs, 30_000);
  });

  it("validation flags bad sanitize and autoIndex values", () => {
    const base = structuredClone(DEFAULT_CONFIG);
    const san = base.memory!.sanitize;
    san.deleteBelowConfidence = 1.5;
    san.action = "nuke" as unknown as typeof san.action;
    base.openCode.autoIndex!.idleMinutes = -1;
    base.openCode.autoIndex!.onActivity = "shred" as unknown as "abort";
    const { warnings } = validateConfig(base);
    assert.ok(warnings.some((w) => w.includes("deleteBelowConfidence")));
    assert.ok(warnings.some((w) => w.includes("sanitize.action")));
    assert.ok(warnings.some((w) => w.includes("idleMinutes")));
    assert.ok(warnings.some((w) => w.includes("onActivity")));
  });
});
