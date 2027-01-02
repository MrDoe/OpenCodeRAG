import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyToolAfterMutations,
  extractContentText,
  extractStructuredOutput,
  registerRagPluginV2,
  v1ToolToV2,
} from "../../v2/v2-adapter.js";

describe("extractStructuredOutput", () => {
  it("reads the shell tool's raw output field", () => {
    // The shell tool reports `{ exit, truncated, output, status }`.
    assert.equal(
      extractStructuredOutput({ exit: 9, truncated: false, output: "boom\n", status: "completed" }),
      "boom\n",
    );
  });

  it("returns undefined when there is no text", () => {
    assert.equal(extractStructuredOutput({ exit: 0 }), undefined);
    assert.equal(extractStructuredOutput(undefined), undefined);
    assert.equal(extractStructuredOutput("plain"), undefined);
  });
});

describe("extractContentText", () => {
  it("joins the text parts of a content array", () => {
    // Measured live 2026-10-21: the shell tool returns one text part per
    // output line plus a separate part for the `Exited with code N` marker.
    const content = [
      { type: "text", text: "build failed\n" },
      { type: "text", text: "Exited with code 9" },
    ];
    assert.equal(extractContentText(content), "build failed\n\nExited with code 9");
  });

  it("returns a string content unchanged", () => {
    assert.equal(extractContentText("plain text"), "plain text");
  });

  it("returns undefined when there is no text", () => {
    assert.equal(extractContentText([]), undefined);
    assert.equal(extractContentText(undefined), undefined);
    assert.equal(extractContentText([{ type: "image" }]), undefined);
  });
});

describe("applyToolAfterMutations (issue #47 write-back)", () => {
  const completedEvent = (content: string | unknown[]) => ({
    tool: "bash",
    sessionID: "ses_1",
    id: "call-1",
    status: "completed" as const,
    result: { content, metadata: { exit: 0 } },
  });

  it("appends a trailing text part for a pure append, keeping the original parts", () => {
    const parts = [
      { type: "text", text: "build failed\n" },
      { type: "text", text: "Exited with code 9" },
    ];
    const ev = completedEvent(parts);
    const original = "build failed\n\nExited with code 9";
    applyToolAfterMutations(ev as never, original, original + "\n\n⚠ quirk block");
    const content = ev.result?.content as Array<{ type: string; text?: string }>;
    assert.equal(content.length, 3, "the delta must arrive as one new trailing part");
    assert.deepEqual(content.slice(0, 2), parts, "original parts must be untouched");
    assert.equal(content[2]!.text, "⚠ quirk block");
    assert.deepEqual((ev.result as { metadata?: unknown }).metadata, { exit: 0 }, "metadata survives");
  });

  it("replaces string content with the full text", () => {
    const ev = completedEvent("plain");
    applyToolAfterMutations(ev as never, "plain", "plain\n\nappended");
    assert.equal(ev.result?.content, "plain\n\nappended");
  });

  it("REPLACES content on a rewrite instead of appending the full text (duplicate-content regression)", () => {
    // The hook trimmed/rewrote the text instead of appending to the end:
    // there is no common prefix, so the only safe fold is a full replacement.
    // Appending the rewritten text to the original parts would ship every
    // line twice.
    const parts = [{ type: "text", text: "one\n" }, { type: "text", text: "two" }];
    const ev = completedEvent(parts);
    applyToolAfterMutations(ev as never, "one\n\ntwo", "one\nTWO (rewritten)");
    const content = ev.result?.content as unknown;
    assert.equal(content, "one\nTWO (rewritten)", "a rewrite replaces the content outright");
    assert.ok(!Array.isArray(content), "the original parts must not be kept next to the rewrite");
  });

  it("leaves the event untouched when the text did not change", () => {
    const parts = [{ type: "text", text: "same" }];
    const ev = completedEvent(parts);
    const before = ev.result;
    applyToolAfterMutations(ev as never, "same", "same");
    assert.equal(ev.result, before, "identity must survive a no-op hook");
  });

  it("folds mutations into the error message on the error branch", () => {
    const ev = {
      tool: "write",
      sessionID: "ses_1",
      id: "call-9",
      status: "error" as const,
      error: { _tag: "Tool.Error", message: "Unknown tool 'write'", metadata: { a: 1 } },
    };
    const original = "Unknown tool 'write'";
    applyToolAfterMutations(ev as never, original, original + "\n\n⚠ quirk block");
    assert.equal((ev.error as { message: string }).message, original + "\n\n⚠ quirk block");
    assert.equal((ev.error as { metadata: { a: number } }).metadata.a, 1, "error metadata survives");
  });

  it("folds the mutation into the RESULT's error carrier, not just the event's", () => {
    // extractToolErrorText reads `result.error` when the event carries no
    // top-level error text; a fold that only touched `ev.error` would be
    // silently invisible to the model in this shape.
    const ev = {
      tool: "write",
      sessionID: "ses_1",
      id: "call-9",
      status: "error" as const,
      result: { error: { _tag: "Tool.Error", message: "boom at line 3" } },
    };
    applyToolAfterMutations(ev as never, "boom at line 3", "boom at line 3\n\n⚠ quirk block");
    const carrier = (ev.result as { error: { message: string } }).error;
    assert.equal(carrier.message, "boom at line 3\n\n⚠ quirk block");
    assert.equal((carrier as { _tag?: string })._tag, "Tool.Error", "carrier tag preserved");
    assert.equal((ev as { error?: unknown }).error, undefined, "no phantom carrier may be created");
  });

  it("folds the mutation into the RESULT's message carrier when that is the source", () => {
    const ev = {
      tool: "write",
      sessionID: "ses_1",
      id: "call-9",
      status: "error" as const,
      result: { message: "schema rejected" },
    };
    applyToolAfterMutations(ev as never, "schema rejected", "schema rejected\n\nappended");
    assert.equal((ev.result as { message: string }).message, "schema rejected\n\nappended");
  });

  it("prefers the carrier that actually held the text over a merely writable one", () => {
    // `ev.error` has a writable shape but different text; the real carrier
    // is `ev.message`. Folding into the wrong one would hide the block.
    const ev = {
      tool: "write",
      sessionID: "ses_1",
      id: "call-9",
      status: "error" as const,
      error: { _tag: "Tool.Error", message: "unrelated preamble" },
      message: "the real failure",
    };
    applyToolAfterMutations(ev as never, "the real failure", "the real failure\n\nblock");
    assert.equal(ev.message, "the real failure\n\nblock");
    assert.equal((ev.error as { message: string }).message, "unrelated preamble");
  });

  it("drops the mutation instead of corrupting an unrecognized error shape", () => {
    const ev = {
      tool: "write",
      sessionID: "ses_1",
      id: "call-9",
      status: "error" as const,
      error: 42,
    };
    applyToolAfterMutations(ev as never, "", "queued block");
    assert.equal(ev.error, 42, "an unknown error shape must be left alone");
  });
});

