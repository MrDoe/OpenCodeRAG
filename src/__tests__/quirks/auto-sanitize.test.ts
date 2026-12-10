/**
 * @fileoverview The opt-in idle auto-sanitize runner: every gate
 * (enable flag, idle, cooldown, cap, re-entrancy) is evaluated fresh, so the
 * runner is fully testable with an injected clock and a fake config source —
 * no timers, no git, no wiki on disk.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LanceDbStore } from "../../vectorstore/lancedb.js";
import { addQuirk, listQuirks } from "../../quirks/quirk-store.js";
import type { QuirkStoreDeps } from "../../quirks/quirk-store.js";
import type { Quirk } from "../../quirks/types.js";
import {
  createAutoSanitizeRunner,
  readSanitizeStatus,
  collectSanitizeEvidence,
  formatSanitizeStatusLine,
} from "../../quirks/auto-sanitize.js";
import type { RagConfig } from "../../core/config.js";
import type { EmbeddingProvider } from "../../core/interfaces.js";

const DIM = 8;

function makeEmbedder(): EmbeddingProvider {
  return {
    name: "mock",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((_t, i) => {
        const v = new Array(DIM).fill(0.1);
        v[i % DIM] = 0.9;
        return v;
      });
    },
  };
}

function cfgWith(auto: { enabled: boolean; idleMinutes?: number; minIntervalHours?: number; maxDeletionsPerRun?: number }): RagConfig {
  return {
    embedding: { provider: "mock", baseUrl: "", model: "mock", documentPrefix: "", queryPrefix: "" },
    indexing: { includeExtensions: [], excludeDirs: [] },
    retrieval: { topK: 10, minScore: 0, hybridSearch: { enabled: false, keywordWeight: 0 } },
    openCode: { enabled: false, maxContextChunks: 5 },
    logging: { level: "none" as const, logFilePath: "" },
    memory: {
      enabled: true,
      autoInject: false,
      minConfidence: 0.5,
      recallMinScore: 0,
      decay: { enabled: false, halfLifeDays: 30 },
      sanitize: {
        enabled: true,
        action: "delete",
        deleteBelowConfidence: 0.5,
        duplicateSimilarity: 0.85,
        protectTags: [],
        auto: { enabled: auto.enabled, idleMinutes: auto.idleMinutes ?? 15, minIntervalHours: auto.minIntervalHours ?? 24, maxDeletionsPerRun: auto.maxDeletionsPerRun ?? 25 },
      },
    },
  } as unknown as RagConfig;
}

describe("auto-sanitize runner", () => {
  let store: LanceDbStore;
  let statusDir!: string; // assigned in before(); TS CFA can't see through test hooks
  let worktree: string;
  let seq = 0;

  before(async () => {
    store = new LanceDbStore("memory://auto-sanitize", DIM);
    statusDir = mkdtempSync(join(tmpdir(), "auto-sanitize-"));
    worktree = mkdtempSync(join(tmpdir(), "auto-sanitize-wt-"));
  });

  after(async () => {
    await store.clear({ noBackup: true });
    try { rmSync(statusDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(worktree, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  let clock = 1_700_000_000_000; // fixed epoch — the cooldown math becomes exact
  let caseDir = statusDir;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    caseDir = mkdtempSync(join(statusDir, "case-")); // fresh status file per test
  });

  const makeDeps = (): QuirkStoreDeps => ({
    embedder: makeEmbedder(),
    store,
    cfg: cfgWith({ enabled: true }),
    storePath: `memory://auto-sanitize-${seq++}`,
  });

  const mkRunner = (deps: QuirkStoreDeps, cfg: RagConfig) =>
    createAutoSanitizeRunner({
      makeDeps: () => deps,
      storePath: caseDir,
      worktree,
      logFilePath: join(caseDir, "log.txt"),
      getFreshConfig: () => cfg,
      nowMs: () => clock,
    });

  it("does nothing while the feature is off", async () => {
    const deps = makeDeps();
    await addQuirk(deps, { content: "weak but feature off", confidence: 0.1 });
    const runner = mkRunner(deps, cfgWith({ enabled: false }));
    await runner.evaluate(Number.POSITIVE_INFINITY);
    assert.equal((await listQuirks(deps)).length, 1);
    assert.equal(existsSync(join(caseDir, "sanitize-status.json")), false);
  });

  it("does nothing while sessions are busy", async () => {
    const deps = makeDeps();
    await addQuirk(deps, { content: "weak but sessions busy", confidence: 0.1 });
    const runner = mkRunner(deps, cfgWith({ enabled: true, idleMinutes: 15 }));
    await runner.evaluate(14 * 60_000); // 14 min < 15 min
    assert.equal((await listQuirks(deps)).length, 1);
    await runner.evaluate(16 * 60_000); // crosses the gate
    assert.equal((await listQuirks(deps)).length, 0);
  });

  it("tombstones the deterministic subset and records status", async () => {
    const deps = makeDeps();
    await addQuirk(deps, { content: "weak note for status", confidence: 0.1 });
    await addQuirk(deps, { content: "healthy note for status", confidence: 1 });
    const runner = mkRunner(deps, cfgWith({ enabled: true }));
    await runner.evaluate(Number.POSITIVE_INFINITY);

    assert.equal((await listQuirks(deps)).length, 1);
    const status = readSanitizeStatus(caseDir);
    assert.equal(status?.lastRunAt, clock);
    assert.equal(status?.removed, 1);
    const line = formatSanitizeStatusLine(status);
    assert.match(line ?? "", /Auto-sanitize:/);
    assert.match(line ?? "", /removed 1/);
  });

  it("cooldown blocks a second run until minIntervalHours passed", async () => {
    const deps = makeDeps();
    await addQuirk(deps, { content: "first weak note", confidence: 0.1 });
    const cfg = cfgWith({ enabled: true, minIntervalHours: 24 });
    const runner = mkRunner(deps, cfg);

    await runner.evaluate(Number.POSITIVE_INFINITY);
    await addQuirk(deps, { content: "second weak note", confidence: 0.1 });

    await runner.evaluate(Number.POSITIVE_INFINITY); // same clock — cooldown
    assert.equal((await listQuirks(deps)).length, 1, "second note still there (cooldown)");

    clock += 25 * 3_600_000; // 25 h later
    await runner.evaluate(Number.POSITIVE_INFINITY);
    assert.equal((await listQuirks(deps)).length, 0, "second note gone (cooldown expired)");
    assert.equal(readSanitizeStatus(caseDir)?.lastRunAt, clock);
  });

  it("caps deletions per run and reports the overflow as pending", async () => {
    const deps = makeDeps();
    for (let i = 0; i < 3; i++) {
      await addQuirk(deps, { content: `capped weak note ${i}`, confidence: 0.1 });
    }
    const runner = mkRunner(deps, cfgWith({ enabled: true, maxDeletionsPerRun: 2 }));
    await runner.evaluate(Number.POSITIVE_INFINITY);
    assert.equal((await listQuirks(deps)).length, 1);
    const status = readSanitizeStatus(caseDir);
    assert.equal(status?.removed, 2);
    assert.equal(status?.pending, true);
  });

  it("leaves the cooldown untouched when there is nothing to sanitize", async () => {
    const deps = makeDeps();
    const runner = mkRunner(deps, cfgWith({ enabled: true }));
    await runner.evaluate(Number.POSITIVE_INFINITY);
    assert.equal(readSanitizeStatus(caseDir)?.lastRunAt, undefined);
  });
});

describe("collectSanitizeEvidence", () => {
  const sampleQuirk = (over: Partial<Quirk> = {}): Quirk => ({
    id: "quirk:x",
    content: "c",
    tags: [],
    confidence: 1,
    lastObserved: new Date().toISOString(),
    ...over,
  });

  it("degrades to no-evidence on a non-git directory without a wiki", () => {
    const dir = mkdtempSync(join(tmpdir(), "evidence-nogit-"));
    try {
      const cfg = { wikiMode: { maxPages: 200 } } as unknown as RagConfig;
      const ev = collectSanitizeEvidence(dir, [sampleQuirk({ sourceRef: "some/file.ts" })], cfg);
      assert.equal(ev.commitTouches, null, "no repo → no commit evidence, never a throw");
      assert.deepEqual(ev.wikiMatches(sampleQuirk({ tags: ["x"] })), []);
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it("skips the git walk when no quirk carries a path-like sourceRef", () => {
    const cfg = {} as RagConfig;
    const ev = collectSanitizeEvidence(process.cwd(), [sampleQuirk()], cfg);
    assert.equal(ev.commitTouches, null);
  });
});
