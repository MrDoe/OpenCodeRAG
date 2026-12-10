/**
 * @fileoverview Persistent LanceDB-backed vector store with corruption recovery and atomic swap support.
 */
import * as lancedb from "@lancedb/lancedb";
import type { Connection, Table, Version } from "@lancedb/lancedb";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import type { Chunk, ChunkSummary, SearchResult, MetadataFilter, ChunkBrowseStore } from "../core/interfaces.js";
import { legacyAbsoluteKey, normalizeFilePath, manifestPathFor, resolveStoredPath } from "../core/manifest.js";
import { normalizeFileExtensions, matchesFileExtension, toKeyPatterns } from "../core/filters.js";

const TABLE_NAME = "chunks";

const QUERY_COLUMNS = ["id", "content", "description", "filePath", "startLine", "endLine", "language", "kind", "role", "quirkType", "tags"];

/**
 * Default caps for the LanceDB native session caches.
 *
 * The SDK defaults are enormous — 6 GiB for the index cache and 1 GiB for the
 * metadata cache per connection — and they grow inside the host process (the
 * OpenCode server). A code-index store needs a fraction of that; capping keeps
 * the native side from contributing gigabytes to the server's RSS.
 */
const DEFAULT_INDEX_CACHE_BYTES = 256 * 1024 * 1024;
const DEFAULT_METADATA_CACHE_BYTES = 128 * 1024 * 1024;

/**
 * Maximum rows per `table.add()` call in bulk writes. Bounds the JS-side row
 * array and the Arrow buffer for one insert; larger batches are split into
 * slices, each still insert-first + per-file dedup.
 */
const MAX_BULK_ADD_ROWS = 2_000;

/** Row page size for full-table sweeps (`listFiles` / `getFilePaths`). */
const SWEEP_PAGE_ROWS = 10_000;

/** Cache/metric bounds for a {@link LanceDbStore} (mirrors `vectorStore.lancedb`). */
export interface LanceDbStoreOptions {
  /** Cap for the native index cache in bytes. Default 256 MiB (SDK default: 6 GiB). */
  indexCacheSizeBytes?: number;
  /** Cap for the native metadata cache in bytes. Default 128 MiB (SDK default: 1 GiB). */
  metadataCacheSizeBytes?: number;
  /** Build and maintain the IVF vector index. Default true. */
  buildIndex?: boolean;
}

/**
 * Upper bound for the number of failed index-creation attempts per process.
 * Beyond this the repair gives up for the process lifetime instead of
 * retraining the IVF index on every optimize/search call (each attempt runs
 * a full KMeans training pass and logs "partition N is empty, skipping").
 */
const MAX_INDEX_REPAIR_ATTEMPTS = 3;

/**
 * Upper bound for stale index-version directories under `chunks.lance/_indices`.
 * Healthy stores have one per built index; a store whose index registration
 * keeps failing accumulates one directory per attempt and never converges.
 * Above this threshold the repair refuses to create yet another version and
 * instead tells the user to rebuild the store.
 */
const MAX_STALE_INDEX_VERSIONS = 40;

/**
 * Minimum row count for an IVF index to be worth building. Below this,
 * brute-force flat scan is optimal and Lance's own KMeans trainer warns
 * "dataset is too small to have a meaningful index" (it names this 4096
 * floor) when too many of its 16 base partitions end up empty. Skipping
 * index creation here keeps small stores warning-free and avoids a
 * meaningless 9 MB index file.
 */
const MIN_ROWS_FOR_IVF_INDEX = 4096;

/** Minimal warning sink for store diagnostics (defaults to console.warn). */
export type StoreWarn = (message: string) => void;

/**
 * When more than this many index build directories carry files, `optimize()`
 * deletes them all and builds the ANN index once.
 *
 * LanceDB never reclaims superseded index builds: every `Table.optimize()` and
 * every `createIndex()` writes a new `_indices/<uuid>/` holding an uncompressed
 * copy of the vector column (12k chunks x 4096 float32 = ~190 MB), and the old
 * directories stay on disk indefinitely. Three builds is the working ceiling;
 * beyond that a single rebuild is cheaper than the dead copies.
 */
const MAX_INDEX_BUILDS = 3;

/** Builds younger than this are treated as in-flight (another process may be writing). */
const INDEX_BUILD_MIN_AGE_MS = 60 * 1000;

/**
 * Version retention for a regular (non-aggressive) optimize run.
 *
 * Matches the pipeline's optimize throttle (`MIN_OPTIMIZE_INTERVAL_MS`): long
 * enough for an in-flight query to finish, short enough that the next due run
 * reclaims the index build the previous one superseded.
 */
const REGULAR_CLEANUP_AGE_MS = 15 * 60 * 1000;

/** Recursively sum the file sizes of a directory (0 when unreadable). */
function dirSizeBytes(dir: string): number {
  let total = 0;
  for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSizeBytes(full) : fsSync.statSync(full).size;
  }
  return total;
}

/** Newest modification time inside a directory (its own when empty). */
function newestMtimeMs(dir: string): number {
  let newest = fsSync.statSync(dir).mtimeMs;
  for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
    newest = Math.max(newest, fsSync.statSync(path.join(dir, entry.name)).mtimeMs);
  }
  return newest;
}

/**
 * Count index-version directories in a LanceDB table directory. Each
 * `createIndex` writes a new `<uuid>/` directory under `_indices`; a healthy
 * store holds one per built index, while a store whose index commits fail
 * accumulates one per attempt (and eventually degrades / corrupts).
 *
 * Empty directories are the husks of pruned versions (Lance removes the files
 * but leaves the directory behind) and are harmless — they must not count
 * toward the corruption threshold.
 *
 * @param tablePath - Filesystem path of the table directory (e.g. `.../chunks.lance`).
 * @param options - `withFiles: true` counts only directories that still contain index files.
 * @returns The number of index-version directories, or 0 when unavailable.
 */