describe("v1ToolToV2", () => {
  it("maps a successful V1 result to V2 content + metadata", async () => {
    const t = v1ToolToV2(
      "demo",
      {
        description: "d",
        execute: async () => ({ title: "T", output: "hello", metadata: { a: 1 } }),
      },
      false,
    );
    const result = await t.execute({}, { sessionID: "ses_x" });
    assert.equal(result.content, "hello");
    assert.equal(result.metadata?.a, 1);
    assert.equal(result.metadata?.title, "T");
  });

  it("turns a throwing executor into an error result — never a rejection", async () => {
    // A rejected promise leaves the plugin boundary and reaches the host
    // tool runtime, where the blast radius can be the whole session (same
    // class as the host's `Schema validation failed` throw).
    const t = v1ToolToV2(
      "demo",
      {
        execute: async () => {
          throw new Error("Schema validation failed");
        },
      },
      false,
    );
    const result = await t.execute({}, { sessionID: "ses_x" });
    assert.ok(result.content?.includes("Schema validation failed"));
    assert.equal(result.metadata?.error, true);
    assert.equal(result.metadata?.tool, "demo");
  });

  it("reports an unavailable executor as a tool error, not a crash", async () => {
    const t = v1ToolToV2("demo", {}, false);
    const result = await t.execute({}, { sessionID: "ses_x" });
    assert.equal(result.content, "Tool executor unavailable");
  });

  it("strips undefined metadata keys — strict-JSON-safe at the boundary", async () => {
    // The host validates persisted ToolState metadata as an index signature
    // of string -> JSON value; an `undefined` at an existing key fails the
    // decode ("Failed to drain Session", pointer ["metadata"]["<key>"]) and
    // the result never reaches the client. Reproduced live 2026-12-08:
    // add_quirk without quirkType wrote metadata.quirkType = undefined.
    const t = v1ToolToV2(
      "demo",
      {
        execute: async () => ({
          output: "ok",
          metadata: { tool: "add_quirk", quirkType: undefined, filePath: undefined, keep: 1 },
        }),
      },
      false,
    );
    const result = await t.execute({}, { sessionID: "ses_x" });
    const meta = (result.metadata ?? {}) as Record<string, unknown>;
    assert.equal(meta.keep, 1);
    assert.ok(!("quirkType" in meta), "undefined key must be dropped");
    assert.ok(!("filePath" in meta), "undefined key must be dropped");
    assert.deepEqual(JSON.parse(JSON.stringify(meta)), meta, "must round-trip strict JSON unchanged");
  });

  it("cleans nested metadata objects and nulls array holes (make_decision answers)", async () => {
    // A top-level filter alone is not enough: make_decision echoes
    // DecisionAnswer[] whose answer fields are all optional.
    const t = v1ToolToV2(
      "demo",
      {
        execute: async () => ({
          output: "ok",
          metadata: {
            answers: [{ id: "q1", type: "choice", choice: "a", noul: undefined, confidence: 0.9 }],
            holes: [1, undefined, 2],
          },
        }),
      },
      false,
    );
    const result = await t.execute({}, { sessionID: "ses_x" });
    const answers = (result.metadata?.answers ?? []) as Record<string, unknown>[];
    assert.equal(answers[0]?.choice, "a");
    assert.ok(!("noul" in (answers[0] ?? {})), "nested undefined key must be dropped");
    assert.deepEqual(result.metadata?.holes, [1, null, 2]);
  });
});

