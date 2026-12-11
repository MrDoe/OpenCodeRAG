/**
 * @fileoverview Background file watcher (chokidar-based) that auto-re-indexes
 * the workspace when files change. Detects vector store corruption and performs
 * automatic rebuild.
 */

import chokidar from "chokidar";
import path from "node:path";
import { writeFileSync, unlinkSync, existsSync, readFileSync, openSync, closeSync, readdirSync } from "node:fs";
import { appendDebugLog } from "./core/fileLogger.js";
import type { RagConfig } from "./core/config.js";
import type { DescriptionProvider, EmbeddingProvider, KeywordIndex, VectorStore } from "./core/interfaces.js";
import { isCorruptionError } from "./vectorstore/lancedb.js";
import type { StateSync } from "./core/state-sync.js";
import {
  createWatchPassScheduler,
  createWatchIgnore,
  runIndexPass,
  type WatchPassScheduler,
} from "./indexer.js";
import { manifestPathFor } from "./core/manifest.js";

/** A background indexer that can be shut down gracefully. */
export interface BackgroundIndexer {
  /** Stop the watcher, cancel pending index passes, and clean up status files. */
  close(): Promise<void>;
}

/**
 * Session idle probe supplied by the plugin. Absent (CLI `index --watch`)
 * means NO idle gating — the indexer behaves exactly as before. `idleMs` is
 * milliseconds since the last session-scoped event; `onActivity` registers a
 * listener fired on EVERY activity event (watchers must keep it cheap and
 * idempotent) and returns an unregister function.
 */
export interface SessionIdleProbe {
  idleMs(): number;
  onActivity(cb: () => void): () => void;
}

/** A probe plus its writer side — one tracker per plugin workspace. */
export interface SessionIdleTracker {
  probe: SessionIdleProbe;
  /** Record that a session produced an event (bumps the clock, fires listeners). */
  noteActivity(): void;
}

/**
 * Create a session idle tracker. `noteActivity` is called from the plugin's
 * event handler for every `session.*` event; index passes and the
 * auto-sanitize schedule derive their idle notion from the resulting
 * timestamp. Bounded: listeners are unregistered by the watcher's close path,
 * and one workspace creates exactly one tracker per plugin instance.
 */
export function createSessionIdleTracker(): SessionIdleTracker {
  let lastActivityAt = Date.now();
  const listeners = new Set<() => void>();
  return {
    probe: {
      idleMs: () => Date.now() - lastActivityAt,
      onActivity: (cb) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
    },
    noteActivity(): void {
      lastActivityAt = Date.now();
      for (const cb of [...listeners]) {
        try {
          cb();
        } catch {
          // Listener-isolated: one broken listener never breaks the event path.
        }
      }
    },
  };
}

/** Options for creating a background indexer instance. */
export interface CreateBackgroundIndexerOptions {
  /** The workspace root directory to watch for changes. */
  cwd: string;
  /** Absolute path to the vector store directory. */
  storePath: string;
  /** Loaded RAG configuration. */
  config: RagConfig;
  /** Vector store instance for writing indexed chunks. */
  store: VectorStore;
  /** Embedding provider for converting chunks to vectors. */
  embedder: EmbeddingProvider;
  /** Path to the debug log file. */
  logFilePath: string;
  /** Log level controlling verbosity. */
  logLevel?: string;
  /** Optional keyword index for hybrid search support. */
  keywordIndex?: KeywordIndex;
  /** Optional provider for generating LLM-based chunk descriptions. */
  descriptionProvider?: DescriptionProvider;
  /** Embedding vector dimension — enables atomic rebuilds instead of destructive clear. */
  dimension?: number;
  /** Durable-state synchronizer (ClickHouse); flushed at the end of each pass. */
  stateSync?: StateSync;
  /**
   * Session idle probe. When present, index passes act ONLY while sessions
   * are idle (`autoIndex.idleMinutes`): the initial pass is gated (with a
   * bootstrap override for never-indexed workspaces), reactive passes defer
   * their backlog to the idle boundary, an activity burst COOPERATIVELY
   * aborts a running pass (unless `onActivity: "finish"`), and the git
   * periodic tick is skipped. A pause is status, not failure: it never
   * bumps `consecutiveFailures`.
   */
  sessionProbe?: SessionIdleProbe;
  /**
   * Re-read the effective config from disk. The idle/sanitize thresholds are
   * consulted at EVERY fire through this — the watcher itself is created
   * once at plugin load, so without a fresh read a TUI toggle would need a
   * service restart to matter (the documented autoIndex trap).
   */
  getFreshConfig?: () => RagConfig;
  /**
   * Called on every watchdog tick (cadence: `autoIndex.checkIntervalMs`)
   * while this process owns the watcher lock, with the current session idle
   * duration. The plugin uses it to evaluate the auto-sanitize schedule.
   */
  onIdleTick?: (idleMs: number) => void;
  /**
   * Run the file watching + index passes at all (default true). The plugin
   * creates the indexer for the auto-sanitize schedule even when
   * `autoIndex.enabled` is false — then this is false: lock ownership,
   * watchdog and `onIdleTick` only, no chokidar, no passes.
   */
  indexingEnabled?: boolean;
}

