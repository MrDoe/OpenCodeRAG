import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { EmbeddingProvider, VectorStore, KeywordIndex, SearchResult } from "../core/interfaces.js";
import type { RagConfig, QuirkSanitizeConfig } from "../core/config.js";
import type { FileTouchTimestamps } from "../indexer/git-diff.js";
import { retrieve } from "../retriever/retriever.js";
import { isQuirkAllowed } from "./monitor.js";
import { TOOL_ERROR_QUIRK_TAG, type Quirk, type QuirkInput } from "./types.js";

/** Dependencies required by all quirk-store operations. */
export interface QuirkStoreDeps {
  embedder: EmbeddingProvider;
  store: VectorStore;
  /** Omitted when hybrid search is disabled; keyword updates are skipped. */
  keywordIndex?: KeywordIndex;
  cfg: RagConfig;
  storePath: string;
  /** Upload the durable quirk log after a write (ClickHouse state bundle). */
  flushState?: () => Promise<void>;
}

export const QUIRK_FILE_PREFIX = "quirk:";
const QUIKK_JSONL = "quirks.jsonl";

function jsonlPath(storePath: string): string {
  return path.join(storePath, QUIKK_JSONL);
}

function isMemoryStore(storePath: string): boolean {
  return storePath.startsWith("memory:");
}

/** In-memory backup for memory:// stores, keyed by store path. */
const memQuirksByStore = new Map<string, Map<string, Quirk>>();

function memQuirksFor(storePath: string): Map<string, Quirk> {
  let store = memQuirksByStore.get(storePath);
  if (!store) {
    store = new Map();
    memQuirksByStore.set(storePath, store);
  }
  return store;
}

function readJsonl(filePath: string): Quirk[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf-8").trim();
  if (!raw) return [];
  const quirks: Quirk[] = [];
  for (const line of raw.split("\n")) {
    try {
      quirks.push(JSON.parse(line) as Quirk);
    } catch {
      // Skip corrupt lines â€” a single bad line must never break
      // every quirk operation (readJsonl feeds get/update/remove/list).
    }
  }
  return quirks;
}

/**
 * True when a JSONL record is a deletion tombstone rather than a live quirk.
 *
 * Tombstones exist so a deletion survives `mergeQuirkJsonl`, which is a union
 * by id and would otherwise resurrect the record from the central store on the
 * next hydrate/flush. Every read path must filter them out.
 */
export function isTombstone(q: Quirk): boolean {
  return typeof q.deletedAt === "string" && q.deletedAt.length > 0;
}

const NO_TOMBSTONES: ReadonlySet<string> = new Set<string>();

/**
 * Tombstone ids for a store, cached on `quirks.jsonl` mtime + size.
 *
 * `recallQuirks` runs on every turn (auto-inject) and on every tool error, so it
 * must not parse the whole audit log per call. A missing or unreadable log means
 * "no tombstone knowledge" — never an error and never filter-everything:
 * `removeQuirk`'s atomic rewrite has a direct-write fallback, and a momentary
 * unreadable file must not change recall behaviour.
 */
const tombstoneIdsCache = new Map<string, { mtimeMs: number; size: number; ids: Set<string> }>();

function tombstoneIds(storePath: string): ReadonlySet<string> {
  if (isMemoryStore(storePath)) return NO_TOMBSTONES; // memory stores delete outright
  const jp = jsonlPath(storePath);
  try {
    const st = statSync(jp);
    const hit = tombstoneIdsCache.get(storePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.ids;
    const ids = new Set(readJsonl(jp).filter(isTombstone).map((q) => q.id));
    if (tombstoneIdsCache.size > 16) tombstoneIdsCache.clear(); // bounded: keyed by store path
    tombstoneIdsCache.set(storePath, { mtimeMs: st.mtimeMs, size: st.size, ids });
    return ids;
  } catch {
    return NO_TOMBSTONES;
  }
}

function appendJsonl(filePath: string, q: Quirk): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  appendFileSync(filePath, JSON.stringify(q) + "\n", "utf-8");
}

function rewriteJsonl(filePath: string, quirks: Quirk[]): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  // Atomic write: tmp file + rename, so a crash or concurrent process
  // can never leave a truncated/empty quirks.jsonl behind.
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, quirks.map((q) => JSON.stringify(q)).join("\n") + "\n", "utf-8");
  try {
    renameSync(tmpPath, filePath);
  } catch {
    // Windows: rename can fail with EPERM when another process holds the file;
    // fall back to a direct write (best-effort) rather than losing data.
    writeFileSync(filePath, quirks.map((q) => JSON.stringify(q)).join("\n") + "\n", "utf-8");
    try {
      renameSync(tmpPath, `${filePath}.bak`);
    } catch {
      // ignore
    }
  }
}

function nowISO(): string {
  return new Date().toISOString();
}

/** Look up a single quirk by its ID, or `undefined` when not found. */
export async function getQuirk(deps: QuirkStoreDeps, id: string): Promise<Quirk | undefined> {
  if (!isMemoryStore(deps.storePath)) {
    const jp = jsonlPath(deps.storePath);
    if (existsSync(jp)) {
      const records = readJsonl(jp).filter((q) => q.id === id);
      const live = records.find((q) => !isTombstone(q));
      if (live) return live;
      // A tombstone is authoritative: never fall through to a surviving store
      // row (crash between the marker and the row delete, or a delete that
      // threw) and report a deleted id as live — updateQuirk would rewrite the
      // marker as a live record.
      if (records.some((q) => isTombstone(q))) return undefined;
    }
    const chunks = await deps.store.getChunksByFilePath(QUIRK_FILE_PREFIX + id);
    const c = chunks[0];
    if (c) {
      return {
        id: c.id,
        content: c.content,
        quirkType: c.metadata.quirkType,
        tags: c.metadata.tags ?? [],
        confidence: c.metadata.confidence ?? 1,
        lastObserved: c.metadata.lastObserved ?? "",
        sourceRef: undefined,
      };
    }
    return undefined;
  }
  return memQuirksFor(deps.storePath).get(id);
}

