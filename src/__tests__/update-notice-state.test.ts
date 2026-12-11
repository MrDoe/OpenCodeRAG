import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  hasNotifiedUpdate,
  loadUpdateNoticeState,
  markUpdateNotified,
  noticePath,
} from "../core/update-notice-state.js";

describe("update-notice-state", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "update-notice-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("noticePath", () => {
    it("returns path under store", () => {
      assert.match(noticePath(tmpDir), /\.update-notice-state\.json$/);
    });
  });

  describe("mark and load", () => {
    it("writes and reads back the notified version", () => {
      markUpdateNotified(tmpDir, "2.14.0", 1_700_000_000_000);
      assert.deepEqual(loadUpdateNoticeState(tmpDir), {
        version: "2.14.0",
        notifiedAt: 1_700_000_000_000,
      });
    });

    it("returns null when no file exists", () => {
      assert.equal(loadUpdateNoticeState(tmpDir), null);
    });

    it("returns null for corrupt JSON", () => {
      writeFileSync(noticePath(tmpDir), "not json", "utf-8");
      assert.equal(loadUpdateNoticeState(tmpDir), null);
    });

    it("returns null for incomplete data", () => {
      writeFileSync(noticePath(tmpDir), JSON.stringify({ version: "2.14.0" }), "utf-8");
      assert.equal(loadUpdateNoticeState(tmpDir), null);
    });

    it("returns null for an empty version", () => {
      writeFileSync(noticePath(tmpDir), JSON.stringify({ version: "", notifiedAt: 1 }), "utf-8");
      assert.equal(loadUpdateNoticeState(tmpDir), null);
    });

    it("never throws on malformed path", () => {
      loadUpdateNoticeState(path.join(tmpDir, "nonexistent"));
      markUpdateNotified(path.join(tmpDir, "nonexistent"), "2.14.0");
      // no throw
    });
  });

  describe("hasNotifiedUpdate", () => {
    it("is false before any notice and true after marking the same version", () => {
      assert.equal(hasNotifiedUpdate(tmpDir, "2.14.0"), false);
      markUpdateNotified(tmpDir, "2.14.0");
      assert.equal(hasNotifiedUpdate(tmpDir, "2.14.0"), true);
    });

    it("does not suppress a different (newer) version", () => {
      markUpdateNotified(tmpDir, "2.14.0");
      assert.equal(hasNotifiedUpdate(tmpDir, "2.15.0"), false);
    });

    it("survives a reload (the persisted state is the only store)", () => {
      markUpdateNotified(tmpDir, "2.14.0", 1_700_000_000_000);
      // A fresh load in a "new process" sees the same record — this is what
      // stops the not-installed notice re-appearing on every startup.
      assert.equal(loadUpdateNoticeState(tmpDir)?.version, "2.14.0");
      assert.equal(hasNotifiedUpdate(tmpDir, "2.14.0"), true);
    });

    it("marking a newer version replaces the record", () => {
      markUpdateNotified(tmpDir, "2.14.0", 1_000);
      markUpdateNotified(tmpDir, "2.15.0", 2_000);
      assert.equal(hasNotifiedUpdate(tmpDir, "2.14.0"), false);
      assert.equal(hasNotifiedUpdate(tmpDir, "2.15.0"), true);
    });
  });
});