/** The current operational status of the background indexer watcher. */
export type WatcherStatus = {
  /** Whether an index pass is currently running. */
  running: boolean;
  /** Timestamp (ms since epoch) of the last finished pass (success or failure), or undefined. */
  lastRunAt: number | undefined;
  /** Timestamp (ms since epoch) of the last pass that finished without an error. */
  lastSuccessAt?: number;
  /** Timestamp (ms since epoch) of the last failed pass. */
  lastErrorAt?: number;
  /** Truncated error message from the last failed pass. */
  lastError?: string;
  /** Consecutive failed passes since the last success (0 after a clean pass). */
  consecutiveFailures?: number;
  /** Timestamp (ms since epoch) of the last filesystem change that triggered a pass. */
  lastChangeAt?: number;
  /** Files/chunks that failed inside the last pass without failing the pass itself. */
  lastPassProblems?: number;
  /** Set while passes are held off by the session idle gate (a pause, not a failure). */
  pausedReason?: "session-active";
  /** Timestamp (ms) the current/most recent idle-gate pause began. */
  pausedSince?: number;
  /** True while the gated startup/initial pass waits for the first idle boundary. */
  initialPassDeferred?: boolean;
};

/** Persist the current watcher status to disk as JSON. */
function writeWatcherStatus(storePath: string, status: WatcherStatus): void {
  try {
    writeFileSync(
      path.join(storePath, "watcher-status.json"),
      JSON.stringify(status, null, 2),
      "utf-8"
    );
  } catch {
    // silently ignore write errors
  }
}

/**
 * Derive whether the watched index may be stale from the persisted status.
 * Stale when a reindex pass failed (or the embedding provider was unavailable and
 * stored nothing), or when filesystem changes arrived after the last successful pass.
 * Pure function — used by `status` and the TUI so both tell the same story.
 *
 * @param status - The persisted watcher status.
 * @returns `stale` plus a human-readable reason when stale.
 */
export function deriveWatcherHealth(status: WatcherStatus): { stale: boolean; reason?: string } {
  const failures = status.consecutiveFailures ?? 0;
  if (failures > 0) {
    const lastError = status.lastError ? `: ${status.lastError}` : "";
    return { stale: true, reason: `${failures} consecutive reindex failure(s)${lastError}` };
  }
  if (status.lastChangeAt && (!status.lastSuccessAt || status.lastChangeAt > status.lastSuccessAt)) {
    return { stale: true, reason: "changes detected after the last successful reindex" };
  }
  return { stale: false };
}

// ── Cross-process watcher claim lock ────────────────────────────────────────
// `index.lock` only serializes individual index passes — it does NOT stop N
// processes (N OpenCode sessions, or a session + `opencode-rag index --watch`)
// from each spawning their own chokidar watcher for the same workspace. Every
// extra watcher fires its own fire-and-forget initial pass (all but one skip
// the pass lock and then retry every 30s) and burns file-watcher resources.
// The claim lock below guarantees at most ONE active watcher per workspace:
// the first process to claim it runs the watcher; the others stay dormant and
// periodically re-check so they take over if the owning process exits.