/**
 * Update an existing quirk by ID. Fields in `patch` override the stored values.
 *
 * When `content` changes, the new text must pass the trust monitor, the quirk
 * is re-embedded, and the vector-store chunk + keyword index entry are replaced
 * (same ID, new embedding). The audit log entry is rewritten in place.
 *
 * @throws If no quirk with the given ID exists, or the new content is rejected
 * by the trust monitor.
 */
export async function updateQuirk(deps: QuirkStoreDeps, id: string, patch: Partial<QuirkInput>): Promise<Quirk> {
  const existing = await getQuirk(deps, id);
  if (!existing) {
    throw new Error(`Quirk not found: ${id}`);
  }

  const content = patch.content ?? existing.content;
  const quirkType = patch.quirkType ?? existing.quirkType;
  const tags = patch.tags ?? existing.tags;
  const confidence = patch.confidence ?? existing.confidence;
  const sourceRef = patch.sourceRef ?? existing.sourceRef;

  if (content !== existing.content) {
    const allowed = isQuirkAllowed(content);
    if (!allowed.ok) {
      throw new Error(`Quirk rejected by trust monitor: ${allowed.reason}`);
    }
  }

  const updated: Quirk = {
    id,
    content,
    quirkType,
    tags,
    confidence,
    lastObserved: existing.lastObserved,
    sourceRef,
  };

  const filePath = QUIRK_FILE_PREFIX + id;

  // Embed FIRST — if embedding fails, the old index entries are untouched
  // (previously the delete happened before the embed, permanently removing
  // the quirk from search while the JSONL still listed it).
  const prefix = deps.cfg.embedding.documentPrefix ?? "";
  const chunkContent = prefix + content;
  const embeddings = await deps.embedder.embed([chunkContent], "document");
  const embedding = embeddings[0];
  if (!embedding || embedding.length === 0) {
    throw new Error("Embedding returned empty vector for quirk content");
  }

  await deps.store.deleteByFilePath(filePath);
  deps.keywordIndex?.removeByFilePath(filePath);

  const chunk = {
    id,
    content,
    description: "",
    embedding,
    metadata: {
      filePath,
      startLine: 0,
      endLine: 0,
      language: "quirk",
      kind: "quirk",
      quirkType,
      tags,
      confidence,
      lastObserved: updated.lastObserved,
    },
  };

  await deps.store.addChunks([chunk]);
  deps.keywordIndex?.addChunks([chunk]);

  if (!isMemoryStore(deps.storePath)) {
    const jp = jsonlPath(deps.storePath);
    const all = readJsonl(jp).map((q) => (q.id === id ? updated : q));
    rewriteJsonl(jp, all);
  } else {
    memQuirksFor(deps.storePath).set(id, updated);
  }

  try { await deps.flushState?.(); } catch { /* durable-state upload is best effort */ }

  return updated;
}

/** Add a new quirk to the vector store, keyword index, and audit log. */
export async function addQuirk(deps: QuirkStoreDeps, input: QuirkInput): Promise<Quirk> {
  const allowed = isQuirkAllowed(input.content);
  if (!allowed.ok) {
    throw new Error(`Quirk rejected by trust monitor: ${allowed.reason}`);
  }

  const id = `quirk:${randomUUID()}`;
  const lastObserved = nowISO();
  const confidence = input.confidence ?? 1;

  const quirk: Quirk = {
    id,
    content: input.content,
    // Default the label: the add_quirk display already renders "general" for
    // an omitted type, and a typed quirk keeps the recall badge and the
    // tool-result metadata echo consistent. Legacy typeless quirks from
    // quirks.jsonl are NOT rewritten by updateQuirk (preservation wins).
    quirkType: input.quirkType ?? "general",
    tags: input.tags ?? [],
    confidence,
    lastObserved,
    sourceRef: input.sourceRef,
  };

  const prefix = deps.cfg.embedding.documentPrefix ?? "";
  const chunkContent = prefix + input.content;
  const embeddings = await deps.embedder.embed([chunkContent], "document");
  const embedding = embeddings[0];
  if (!embedding || embedding.length === 0) {
    throw new Error("Embedding returned empty vector for quirk content");
  }

  const chunk = quirkChunk(quirk, embedding);

  await deps.store.addChunks([chunk]);
  deps.keywordIndex?.addChunks([chunk]);

  if (!isMemoryStore(deps.storePath)) {
    appendJsonl(jsonlPath(deps.storePath), quirk);
  } else {
    memQuirksFor(deps.storePath).set(id, quirk);
  }

  try { await deps.flushState?.(); } catch { /* durable-state upload is best effort */ }

  return quirk;
}

/**
 * Build the store/keyword-index chunk shape for a quirk. Shared by `addQuirk`
 * and `reconcileQuirks` — a rebuild-restore must produce the exact same row
 * shape (metadata.filePath in particular drives list/remove/reconcile id maps).
 *
 * `embedding` may be `[]` for keyword-index-only adds: `chunkToRow` skips rows
 * with an empty embedding, and the keyword index only tokenizes content.
 */
function quirkChunk(q: Quirk, embedding: number[]) {
  return {
    id: q.id,
    content: q.content,
    description: "",
    embedding,
    metadata: {
      filePath: QUIRK_FILE_PREFIX + q.id,
      startLine: 0,
      endLine: 0,
      language: "quirk",
      kind: "quirk",
      quirkType: q.quirkType,
      tags: q.tags ?? [],
      confidence: q.confidence,
      lastObserved: q.lastObserved,
    },
  };
}

