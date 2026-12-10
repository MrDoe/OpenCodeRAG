/**
 * @fileoverview Opt-in background quirk sanitization, run only while all
 * sessions are idle.
 *
 * The interactive `/quirk sanitize` command and this runner share one core
 * (`sanitizeQuirks`). The difference is trust: an explicit command may act on
 * everything deterministic, while a background pass mutates durable memory
 * with nobody typing — so it is strictly opt-in, cooldown-gated, capped per
 * run, and it NEVER acts on contradiction candidates (judgment belongs to an
 * agent; the pass only records them for the next interactive sanitize).
 *
 * The scheduler is intentionally dumb: the watcher's watchdog calls
 * `evaluate(idleMs)` once per tick; every gate (config, idle, cooldown,
 * re-entrancy) lives here and is evaluated fresh, so TUI/config edits apply
 * without a plugin reload.
 */
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { appendDebugLog } from "../core/fileLogger.js";
import type { RagConfig } from "../core/config.js";
import { getFileTouchTimestamps, type FileTouchTimestamps } from "../indexer/git-diff.js";
import { getWikiGraph } from "../wiki/graph.js";
import type { Quirk } from "./types.js";
import {
  listQuirks,
  sanitizeQuirks,
  type QuirkStoreDeps,
} from "./quirk-store.js";

const STATUS_FILE = "sanitize-status.json";
/** Cap on the git walk per auto pass — same budget as the wiki-lint walk. */
const MAX_TOUCH_COMMITS = 2000;

// ── Status file ──────────────────────────────────────────────────────────────

/** Persisted result of the last auto pass — cooldown + surface for `status`. */
export interface SanitizeStatus {
  /** Start of the last run (epoch ms). Written even when the run mutated nothing. */
  lastRunAt?: number;
  removed?: number;
  reduced?: number;
  reported?: number;
  /** Cap overflow: actionable findings remain for a later run. */
  pending?: boolean;
  /** Contradiction candidates recorded for the next interactive sanitize. */
  candidates?: { id: string; content: string; evidence?: string }[];
}