const WATCHER_LOCK_FILE = "watcher.lock";
/** How often a dormant indexer re-checks whether the watcher lock is free. */
const WATCHER_RECHECK_MS = 60_000;

type WatcherLock = { pid: number; startedAt: number };

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readWatcherLock(storePath: string): WatcherLock | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path.join(storePath, WATCHER_LOCK_FILE), "utf-8")) as WatcherLock;
    return typeof parsed.pid === "number" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Atomically claim the watcher lock for a workspace. Returns true only if
 * this process is now the active watcher. A stale lock (dead PID) or an
 * unreadable/corrupt lock file is cleared and re-claimed.
 */
export function tryAcquireWatcherLock(storePath: string): boolean {
  const lockPath = path.join(storePath, WATCHER_LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = readWatcherLock(storePath);
    if (!existing || !isPidAlive(existing.pid)) {
      // Stale, corrupt, or missing lock — clear it and claim atomically
      // (O_EXCL create so two racing processes cannot both win).
      try { unlinkSync(lockPath); } catch { /* may not exist */ }
      try {
        const fd = openSync(lockPath, "wx");
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() } satisfies WatcherLock), "utf-8");
        } finally {
          closeSync(fd);
        }
        return true;
      } catch {
        // Someone else claimed it between our unlink and create — retry once.
        continue;
      }
    }
    return false;
  }
  return false;
}

/** Release the watcher lock — only if this process owns it. */
export function releaseWatcherLock(storePath: string): void {
  const lock = readWatcherLock(storePath);
  if (lock?.pid === process.pid) {
    try { unlinkSync(path.join(storePath, WATCHER_LOCK_FILE)); } catch { /* ignore */ }
  }
}

// ── Watcher observation for read-only diagnostics (`status`, TUI) ───────────
// A watcher writes its lock + status into ITS OWN store dir. When the running
// OpenCode plugin and the CLI disagree about `vectorStore.path` (the config
// changed after the plugin loaded), the live watcher is invisible to a reader
// that only checks the configured store dir. These helpers let readers answer
// "is a watcher running, and in which store dir?" from disk alone.

/** A watcher observed on disk: its lock, its persisted status, and liveness. */
export interface ObservedWatcher {
  /** Store directory holding `watcher.lock` / `watcher-status.json`. */
  storePath: string;
  /** Contents of `watcher.lock`, when present and parseable. */
  lock?: { pid: number; startedAt: number };
  /** PID in the lock is alive — the watcher process is currently running. */
  alive: boolean;
  /** Parsed `watcher-status.json`, when present and parseable. */
  status?: WatcherStatus;
}

/** Read one store directory's watcher lock + status. Returns undefined when the dir holds neither. */
export function readWatcherState(storePath: string): ObservedWatcher | undefined {
  let lock: WatcherLock | undefined;
  try {
    lock = readWatcherLock(storePath);
  } catch {
    /* unreadable dir */
  }
  let status: WatcherStatus | undefined;
  try {
    const statusPath = path.join(storePath, "watcher-status.json");
    if (existsSync(statusPath)) {
      status = JSON.parse(readFileSync(statusPath, "utf-8")) as WatcherStatus;
    }
  } catch {
    /* corrupt status file — ignore */
  }
  if (!lock && !status) return undefined;
  return {
    storePath,
    lock,
    alive: lock ? isPidAlive(lock.pid) : false,
    status,
  };
}

/**
 * Find every watcher observable for a workspace — including one running in a
 * DIFFERENT store dir than the configured `vectorStore.path` (the classic
 * symptom of a config change the already-running plugin never picked up).
 *
 * Scans the configured store dir, its sibling directories, and every child of
 * `<workspaceRoot>/.opencode/` for `watcher.lock` / `watcher-status.json`.
 * Results are sorted live-first, then by most recent activity.
 */