describe("registerRagPluginV2 (resilience)", () => {
  const tmpWorkspace = (): string =>
    fs.mkdtempSync(path.join(os.tmpdir(), "rag-v2-"));

  const stubCtx = (
    dir: string,
    toolTransform: (cb: (editor: { add: (t: unknown) => void }) => void) => Promise<{ dispose(): Promise<void> }>,
  ): never =>
    ({
      location: { directory: dir },
      options: {},
      tool: { transform: toolTransform, hook: async () => ({ dispose: async () => {} }) },
      session: { hook: async () => ({ dispose: async () => {} }) },
      event: { subscribe: async function* () {} },
    }) as never;

  const toolFactory =
    (toolDefs: Record<string, { execute?: (args: unknown) => Promise<unknown> }>) =>
      async () => ({ tool: toolDefs });

  it("registers inert when the factory throws — setup resolves, nothing registers", async () => {
    const dir = tmpWorkspace();
    let transformCalls = 0;
    const ctx = stubCtx(dir, async () => {
      transformCalls++;
      return { dispose: async () => {} };
    });
    const dispose = await registerRagPluginV2(ctx, async () => {
      throw new Error("config boom");
    });
    assert.equal(typeof dispose, "function");
    await dispose();
    assert.equal(transformCalls, 0);
    // The inert path still tells the operator what happened in the setup log.
    const log = fs.readFileSync(path.join(dir, ".opencode", "opencode-rag.log"), "utf8");
    assert.ok(log.includes("V1 factory failed"));
  });

  it("degrades when tool registration rejects — setup resolves anyway", async () => {
    const dir = tmpWorkspace();
    const ctx = stubCtx(dir, async () => {
      throw new Error("Schema validation failed");
    });
    const dispose = await registerRagPluginV2(
      ctx,
      toolFactory({ demo: { execute: async () => ({ output: "ok" }) } }),
    );
    assert.equal(typeof dispose, "function");
    await dispose();
  });

  it("cleanup disposes a registration that resolved only after setup returned", async () => {
    const dir = tmpWorkspace();
    let disposeCalls = 0;
    let release!: (r: { dispose(): Promise<void> }) => void;
    const ctx = stubCtx(
      dir,
      () => new Promise((resolve) => { release = resolve; }),
    );
    const dispose = await registerRagPluginV2(
      ctx,
      toolFactory({ demo: { execute: async () => ({ output: "ok" }) } }),
    );
    // Cleanup starts while the registration is still in flight.
    const disposing = dispose();
    release({ dispose: async () => { disposeCalls++; } });
    await disposing;
    assert.equal(disposeCalls, 1);
  });
});

describe("registerRagPluginV2 (compaction system prefix)", () => {
  it("restores the exact RAG context prefix before a compaction request", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rag-v2-compaction-"));
    const callbacks = new Map<string, (event: never) => Promise<void> | void>();
    const ctx = {
      location: { directory: dir },
      options: {},
      tool: { transform: async () => ({ dispose: async () => {} }), hook: async () => ({ dispose: async () => {} }) },
      session: {
        hook: async (name: string, callback: (event: never) => Promise<void> | void) => {
          callbacks.set(name, callback);
          return { dispose: async () => {} };
        },
      },
      event: { subscribe: async function* () {} },
    } as never;

    const dispose = await registerRagPluginV2(ctx, async () => ({
      "experimental.chat.system.transform": async (_input: unknown, output: { system: string[] }) => {
        output.system.push("RAG guidance", "RAG memory");
      },
    }) as never);

    const context = callbacks.get("context");
    const compaction = callbacks.get("compaction");
    assert.ok(context, "context hook should register");
    assert.ok(compaction, "compaction hook should register");

    const ordinary = { sessionID: "ses_compaction", system: [{ type: "text" as const, text: "base" }] };
    await context(ordinary as never);
    assert.deepEqual(ordinary.system.map((part) => part.text), ["RAG guidance", "RAG memory", "base"]);

    const compacted = { sessionID: "ses_compaction", system: [{ type: "text" as const, text: "base" }] };
    await compaction(compacted as never);
    assert.deepEqual(compacted.system.map((part) => part.text), ["RAG guidance", "RAG memory", "base"]);

    // A copied block is moved back to the prefix position, not duplicated.
    const moved = {
      sessionID: "ses_compaction",
      system: [
        { type: "text" as const, text: "base" },
        { type: "text" as const, text: "RAG guidance" },
        { type: "text" as const, text: "RAG memory" },
      ],
    };
    await compaction(moved as never);
    assert.deepEqual(moved.system.map((part) => part.text), ["RAG guidance", "RAG memory", "base"]);
    await dispose();
  });
});