/** Remove a quirk by its ID. Throws if no quirk with the given ID exists. */
export async function removeQuirk(deps: QuirkStoreDeps, id: string): Promise<void> {
  const existing = await getQuirk(deps, id);
  if (!existing) {
    throw new Error(`Quirk not found: ${id}`);
  }

  // Persist the deletion intent BEFORE touching the index. The tombstone is the
  // durable record that survives the union merge, so a crash between the two
  // steps must leave the marker behind — the reverse order (delete rows first)
  // lets reconcile re-embed the quirk and makes the deletion look undone.
  const deletedAt = nowISO();
  if (!isMemoryStore(deps.storePath)) {
    const jp = jsonlPath(deps.storePath);
    const all = readJsonl(jp);
    const idx = all.findIndex((q) => q.id === id);
    if (idx >= 0) {
      all[idx] = { ...all[idx]!, deletedAt, lastObserved: deletedAt };
    } else {
      // The record was only in the vector store (legacy row): keep a tombstone
      // so the deletion still propagates.
      all.push({ ...existing, deletedAt, lastObserved: deletedAt });
    }
    rewriteJsonl(jp, all);
  } else {
    memQuirksFor(deps.storePath).delete(id);
  }

  const filePath = QUIRK_FILE_PREFIX + id;
  // Best-effort: the marker is already durable and reconcileQuirks prunes a
  // surviving row as an orphan, so a store error here must not report the
  // deletion as failed — the record is gone from every read path regardless.
  try {
    await deps.store.deleteByFilePath(filePath);
  } catch {
    /* reconcile prune */
  }
  deps.keywordIndex?.removeByFilePath(filePath);

  try { await deps.flushState?.(); } catch { /* durable-state upload is best effort */ }
}

/** List all quirks sorted by lastObserved descending. */
export async function listQuirks(deps: QuirkStoreDeps): Promise<Quirk[]> {
  if (!isMemoryStore(deps.storePath)) {
    const jp = jsonlPath(deps.storePath);
    if (existsSync(jp)) {
      const all = readJsonl(jp).filter((q) => !isTombstone(q));
      all.sort((a, b) => b.lastObserved.localeCompare(a.lastObserved));
      return all;
    }
    // Fallback: scan the store. Quirk rows may be stored raw or as legacy
    // workspace-absolute paths (match on basename), and the variant-aware
    // lookup can return the same quirk once per stored form (dedup by id).
    const filePaths = await deps.store.getFilePaths();
    const quirkPaths = filePaths.filter((fp) => path.basename(fp).startsWith(QUIRK_FILE_PREFIX));
    const result: Quirk[] = [];
    const seen = new Set<string>();
    for (const fp of quirkPaths) {
      const chunks = await deps.store.getChunksByFilePath(fp);
      for (const c of chunks) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        result.push({
          id: c.id,
          content: c.content,
          quirkType: c.metadata.quirkType,
          tags: c.metadata.tags ?? [],
          confidence: c.metadata.confidence ?? 1,
          lastObserved: c.metadata.lastObserved ?? "",
          sourceRef: undefined,
        });
      }
    }
    result.sort((a, b) => b.lastObserved.localeCompare(a.lastObserved));
    return result;
  }
  const all = [...memQuirksFor(deps.storePath).values()].filter((q) => !isTombstone(q));
  all.sort((a, b) => b.lastObserved.localeCompare(a.lastObserved));
  return all;
}

/** Dependencies for {@link reconcileQuirks} — like {@link QuirkStoreDeps}, but
 *  the keyword index is optional (index passes may run without one). */
export interface QuirkReconcileDeps extends Omit<QuirkStoreDeps, "keywordIndex"> {
  keywordIndex?: KeywordIndex;
}

/** Outcome of a {@link reconcileQuirks} run. Zeroes mean "already consistent". */
export interface QuirkReconcileResult {
  /** Quirks re-embedded and restored into the vector store (were in quirks.jsonl but not the table). */
  restoredToStore: number;
  /** Quirks added to the in-memory keyword index (lexical only — no embedding involved). */
  addedToKeywordIndex: number;
  /** Store quirk chunks deleted because their quirks.jsonl entry is gone (past the grace window). */
  removedOrphans: number;
  /** Quirks that had MULTIPLE rows (cross-cwd and/or same-path duplicates), collapsed to one row re-embedded from the jsonl. */
  deduplicated: number;
}

/**
 * Store-dir artifact recording when each orphaned store quirk (in the table but
 * absent from quirks.jsonl) was FIRST observed as an orphan. Deletion requires
 * the orphan to be seen again at least {@link QUIRK_ORPHAN_GRACE_MS} later.
 *
 * Two-sighting instead of a row timestamp because the table has no
 * `lastObserved` column (ChunkRow never stored it), and because `addQuirk`
 * writes the store BEFORE appending to quirks.jsonl — a quirk that is
 * momentarily store-only is an in-flight add and must never be race-deleted.
 * The file makes the grace window work across processes (plugin/CLI/watcher
 * each run their own reconcile).
 */
const QUIRK_ORPHAN_STATE_FILE = "quirk-orphans.json";
const QUIRK_ORPHAN_GRACE_MS = 60 * 60 * 1000;