export function discoverWatcherStates(
  configuredStorePath: string,
  workspaceRoot: string,
): ObservedWatcher[] {
  const candidates = new Set<string>();
  const add = (dir: string): void => {
    try {
      if (existsSync(dir)) candidates.add(path.resolve(dir));
    } catch {
      /* skip unreadable candidate */
    }
  };
  add(configuredStorePath);
  add(path.dirname(configuredStorePath));
  const dotDir = path.join(workspaceRoot, ".opencode");
  add(dotDir);
  try {
    if (existsSync(dotDir)) {
      for (const entry of readdirSync(dotDir, { withFileTypes: true })) {
        if (entry.isDirectory()) add(path.join(dotDir, entry.name));
      }
    }
  } catch {
    /* unreadable .opencode dir */
  }

  const found: ObservedWatcher[] = [];
  for (const dir of candidates) {
    const state = readWatcherState(dir);
    if (state) found.push(state);
  }
  const lastActivity = (w: ObservedWatcher): number =>
    Math.max(
      w.status?.lastSuccessAt ?? 0,
      w.status?.lastRunAt ?? 0,
      w.status?.lastChangeAt ?? 0,
      w.lock?.startedAt ?? 0,
    );
  found.sort((a, b) =>
    (b.alive ? 1 : 0) - (a.alive ? 1 : 0) || lastActivity(b) - lastActivity(a),
  );
  return found;
}

/**
 * Create a background file watcher that automatically re-indexes the
 * workspace when files change. Uses chokidar for file system events and
 * debounces rapid changes. Detects vector store corruption and performs
 * an automatic rebuild.
 *
 * @param options - Configuration for the background indexer.
 * @returns A BackgroundIndexer handle with a close() method for shutdown.
 */