export function countIndexVersionDirs(
  tablePath: string,
  options?: { withFiles?: boolean },
): number {
  try {
    const entries = fsSync.readdirSync(path.join(tablePath, "_indices"), { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory());
    if (!options?.withFiles) return dirs.length;
    let count = 0;
    for (const dir of dirs) {
      try {
        if (fsSync.readdirSync(path.join(tablePath, "_indices", dir.name)).length > 0) count++;
      } catch {
        // unreadable dir — count it conservatively
        count++;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Remove stale empty index-version directories (husks of versions whose files
 * Lance already pruned). Empty directories are never referenced by the index,
 * so removing them is safe; only husks older than `MIN_HUSK_AGE_MS` are swept
 * so a concurrent createIndex from another process can never lose its
 * freshly-created (and momentarily empty) version directory.
 *
 * @param tablePath - Filesystem path of the table directory (e.g. `.../chunks.lance`).
 * @returns The number of removed directories.
 */
export function sweepEmptyIndexVersionDirs(tablePath: string): number {
  const MIN_HUSK_AGE_MS = 10 * 60 * 1000;
  let removed = 0;
  try {
    const indicesDir = path.join(tablePath, "_indices");
    for (const name of fsSync.readdirSync(indicesDir)) {
      const full = path.join(indicesDir, name);
      try {
        const stat = fsSync.statSync(full);
        if (!stat.isDirectory()) continue;
        if (Date.now() - stat.mtimeMs < MIN_HUSK_AGE_MS) continue;
        if (fsSync.readdirSync(full).length > 0) continue;
        fsSync.rmdirSync(full);
        removed++;
      } catch {
        // best-effort — skip unreadable/racing entries
      }
    }
  } catch {
    // best-effort
  }
  return removed;
}

/**
 * L2-normalize a vector to unit length. Cosine models require unit vectors
 * for the dot product to equal cosine similarity.
 */
export function l2Normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

/**
 * Check whether an error is a LanceDB corruption error (table not found / broken).
 * @param err - The error to inspect.
 * @returns True if the error matches a known corruption pattern.
 */
export function isCorruptionError(err: unknown): boolean {
  if (err instanceof Error) {
    return (
      (err.message.includes("Not found") &&
        err.message.includes(".lance") &&
        err.message.includes("lance error")) ||
      // Database has an incompatible transaction (e.g. a Restore from a prior
      // version that conflicts with new Appends).  This is a recoverable
      // corruption — tryRepair() iterates prior versions to find a consistent one.
      (err.message.includes("Incompatible transaction") &&
        err.message.includes("version"))
    );
  }
  return false;
}

/**
 * Check whether an error is a LanceDB transient transaction conflict
 * (e.g. "Incompatible transaction: This Append transaction is incompatible
 * with concurrent transaction Restore at version ...").
 *
 * These are recoverable by retrying after the conflicting transaction finishes.
 * Cross-process writes are the primary source; in-process writes are serialized
 * by the write lock.
 *
 * @param err - The error to inspect.
 * @returns True if the error matches a transient transaction conflict.
 */
export function isTransientConflictError(err: unknown): boolean {
  if (err instanceof Error) {
    return err.message.includes("Incompatible transaction");
  }
  return false;
}

/**
 * Thrown when a write supplies embeddings whose length differs from the
 * store's vector column dimension. LanceDB itself does NOT validate this —
 * it silently zero-pads or truncates vectors into the fixed-size column,
 * producing rows that can never be found by a query. Failing loudly here
 * keeps that silent corruption out of the store.
 */
export class DimensionMismatchError extends Error {
  /** Dimension of the store's vector column. */
  public readonly storeDimension: number;
  /** Dimension of the embedding that was supplied. */
  public readonly embeddingDimension: number;

  constructor(storeDimension: number, embeddingDimension: number, action = "rebuild it with 'opencode-rag index --force'") {
    super(
      `Embedding dimension mismatch: the store holds ${storeDimension}-dimensional vectors ` +
      `but the embedding model produced ${embeddingDimension}. The index was built with a ` +
      `different embedding model — ${action}.`,
    );
    this.name = "DimensionMismatchError";
    this.storeDimension = storeDimension;
    this.embeddingDimension = embeddingDimension;
  }
}

/** Type guard for {@link DimensionMismatchError}. */
export function isDimensionMismatchError(err: unknown): err is DimensionMismatchError {
  return err instanceof DimensionMismatchError || (err instanceof Error && err.name === "DimensionMismatchError");
}

/**
 * Extract the fixed-size vector dimension of the `embedding` column from a
 * LanceDB/Arrow schema. Returns `undefined` when the column is missing or is
 * not a fixed-size list (e.g. before the table is created).
 */
export function extractEmbeddingDimension(fields: ReadonlyArray<{ name: string; type: unknown }>): number | undefined {
  const field = fields.find((f) => f.name === "embedding");
  const type = field?.type as { listSize?: unknown } | undefined;
  if (type && typeof type.listSize === "number" && type.listSize > 0) {
    return type.listSize;
  }
  return undefined;
}

/**
 * Read the embedding dimension of an existing store without creating a table
 * or holding a long-lived connection. Returns `undefined` when the store or
 * table does not exist (or cannot be read).
 *
 * Used by the CLI bootstrap to avoid creating a brand-new store with a
 * speculative dimension when the embedding provider cannot be probed.
 */
export async function readStoreDimension(storePath: string): Promise<number | undefined> {
  if (storePath.startsWith("memory:")) return undefined;
  try {
    // Do not create a store directory just to read a schema.
    await fs.access(storePath);
  } catch {
    return undefined;
  }
  try {
    const db = await lancedb.connect(storePath);
    const tableNames = await db.tableNames();
    if (!tableNames.includes(TABLE_NAME)) return undefined;
    const table = await db.openTable(TABLE_NAME);
    const schema = await table.schema();
    return extractEmbeddingDimension(schema.fields);
  } catch {
    return undefined;
  }
}

/**
 * Non-Lance artifacts that live in the store directory next to the LanceDB
 * data and must survive a rebuild swap. `chunks.lance`/`manifest.json` are
 * rebuilt by the pipeline; the files below are not derivable from the new
 * index and would otherwise be destroyed with the old directory.
 */
const PRESERVED_STORE_ENTRIES = [
  "quirks.jsonl",
  "quirk-orphans.json",
  "runtime-overrides.json",
  "watcher-status.json",
  "sanitize-status.json",
  ".desc-cache.json",
  "keyword-index.json",
  "eval-sessions",
] as const;

/**
 * Carry non-Lance store artifacts (quirk memory, caches, overrides) from the
 * pre-swap directory into the freshly promoted one. Best-effort: a failure to
 * preserve one entry must not abort the swap.
 */
async function preserveStoreArtifacts(oldPath: string, realPath: string): Promise<void> {
  for (const entry of PRESERVED_STORE_ENTRIES) {
    const src = path.join(oldPath, entry);
    const dest = path.join(realPath, entry);
    try {
      await fs.access(src);
    } catch {
      continue; // artifact not present in the old store
    }
    try {
      try {
        await fs.access(dest);
        continue; // destination already has this artifact (e.g. re-saved desc cache)
      } catch {
        // destination missing — move or copy it over
      }
      await fs.rename(src, dest);
    } catch {
      try {
        await fs.cp(src, dest, { recursive: true, force: true });
      } catch {
        // best-effort — keep the swap result even if an artifact cannot be carried over
      }
    }
  }
}

/**
 * Atomically replace one LanceDB store directory with another.
 * Swaps the real directory with a temporary one that was built during a rebuild.
 * The old directory is moved to `${realPath}_old` and deleted asynchronously
 * after non-Lance artifacts (quirk memory, caches) have been carried over.
 *
 * @param tempPath - Path to the newly built store (source).
 * @param realPath - Path to the current store (destination, will be replaced).
 */
export async function swapStoreDirectories(tempPath: string, realPath: string): Promise<void> {
  const oldPath = `${realPath}_old`;
  // Move current real → old (so we can recover if the rename fails)
  try {
    await fs.rename(realPath, oldPath);
  } catch {
    // realPath may not exist yet (first-time build)
  }
  try {
    await fs.rename(tempPath, realPath);
  } catch (err) {
    // Rename failed — try to restore old back
    try { await fs.rename(oldPath, realPath); } catch {}
    throw err;
  }
  // Preserve quirks.jsonl & friends (the temp store contains only Lance data),
  // then clean up the old directory best-effort.
  await preserveStoreArtifacts(oldPath, realPath);
  fs.rm(oldPath, { recursive: true, force: true }).catch(() => {});
}

/**
 * Synthetic filePath prefix for quirk chunks — mirrors QUIRK_FILE_PREFIX in
 * `quirks/quirk-store.ts` (kept local to avoid inverting the module dependency).
 */
const QUIRK_FILE_PREFIX = "quirk:";

/**
 * SQL predicate matching every stored form of `filePath`.
 *
 * Workspace files are stored with workspace-relative paths
 * (`normalizeFilePath(..., workspaceDir)`), which is a no-op for a value that
 * is already relative → exact match.
 *
 * Quirk chunks use the synthetic path `quirk:<id>`, which older versions
 * resolved against the cwd of the WRITING process — the same quirk could exist
 * as the raw form (stored raw since 2026-09-22) and as one or more
 * `<cwd>/`-prefixed legacy forms. Match the raw form plus any
 * directory-prefixed variant via suffix LIKE (quirk ids are uuids — no LIKE
 * metacharacters).
 *
 * @param filePath     - Path to match; absolute or workspace-relative.
 * @param workspaceDir - Workspace root used to relativise absolute paths.
 */
function buildFilePathMatch(filePath: string, workspaceDir: string): string {
  // Quirk detection by BASENAME so callers may pass the raw synthetic path or
  // any legacy cwd-prefixed absolute form — both resolve to the same match.
  const base = path.basename(filePath);
  if (base.startsWith(QUIRK_FILE_PREFIX)) {
    const escBase = base.replace(/'/g, "''");
    // canonical raw form + every directory-prefixed variant (quirk ids are
    // uuids — no LIKE metacharacters; paths never contain quotes unescaped)
    return `(filePath = '${escBase}' OR filePath LIKE '%/${escBase}')`;
  }
  // Case-insensitive on purpose: Windows paths reach the store in more than one
  // spelling (`c:/Daten/...` from a watcher event vs `C:/Daten/...` from
  // path.resolve), and a case-sensitive delete leaves the other spelling behind
  // forever - that is how 262 files ended up stored twice.
  const relative = normalizeFilePath(filePath, workspaceDir);
  const absolute = legacyAbsoluteKey(relative, workspaceDir);
  const variants = [...new Set([relative, absolute])]
    .map((variant) => `lower(filePath) = lower('${variant.replace(/'/g, "''")}')`);
  return `(${variants.join(" OR ")})`;
}

/** Internal row shape stored in the LanceDB table. */
interface ChunkRow {
  id: string;
  content: string;
  description: string;
  embedding: number[];
  filePath: string;
  startLine: number;
  endLine: number;
  language: string;
  kind: string;
  role: string;
  quirkType: string;
  tags: string;
}

/**
 * A single file's chunk payload for a bulk store write.
 * `dedup: true` removes prior-revision rows for the same file path that are
 * not part of this write; `dedup: false` appends only (safe when writing into
 * a freshly-created store where no rows can collide).
 */
export interface BulkChunkWrite {
  chunks: Chunk[];
  dedup: boolean;
}

/**
 * A LanceDB-backed vector store with persistent on-disk storage, vector search,
 * and chunk metadata queries. Supports automatic corruption recovery by falling
 * back to prior table versions or dropping and rebuilding the table.
 */
export class LanceDbStore implements ChunkBrowseStore {
  private dbPath: string;
  private readonly vectorDimension: number;
  private db: Connection | null = null;
  private table: Table | null = null;
  private tableInit: Promise<Table> | null = null;
  private writeLock = Promise.resolve<void>(void 0);
  /**
   * Memoized once-per-process index-metric repair. Stores built by versions
   * before the cosine search switch carry an IVF index trained with the
   * default L2 metric, which makes every cosine query log
   * "Requested metric Cosine is incompatible with index metric L2" and fall
   * back to brute-force. This repairs that stale index on first search.
   */
  private indexRepairPromise: Promise<void> | null = null;
  /** Consecutive failed repair attempts — bounded so a broken store cannot retrain forever. */
  private indexRepairFailures = 0;
  /**
   * Actual dimension of the `embedding` column in the opened table. Read from
   * the schema on first table access and used to validate writes/searches —
   * the constructor's `vectorDimension` describes what the caller *expects*,
   * which can drift from the store when the embedding model changes.
   */
  private knownDimension: number | null = null;

  /**
   * Execute an async function under an exclusive write lock.
   *
   * All write operations (addChunks, deleteByFilePath, optimize, tryRepair) must
   * go through this helper to prevent concurrent LanceDB transactions from
   * conflicting (e.g. Append vs Restore, which produces the "Incompatible
   * transaction" error).
   *
   * The lock is a Promise chain: each caller chains onto `this.writeLock` and
   * sets it to a new promise that resolves only when its operation finishes
   * (or throws).  This guarantees FIFO serialization without any busy-waiting
   * or timers.
   *
   * @param fn - The async function to execute under the lock.
   * @returns The result of `fn`.
   */
  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLock;
    let release: () => void = () => {};
    this.writeLock = new Promise<void>((resolve) => { release = resolve; });
    await prev;
    try {
      return await fn();
    } catch (err) {
      // Cross-process transient conflict (e.g. CLI vs plugin):
      // wait briefly and retry once, still under the same lock hold.
      if (isTransientConflictError(err)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return await fn();
      }
      throw err;
    } finally {
      release();
    }
  }

  /**
   * @param dbPath - Filesystem path to the LanceDB database directory.
   * @param vectorDimension - Dimension of the embedding vectors. Default: 384.
   */
  /**
   * @param dbPath         - LanceDB directory (or `memory://`).
   * @param vectorDimension - Expected embedding dimension.
   * @param workspaceDir   - Workspace root used to relativise `filePath` keys.
   *   Keys are persisted workspace-relative (see `normalizeFilePath`) so the
   *   store stays valid when the checkout moves between machines.
   */
  constructor(
    dbPath: string,
    vectorDimension: number = 384,
    private readonly workspaceDir: string = process.cwd(),
    private readonly options: LanceDbStoreOptions = {},
  ) {
    this.dbPath = dbPath;
    this.vectorDimension = vectorDimension;
  }

  private async getDb(): Promise<Connection> {
    if (!this.db) {
      // Pass an explicit Session so the native caches are BOUNDED. Without a
      // session the SDK defaults apply (6 GiB index cache + 1 GiB metadata
      // cache) and they grow inside the host process — the OpenCode server.
      const indexBytes = this.options.indexCacheSizeBytes ?? DEFAULT_INDEX_CACHE_BYTES;
      const metadataBytes = this.options.metadataCacheSizeBytes ?? DEFAULT_METADATA_CACHE_BYTES;
      let session: InstanceType<typeof lancedb.Session> | undefined;
      try {
        session = new lancedb.Session(BigInt(indexBytes), BigInt(metadataBytes));
      } catch {
        // Very old native binding without Session support — connect unbounded.
        session = undefined;
      }
      this.db = await lancedb.connect(this.dbPath, undefined, session);
    }
    return this.db;
  }

  private async getTable(): Promise<Table> {
    if (this.table) return this.table;

    if (this.tableInit) return this.tableInit;

    this.tableInit = this.initTable();
    try {
      return await this.tableInit;
    } finally {
      this.tableInit = null;
    }
  }

  private async initTable(): Promise<Table> {
    const db = await this.getDb();
    const tableNames = await db.tableNames();

    if (tableNames.includes(TABLE_NAME)) {
      this.table = await db.openTable(TABLE_NAME);
      await this.cacheTableDimension(this.table);
      if (await this.tableHasDescriptionColumn()) {
        await this.migrateNewColumns();
        return this.table;
      }
      // Schema missing 'description' column -- try to add it gracefully first.
      try {
        await this.table.addColumns([{ name: "description", valueSql: "''" }]);
        console.warn("[lancedb] Added missing 'description' column to existing table.");
        await this.migrateNewColumns();
        return this.table;
      } catch {
        console.warn(
          "[lancedb] Could not auto-add missing 'description' column. " +
          "Run 'opencode-rag index --force' to rebuild the index with the correct schema."
        );
        // Fall through to drop + recreate below
      }
      try {
        const oldCount = await this.table.countRows();
        if (oldCount > 0) {
          console.warn(
            `[lancedb] Dropping table with ${oldCount} rows — schema missing 'description' column. ` +
            `Clearing manifest so index will rebuild.`
          );
          try {
            const manifestPath = manifestPathFor(this.dbPath);
            await fs.unlink(manifestPath).catch(() => {});
          } catch {
            // manifest not found or permission error — pipeline will detect the mismatch
          }
        }
      } catch {
      }
      await db.dropTable(TABLE_NAME).catch(() => {});
      this.table = null;
    }

    const seedRow: ChunkRow = {
      id: "__seed__",
      content: "",
      description: "",
      embedding: new Array(this.vectorDimension).fill(0),
      filePath: "",
      startLine: 0,
      endLine: 0,
      language: "",
      kind: "",
      role: "",
      quirkType: "",
      tags: "",
    };

    this.table = await db.createTable({
      name: TABLE_NAME,
      data: [seedRow] as unknown as Record<string, unknown>[],
      mode: "overwrite",
    });
    this.knownDimension = this.vectorDimension;

    const deleted = await this.table.delete('id = "__seed__"');
    if (deleted === undefined) {
      // LanceDB may not return a count; try a direct query to verify
      const leftover = await this.table.query().filter('id = "__seed__"').limit(1).toArray();
      if (leftover.length > 0) {
        console.warn("[lancedb] WARNING: seed row still present — filtering in search");
      }
    }

    return this.table;
  }

  private async tableHasDescriptionColumn(): Promise<boolean> {
    try {
      const schema = await this.table!.schema();
      return schema.fields.some((f: { name: string }) => f.name === "description");
    } catch {
      return false;
    }
  }

  /**
   * Read and cache the actual fixed-size dimension of the `embedding` column.
   * Called whenever the table is (re)opened so write/search validation uses
   * the store's real schema instead of the constructor's expectation.
   */
  private async cacheTableDimension(table: Table): Promise<number | undefined> {
    if (this.knownDimension !== null) return this.knownDimension;
    try {
      const schema = await table.schema();
      const dim = extractEmbeddingDimension(schema.fields);
      if (dim !== undefined) this.knownDimension = dim;
      return dim;
    } catch {
      return undefined;
    }
  }

  /**
   * Return the actual embedding dimension of the store's vector column, or
   * `undefined` when no table exists yet. Never creates the table.
   */
  async getVectorDimension(): Promise<number | undefined> {
    if (this.knownDimension !== null) return this.knownDimension;
    try {
      const db = await this.getDb();
      const tableNames = await db.tableNames();
      if (!tableNames.includes(TABLE_NAME)) return undefined;
      const table = await this.getTable();
      return await this.cacheTableDimension(table);
    } catch {
      return undefined;
    }
  }

  /**
   * Fail loudly when rows carry embeddings whose length differs from the
   * store's vector column. LanceDB would silently pad/truncate them instead,
   * leaving rows that no query can match.
   */
  private assertEmbeddingDimensions(rows: ChunkRow[]): void {
    const storeDim = this.knownDimension;
    if (storeDim === null) return;
    for (const row of rows) {
      if (row.embedding.length !== storeDim) {
        throw new DimensionMismatchError(storeDim, row.embedding.length);
      }
    }
  }

  private async hasColumn(name: string): Promise<boolean> {
    try {
      const schema = await this.table!.schema();
      return schema.fields.some((f: { name: string }) => f.name === name);
    } catch {
      return false;
    }
  }

  /** Add kind/role/quirkType/tags columns if missing from an existing table. */
  private async migrateNewColumns(): Promise<void> {
    const missing: { name: string; valueSql: string }[] = [];
    for (const col of ["kind", "role", "quirkType", "tags"]) {
      if (!(await this.hasColumn(col))) {
        missing.push({ name: col, valueSql: "''" });
      }
    }
    if (missing.length > 0) {
      try {
        await this.table!.addColumns(missing);
        console.warn(`[lancedb] Added missing columns: ${missing.map((c) => c.name).join(", ")}`);
      } catch {
        console.warn(
          "[lancedb] Could not auto-add missing columns. " +
          "Run 'opencode-rag index --force' to rebuild the index with the correct schema."
        );
        return;
      }
    }
    await this.ensureColumnsNullable(["kind", "role", "quirkType", "tags"]);
  }

  /**
   * Ensure that kind/quirkType/tags columns are nullable so that queries
   * with WHERE clauses on these columns do not panic on old fragments
   * written before the columns existed.
   */
  private async ensureColumnsNullable(columns: string[]): Promise<void> {
    for (const col of columns) {
      if (!(await this.hasColumn(col))) continue;
      try {
        const schema = await this.table!.schema();
        const field = schema.fields.find(
          (f: { name: string; nullable?: boolean }) => f.name === col,
        );
        if (field && field.nullable === false) {
          await this.table!.alterColumns([{ path: col, nullable: true }]);
          console.warn(`[lancedb] Made column '${col}' nullable to avoid null-fragment panics.`);
        }
      } catch {
        console.warn(`[lancedb] Could not alter nullability of column '${col}'.`);
      }
    }
  }

  /**
   * Store chunks in the LanceDB table. New rows are inserted first, then
   * old rows for the same file that are not part of this write are removed
   * in a single delete per file. This ensures no data is lost if the process
   * aborts between insert and cleanup. Automatically attempts repair on
   * corruption errors.
   *
   * When `options.dedup` is `false` the cleanup step is skipped entirely —
   * a pure append. Use this when writing into a store that provably has no
   * prior rows for these files (e.g. a freshly-created rebuild store).
   *
   * @param chunks - The chunks to add.
   * @param options - Optional write options (`dedup`, default `true`).
   */
  async addChunks(chunks: Chunk[], options?: { dedup?: boolean }): Promise<void> {
    if (chunks.length === 0) return;
    const dedup = options?.dedup ?? true;
    await this.withWriteLock(async () => {
      try {
        await this.addChunksInternal(chunks, dedup);
      } catch (err) {
        if (isCorruptionError(err) && await this.tryRepair()) {
          await this.addChunksInternal(chunks, dedup);
          return;
        }
        throw err;
      }
    });
  }

  /**
   * Store chunks for many files in a single transaction: one `table.add`
   * across all items, then one `table.delete` per item that needs dedup.
   * This collapses what used to be a per-file add + per-startLine deletes
   * (K+2 LanceDB versions per file) into ~1 + M versions per batch.
   *
   * @param items - Per-file chunk payloads with their dedup flags.
   */
  async addChunksBulk(items: BulkChunkWrite[]): Promise<void> {
    const active = items.filter((item) => item.chunks.length > 0);
    if (active.length === 0) return;
    await this.withWriteLock(async () => {
      try {
        await this.addChunksBulkInternal(active);
      } catch (err) {
        if (isCorruptionError(err) && await this.tryRepair()) {
          await this.addChunksBulkInternal(active);
          return;
        }
        throw err;
      }
    });
  }

  /** Map a chunk to its internal row shape, or null if it has no embedding. */
  private chunkToRow(c: Chunk): ChunkRow | null {
    if (!c.embedding || c.embedding.length === 0) return null;
    return {
      id: c.id,
      content: c.content,
      description: c.description ?? "",
      embedding: l2Normalize(c.embedding),
      // Synthetic quirk ids stay RAW: resolving them keyed quirk rows by the
      // cwd of whichever process wrote them (plugin vs CLI), producing
      // cross-cwd duplicates that a cwd-normalized delete could not remove.
      filePath: c.metadata.filePath.startsWith(QUIRK_FILE_PREFIX)
        ? c.metadata.filePath
        : normalizeFilePath(c.metadata.filePath, this.workspaceDir),
      startLine: c.metadata.startLine,
      endLine: c.metadata.endLine,
      language: c.metadata.language,
      kind: c.metadata.kind ?? "",
      role: c.metadata.role ?? "",
      quirkType: c.metadata.quirkType ?? "",
      tags: c.metadata.tags ? JSON.stringify(c.metadata.tags) : "",
    };
  }

  /** Group new rows by file path for dedup deletes. */
  private rowsByFilePath(rows: ChunkRow[]): Map<string, string[]> {
    const byFile = new Map<string, string[]>();
    for (const row of rows) {
      const ids = byFile.get(row.filePath);
      if (ids) {
        ids.push(row.id);
      } else {
        byFile.set(row.filePath, [row.id]);
      }
    }
    return byFile;
  }

  private async addChunksInternal(chunks: Chunk[], dedup = true): Promise<void> {
    const table = await this.getTable();
    const rows = chunks
      .map((c) => this.chunkToRow(c))
      .filter((r): r is ChunkRow => r !== null);

    if (rows.length === 0) return;

    this.assertEmbeddingDimensions(rows);

    // Quirk rows: wipe every stored form of this synthetic path FIRST — raw,
    // legacy cwd-prefixed variants, and prior same-id rows (the NOT IN dedup
    // below cannot remove same-id rows). Safe: quirks.jsonl is the source of
    // truth and reconcileQuirks re-restores if we crash between delete+add.
    for (const p of new Set(rows.filter((r) => r.filePath.startsWith(QUIRK_FILE_PREFIX)).map((r) => r.filePath))) {
      await table.delete(buildFilePathMatch(p, this.workspaceDir));
    }

    // INSERT FIRST: data is safely stored before any delete
    await table.add(rows as unknown as Record<string, unknown>[]);

    if (!dedup) return;

    // THEN DEDUP: one delete per file removes prior-revision rows at the
    // same (filePath, startLine) positions AND stale startLines, while the
    // NOT IN clause preserves the newly inserted rows (so multiple new IDs
    // sharing a startLine never delete each other).  Insert-first ordering
    // keeps an abort between insert and delete from losing data.
    // Quirk paths are skipped — they were fully cleaned above.
    const byFile = this.rowsByFilePath(rows);
    // NOT IN every id written by this call, not just the group's: two spellings
    // of the same file can land in one batch, and a per-group list would let the
    // first delete wipe the second group's freshly inserted rows.
    const allIds = rows.map((row) => `'${row.id.replace(/'/g, "''")}'`).join(", ");
    for (const filePath of byFile.keys()) {
      if (filePath.startsWith(QUIRK_FILE_PREFIX)) continue;
      await table.delete(`${buildFilePathMatch(filePath, this.workspaceDir)} AND id NOT IN (${allIds})`);
    }
  }

  private async addChunksBulkInternal(items: BulkChunkWrite[]): Promise<void> {
    const table = await this.getTable();
    const allRows: ChunkRow[] = [];
    // Ids whose files participate in dedup (rows from items with dedup: true).
    const dedupIds = new Set<string>();

    for (const item of items) {
      const rows = item.chunks
        .map((c) => this.chunkToRow(c))
        .filter((r): r is ChunkRow => r !== null);
      if (rows.length === 0) continue;
      allRows.push(...rows);
      if (item.dedup) {
        for (const row of rows) dedupIds.add(row.id);
      }
    }

    if (allRows.length === 0) return;

    this.assertEmbeddingDimensions(allRows);

    // Quirk rows: wipe every stored form first (see addChunksInternal).
    for (const p of new Set(allRows.filter((r) => r.filePath.startsWith(QUIRK_FILE_PREFIX)).map((r) => r.filePath))) {
      await table.delete(buildFilePathMatch(p, this.workspaceDir));
    }

    // INSERT FIRST, then per-file dedup — in bounded slices. A single add of
    // every chunk in a big pass used to materialize the whole batch (content
    // + description + embedding per row) and one NOT IN () list with every
    // id; slicing bounds the JS array, the Arrow buffer and the SQL string.
    for (let start = 0; start < allRows.length; start += MAX_BULK_ADD_ROWS) {
      const slice = allRows.slice(start, start + MAX_BULK_ADD_ROWS);
      await table.add(slice as unknown as Record<string, unknown>[]);

      const sliceIds = slice.map((row) => `'${row.id.replace(/'/g, "''")}'`).join(", ");
      for (const [filePath, ids] of this.rowsByFilePath(slice)) {
        if (filePath.startsWith(QUIRK_FILE_PREFIX)) continue;
        // Dedup only files that came from a dedup item; insert-only items
        // (fresh rebuilds) must never trigger deletes.
        if (!ids.some((id) => dedupIds.has(id))) continue;
        await table.delete(`${buildFilePathMatch(filePath, this.workspaceDir)} AND id NOT IN (${sliceIds})`);
      }
    }
  }

  /**
   * Perform ANN (approximate nearest neighbor) search using LanceDB's native vector index.
   * Returns results scored as cosine similarity (0-1). Falls back to repair on corruption.
   * @param embedding - The query embedding vector.
   * @param topK - Maximum number of results to return.
   * @returns An array of search results sorted by descending score.
   */
  async search(embedding: number[], topK: number): Promise<SearchResult[]> {
    return this.searchWithFilter(embedding, topK);
  }

  async searchWithFilter(embedding: number[], topK: number, filter?: MetadataFilter): Promise<SearchResult[]> {
    try {
      // Guard against dimension mismatch BEFORE the native call — LanceDB
      // throws a cryptic "No vector column found to match with the query
      // vector dimension" error. Compare against the table's *actual* column
      // dimension, not the constructor's expectation: a store built by a
      // different embedding model has a mismatching schema even when the
      // handle was constructed with the current model's dimension.
      const storeDimension = (await this.getVectorDimension()) ?? this.vectorDimension;
      if (embedding.length !== storeDimension) {
        if (storeDimension !== this.vectorDimension) {
          console.warn(
            `[lancedb] Store vector column is ${storeDimension}-dimensional but this handle expects ` +
            `${this.vectorDimension} — the index was built with a different embedding model. ` +
            "Rebuild it with 'opencode-rag index --force' (a plain 'opencode-rag index' also rebuilds automatically).",
          );
        } else {
          console.warn(
            `[lancedb] searchWithFilter: query embedding dimension ${embedding.length} != store dimension ${storeDimension} — returning empty`,
          );
        }
        return [];
      }
      return await this.searchInternal(embedding, topK, filter);
    } catch (err) {
      if (isCorruptionError(err)) {
        const repaired = await this.withWriteLock(() => this.tryRepair());
        if (repaired) {
          return this.searchInternal(embedding, topK, filter);
        }
        console.warn(`[lancedb] searchWithFilter: repair failed: ${(err as Error).message}`);
        return [];
      }
      // Never silently mask non-corruption failures as "no results" —
      // that hides provider outages and store bugs from every caller.
      console.warn(`[lancedb] searchWithFilter failed (returning []): ${(err as Error).message}`);
      return [];
    }
  }

  private rowToSearchResult(row: Record<string, unknown>): SearchResult {
    let tags: string[] | undefined;
    try {
      const raw = row.tags as string;
      if (raw) tags = JSON.parse(raw) as string[];
    } catch {
      tags = undefined;
    }
    return {
      score: Math.min(1, Math.max(0, 1 - ((row._distance as number) ?? 0) / 2)),
      chunk: {
        id: row.id as string,
        content: row.content as string,
        description: (row.description as string) ?? "",
        metadata: {
          filePath: resolveStoredPath(row.filePath as string, this.workspaceDir),
          startLine: row.startLine as number,
          endLine: row.endLine as number,
          language: row.language as string,
          kind: (row.kind as string) || undefined,
          role: row.role === "source" || row.role === "test" || row.role === "doc" ? (row.role as Chunk["metadata"]["role"]) : undefined,
          quirkType: (row.quirkType as string) || undefined,
          tags,
        },
      },
    };
  }

  /**
   * List all distinct file paths stored in the index, along with their language and chunk count.
   * @returns An array of file summaries sorted by file path.
   */
  async listFiles(): Promise<{ filePath: string; language: string; chunkCount: number }[]> {
    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      const count = await table.countRows();
      if (count === 0) return [];

      // Page through the table instead of materializing every row at once:
      // the store can hold hundreds of thousands of chunks and this runs on
      // the status/read paths.
      const fileMap = new Map<string, { language: string; chunkCount: number }>();
      for (let offset = 0; offset < count; offset += SWEEP_PAGE_ROWS) {
        const rows = await table.query()
          .select(["filePath", "language"])
          .offset(offset)
          .limit(SWEEP_PAGE_ROWS)
          .toArray();
        if (rows.length === 0) break;
        for (const row of rows) {
          const filePath = row.filePath as string;
          const language = row.language as string;
          const existing = fileMap.get(filePath);
          if (existing) {
            existing.chunkCount++;
          } else {
            fileMap.set(filePath, { language, chunkCount: 1 });
          }
        }
      }
      return Array.from(fileMap.entries())
        .map(([filePath, info]) => ({ filePath, ...info }))
        .sort((a, b) => a.filePath.localeCompare(b.filePath));
    });
  }

  /**
   * Retrieve all chunks for a specific file path, sorted by start line.
   * @param filePath - The file path to query.
   * @returns An array of chunks for that file.
   */
  async getChunksByFilePath(filePath: string): Promise<Chunk[]> {
    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      const rows = await table.query()
        .select(QUERY_COLUMNS)
        .where(buildFilePathMatch(filePath, this.workspaceDir))
        .toArray();

      return rows
        .map((row: Record<string, unknown>) => {
          let tags: string[] | undefined;
          try {
            const raw = row.tags as string;
            if (raw) tags = JSON.parse(raw) as string[];
          } catch {
            tags = undefined;
          }
          return {
            id: row.id as string,
            content: row.content as string,
            description: (row.description as string) ?? "",
            metadata: {
              filePath: resolveStoredPath(row.filePath as string, this.workspaceDir),
              startLine: row.startLine as number,
              endLine: row.endLine as number,
              language: row.language as string,
              kind: (row.kind as string) || undefined,
              role: row.role === "source" || row.role === "test" || row.role === "doc" ? (row.role as Chunk["metadata"]["role"]) : undefined,
              quirkType: (row.quirkType as string) || undefined,
              tags,
            },
          };
        })
        .sort((a, b) => a.metadata.startLine - b.metadata.startLine);
    });
  }

  /**
   * Retrieve a paginated list of all chunks without embeddings.
   * @param offset - Number of rows to skip (for pagination).
   * @param limit - Maximum number of rows to return.
   * @returns An array of chunk summaries.
   */
  async getChunks(offset: number, limit: number): Promise<ChunkSummary[]> {
    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      const rows = await table.query()
        .select(QUERY_COLUMNS)
        .offset(offset)
        .limit(limit)
        .toArray();

      return rows.map((row: Record<string, unknown>) => ({
        id: row.id as string,
        filePath: row.filePath as string,
        language: row.language as string,
        startLine: row.startLine as number,
        endLine: row.endLine as number,
        content: row.content as string,
        description: (row.description as string) ?? "",
        kind: (row.kind as string) ?? "",
        role: (row.role as string) ?? "",
        quirkType: (row.quirkType as string) ?? "",
        tags: (row.tags as string) ?? "",
      }));
    });
  }

  /**
   * Retrieve a paginated list of chunks without embeddings, with optional
   * language and file-path filters pushed into the SQL WHERE clause.
   *
   * @param offset - Number of rows to skip (for pagination).
   * @param limit - Maximum number of rows to return.
   * @param lang - Optional exact language filter.
   * @param filePrefix - Optional filePath prefix filter.
   * @returns The page of chunks plus the total count of matching rows.
   */
  async getChunksFiltered(
    offset: number,
    limit: number,
    lang?: string,
    filePrefix?: string,
  ): Promise<{ chunks: ChunkSummary[]; total: number }> {
    const conditions: string[] = [];
    if (lang) conditions.push(`language = '${lang.replace(/'/g, "''")}'`);
    if (filePrefix) {
      // Search results carry absolute paths; the column holds relative keys.
      const [keyPrefix] = toKeyPatterns([filePrefix], this.workspaceDir);
      conditions.push(`filePath LIKE '${keyPrefix!.replace(/'/g, "''")}%'`);
    }
    const where = conditions.length > 0 ? conditions.join(" AND ") : undefined;

    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      let query = table.query().select(QUERY_COLUMNS);
      let countQuery = table.query().select(["id"]);
      if (where) {
        query = query.where(where);
        countQuery = countQuery.where(where);
      }
      const [rows, countRows] = await Promise.all([
        query.offset(Math.max(0, offset)).limit(Math.max(1, Math.min(limit, 1000))).toArray(),
        countQuery.toArray(),
      ]);
      return {
        chunks: rows.map((row: Record<string, unknown>) => ({
          id: row.id as string,
          filePath: row.filePath as string,
          language: row.language as string,
          startLine: row.startLine as number,
          endLine: row.endLine as number,
          content: row.content as string,
          description: (row.description as string) ?? "",
          kind: (row.kind as string) ?? "",
        role: (row.role as string) ?? "",
          quirkType: (row.quirkType as string) ?? "",
          tags: (row.tags as string) ?? "",
        })),
        total: countRows.length,
      };
    });
  }

  /** Look up a single chunk by its ID. Returns undefined when not found. */
  async getChunkById(id: string): Promise<ChunkSummary | undefined> {
    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      const rows = await table.query()
        .select(QUERY_COLUMNS)
        .where(`id = '${id.replace(/'/g, "''")}'`)
        .limit(1)
        .toArray();
      const row = rows[0] as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return {
        id: row.id as string,
        filePath: row.filePath as string,
        language: row.language as string,
        startLine: row.startLine as number,
        endLine: row.endLine as number,
        content: row.content as string,
        description: (row.description as string) ?? "",
        kind: (row.kind as string) ?? "",
        role: (row.role as string) ?? "",
        quirkType: (row.quirkType as string) ?? "",
        tags: (row.tags as string) ?? "",
      };
    });
  }

  /** Fetch chunks by their IDs (for the compare view). Bounded to 100 ids. */
  async getChunksByIds(ids: string[]): Promise<ChunkSummary[]> {
    const bounded = ids.slice(0, 100);
    if (bounded.length === 0) return [];
    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      const idList = bounded.map((id) => `'${id.replace(/'/g, "''")}'`).join(", ");
      const rows = await table.query()
        .select(QUERY_COLUMNS)
        .where(`id IN (${idList})`)
        .toArray();
      return rows.map((row: Record<string, unknown>) => ({
        id: row.id as string,
        filePath: row.filePath as string,
        language: row.language as string,
        startLine: row.startLine as number,
        endLine: row.endLine as number,
        content: row.content as string,
        description: (row.description as string) ?? "",
        kind: (row.kind as string) ?? "",
        role: (row.role as string) ?? "",
        quirkType: (row.quirkType as string) ?? "",
        tags: (row.tags as string) ?? "",
      }));
    });
  }

  /**
   * Fetch chunks with their embedding vectors included (for embedding projection).
   * @param limit - Maximum number of rows to return.
   * @returns Array of { id, filePath, language, startLine, endLine, description, embedding }.
   */
  async getChunksWithEmbeddings(limit: number): Promise<{ id: string; filePath: string; language: string; startLine: number; endLine: number; description: string; embedding: number[] }[]> {
    return this.withCorruptionRecovery(async () => {
      const table = await this.getTable();
      const rows = await table.query()
        .select([...QUERY_COLUMNS, "embedding"])
        .limit(limit)
        .toArray();
      return rows
        .filter((r: Record<string, unknown>) => r.embedding && typeof r.embedding === "object")
        .map((row: Record<string, unknown>) => ({
          id: row.id as string,
          filePath: row.filePath as string,
          language: row.language as string,
          startLine: row.startLine as number,
          endLine: row.endLine as number,
          description: (row.description as string) ?? "",
          embedding: Array.from(row.embedding as Iterable<number>),
        }));
    });
  }

  /**
   * Perform ANN search internally, returning results scored as cosine similarity (0-1).
   * This method is called by `search()` and handles the actual query logic.
   * @param embedding - The query embedding vector.
   * @param topK - The number of top results to return.
   * @returns An array of search results with scores.
   */
  private async searchInternal(embedding: number[], topK: number, filter?: MetadataFilter): Promise<SearchResult[]> {
    const db = await this.getDb();
    const tableNames = await db.tableNames();
    if (!tableNames.includes(TABLE_NAME)) return [];

    const table = await this.getTable();
    const count = await table.countRows();
    if (count === 0) return [];

    // One-time per-process repair: drop any stale L2 index so the cosine query
    // below doesn't log "Requested metric Cosine is incompatible" and degrade
    // to brute-force. Await it so the repair completes before this search.
    await this.withWriteLock(() => this.ensureCosineIndex());

    const keyFilter = filter?.pathPatterns?.length
      ? { ...filter, pathPatterns: toKeyPatterns(filter.pathPatterns, this.workspaceDir) }
      : filter;
    const whereClause = buildWhereClause(keyFilter);

    let results: Record<string, unknown>[];
    try {
      // Project only the columns the result objects need: `vectorSearch`
      // returns every column including `embedding` (16 KB/row at 4096 dims)
      // that rowToSearchResult never reads.
      let query = table
        .vectorSearch(l2Normalize(embedding))
        .distanceType("cosine")
        .select([...QUERY_COLUMNS, "_distance"]);
      if (whereClause) query = query.where(whereClause);
      results = await query.limit(topK).toArray() as Record<string, unknown>[];
    } catch (err) {
      if (err instanceof Error && err.message.includes("non-nullable") && filter) {
        const fallbackQuery = table
          .vectorSearch(l2Normalize(embedding))
          .distanceType("cosine")
          .select([...QUERY_COLUMNS, "_distance"]);
        const rawResults = await fallbackQuery.limit(topK * 5).toArray() as Record<string, unknown>[];
        return rawResults
          .map((row: Record<string, unknown>) => this.rowToSearchResult(row))
          .filter((r: SearchResult) => r.chunk.id !== "__seed__")
          .filter((r: SearchResult) => matchesFilterLocal(
            { ...r.chunk, metadata: { ...r.chunk.metadata, filePath: normalizeFilePath(r.chunk.metadata.filePath, this.workspaceDir) } },
            keyFilter,
          ))
          .slice(0, topK);
      }
      throw err;
    }

    return results
      .map((row: Record<string, unknown>) => this.rowToSearchResult(row))
      .filter((r: SearchResult) => r.chunk.id !== "__seed__");
  }

  /**
   * Return the total number of chunks stored in the table.
   * Guarded by a 30s timeout — returns 0 if the store is unresponsive
   * (e.g. corrupted version-manifest accumulation) so the pipeline can
   * proceed with a fresh index instead of hanging forever.
   * @returns The chunk count, or 0 if the table does not exist or times out.
   */
  async count(): Promise<number> {
    try {
      const db = await this.getDb();
      const tableNames = await db.tableNames();
      if (!tableNames.includes(TABLE_NAME)) return 0;

      const table = await this.getTable();
      const COUNT_TIMEOUT_MS = 30_000;
      // Attach a no-op catch to the race loser so a late rejection (after the
      // timeout resolved `null`) cannot become an unhandled rejection.
      const countPromise = table.countRows().catch(() => 0);
      const result = await Promise.race([
        countPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), COUNT_TIMEOUT_MS)),
      ]);
      if (result === null) {
        console.warn(`[lancedb] count() timed out after ${COUNT_TIMEOUT_MS / 1000}s — treating store as empty.`);
        return 0;
      }
      return result;
    } catch {
      return 0;
    }
  }

  /**
   * Ensure the ANN index on the `embedding` column uses the cosine metric,
   * matching the `distanceType` requested by searchInternal.
   *
   * Older stores built the IVF index with the ivfFlat default (L2), so every
   * cosine query hit "Requested metric Cosine is incompatible with index
   * metric L2" and silently fell back to brute-force O(N) scans. This lazily
   * replaces such an index with a cosine one — once per process.
   *
   * Callers must hold the write lock (searchInternal wraps the call in
   * withWriteLock; optimize runs under it already).
   */
  private ensureCosineIndex(warn?: StoreWarn): Promise<void> {
    // `vectorStore.lancedb.buildIndex: false` opts out of IVF maintenance
    // entirely: brute-force scans are slower but keep native memory flat
    // (no KMeans training pass over the vector column).
    if (this.options.buildIndex === false) return Promise.resolve();
    if (!this.indexRepairPromise) {
      this.indexRepairPromise = this.repairIndexMetricOnce(warn);
    }
    return this.indexRepairPromise;
  }

  /**
   * Perform a single index-metric repair pass. Skips stores that have no
   * index and fewer than `MIN_ROWS_FOR_IVF_INDEX` rows (brute-force is
   * optimal there, and an IVF index would only trip Lance's "dataset is too
   * small" KMeans warning). Uses a
   * single `createIndex` with `replace: true` — a dropIndex + createIndex
   * sequence races in LanceDB ("Retryable commit conflict") and leaves the
   * stale index in place. On failure the memo is cleared so the next
   * search/optimize retries.
   */
  private async repairIndexMetricOnce(warn?: StoreWarn): Promise<void> {
    const report = (message: string): void => {
      (warn ?? console.warn)(message);
    };

    try {
      // Guard against a store that never converges: each failed createIndex
      // leaves a new index-version directory behind. Empty directories are
      // the husks of already-pruned versions and are harmless — only
      // versions that still carry index files count (see countIndexVersionDirs).
      const activeVersions = this.dbPath.startsWith("memory://")
        ? 0
        : countIndexVersionDirs(path.join(this.dbPath, TABLE_NAME + ".lance"), { withFiles: true });
      if (activeVersions > MAX_STALE_INDEX_VERSIONS) {
        report(
          `[lancedb] ${activeVersions} active index versions detected in ${this.dbPath} — ` +
          `index rebuild skipped to avoid retrain churn. The store cannot converge; ` +
          `delete the rag_db directory and re-index.`,
        );
        // Resolve the memo so no further attempts run this process.
        return;
      }

      const table = await this.getTable();
      const count = await table.countRows().catch(() => 0);
      const indices = await table.listIndices();
      const vecIndex = indices.find((i) => i.columns.includes("embedding"));
      const idxName = vecIndex?.name ?? "embedding_idx";
      // indexStats throws when the registered index points at files that no
      // longer exist (a dangling `_indices/<uuid>` after a prune, or a
      // half-written build). Such an index is unusable and must be rebuilt -
      // aborting here would leave every search on the brute-force path for the
      // whole process lifetime. `undefined` without a throw just means "no
      // index yet" and stays on the old path.
      let unreadable = false;
      const stats = await table.indexStats(idxName).catch(() => {
        unreadable = true;
        return undefined;
      });
      if (unreadable) report(`[lancedb] index '${idxName}' is unreadable - rebuilding it`);
      if (stats?.distanceType === "cosine") return; // already healthy
      if (!unreadable && count < MIN_ROWS_FOR_IVF_INDEX) return; // small store — brute-force is optimal, and IVF would only trip Lance's "too small for a meaningful index" KMeans warning

      const numPartitions = Math.max(16, Math.min(256, Math.floor(count / 256)));
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await table.createIndex("embedding", {
            config: lancedb.Index.ivfFlat({ numPartitions, distanceType: "cosine" }),
            replace: true,
            name: idxName,
            // Wait for the commit so the repair is deterministic and cannot
            // race a background index-creation from another process.
            waitTimeoutSeconds: 120,
          } as never);
          // Verify the index actually registered. On a store whose index
          // commits never register, createIndex can return successfully
          // while leaving the table without a visible index — the failure
          // mode that caused constant retraining and "partition N is empty,
          // skipping" warning spam. Detect it and stop retraining.
          const verify = await table.indexStats(idxName).catch(() => undefined);
          if (!verify || verify.distanceType !== "cosine") {
            throw new Error(
              `index build did not register (store cannot converge) — ` +
              `delete the rag_db directory and re-index`,
            );
          }
          this.indexRepairFailures = 0;
          return;
        } catch (err) {
          const retriable =
            err instanceof Error &&
            (err.message.includes("Retryable commit conflict") || err.message.includes("Please retry"));
          if (!retriable || attempt === 3) throw err;
          await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
        }
      }
    } catch (err) {
      this.indexRepairFailures++;
      const message =
        `[lancedb] index metric repair failed (queries continue in brute-force): ` +
        `${err instanceof Error ? err.message : String(err)}`;
      if (this.indexRepairFailures >= MAX_INDEX_REPAIR_ATTEMPTS) {
        // Stop retrying for this process — a store that fails repeatedly would
        // otherwise be retrained (with KMeans "partition empty" warning spam)
        // on every optimize() and search() call.
        report(
          `${message} — giving up after ${this.indexRepairFailures} attempts this session. ` +
          `Delete the rag_db directory and re-index.`,
        );
        return; // memo stays resolved: no further attempts this process
      }
      this.indexRepairPromise = null; // allow retry on a later search/optimize
      report(message);
    }
  }

  /**
   * Compact fragments and prune old version manifests to prevent the
   * version-manifest accumulation that causes countRows() to hang and the
   * store phase to slow down as the index grows. Should be called at the
   * end of a successful index pass, and periodically during long passes.
   *
   * @param options - `aggressive: true` prunes every version but the current
   *   one with `deleteUnverified`. Only safe for a private store that no other
   *   process reads (e.g. a temporary rebuild store). For the shared store,
   *   versions newer than {@link REGULAR_CLEANUP_AGE_MS} are retained so
   *   in-flight queries (Web UI, background auto-index) can finish before their
   *   data files are reclaimed. The window matches the pipeline's optimize
   *   throttle, so every run can reclaim the build the previous one left behind.
   */
  async optimize(options?: { aggressive?: boolean; skipIndex?: boolean; logger?: StoreWarn }): Promise<void> {
    await this.withWriteLock(async () => {
      try {
        const table = await this.getTable();
        // Snapshot before the optimize: table.optimize() and the index repair
        // both write their own builds, so only the pre-existing set says which
        // directories are dead copies worth reclaiming.
        const preExistingDirs = this.dbPath.startsWith("memory://")
          ? new Set<string>()
          : this.indexBuildDirs();
        if (options?.aggressive) {
          await table.optimize({ cleanupOlderThan: new Date(), deleteUnverified: true });
        } else {
          const threshold = new Date(Date.now() - REGULAR_CLEANUP_AGE_MS);
          await table.optimize({ cleanupOlderThan: threshold, deleteUnverified: false });
        }

        // Remove stale empty index-version directories (husks Lance leaves
        // behind after pruning a version's files). Keeps the directory count
        // from growing unboundedly and prevents false positives in the
        // index-repair stale-version guard.
        if (!this.dbPath.startsWith("memory://")) {
          const tablePath = path.join(this.dbPath, TABLE_NAME + ".lance");
          const swept = sweepEmptyIndexVersionDirs(tablePath);
          if (swept > 0) {
            const message = `[lancedb] swept ${swept} stale index-version directories`;
            (options?.logger ?? console.warn)(message);
          }
        }

        // Build the ANN vector index - without it every vectorSearch() is a
        // brute-force O(N) flat scan (slow at 50k+ chunks). Skips early when
        // an index with the correct cosine metric already exists, and can be
        // skipped entirely for a private temporary store that is never
        // searched (the rebuild pipeline builds the index once at the end).
        if (!options?.skipIndex && this.options.buildIndex !== false) {
          await this.ensureCosineIndex(options?.logger);
          await this.reclaimIndexBuilds(preExistingDirs, options?.logger);
        }
      } catch (err) {
        // Optimize is best-effort — must not break indexing, but surface the
        // failure instead of swallowing it silently.
        const message = `[lancedb] optimize failed: ${err instanceof Error ? err.message : String(err)}`;
        (options?.logger ?? console.warn)(message);
      }
    });
  }

  /** Names of the index build directories that currently carry files. */
  private indexBuildDirs(): Set<string> {
    const indicesDir = path.join(this.dbPath, TABLE_NAME + ".lance", "_indices");
    const builds = new Set<string>();
    let names: string[];
    try {
      names = fsSync.readdirSync(indicesDir);
    } catch {
      return builds;
    }
    for (const name of names) {
      try {
        if (fsSync.readdirSync(path.join(indicesDir, name)).length > 0) builds.add(name);
      } catch {
        // unreadable/racing entry - ignore
      }
    }
    return builds;
  }

  /**
   * Delete superseded index build directories and rebuild the ANN index once.
   *
   * LanceDB writes a new `_indices/<uuid>/` on every `optimize()` and every
   * `createIndex()`, each holding an uncompressed copy of the vector column
   * (4096 x float32 = 16 KB per row, ~190 MB at 12k chunks), and it never
   * removes the old ones. A store that optimized a few times a day reached
   * 2.5 GB of dead builds against 380 MB of live data.
   *
   * Above {@link MAX_INDEX_BUILDS} builds this deletes every build directory and
   * creates one fresh index (a `replace: true` build also replaces the dangling
   * index versions the deleted directories leave behind). Skipped while any
   * build is younger than {@link INDEX_BUILD_MIN_AGE_MS} so a build running in
   * another process is never hit; if the recreate fails the index is simply
   * rebuilt by the next repair pass.
   *
   * @param logger - Warning sink for the reclaimed-space message.
   */
  private async reclaimIndexBuilds(preExisting: Set<string>, logger?: StoreWarn): Promise<void> {
    if (this.dbPath.startsWith("memory://")) return;
    if (preExisting.size <= MAX_INDEX_BUILDS) return;
    const indicesDir = path.join(this.dbPath, TABLE_NAME + ".lance", "_indices");

    let names: string[];
    try {
      names = fsSync.readdirSync(indicesDir);
    } catch {
      return; // no index directories: nothing to reclaim
    }

    // Only builds that existed before this optimize and are older than the
    // in-flight window are candidates; builds written by this call (or by
    // another process a moment ago) are kept.
    const deletable = new Set<string>();
    for (const name of preExisting) {
      try {
        if (Date.now() - newestMtimeMs(path.join(indicesDir, name)) >= INDEX_BUILD_MIN_AGE_MS) {
          deletable.add(name);
        }
      } catch {
        // unreadable/racing entry - leave it alone
      }
    }
    if (deletable.size === 0) return;

    let reclaimedBytes = 0;
    for (const name of names) {
      if (!deletable.has(name)) continue;
      const full = path.join(indicesDir, name);
      try {
        reclaimedBytes += dirSizeBytes(full);
        fsSync.rmSync(full, { recursive: true, force: true });
      } catch {
        // best-effort - keep going, a rebuild fixes the metadata either way
      }
    }

    // The deleted builds leave their index versions dangling in the manifest;
    // a replace build re-registers the index and drops them.
    const table = await this.getTable();
    const count = await table.countRows().catch(() => 0);
    const numPartitions = Math.max(16, Math.min(256, Math.floor(count / 256)));
    await table.createIndex("embedding", {
      config: lancedb.Index.ivfFlat({ numPartitions, distanceType: "cosine" }),
      replace: true,
      name: "embedding_idx",
      waitTimeoutSeconds: 120,
    } as never);

    if (reclaimedBytes > 0) {
      const message =
        `[lancedb] reclaimed ${(reclaimedBytes / (1024 * 1024)).toFixed(1)} MB of superseded index builds`;
      (logger ?? console.warn)(message);
    }
  }

  /**
   * Return all unique file paths currently stored in the index.
   * @returns An array of normalized file paths.
   */
  async getFilePaths(): Promise<string[]> {
    try {
      const db = await this.getDb();
      const tableNames = await db.tableNames();
      if (!tableNames.includes(TABLE_NAME)) return [];

      return this.withCorruptionRecovery(async () => {
        const table = await this.getTable();
        const count = await table.countRows();
        if (count === 0) return [];
        // Page through the table instead of one full-table materialization —
        // the orphan sweep runs this on every index pass.
        const paths = new Set<string>();
        for (let offset = 0; offset < count; offset += SWEEP_PAGE_ROWS) {
          const rows = await table.query()
            .select(["filePath"])
            .offset(offset)
            .limit(SWEEP_PAGE_ROWS)
            .toArray();
          if (rows.length === 0) break;
          for (const row of rows) {
            const fp = row.filePath as string;
            if (fp) paths.add(fp);
          }
        }
        return Array.from(paths);
      });
    } catch {
      return [];
    }
  }

  /**
   * Re-open the store, optionally pointing at a new database path.
   * Closes any existing connection and resets internal state so that the
   * next operation lazily reconnects to (the new) path.
   *
   * @param newPath - Optional new filesystem path for the LanceDB database.
   */
  async reopen(newPath?: string): Promise<void> {
    await this.close();
    if (newPath) this.dbPath = newPath;
    this.knownDimension = null;
  }

  /**
   * Close the database connection and release resources.
   *
   * The native LanceDB `close()` can hang indefinitely on Windows, so the
   * whole close is raced against a timeout — callers (CLI commands, plugin
   * reload, web server) must never block forever on shutdown.
   */
  async close(): Promise<void> {
    await Promise.race([
      (async () => {
        try {
          await this.table?.close();
        } catch {
          // best-effort — the connection may already be gone
        }
        this.table = null;
        try {
          await this.db?.close();
        } catch {
          // best-effort — the connection may already be gone
        }
        this.db = null;
      })(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 5000).unref();
      }),
    ]);
  }

  /**
   * Back up the chunks.lance directory before a destructive operation.
   * Moves it to a timestamped `chunks.lance.backup-<ISO timestamp>` directory.
   * Skips if chunks.lance doesn't exist or noBackup is set.
   * @returns The backup path, or null if nothing was backed up.
   */
  private async backupBeforeClear(noBackup?: boolean): Promise<string | null> {
    if (noBackup) return null;
    const lancePath = path.join(this.dbPath, "chunks.lance");
    try {
      await fs.access(lancePath);
    } catch {
      return null;
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${lancePath}.backup-${timestamp}`;
    // Moving the table directory is instantaneous. Copying it first — as this
    // used to do — takes minutes on a large store and was exactly the window
    // in which users interrupted `clear`, ending up with a backup directory
    // and a completely untouched store. Copy is only the fallback for cases
    // where a rename cannot work (different volume, or locked by another
    // process on Windows).
    try {
      await fs.rename(lancePath, backupPath);
      return backupPath;
    } catch (renameErr) {
      try {
        await fs.cp(lancePath, backupPath, { recursive: true });
        return backupPath;
      } catch (cpErr) {
        throw new Error(
          `Could not back up ${lancePath} before clearing: ` +
          `${(renameErr as Error).message}; copy fallback: ${(cpErr as Error).message}`,
        );
      }
    }
  }

  /**
   * Remove all chunks by dropping the underlying LanceDB table.
   * Falls back to deleting the database directory if dropTable fails.
   * @param options - Optional. Set `{ noBackup: true }` to skip backup (test use only).
   */
  async clear(options?: { noBackup?: boolean }): Promise<void> {
    const backup = await this.backupBeforeClear(options?.noBackup);
    if (backup) console.warn(`[lancedb] Backed up chunks.lance to ${backup}`);
    await this.table?.close();
    this.table = null;
    this.knownDimension = null;
    // The backup normally MOVES chunks.lance away, so there is no table left
    // to drop; attempting it on a moved table can throw, and the destructive
    // fallback below would then delete the whole store directory — including
    // the fresh backup, the manifest and quirks.jsonl.
    let tableDirStillThere = true;
    try {
      await fs.access(path.join(this.dbPath, "chunks.lance"));
    } catch {
      tableDirStillThere = false;
    }
    try {
      const db = await this.getDb();
      if (tableDirStillThere) {
        const tableNames = await db.tableNames();
        if (tableNames.includes(TABLE_NAME)) {
          await db.dropTable(TABLE_NAME);
        }
      }
      await this.db?.close();
      this.db = null;
    } catch (err) {
      await this.db?.close();
      this.db = null;
      if (backup) {
        // The backup lives inside this directory — never run the destructive
        // fallback, it would destroy the backup together with the store.
        throw err;
      }
      try {
        await fs.rm(this.dbPath, { recursive: true, force: true });
      } catch {}
    }
  }

  /**
   * Completely remove the entire LanceDB database directory from disk.
   * All data is permanently lost.
   * @param options - Optional. Set `{ noBackup: true }` to skip backup (test use only).
   */
  async dropDatabase(options?: { noBackup?: boolean }): Promise<void> {
    if (!options?.noBackup) {
      // Back up the entire store directory since dropDatabase deletes it.
      try {
        await fs.access(this.dbPath);
      } catch {
        // nothing to back up
      }
      try {
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backupPath = `${this.dbPath}.backup-${timestamp}`;
        await fs.cp(this.dbPath, backupPath, { recursive: true });
        console.warn(`[lancedb] Backed up database to ${backupPath}`);
      } catch {
        // backup failed, continue anyway
      }
    }
    this.table = null;
    this.db = null;
    try {
      await fs.rm(this.dbPath, { recursive: true, force: true });
    } catch {}
  }

  /**
   * Remove all chunks associated with a given file path.
   * Automatically attempts repair on corruption errors.
   * @param filePath - The file path whose chunks should be deleted.
   */
  async deleteByFilePath(filePath: string): Promise<void> {
    await this.withWriteLock(async () => {
      try {
        await this.deleteByFilePathInternal(filePath);
      } catch (err) {
        if (isCorruptionError(err) && await this.tryRepair()) {
          await this.deleteByFilePathInternal(filePath);
          return;
        }
        throw err;
      }
    });
  }

  private async deleteByFilePathInternal(filePath: string): Promise<void> {
    const db = await this.getDb();
    const tableNames = await db.tableNames();
    if (!tableNames.includes(TABLE_NAME)) return;

    const table = await this.getTable();
    await table.delete(buildFilePathMatch(filePath, this.workspaceDir));
  }

  /**
   * Verify that data in the store is actually readable.
   * Reads the `content` column (a large text field stored in data fragments,
   * not in the version manifest) for the first few rows.  If any of the
   * underlying `.lance` data files are missing from disk, LanceDB throws a
   * corruption error ("Not found: ... .lance") and we return false.
   *
   * This catches silent corruption where countRows() returns metadata from
   * the version manifest while the actual row data on disk is gone.
   */
  async checkIntegrity(): Promise<boolean> {
    try {
      const db = await this.getDb();
      const tableNames = await db.tableNames();
      if (!tableNames.includes(TABLE_NAME)) return true;
      const table = await this.getTable();
      const count = await table.countRows();
      if (count === 0) return true;
      // Read the `content` column (stored in data fragments, not in the
      // version manifest) for the first few rows.  If a fragment is
      // missing, LanceDB will fail with a "Not found" corruption error.
      const rows = await table.query().select(["id", "content"]).limit(10).toArray();
      return rows.length > 0;
    } catch (err) {
      if (isCorruptionError(err)) return false;
      return true;
    }
  }

  /**
   * Execute an async function with automatic corruption recovery.
   * If the function throws a LanceDB corruption error, tryRepair() is run
   * and the function is retried once.  If repair fails, the original error
   * is re-thrown so callers/higher layers can handle it (e.g. return
   * fallback data, clear the manifest, or trigger a rebuild).
   */
  private async withCorruptionRecovery<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isCorruptionError(err)) {
        // Repair must be under writeLock to prevent Restore from conflicting
        // with concurrent Append transactions (addChunks / deleteByFilePath).
        const repaired = await this.withWriteLock(() => this.tryRepair());
        if (repaired) {
          return fn();
        }
      }
      throw err;
    }
  }

  private async tryRepair(): Promise<boolean> {
    try {
      this.table = null;
      this.db = null;

      const db = await this.getDb();
      const tableNames = await db.tableNames();
      if (!tableNames.includes(TABLE_NAME)) return false;

      let table: Table;
      try {
        table = await db.openTable(TABLE_NAME);
      } catch {
        console.error(
          "[lancedb] Corrupt table detected. Run 'opencode-rag index --force' to rebuild."
        );
        return false;
      }

      let versions: Version[];
      try {
        versions = await table.listVersions();
      } catch {
        console.warn(
          "[lancedb] Could not list table versions for repair. " +
          "Run 'opencode-rag index --force' to rebuild if search results are incorrect."
        );
        return false;
      }

      if (versions.length <= 1) {
        return this.tryRebuildTable(db);
      }

      const sorted = [...versions].sort((a, b) => b.version - a.version);

      for (const ver of sorted.slice(1)) {
        try {
          await table.checkout(ver.version);
          await table.countRows();
          await table.restore();
          await table.checkoutLatest();
          this.table = table;
          return true;
        } catch {
          continue;
        }
      }

      // All version-restore attempts failed (likely corrupted version graph
      // with incompatible Restore transactions).  Drop and recreate the table.
      console.warn(
        "[lancedb] Version restore failed. Dropping and recreating table to recover from corrupt version graph."
      );
      return this.tryRebuildTable(db);
    } catch {
      return false;
    }
  }

  /**
   * Drop the existing chunks table and let getTable() create a fresh one.
   * All indexed data is lost — callers should detect the empty table and
   * trigger a re-index if needed.
   */
  private async tryRebuildTable(db: Connection): Promise<boolean> {
    try {
      await db.dropTable(TABLE_NAME).catch(() => {});
      this.table = null;
      // Re-create fresh via getTable → initTable
      await this.getTable();
      console.warn("[lancedb] Table recreated from scratch after corruption recovery.");
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Build a LanceDB SQL WHERE clause from a MetadataFilter.
 * Handles path glob patterns and language filters with proper escaping.
 */
function buildWhereClause(filter?: MetadataFilter): string | undefined {
  if (!filter) return undefined;
  const parts: string[] = [];
  if (filter.languages?.length) {
    const langs = filter.languages.map((l) => `'${l.replace(/'/g, "''")}'`).join(",");
    parts.push(`language IN (${langs})`);
  }
  if (filter.kinds?.length) {
    const kinds = filter.kinds.map((k) => `'${k.replace(/'/g, "''")}'`).join(",");
    parts.push(`kind IN (${kinds})`);
  }
  if (filter.pathPatterns?.length) {
    const likes = filter.pathPatterns.map((p) => {
      const escaped = p.replace(/'/g, "''");
      const like = escaped
        .replace(/\*\*/g, "%")
        .replace(/\*/g, "%")
        .replace(/\?/g, "_");
      return `filePath LIKE '${like}'`;
    });
    parts.push(`(${likes.join(" OR ")})`);
  }
  if (filter.fileExtensions?.length) {
    const likes = normalizeFileExtensions(filter.fileExtensions).map((ext) => `filePath LIKE '%${ext}'`);
    parts.push(`(${likes.join(" OR ")})`);
  }
  return parts.length ? parts.join(" AND ") : undefined;
}

/** Client-side metadata filter for use as a fallback when LanceDB WHERE panics. */
function matchesFilterLocal(chunk: Chunk, filter?: MetadataFilter): boolean {
  if (!filter) return true;
  if (filter.languages?.length && !filter.languages.includes(chunk.metadata.language)) return false;
  if (filter.kinds?.length && !filter.kinds.includes(chunk.metadata.kind ?? "")) return false;
  if (filter.pathPatterns?.length) {
    return filter.pathPatterns.some((p) => globMatchLocal(p, chunk.metadata.filePath));
  }
  if (!matchesFileExtension(chunk.metadata.filePath, normalizeFileExtensions(filter.fileExtensions))) return false;
  return true;
}

function globMatchLocal(pattern: string, filePath: string): boolean {
  const GLOBSTAR = "\x00GS\x00";
  let re = pattern.replace(/\*\*/g, GLOBSTAR);
  re = re.replace(/([.+^${}()|[\]\\])/g, "\\$1");
  re = re.replace(new RegExp(GLOBSTAR, "g"), ".*");
  re = re.replace(/\*/g, "[^/]*");
  re = re.replace(/\?/g, ".");
  return new RegExp("^" + re + "$").test(filePath);
}
