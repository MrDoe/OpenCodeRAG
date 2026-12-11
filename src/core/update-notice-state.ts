/**
 * @fileoverview Persisted "update available" notice state.
 *
 * The notify-only update prompt ("a newer version is available, install it?")
 * is injected into the chat exactly once per version per workspace. The
 * in-memory guard in plugin.ts only covers one process lifetime — every
 * restart or plugin reload re-armed the prompt until the user installed the
 * update. This tiny state file makes the gate survive restarts: once a
 * version has been surfaced, it is never surfaced again; a *newer* version
 * still notifies (once).
 *
 * Deliberately separate from `.auto-update-state.json`: that file tracks
 * auto-INSTALL attempts (cooldown/backoff), and recording a chat notice
 * there as a synthetic attempt would poison the install cooldown.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Name of the notice state file written to the store path. */
const NOTICE_FILE_NAME = ".update-notice-state.json";

/** Persisted record of the last version surfaced in chat. */
export interface UpdateNoticeState {
  /** The version string that was shown to the user. */
  version: string;
  /** Epoch ms at which the notice was shown. */
  notifiedAt: number;
}

/** Full path to the notice state file for a given store path. */
export function noticePath(storePath: string): string {
  return path.join(storePath, NOTICE_FILE_NAME);
}

/** Load persisted notice state, or return null if missing / corrupt. */
export function loadUpdateNoticeState(storePath: string): UpdateNoticeState | null {
  try {
    const p = noticePath(storePath);
    if (!existsSync(p)) return null;
    const raw = readFileSync(p, "utf-8");
    const parsed = JSON.parse(raw) as UpdateNoticeState;
    if (
      typeof parsed.version !== "string" ||
      parsed.version === "" ||
      typeof parsed.notifiedAt !== "number" ||
      !Number.isFinite(parsed.notifiedAt)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Whether this exact version has already been surfaced in chat. */
export function hasNotifiedUpdate(storePath: string, version: string): boolean {
  return loadUpdateNoticeState(storePath)?.version === version;
}

/** Record that `version` has been surfaced (best-effort, never throws). */
export function markUpdateNotified(storePath: string, version: string, now: number = Date.now()): void {
  try {
    const state: UpdateNoticeState = { version, notifiedAt: now };
    writeFileSync(noticePath(storePath), JSON.stringify(state, null, 2), "utf-8");
  } catch {
    /* best-effort */
  }
}