export function createBackgroundIndexer(options: CreateBackgroundIndexerOptions): BackgroundIndexer {
  const { cwd, storePath, config, store, embedder, logFilePath, logLevel, keywordIndex, descriptionProvider, dimension, stateSync, sessionProbe, getFreshConfig, onIdleTick } = options;
  const autoIndexCfg = config.openCode.autoIndex ?? { enabled: false, debounceMs: 5000, intervalMs: 300000 };
  const wantIndexing = options.indexingEnabled ?? true;

  let active = false;
  let recheckTimer: NodeJS.Timeout | undefined;
  let stopActive: (() => Promise<void>) | undefined;

  /** Start the chokidar watcher, debounced scheduler, and initial pass. */
  const startActive = (): void => {
    if (active) return;
    active = true;

    let status: WatcherStatus = { running: false, lastRunAt: undefined };
    writeWatcherStatus(storePath, status);

    const ac = new AbortController();

    // Merge partial updates into the persisted status so fields written by other
    // code paths (lastSuccessAt, error info) survive every write.
    const updateStatus = (patch: Partial<WatcherStatus>) => {
      status = { ...status, ...patch };
      writeWatcherStatus(storePath, status);
    };

    /** Files/chunks that failed inside a pass without failing the pass itself. */
    const passProblems = (stats: {
      extractionFailures: number;
      descriptionFailedFiles: number;
      embeddingFailures: number;
    }): number =>
      stats.extractionFailures + stats.descriptionFailedFiles + stats.embeddingFailures;

    // ── Session idle gate ─────────────────────────────────────────────────
    // Thresholds re-read from disk at EVERY fire: this watcher is created
    // once at plugin load, so a load-time snapshot would pin the idle knobs
    // until a service restart — the documented autoIndex trap. Only the
    // watchdog cadence is fixed at creation (restart-level knob).
    const freshAutoIndex = () => (getFreshConfig?.() ?? config).openCode?.autoIndex;
    const idleGateMs = () => (freshAutoIndex()?.idleMinutes ?? 2) * 60_000;
    const sessionsIdle = (): boolean => !sessionProbe || sessionProbe.idleMs() >= idleGateMs();
    const abortOnActivity = () => freshAutoIndex()?.onActivity !== "finish";
    const initialPassMaxDelayMs = () => freshAutoIndex()?.initialPassMaxDelayMs ?? 600_000;
    const logIdle = (message: string): void =>
      appendDebugLog(logFilePath, { scope: "autoIndex", message }, logLevel);

    // Per-pass AbortController: a controller is single-use and a pause is
    // survivable, so each pass gets its own; shutdown (`ac`) links into the
    // current one. The cooperative-abort machinery the close path already
    // relied on, reused for activity pauses.
    let passAc: AbortController | undefined;
    let pausedByActivity = false;
    const pauseRunningPass = (): void => {
      if (!status.running || !passAc || !abortOnActivity()) return;
      pausedByActivity = true;
      passAc.abort();
    };
    const offActivity = sessionProbe?.onActivity(pauseRunningPass);

    // Watched passes are full scans + manifest diffs by design: the scheduler's
    // coalesced paths are change *hints* only. A filtered scan cannot detect
    // deletions, and missed fs events would silently stale the index — the
    // manifest hash diff is what makes every pass authoritative.
    const runPass = async (): Promise<void> => {
      updateStatus({ running: true, lastRunAt: Date.now(), pausedReason: undefined, pausedSince: undefined });
      const passAcLocal = new AbortController();
      passAc = passAcLocal;
      const linkClose = (): void => {
        passAcLocal.abort();
      };
      ac.signal.addEventListener("abort", linkClose, { once: true });
      try {
        const stats = await runIndexPass({
          cwd,
          storePath,
          config,
          store,
          embedder,
          keywordIndex,
          descriptionProvider,
          stateSync,
          dimension,
          abortSignal: passAcLocal.signal,
          logger: {
            info: (message) => appendDebugLog(logFilePath, { scope: "autoIndex", message }, logLevel),
            warn: (message) => appendDebugLog(logFilePath, { scope: "autoIndex", message }, logLevel),
            debug: (message) => appendDebugLog(logFilePath, { scope: "autoIndex", message: `DEBUG: ${message}`, severity: "debug" }, logLevel),
          },
        });
        if (pausedByActivity && passAcLocal.signal.aborted) {
          // Cooperative pause — a session became active again. The scheduler
          // kept the backlog, and a pause is STATUS, not a failure: it must
          // never bump consecutiveFailures, or a healthy watcher looks broken.
          pausedByActivity = false;
          logIdle("Index pass paused (session became active again) — resuming at the next idle boundary");
          updateStatus({ running: false, lastRunAt: Date.now(), pausedReason: "session-active", pausedSince: Date.now() });
          scheduler?.notifyChange();
          return;
        }
        // A lock-skipped pass did NO work — retry shortly so the workspace
        // does not stay unindexed until the next file event.
        if (stats.skipped) {
          appendDebugLog(logFilePath, {
            scope: "autoIndex",
            message: "Index pass skipped (another pass holds the lock) — retrying in 30s",
          }, logLevel);
          if (!ac.signal.aborted) {
            setTimeout(() => {
              if (!ac.signal.aborted) scheduler?.notifyChange();
            }, 30_000).unref();
          }
          updateStatus({ running: false, lastRunAt: Date.now() });
        } else if (stats.embeddingUnavailable) {
          // The pass "completed" but stored nothing — treat it as a failed pass so
          // `status` and the TUI show a stale index instead of silent success.
          const message = "embedding provider unavailable — nothing was stored";
          appendDebugLog(logFilePath, { scope: "autoIndex", message }, logLevel);
          updateStatus({
            running: false,
            lastRunAt: Date.now(),
            lastErrorAt: Date.now(),
            lastError: message,
            consecutiveFailures: (status.consecutiveFailures ?? 0) + 1,
            lastPassProblems: passProblems(stats),
          });
        } else {
          updateStatus({
            running: false,
            lastRunAt: Date.now(),
            lastSuccessAt: Date.now(),
            consecutiveFailures: 0,
            lastPassProblems: passProblems(stats),
          });
        }
      } catch (err) {
        if (passAcLocal.signal.aborted) {
          if (pausedByActivity) {
            pausedByActivity = false;
            logIdle("Index pass paused at a file boundary (session became active again)");
            updateStatus({ running: false, lastRunAt: Date.now(), pausedReason: "session-active", pausedSince: Date.now() });
            scheduler?.notifyChange();
            return;
          }
          // Abort came from shutdown — fall through: stopActive removes the
          // status file anyway, so a final failure line is harmless.
        }
        appendDebugLog(logFilePath, {
          scope: "autoIndex",
          message: "Watch reindex pass failed",
          error: err,
        }, logLevel);
        if (isCorruptionError(err)) {
          appendDebugLog(logFilePath, {
            scope: "autoIndex",
            message: "Corruption detected — run 'opencode-rag index --force' to rebuild manually",
          }, logLevel);
        }
        const message = err instanceof Error ? err.message : String(err);
        updateStatus({
          running: false,
          lastRunAt: Date.now(),
          lastErrorAt: Date.now(),
          lastError: message.length > 300 ? `${message.slice(0, 299)}…` : message,
          consecutiveFailures: (status.consecutiveFailures ?? 0) + 1,
        });
      } finally {
        ac.signal.removeEventListener("abort", linkClose);
        passAc = undefined;
      }
    };

    // ── Indexing machinery (absent in sanitize-only mode) ───────────────────
    let scheduler: WatchPassScheduler | undefined;
    let watcher: ReturnType<typeof chokidar.watch> | undefined;
    let periodicTimer: NodeJS.Timeout | undefined;
    let initialPassPending = wantIndexing;
    const initialPassWaitedSince = Date.now();

    const neverIndexed = (): boolean => {
      try {
        return !existsSync(manifestPathFor(storePath));
      } catch {
        return false;
      }
    };

    /**
     * The gated startup pass. Overrides to run regardless of activity when
     * the workspace was NEVER indexed (an un-searchable index is worse than
     * brief embedding-server contention) or once the deferral exceeded
     * `initialPassMaxDelayMs` — a fresh store must not stay empty just
     * because the user works without pauses.
     */
    const maybeRunInitialPass = (): void => {
      if (!initialPassPending) return;
      if (neverIndexed() || sessionsIdle() || Date.now() - initialPassWaitedSince > initialPassMaxDelayMs()) {
        initialPassPending = false;
        updateStatus({ initialPassDeferred: false });
        runPass().catch((err) => {
          appendDebugLog(logFilePath, {
            scope: "autoIndex",
            message: "Initial index pass failed",
            error: err,
          }, logLevel);
        });
      } else if (!status.initialPassDeferred) {
        updateStatus({ initialPassDeferred: true });
      }
    };

    if (wantIndexing) {
      scheduler = createWatchPassScheduler(
        runPass,
        (error) => {
          const message = (error as Error).message || String(error);
          appendDebugLog(logFilePath, {
            scope: "autoIndex",
            message: `Watch reindex failed: ${message}`,
            error,
          }, logLevel);
        },
        autoIndexCfg.debounceMs,
        // Idle gate: deferrals keep their backlog untouched, so a burst of
        // edits during a working session coalesces into ONE pass at the idle
        // boundary. No probe → sessionsIdle() is always true → never defers.
        () => !sessionsIdle(),
      );

      watcher = chokidar.watch(cwd, {
        ignored: createWatchIgnore(cwd, config, storePath),
        ignoreInitial: true,
        persistent: true,
      });

      const handleChange = (filePath?: string) => {
        updateStatus({ lastChangeAt: Date.now() });
        scheduler?.notifyChange(filePath ? [filePath] : undefined);
      };
      watcher.on("add", handleChange);
      watcher.on("change", handleChange);
      watcher.on("unlink", handleChange);
      watcher.on("unlinkDir", handleChange);
      watcher.on("addDir", handleChange);
      watcher.on("error", (error) => {
        appendDebugLog(logFilePath, {
          scope: "autoIndex",
          message: `Watcher error: ${(error as Error).message}`,
          error,
        }, logLevel);
      });

      // Periodic timer: only needed for git backend (chokidar gets real FS events).
      // Note: with git mode BOTH backends run — the scheduler coalesces redundant
      // passes into one, so this only adds a safety net for missed events.
      // While sessions are ACTIVE the tick is skipped (a skip is not a failure).
      const watcherBackend = autoIndexCfg.watcher ?? "chokidar";
      periodicTimer = watcherBackend === "git"
        ? setInterval(() => {
            if (!sessionsIdle()) return;
            scheduler?.notifyChange();
          }, autoIndexCfg.intervalMs)
        : undefined;
      // Never keep the process alive just for the periodic scan
      periodicTimer?.unref();

      maybeRunInitialPass();
    }

    // ── Shared idle watchdog (one timer, all idle-gated consumers) ──────────
    // Re-arms deferred passes, evaluates the gated initial pass, reflects the
    // pause in the status file, and feeds the auto-sanitize schedule via
    // `onIdleTick`. Nothing else re-arms a deferred scheduler — this tick is
    // the single wake path.
    const checkMs = Math.max(5_000, freshAutoIndex()?.checkIntervalMs ?? 30_000);
    const watchdog = setInterval(() => {
      try {
        const idleMs = sessionProbe ? sessionProbe.idleMs() : Number.POSITIVE_INFINITY;
        if (wantIndexing && scheduler) {
          maybeRunInitialPass();
          if (idleMs >= idleGateMs() && scheduler.hasPending()) scheduler.notifyChange();
          const heldOff = idleMs < idleGateMs() && (scheduler.hasPending() || initialPassPending);
          if (heldOff && status.pausedReason !== "session-active") {
            updateStatus({ pausedReason: "session-active", pausedSince: status.pausedSince ?? Date.now() });
          } else if (!heldOff && status.pausedReason) {
            updateStatus({ pausedReason: undefined, pausedSince: undefined });
          }
        }
        onIdleTick?.(idleMs);
      } catch {
        // The watchdog must never die, and must never take the process with it.
      }
    }, checkMs);
    watchdog.unref();

    stopActive = async (): Promise<void> => {
      if (!active) return;
      active = false;
      clearInterval(watchdog);
      offActivity?.();
      if (periodicTimer) clearInterval(periodicTimer);
      ac.abort();
      scheduler?.close();
      // chokidar close() can hang on some Windows setups — guard it like
      // the CLI does.
      await Promise.race([
        scheduler ? scheduler.waitForIdle() : Promise.resolve(),
        new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
      if (watcher) {
        await Promise.race([
          watcher.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
        ]);
      }
      const statusPath = path.join(storePath, "watcher-status.json");
      if (existsSync(statusPath)) {
        try { unlinkSync(statusPath); } catch { /* ignore */ }
      }
      releaseWatcherLock(storePath);
      appendDebugLog(logFilePath, {
        scope: "autoIndex",
        message: "Background indexer shut down",
      });
    };
  };

  if (tryAcquireWatcherLock(storePath)) {
    startActive();
  } else {
    // Another process already runs the watcher for this workspace (a second
    // OpenCode session, `opencode-rag index --watch`, …). Stay dormant and
    // re-check periodically so this process takes over once the owner exits.
    const owner = readWatcherLock(storePath);
    appendDebugLog(logFilePath, {
      scope: "autoIndex",
      message: owner?.pid
        ? `Watcher already running for this workspace (PID ${owner.pid}) — skipping duplicate watcher`
        : "Watcher already running for this workspace — skipping duplicate watcher",
    }, logLevel);
    recheckTimer = setInterval(() => {
      if (!active && tryAcquireWatcherLock(storePath)) {
        appendDebugLog(logFilePath, {
          scope: "autoIndex",
          message: "Previous watcher released this workspace — taking over",
        }, logLevel);
        if (recheckTimer) {
          clearInterval(recheckTimer);
          recheckTimer = undefined;
        }
        startActive();
      }
    }, WATCHER_RECHECK_MS);
    recheckTimer.unref();
  }

  return {
    async close(): Promise<void> {
      if (recheckTimer) {
        clearInterval(recheckTimer);
        recheckTimer = undefined;
      }
      if (stopActive) {
        await stopActive();
      }
    },
  };
}