/**
 * Reconcile `quirks.jsonl` (the source of truth for quirk memory) into the
 * vector store and the keyword index, in both directions.
 *
 * Why this exists: full store rebuilds rebuild the table from **workspace
 * files only** — `swapStoreDirectories` carries `quirks.jsonl` across the swap,
 * but nothing ever re-embeds those entries, so every quirk added before a
 * rebuild silently vanishes from recall while `quirk list`/`lint` (which read
 * the jsonl) still show it. The keyword index has the same gap: it only gains
 * quirks via in-process `addQuirk`, and any process that saves its in-memory
 * index clobbers entries added elsewhere.
 *
 * Behavior:
 * - Restores jsonl quirks missing from the store (one batched embed call).
 * - Adds jsonl quirks missing from the keyword index (no embedding needed).
 * - Deletes store quirk chunks whose jsonl entry is gone — only when the jsonl
 *   exists and parses non-empty (a missing/unreadable file means "unknown",
 *   never "empty") and only after the orphan was observed twice across
 *   {@link QUIRK_ORPHAN_GRACE_MS} (see QUIRK_ORPHAN_STATE_FILE — the table has
 *   no row timestamps, and addQuirk writes the store before the jsonl append).
 * - Persists the keyword index when it changed (best-effort).
 *
 * Idempotent and safe under concurrent runs: `store.addChunks` dedups by id and
 * `KeywordIndex.addChunks` overwrites by id. Never applied to memory stores
 * (per-process lifetime, nothing on disk to drift). Failures propagate to the
 * caller, which is expected to treat reconcile as best-effort.
 *
 * @param deps - Embedder, store, optional keyword index, config, store path.
 * @returns Counts of what changed (all zero when already consistent).
 */
