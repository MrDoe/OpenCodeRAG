/**
 * @fileoverview Idle-gate deferral in the watch pass scheduler: while
 * `shouldDefer` is true, a fired timer must NOT run the pass and must NOT
 * touch the backlog; `hasPending()` stays true so the watcher's watchdog can
 * wake the scheduler with a fresh notifyChange at the idle boundary.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatchPassScheduler } from "../../indexer/watch.js";

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("watch pass scheduler idle deferral", () => {
  it("holds the pass while shouldDefer is true, runs it on wake", async () => {
    let defer = true;
    let runs = 0;
    const scheduler = createWatchPassScheduler(
      async () => { runs++; },
      () => { assert.fail("unexpected scheduler error"); },
      10,
      () => defer,
    );

    scheduler.notifyChange();
    await delay(40); // the debounce timer fired — and was deferred
    assert.equal(runs, 0, "no pass may run while sessions are active");
    assert.equal(scheduler.hasPending(), true, "a deferred pass is still pending work");

    defer = false;
    scheduler.notifyChange(); // simulates the watchdog kick on the idle boundary
    await delay(40);
    assert.equal(runs, 1);
    assert.equal(scheduler.hasPending(), false);
    scheduler.close();
  });

  it("preserves the accumulated path backlog across a deferral", async () => {
    let defer = true;
    const received: (string[] | undefined)[] = [];
    const scheduler = createWatchPassScheduler(
      async (paths?: string[]) => { received.push(paths); },
      () => { assert.fail("unexpected scheduler error"); },
      10,
      () => {
        // defer exactly once, then release
        if (defer) { defer = false; return true; }
        return false;
      },
    );

    scheduler.notifyChange(["a.ts"]);
    scheduler.notifyChange(["b.ts"]);
    await delay(40); // fired → deferred; the backlog must have survived

    scheduler.notifyChange(["c.ts"]); // wake with the backlog intact
    await delay(40);
    assert.equal(received.length, 1, "one combined pass, not one per change");
    const paths = [...(received[0] ?? [])].sort();
    assert.deepEqual(paths, ["a.ts", "b.ts", "c.ts"], "deferred paths arrive with the next pass");
    scheduler.close();
  });

  it("waitForIdle keeps waiting across a deferral and releases on close", async () => {
    const scheduler = createWatchPassScheduler(
      async () => {},
      () => { assert.fail("unexpected scheduler error"); },
      10,
      () => true,
    );
    scheduler.notifyChange();
    await delay(40);

    let settled = false;
    const waiting = scheduler.waitForIdle().then(() => { settled = true; });
    await delay(30);
    assert.equal(settled, false, "a deferred pass is pending work — close() must release it");

    scheduler.close();
    await waiting;
    assert.equal(settled, true);
  });

  it("without shouldDefer the scheduler behaves exactly as before", async () => {
    let runs = 0;
    const scheduler = createWatchPassScheduler(
      async () => { runs++; },
      () => { assert.fail("unexpected scheduler error"); },
      10,
    );
    scheduler.notifyChange();
    await delay(40);
    assert.equal(runs, 1);
    assert.equal(scheduler.hasPending(), false);
    scheduler.close();
  });
});
