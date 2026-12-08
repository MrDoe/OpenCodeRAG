import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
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