export async function reconcileQuirks(deps: QuirkReconcileDeps): Promise<QuirkReconcileResult> {
  const result: QuirkReconcileResult = { restoredToStore: 0, addedToKeywordIndex: 0, removedOrphans: 0, deduplicated: 0 };
  if (isMemoryStore(deps.storePath)) return result;

  const jsonlFile = jsonlPath(deps.storePath);
  const jsonlExists = existsSync(jsonlFile);
  const quirks = jsonlExists ? readJsonl(jsonlFile) : [];
  // Tombstones are deletion markers, not live quirks: they must never be
  // restored, re-embedded, or counted as "the jsonl still has this id" — their
  // store rows (if any survived) belong on the orphan path below.
  const liveQuirks = quirks.filter((q) => !isTombstone(q));
  const jsonlIds = new Set(liveQuirks.map((q) => q.id));

  // Exact enumeration of quirk chunks in the table. Synthetic `quirk:<id>`
  // paths bypass normalizeFilePath (see chunkToRow), so rows read back verbatim
  // as "quirk:<id>" — match on the basename, which is always QUIRK_FILE_PREFIX
  // + id, and keep the stored path for lookups/deletes.
  const quirkRows: Array<{ filePath: string; id: string }> = [];
  for (const p of await deps.store.getFilePaths()) {
    const base = path.basename(p);
    if (base.startsWith(QUIRK_FILE_PREFIX)) {
      quirkRows.push({ filePath: p, id: base.slice(QUIRK_FILE_PREFIX.length) });
    }
  }
  const storeIds = new Set(quirkRows.map((r) => r.id));

  // 0. Collapse duplicate rows for the same quirk. Legacy rows were written
  //    with absolute paths (normalizeFilePath used to call path.resolve), so a
  //    quirk touched from two checkouts has one row per root. Raw-vs-legacy
  //    variants AND same-path double-rows are both hard to see via
  //    getFilePaths alone, so count rows per id. The jsonl content is
  //    authoritative: delete every row, re-embed one raw row below.
  const dupIds: string[] = [];
  for (const q of liveQuirks) {
    if (!storeIds.has(q.id)) continue; // absent → the restore path below covers it
    const rows = await deps.store.getChunksByFilePath(QUIRK_FILE_PREFIX + q.id);
    if (rows.length > 1) dupIds.push(q.id);
  }
  for (const id of dupIds) {
    // Variant-aware: removes the raw row plus every cwd-prefixed legacy copy.
    await deps.store.deleteByFilePath(QUIRK_FILE_PREFIX + id);
    storeIds.delete(id); // → picked up by the restore path below
    result.deduplicated++;
  }

  // 1. Restore jsonl quirks the table is missing (the rebuild-wipe direction).
  const missing = liveQuirks.filter((q) => !storeIds.has(q.id));
  const restoredIds = new Set(missing.map((q) => q.id));
  if (missing.length > 0) {
    const prefix = deps.cfg.embedding.documentPrefix ?? "";
    const embeddings = await deps.embedder.embed(missing.map((q) => prefix + q.content), "document");
    if (embeddings.length !== missing.length || embeddings.some((e) => !e || e.length === 0)) {
      throw new Error("Embedding returned empty vector(s) while reconciling quirks");
    }
    // Single batched write = single transaction; addChunks dedups by id, so a
    // concurrent reconcile adding the same quirks converges instead of duplicating.
    await deps.store.addChunks(missing.map((q, i) => quirkChunk(q, embeddings[i]!)));
    result.restoredToStore = missing.length;
    for (const q of missing) storeIds.add(q.id); // keep orphan pass below consistent
  }

  // 2. Ensure every jsonl quirk is in the keyword index. Lexical only — the
  //    keyword index never looks at embeddings, so this needs no provider.
  //    Restored/deduplicated ids are re-added even when present: their cached
  //    content may predate the collapse.
  let kiDirty = false;
  if (deps.keywordIndex) {
    for (const q of liveQuirks) {
      if (deps.keywordIndex.hasChunk(q.id) && !restoredIds.has(q.id)) continue;
      deps.keywordIndex.addChunks([quirkChunk(q, [])]);
      result.addedToKeywordIndex++;
      kiDirty = true;
    }
  }

  // 3. Orphan direction: store quirks whose jsonl entry is gone. Runs only when
  //    the jsonl exists AND parses to at least one quirk (a missing or wholly
  //    unreadable jsonl means "unknown", never "empty" — never mass-delete on
  //    it). Each orphan must be observed twice, spanning the grace window,
  //    before deletion — see QUIRK_ORPHAN_STATE_FILE.
  if (jsonlExists && quirks.length > 0) {
    const suspectsPath = path.join(deps.storePath, QUIRK_ORPHAN_STATE_FILE);
    const suspects: Record<string, number> = (() => {
      try {
        const parsed = JSON.parse(readFileSync(suspectsPath, "utf-8")) as Record<string, number>;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    })();
    let suspectsDirty = false;
    const now = Date.now();

    for (const { filePath, id } of quirkRows) {
      if (jsonlIds.has(id)) {
        if (id in suspects) { delete suspects[id]; suspectsDirty = true; } // regained its jsonl entry
        continue;
      }
      const firstSeen = suspects[id];
      if (firstSeen === undefined) {
        suspects[id] = now; // first sighting — keep (may be an in-flight add)
        suspectsDirty = true;
        continue;
      }
      if (now - firstSeen < QUIRK_ORPHAN_GRACE_MS) continue;
      await deps.store.deleteByFilePath(filePath);
      deps.keywordIndex?.removeByFilePath(filePath);
      delete suspects[id];
      result.removedOrphans++;
      kiDirty = true;
      suspectsDirty = true;
    }
    // Prune suspects that no longer exist in the store (jsonl regained them,
    // a rebuild dropped them, or a previous reconcile deleted them).
    for (const id of Object.keys(suspects)) {
      if (!storeIds.has(id)) { delete suspects[id]; suspectsDirty = true; }
    }

    if (suspectsDirty) {
      try {
        if (Object.keys(suspects).length === 0) rmSync(suspectsPath, { force: true });
        else writeFileSync(suspectsPath, JSON.stringify(suspects, null, 2));
      } catch {
        // best-effort — worst case the grace restarts for unmarked orphans
      }
    }
  }

  // 4. Persist the keyword index so the NEXT process to load it inherits the
  //    reconciled state (this is what stops pass-end saves from clobbering
  //    quirks added by other processes). Best-effort: a failed save leaves the
  //    in-memory index correct; the next reconcile re-saves.
  if (kiDirty && deps.keywordIndex) {
    try {
      await deps.keywordIndex.save(deps.storePath);
    } catch {
      // best-effort
    }
  }

  try { await deps.flushState?.(); } catch { /* durable-state upload is best effort */ }

  return result;
}

/**
 * Recall quirks matching a query, gated on raw vector similarity and ranked by
 * confidence-weighted similarity.
 *
 * The threshold is compared against the quirk's raw vector similarity
 * (`(cosine + 1) / 2`, the stores' native 0-1 domain) — never against the
 * hybrid rank-fusion score, whose top candidate of a small list always scores
 * ~0.6+ regardless of relevance.
 */
export async function recallQuirks(
  deps: QuirkStoreDeps,
  query: string,
  options?: {
    topK?: number;
    quirkType?: string;
    tags?: string[];
    /** Override recallMinScore from config. Semantic similarity threshold (0-1,
     *  cosine mapped to [0,1] the same way the vector stores report raw scores).
     *  Auto-inject passes its own (usually higher) bar. */
    minScore?: number;
    /** Exclude quirks carrying any of these tags. Unlike `tags` (any-of
     *  inclusion), this is a negative filter — used to keep specialized quirk
     *  classes (e.g. `tool-error`) out of the generic auto-inject path. */
    excludeTags?: string[];
    /** Keep `explanation` on the returned results. The caller can then read the
     *  RAW vector similarity (`explanation.scoreBreakdown.rawVectorScore`),
     *  which is not the same as `score`: `score` is confidence-discounted
     *  (`similarity * confidence`), so it cannot be compared against a
     *  similarity threshold. */
    explain?: boolean;
  },
): Promise<SearchResult[]> {
  const topK = options?.topK ?? 10;
  const minConfidence = deps.cfg.memory?.minConfidence ?? 0.5;
  // NOTE: do NOT put quirkType into `filter.languages` — quirk chunks store
  // the type in metadata.quirkType, not metadata.language ("quirk").
  // A languages filter would exclude every quirk chunk and return zero hits.
  // Type filtering happens in the post-filter below instead.
  const filter: { kinds: string[] } = { kinds: ["quirk"] };

  const recallMinScore = options?.minScore ?? deps.cfg.memory?.recallMinScore ?? 0.72;

  // Fetch with the hybrid `minScore` gate disabled: the relevance decision is
  // taken below against the RAW VECTOR SIMILARITY, not the rank-fusion score.
  // The fused score is rank-based — the top quirk of a small candidate list
  // always scores ~0.6+ no matter how unrelated it is — so a high threshold on
  // it never filtered non-relevant quirks. `explain: true` exposes
  // `rawVectorScore` for every fused candidate.
  const raw = await retrieve(query, deps.embedder, deps.store, {
    topK: topK * 3,
    minScore: 0,
    explain: true,
    keywordIndex: deps.keywordIndex,
    keywordWeight: deps.cfg.retrieval.hybridSearch?.keywordWeight,
    hybridEnabled: deps.keywordIndex ? true : undefined,
    queryPrefix: deps.cfg.embedding.queryPrefix,
    filter,
  });

  // Confidence + semantic-similarity + type/tag filtering. The similarity gate
  // is `(cosine + 1) / 2` in [0,1] — the same domain the vector stores report.
  // A keyword-only candidate has rawVectorScore 0 and never passes minScore > 0.
  // Deleted ids are excluded on the FINAL candidate list, so a surviving store
  // row — or a keyword-index entry that removeByFilePath has not dropped yet —
  // cannot be recalled or auto-injected during the orphan grace window.
  const dead = tombstoneIds(deps.storePath);
  const filtered = raw.filter((r) => {
    if (dead.has(r.chunk.id)) return false;
    const conf = r.chunk.metadata.confidence ?? 1;
    if (conf < minConfidence) return false;
    const similarity = r.explanation?.scoreBreakdown?.rawVectorScore ?? 0;
    if (similarity < recallMinScore) return false;
    if (options?.quirkType && r.chunk.metadata.quirkType !== options.quirkType) return false;
    if (options?.tags?.length) {
      const chunkTags = r.chunk.metadata.tags ?? [];
      if (!options.tags.some((t) => chunkTags.includes(t))) return false;
    }
    if (options?.excludeTags?.length) {
      const chunkTags = r.chunk.metadata.tags ?? [];
      if (options.excludeTags.some((t) => chunkTags.includes(t))) return false;
    }
    return true;
  });

  // Rank by semantic similarity (confidence-weighted) and report that same
  // signal as `score`, so top-K selection is relevance-ordered and callers
  // display a meaningful number instead of the rank-fusion artifact.
  for (const r of filtered) {
    const conf = r.chunk.metadata.confidence ?? 1;
    const similarity = r.explanation?.scoreBreakdown?.rawVectorScore ?? 0;
    r.score = similarity * Math.min(1, Math.max(0.01, conf));
    // `explain` keeps the breakdown so a caller can read the RAW similarity
    // (unaffected by the confidence discount applied to `score` above).
    if (!options?.explain) delete r.explanation;
  }
  filtered.sort((a, b) => b.score - a.score);
  return filtered.slice(0, topK);
}

/**
 * List the auto-created tool-error quirks, newest first.
 *
 * Reads the audit log directly instead of going through `listQuirks`: that
 * function falls back to scanning the whole vector store when
 * `quirks.jsonl` is missing, which is far too expensive for a path that runs
 * on every model request. A tool-error quirk is always appended to the audit
 * log, so an absent log means there are none.
 *
 * @param deps - The quirk store dependencies.
 * @returns The tool-error quirks, newest `lastObserved` first.
 */
export async function listToolErrorQuirks(deps: QuirkStoreDeps): Promise<Quirk[]> {
  const tagged = (q: Quirk) => !isTombstone(q) && (q.tags ?? []).includes(TOOL_ERROR_QUIRK_TAG);
  if (isMemoryStore(deps.storePath)) {
    return [...memQuirksFor(deps.storePath).values()]
      .filter(tagged)
      .sort((a, b) => b.lastObserved.localeCompare(a.lastObserved));
  }
  const jp = jsonlPath(deps.storePath);
  if (!existsSync(jp)) return [];
  return readJsonl(jp)
    .filter(tagged)
    .sort((a, b) => b.lastObserved.localeCompare(a.lastObserved));
}

/** Lint quirks for low confidence, staleness, duplicates, and orphan source refs. */
export async function lintQuirks(deps: QuirkStoreDeps): Promise<string[]> {
  const issues: string[] = [];
  const quirks = await listQuirks(deps);
  const cfg = deps.cfg.memory;

  for (const q of quirks) {
    if (q.confidence < (cfg?.minConfidence ?? 0.5)) {
      issues.push(`Low confidence (${q.confidence}): "${q.content}" [${q.id}]`);
    }

    if (cfg?.decay?.enabled && q.lastObserved) {
      const ageDays = (Date.now() - new Date(q.lastObserved).getTime()) / 86_400_000;
      const halfLife = cfg.decay.halfLifeDays;
      if (halfLife > 0 && ageDays > halfLife * 2) {
        issues.push(`Stale (${Math.round(ageDays)}d old): "${q.content}" [${q.id}]`);
      }
    }
  }

  // Duplicate detection (lexically similar content)
  for (let i = 0; i < quirks.length; i++) {
    for (let j = i + 1; j < quirks.length; j++) {
      const sim = lexicalSimilarity(quirks[i]!.content, quirks[j]!.content);
      if (sim > 0.85) {
        issues.push(
          `Near-duplicate (${(sim * 100).toFixed(0)}% similar): "${quirks[i]!.content}" â†” "${quirks[j]!.content}"`,
        );
      }
    }
  }

  return issues;
}

// ── Sanitize (outdated-quirk detection + enforcement) ───────────────────────

/** Why {@link sanitizeQuirks} flagged a quirk. */
export type SanitizeReason =
  | "low-confidence"
  | "duplicate"
  | "dead-source-ref"
  | "contradiction-candidate"
  | "protected"
  | "cap-exceeded";

/** One flagged quirk in a sanitize plan. */
export interface SanitizeFinding {
  id: string;
  content: string;
  quirkType?: string;
  tags: string[];
  confidence: number;
  lastObserved: string;
  sourceRef?: string;
  reason: SanitizeReason;
  /** Human-readable one-liner (kept short — findings render inside chat output). */
  detail: string;
  /** True when `apply` mutates this quirk; contradiction candidates are report-only. */
  actionable: boolean;
  /** Supporting evidence for `contradiction-candidate` (newer commit subject / wiki page). */
  evidence?: string;
}

/** Inputs for {@link sanitizeQuirks}. */
export interface SanitizeOptions {
  /** False → plan only, zero mutations. */
  apply: boolean;
  /** Workspace root for `sourceRef` resolution; omit to skip the dead-ref signal. */
  worktree?: string;
  /** Git touch map over the quirk sourceRefs (see `collectSanitizeEvidence`). */
  commitTouches?: FileTouchTimestamps | null;
  /**
   * Returns wiki pages that document the same ground as the quirk AND were
   * reviewed after it — the caller builds this over `getWikiGraph` so the
   * store module stays free of the wiki dependency.
   */
  wikiMatches?: (quirk: Quirk) => { pageId: string; title: string; lastReviewedRaw?: string }[];
  /** Cap on mutations this run (auto pass); overflow findings flip to `cap-exceeded`. */
  cap?: number;
  /** Fresh-read sanitize config; defaults to `deps.cfg.memory.sanitize`. */
  cfgOverride?: Partial<QuirkSanitizeConfig>;
}

/** Outcome of a {@link sanitizeQuirks} run. */
export interface SanitizeResult {
  scanned: number;
  findings: SanitizeFinding[];
  /** Tombstones written (action "delete"). 0 in a preview. */
  removed: number;
  /** Confidences reduced (action "reduce"). 0 in a preview. */
  reduced: number;
  /** Findings that stay on the record without mutation in an applied run. */
  reported: number;
  /** True when cap-overflow left actionable findings for a later run. */
  pending: boolean;
}

const URL_LIKE_REF = /^(https?|file):\/\//i;

/** Normalize a sourceRef/ git key to comparable posix form (no case folding). */
function posixRef(ref: string): string {
  return ref.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Newest commit (seconds, subject) touching the quirk's sourceRef, matching
 * the walk's repo-relative posix keys exactly or by path suffix in either
 * direction (sourceRefs may be written absolute or workspace-relative).
 */
function refTouch(
  touches: FileTouchTimestamps,
  ref: string,
): { ts: number; subject?: string } | undefined {
  const key = posixRef(ref);
  let hit = touches.timestamps.get(key);
  if (hit === undefined) {
    for (const [file, ts] of touches.timestamps) {
      if (key.endsWith(`/${file}`) || file.endsWith(`/${key}`)) { hit = ts; break; }
    }
  }
  if (hit === undefined) return undefined;
  return { ts: hit, subject: touches.subjects?.get(posixRef(ref)) ?? touches.subjects?.get(key) };
}

/**
 * Detect outdated quirks and (optionally) enforce.
 *
 * Deterministic signals (auto-safe): confidence at/below the floor, greedy
 * near-duplicate supersession (highest confidence wins the cluster), and a
 * `sourceRef` whose file no longer exists. The contradiction signal (the
 * sourceRef got committed after the quirk's `lastObserved`, or a wiki page
 * covering the same sourceRefs/tags was reviewed later) is EVIDENCE ONLY —
 * whether newer ground truly contradicts the quirk is judgment, so it never
 * mutates here; the agent decides via `delete_quirk`/`update_quirk` exactly
 * like wiki-lint delegates contradictions to the agent.
 *
 * Deletions go through {@link removeQuirk} (durable tombstone, embedder-free);
 * `action: "reduce"` halves confidence via {@link updateQuirk} (needs a live
 * embedder — a failed reduce never aborts the run).
 */
export async function sanitizeQuirks(deps: QuirkStoreDeps, opts: SanitizeOptions): Promise<SanitizeResult> {
  const cfg = { ...(deps.cfg.memory?.sanitize ?? ({} as QuirkSanitizeConfig)), ...(opts.cfgOverride ?? {}) };
  const deleteFloor = cfg.deleteBelowConfidence ?? deps.cfg.memory?.minConfidence ?? 0.5;
  const dupSim = cfg.duplicateSimilarity ?? 0.85;
  const action = cfg.action ?? "delete";
  const protect = (cfg.protectTags ?? []).map((t) => t.toLowerCase());
  const quirks = await listQuirks(deps);

  const findings: SanitizeFinding[] = [];
  const flagged = new Set<string>();
  const base = (q: Quirk): Omit<SanitizeFinding, "reason" | "detail" | "actionable"> => ({
    id: q.id, content: q.content, quirkType: q.quirkType, tags: q.tags,
    confidence: q.confidence, lastObserved: q.lastObserved, sourceRef: q.sourceRef,
  });
  const flag = (q: Quirk, reason: SanitizeReason, detail: string, actionable: boolean, evidence?: string): void => {
    flagged.add(q.id);
    findings.push({ ...base(q), reason, detail, actionable, ...(evidence ? { evidence } : {}) });
  };

  // Deterministic signals, in strict priority: low-confidence → duplicate →
  // dead ref → contradiction. Sorted confidence-desc, recency-desc, so the
  // greedy duplicate pass always keeps the strongest member of a cluster.
  const sorted = [...quirks].sort(
    (a, b) => (b.confidence - a.confidence) || (b.lastObserved ?? "").localeCompare(a.lastObserved ?? ""),
  );
  const kept: Quirk[] = [];
  for (const q of sorted) {
    if (protect.some((t) => q.tags.some((tag) => tag.toLowerCase() === t))) {
      // Protected: surface (transparency in the preview) but never act.
      findings.push({ ...base(q), reason: "protected", detail: "carries a protected tag", actionable: false });
      continue;
    }
    if (q.confidence <= deleteFloor) {
      flag(q, "low-confidence", `confidence ${(q.confidence * 100).toFixed(0)}% ≤ ${(deleteFloor * 100).toFixed(0)}% (never recalled anyway)`, action !== "report");
      continue;
    }
    const dup = kept.find((k) => lexicalSimilarity(k.content, q.content) > dupSim);
    if (dup) {
      flag(q, "duplicate", `near-duplicate of kept winner ${dup.id.slice(0, 8)} — the strongest of the cluster stays`, action !== "report");
      continue;
    }
    if (opts.worktree && q.sourceRef && !URL_LIKE_REF.test(q.sourceRef) && !existsSync(path.resolve(opts.worktree, posixRef(q.sourceRef)))) {
      flag(q, "dead-source-ref", `sourceRef \`${q.sourceRef}\` no longer exists`, action !== "report");
      continue;
    }
    // Contradiction candidates — evidence only, never actionable.
    let evidence: string | undefined;
    const qMs = Date.parse(q.lastObserved) || 0;
    if (opts.commitTouches && q.sourceRef && !URL_LIKE_REF.test(q.sourceRef) && qMs > 0) {
      const touch = refTouch(opts.commitTouches, q.sourceRef);
      if (touch && touch.ts * 1000 > qMs) {
        evidence = `committed after this quirk: ${touch.subject ?? "(subject unavailable)"} (${new Date(touch.ts * 1000).toISOString().slice(0, 10)})`;
      }
    }
    if (!evidence && opts.wikiMatches && qMs > 0) {
      const pages = opts.wikiMatches(q);
      const newer = pages.filter((p) => (Date.parse(p.lastReviewedRaw ?? "") || 0) > qMs).slice(0, 3);
      if (newer.length > 0) {
        evidence = `newer wiki coverage: ${newer.map((p) => `\`${p.pageId}\` (${p.lastReviewedRaw ?? "?"})`).join(", ")}`;
      }
    }
    if (evidence) {
      flag(q, "contradiction-candidate", "newer ground may contradict this quirk — judge before acting", false, evidence);
      kept.push(q); // still a cluster winner for later duplicates
      continue;
    }
    kept.push(q);
  }

  // Enforcement (apply only). Cap-checked against mutations ACTUALLY applied —
  // a failed delete does not free budget.
  let removed = 0;
  let reduced = 0;
  let pending = false;
  if (opts.apply && action !== "report") {
    for (const f of findings) {
      if (!f.actionable) continue;
      if (opts.cap != null && removed + reduced >= opts.cap) {
        f.reason = "cap-exceeded";
        f.actionable = false;
        f.detail = `cap of ${opts.cap} per run reached — pending for the next run`;
        pending = true;
        continue;
      }
      try {
        if (action === "reduce") {
          await updateQuirk(deps, f.id, {
            confidence: Math.max(0.05, Math.min(f.confidence * 0.5, deleteFloor - 0.05)),
          });
          reduced++;
        } else {
          await removeQuirk(deps, f.id);
          removed++;
        }
      } catch (err) {
        f.actionable = false;
        f.detail = `mutation failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  return {
    scanned: quirks.length,
    findings,
    removed,
    reduced,
    reported: findings.filter((f) => !f.actionable).length,
    pending,
  };
}

/** Format a {@link SanitizeResult} as markdown lines (shared by slash + CLI). */
export function formatSanitizeFindings(result: SanitizeResult, applied: boolean): string[] {
  if (result.findings.length === 0) {
    return [`No outdated quirks found (${result.scanned} scanned) — memory is clean.`];
  }
  const order: SanitizeReason[] = ["low-confidence", "duplicate", "dead-source-ref", "cap-exceeded", "contradiction-candidate", "protected"];
  const head = applied
    ? `Sanitize applied — ${result.removed} removed, ${result.reduced} reduced, ${result.reported} reported (${result.findings.length} findings, ${result.scanned} scanned):`
    : `Sanitize preview (dry-run) — ${result.findings.length} finding(s) on ${result.scanned} quirks, nothing mutated:`;
  const lines = [head, ""];
  for (const reason of order) {
    const group = result.findings.filter((f) => f.reason === reason);
    if (group.length === 0) continue;
    lines.push(`**${reason.replace(/-/g, " ")}** (${group.length})`);
    for (const f of group) {
      const clip = f.content.length > 90 ? `${f.content.slice(0, 89)}…` : f.content;
      lines.push(`- \`${f.id.slice(0, 8)}\` ${clip}  `);
      lines.push(`  _${f.detail}${f.evidence ? ` — ${f.evidence}` : ""}_`);
    }
    lines.push("");
  }
  if (!applied) {
    lines.push("Run with `apply` to remove the deterministic findings; contradiction candidates stay report-only for judgment.");
  } else if (result.pending) {
    lines.push("Run again to continue — the per-run cap left findings pending.");
  }
  return lines;
}

/** Simple Jaccard-based lexical similarity (word overlap). */
export function lexicalSimilarity(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\W+/).filter(Boolean));
  const wordsB = new Set(b.toLowerCase().split(/\W+/).filter(Boolean));
  const intersection = new Set([...wordsA].filter((w) => wordsB.has(w)));
  const union = new Set([...wordsA, ...wordsB]);
  return union.size === 0 ? 0 : intersection.size / union.size;
}

/**
 * Count of meaningful word tokens shared between two texts (Jaccard numerator).
 *
 * Tokens are whitespace/punctuation-split, lowercased, and filtered to those
 * with length â‰¥ `minTokenLen` (default 3 â€” skips short filler like "the").
 *
 * Used by the quirk auto-inject gate: candidate quirks that share no tokens
 * with the user's *current* message (i.e. they matched only against the prior
 * assistant text in the combined recall query) are filtered out. This prevents
 * meta-quirks (quirks about quirks themselves) from being injected into
 * unrelated tasks, e.g. when the agent previously explained how quirks work.
 *
 * Set `memory.autoInjectMinTokenOverlap` to `0` to disable the gate.
 */
export function sharedWords(a: string, b: string, minTokenLen = 3): number {
  const tokensA = a.toLowerCase().split(/\W+/).filter((w) => w.length >= minTokenLen);
  const wordsB = new Set(b.toLowerCase().split(/\W+/).filter((w) => w.length >= minTokenLen));
  let count = 0;
  const seen = new Set<string>();
  for (const tok of tokensA) {
    if (wordsB.has(tok) && !seen.has(tok)) {
      seen.add(tok);
      count++;
    }
  }
  return count;
}