export function readSanitizeStatus(storePath: string): SanitizeStatus | undefined {
  try {
    const p = path.join(storePath, STATUS_FILE);
    if (!existsSync(p)) return undefined;
    const raw = readFileSync(p, "utf-8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as SanitizeStatus;
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeSanitizeStatus(storePath: string, status: SanitizeStatus): void {
  try {
    writeFileSync(path.join(storePath, STATUS_FILE), JSON.stringify(status, null, 2), "utf-8");
  } catch {
    // Best-effort: a lost status costs a cooldown re-run, never data.
  }
}

/** One-line summary for the `/quirk` status block. Undefined when never run. */
export function formatSanitizeStatusLine(status: SanitizeStatus | undefined): string | undefined {
  if (!status?.lastRunAt) return undefined;
  const when = new Date(status.lastRunAt).toISOString().slice(0, 16).replace("T", " ");
  const parts = [`last run ${when} UTC`, `removed ${status.removed ?? 0}`];
  if ((status.candidates?.length ?? 0) > 0) parts.push(`${status.candidates!.length} contradiction candidate(s) pending review`);
  if (status.pending) parts.push("cap overflow pending");
  return `Auto-sanitize: ${parts.join(" · ")}`;
}

// ── Evidence collection (git + wiki), shared by slash, CLI and auto ─────────

export interface SanitizeEvidence {
  /** Git touches since the oldest quirk (null when no git / no path refs / failure). */
  commitTouches: FileTouchTimestamps | null;
  /** Wiki pages covering the same sourceRefs/tags, reviewed after the quirk. */
  wikiMatches: (quirk: Quirk) => { pageId: string; title: string; lastReviewedRaw?: string }[];
}

function posixRef(ref: string): string {
  return ref.replace(/\\/g, "/").replace(/^\.\//, "");
}

function refsMatch(a: string, b: string): boolean {
  const pa = posixRef(a);
  const pb = posixRef(b);
  return pa === pb || pa.endsWith(`/${pb}`) || pb.endsWith(`/${pa}`);
}

const URL_LIKE_REF = /^(https?|file):\/\//i;

/**
 * Gather the (read-only, best-effort) contradiction evidence for a sanitize
 * run: one bounded git-log walk covering every quirk `sourceRef`, plus an
 * in-memory wiki graph snapshot. Every failure degrades to "no evidence"
 * instead of failing the run — a non-git workspace simply loses that signal.
 */
export function collectSanitizeEvidence(worktree: string, quirks: Quirk[], cfg: RagConfig): SanitizeEvidence {
  let commitTouches: FileTouchTimestamps | null = null;
  const pathRefs = quirks.filter((q) => q.sourceRef && !URL_LIKE_REF.test(q.sourceRef));
  if (pathRefs.length > 0) {
    const oldestMs = Math.min(...pathRefs.map((q) => Date.parse(q.lastObserved) || Date.now()));
    const sinceIso = new Date(oldestMs).toISOString().slice(0, 10);
    try {
      commitTouches = getFileTouchTimestamps(worktree, sinceIso, MAX_TOUCH_COMMITS, true);
    } catch {
      commitTouches = null;
    }
  }

  let wikiMatches: SanitizeEvidence["wikiMatches"] = () => [];
  try {
    const wikiDir = path.join(worktree, ".opencode", "wiki");
    const graph = getWikiGraph(wikiDir, { maxPages: cfg.wikiMode?.maxPages });
    if (graph.exists) {
      wikiMatches = (quirk: Quirk) => {
        const qMs = Date.parse(quirk.lastObserved) || 0;
        const out: { pageId: string; title: string; lastReviewedRaw?: string }[] = [];
        for (const page of graph.pages.values()) {
          if (!page.isContent) continue;
          const fm = page.parsed?.frontmatter;
          if (!fm || (fm.lastReviewedMs ?? 0) <= qMs) continue;
          const refHit =
            !!quirk.sourceRef &&
            !URL_LIKE_REF.test(quirk.sourceRef) &&
            fm.sourceRefs.some((r) => refsMatch(r, quirk.sourceRef!));
          const tagsHit =
            quirk.tags.length > 0 &&
            fm.tags.length > 0 &&
            fm.tags.some((t) => quirk.tags.some((q) => q.toLowerCase() === t.toLowerCase()));
          if (refHit || tagsHit) {
            out.push({ pageId: page.id, title: page.title, lastReviewedRaw: fm.lastReviewedRaw });
            if (out.length >= 3) break;
          }
        }
        return out;
      };
    }
  } catch {
    // No readable wiki — the git arm alone still supplies contradiction evidence.
  }

  return { commitTouches, wikiMatches };
}

// ── The runner ───────────────────────────────────────────────────────────────

export interface AutoSanitizeRunnerOptions {
  /** Fresh deps per run — config is re-read from disk on every tick. */
  makeDeps: () => QuirkStoreDeps;
  storePath: string;
  worktree: string;
  logFilePath: string;
  logLevel?: string;
  getFreshConfig: () => RagConfig;
  /** Clock injection for tests. */
  nowMs?: () => number;
}

export interface AutoSanitizeRunner {
  /**
   * Evaluate one watchdog tick. Cheap no-op unless every gate passes; safe to
   * call every tick. `idleMs` comes from the watcher's session probe.
   */
  evaluate(idleMs: number): Promise<void>;
}

/** Create the opt-in auto-sanitize runner (one per plugin workspace). */
export function createAutoSanitizeRunner(options: AutoSanitizeRunnerOptions): AutoSanitizeRunner {
  let running = false;
  return {
    async evaluate(idleMs: number): Promise<void> {
      if (running) return; // one pass at a time; the watchdog may fire mid-await
      const cfg = options.getFreshConfig();
      const auto = cfg.memory?.sanitize?.auto;
      if (!cfg.memory?.enabled || !auto?.enabled) return;
      const idleGateMs = (auto.idleMinutes ?? 15) * 60_000;
      if (idleMs < idleGateMs) return;
      const now = (options.nowMs ?? Date.now)();
      const status = readSanitizeStatus(options.storePath);
      const cooldownMs = (auto.minIntervalHours ?? 24) * 3_600_000;
      if (status?.lastRunAt && now - status.lastRunAt < cooldownMs) return;
      running = true;
      try {
        const deps = options.makeDeps();
        const quirks = await listQuirks(deps);
        if (quirks.length === 0) return; // nothing to sanitize — leave the cooldown untouched
        const evidence = collectSanitizeEvidence(options.worktree, quirks, cfg);
        const result = await sanitizeQuirks(deps, {
          apply: true,
          worktree: options.worktree,
          commitTouches: evidence.commitTouches,
          wikiMatches: evidence.wikiMatches,
          cap: auto.maxDeletionsPerRun ?? 25,
        });
        writeSanitizeStatus(options.storePath, {
          lastRunAt: now,
          removed: result.removed,
          reduced: result.reduced,
          reported: result.reported,
          pending: result.pending,
          candidates: result.findings
            .filter((f) => f.reason === "contradiction-candidate")
            .slice(0, 50)
            .map((f) => ({ id: f.id, content: f.content.slice(0, 200), evidence: f.evidence })),
        });
        appendDebugLog(
          options.logFilePath,
          {
            scope: "autoSanitize",
            message: `idle pass: scanned=${result.scanned} removed=${result.removed} reduced=${result.reduced} reported=${result.reported} pending=${result.pending}`,
          },
          options.logLevel,
        );
      } catch (err) {
        appendDebugLog(
          options.logFilePath,
          { scope: "autoSanitize", message: "auto sanitize pass failed", error: err },
          options.logLevel,
        );
      } finally {
        running = false;
      }
    },
  };
}
