import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_CONFIG, type RagConfig } from "../../core/config.js";
import { LanceDbStore } from "../../vectorstore/lancedb.js";
import type { EmbeddingProvider } from "../../core/interfaces.js";
import { createBackgroundIndexer } from "../../watcher.js";

class TestEmbedder implements EmbeddingProvider {
  readonly name = "test";

  async embed(texts: string[], _purpose?: "query" | "document"): Promise<number[][]> {
    return texts.map((text, index) => [text.length, index + 1, 0.5, -0.5]);
  }
}

async function makeTempDir(name: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
}

async function writeFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
}

function testConfig(): RagConfig {
  return {
    ...DEFAULT_CONFIG,
    indexing: {
      ...DEFAULT_CONFIG.indexing,
      includeExtensions: [".ts"],
      excludeDirs: ["node_modules", ".git", ".opencode", "ignored-dir"],
      minFileSizeBytes: 0,
    },
    openCode: {
      ...DEFAULT_CONFIG.openCode,
      autoIndex: {
        enabled: true,
        debounceMs: 50,
        intervalMs: 100,
      },
    },
  };
}

describe("background indexer integration", () => {
  let workspaceDir: string;
  let storeDir: string;
  let logFilePath: string;
  let store: LanceDbStore;
  const embedder = new TestEmbedder();

  before(async () => {
    workspaceDir = await makeTempDir("watcher-workspace");
    storeDir = await makeTempDir("watcher-store");
    logFilePath = path.join(workspaceDir, "test.log");
    store = new LanceDbStore(storeDir, 4);
  });

  after(async () => {
    await store.close();
    // Clean up temp dirs
    try { await fs.rm(storeDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { await fs.rm(workspaceDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("can start and gracefully close background indexer", { timeout: 120000 }, async () => {
    await writeFile(path.join(workspaceDir, "src", "a.ts"), "function alpha() { return 1; }\n");

    const indexer = createBackgroundIndexer({
      cwd: workspaceDir,
      storePath: storeDir,
      config: testConfig(),
      store,
      embedder,
      logFilePath,
    });

    // Let the initial pass start (generous delay under test load)
    await delay(500);

    // Verify the file was indexed before closing (assertion passes even
    // if close() is slow on Windows due to chokidar cleanup)
    assert.equal(await store.count(), 1);

    // Graceful shutdown — may be slow on Windows
    await indexer.close();
  });

  it("does not start a second watcher for the same workspace", { timeout: 120000 }, async () => {
    await writeFile(path.join(workspaceDir, "src", "a.ts"), "function alpha() { return 1; }\n");

    const indexerA = createBackgroundIndexer({
      cwd: workspaceDir,
      storePath: storeDir,
      config: testConfig(),
      store,
      embedder,
      logFilePath,
    });

    // A claims the watcher lock and becomes the active watcher.
    await delay(300);
    assert.equal(existsSync(path.join(storeDir, "watcher.lock")), true, "owner holds the watcher lock");

    const indexerB = createBackgroundIndexer({
      cwd: workspaceDir,
      storePath: storeDir,
      config: testConfig(),
      store,
      embedder,
      logFilePath,
    });
    await delay(300);

    // B is dormant — closing it must not disturb A's lock.
    await indexerB.close();
    assert.equal(existsSync(path.join(storeDir, "watcher.lock")), true, "dormant indexer must not release the owner's lock");

    // Only the owner releases the lock on close.
    await indexerA.close();
    assert.equal(existsSync(path.join(storeDir, "watcher.lock")), false, "owner releases the lock on close");
  });
});

describe("background indexer session idle gating", () => {
  const IDLE_MS = 10 * 60_000;   // >> idleMinutes
  const ACTIVE_MS = 0;
  let workspaceDir: string;
  let storeDir: string;
  let logFilePath: string;
  const embedder = new TestEmbedder();

  before(async () => {
    workspaceDir = await makeTempDir("idle-ws");
    storeDir = await makeTempDir("idle-store");
    logFilePath = path.join(workspaceDir, "test.log");
  });

  after(async () => {
    try { await fs.rm(workspaceDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { await fs.rm(storeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function makeProbe(): { idleMs: () => number; onActivity: (cb: () => void) => () => void; set(ms: number): void } {
    let value = IDLE_MS;
    return {
      idleMs: () => value,
      onActivity: () => () => {},
      set: (ms) => { value = ms; },
    };
  }

  // Poll instead of fixed sleeps: under the parallel load of the full
  // integration run (three suites + spawned opencode) even an immediate
  // initial pass can need well over a second — fixed margins flaked there.
  async function waitFor(check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(250);
    }
    assert.fail(`timed out after ${timeoutMs}ms waiting for: ${what}`);
  }

  function idleConfig(idleMinutes: number): RagConfig {
    return {
      ...testConfig(),
      openCode: {
        ...testConfig().openCode,
        autoIndex: {
          enabled: true,
          debounceMs: 50,
          intervalMs: 100,
          idleMinutes,
          checkIntervalMs: 1000, // clamped to 5000 — a full watchdog tick within the test budget
        },
      },
    };
  }

  it("bootstrap override: a never-indexed workspace indexes immediately even while active", { timeout: 120000 }, async () => {
    await writeFile(path.join(workspaceDir, "boot.ts"), "export const boot = 1;\n");
    const probe = makeProbe();
    probe.set(ACTIVE_MS);
    const store = new LanceDbStore(storeDir, 4);
    const indexer = createBackgroundIndexer({
      cwd: workspaceDir,
      storePath: storeDir,
      config: idleConfig(2),
      store,
      embedder,
      logFilePath,
      sessionProbe: probe,
    });
    // The store was empty (no manifest) → the initial pass must NOT wait for idle.
    await waitFor(async () => (await store.count()) >= 1, 30_000, "bootstrap initial pass despite active sessions");
    await indexer.close();
    await store.close();
  });

  it("defers a reactive pass while active and runs it once idle", { timeout: 120000 }, async () => {
    // Fresh store dir so the initial pass is the bootstrap (immediate).
    const storeDir2 = await makeTempDir("idle-store2");
    await writeFile(path.join(workspaceDir, "def.ts"), "export const def = 1;\n");
    const probe = makeProbe();
    const store = new LanceDbStore(storeDir2, 4);
    const indexer = createBackgroundIndexer({
      cwd: workspaceDir,
      storePath: storeDir2,
      config: idleConfig(2),
      store,
      embedder,
      logFilePath,
      sessionProbe: probe,
    });
    await waitFor(async () => (await store.count()) >= 1, 30_000, "initial bootstrap pass");
    const baseline = await store.count();

    probe.set(ACTIVE_MS);
    await writeFile(path.join(workspaceDir, "later.ts"), "export const later = 2;\n");
    await delay(3000); // past debounce + a full watchdog period while active
    assert.equal(await store.count(), baseline, "no pass may run while a session is active");

    probe.set(IDLE_MS);
    await waitFor(async () => (await store.count()) > baseline, 30_000, "deferred pass after sessions went idle");

    await indexer.close();
    await store.close();
    try { await fs.rm(storeDir2, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("idleMinutes: 0 disables gating entirely (old pass-on-change behaviour)", { timeout: 120000 }, async () => {
    const storeDir3 = await makeTempDir("idle-store3");
    await writeFile(path.join(workspaceDir, "nogate.ts"), "export const nogate = 1;\n");
    const probe = makeProbe();
    probe.set(ACTIVE_MS);
    const store = new LanceDbStore(storeDir3, 4);
    const indexer = createBackgroundIndexer({
      cwd: workspaceDir,
      storePath: storeDir3,
      config: idleConfig(0),
      store,
      embedder,
      logFilePath,
      sessionProbe: probe,
    });
    await waitFor(async () => (await store.count()) >= 1, 30_000, "ungated initial pass while active");
    await writeFile(path.join(workspaceDir, "added.ts"), "export const added = 2;\n");
    // idleMinutes 0 → the gate is always satisfied even while active
    await waitFor(async () => (await store.count()) >= 2, 30_000, "reactive pass despite active sessions (gating off)");
    await indexer.close();
    await store.close();
    try { await fs.rm(storeDir3, { recursive: true, force: true }); } catch { /* ignore */ }
  });
});
