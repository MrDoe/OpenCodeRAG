import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRagHooks } from "../../plugin.js";
import { DEFAULT_CONFIG, type MemoryConfig, type RagConfig } from "../../core/config.js";
import type { EmbeddingProvider } from "../../core/interfaces.js";
import { InMemoryVectorStore } from "../../vectorstore/memory.js";
import { KeywordIndex } from "../../retriever/keyword-index.js";
import { addQuirk } from "../../quirks/quirk-store.js";

/**
 * The output OpenCode's shell tool produces for a failing command, captured
 * live on 2026-10-21. The host reports the call as `status=completed` — the
 * failure is only visible in the output.
 */
const SHELL_FAILURE_OUTPUT = "npm run build\n\nsh: build script failed\n\n\u001b[31mExited with code 1\u001b[0m";

function makeConfig(
  overrides: Partial<Omit<RagConfig, "memory">> & { memory?: Partial<MemoryConfig> } = {},
): RagConfig {
  return {
    ...DEFAULT_CONFIG,
    embedding: { ...DEFAULT_CONFIG.embedding, ...overrides.embedding },
    indexing: { ...DEFAULT_CONFIG.indexing, ...overrides.indexing },
    vectorStore: { ...DEFAULT_CONFIG.vectorStore, ...overrides.vectorStore },
    retrieval: { ...DEFAULT_CONFIG.retrieval, ...overrides.retrieval },
    openCode: { ...DEFAULT_CONFIG.openCode, ...overrides.openCode },
    chunkers: overrides.chunkers ?? DEFAULT_CONFIG.chunkers,
    memory: { ...DEFAULT_CONFIG.memory, ...overrides.memory } as NonNullable<RagConfig["memory"]>,
  };
}

const testWorktree = process.cwd();

/** A store whose recall always matches perfectly (constant embedding). */
function makeHarness(memory: Partial<MemoryConfig> = {}) {
  const store = new InMemoryVectorStore();
  const keywordIndex = new KeywordIndex();
  const embedder: EmbeddingProvider = {
    name: "test",
    embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
  };
  const logFile = path.join(tmpdir(), `opencode-rag-intercept-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  const cfg = makeConfig({
    memory: {
      ...DEFAULT_CONFIG.memory,
      enabled: true,
      injectOnToolError: true,
      autoCreateOnToolError: true,
      toolErrorCreateMaxPerSession: 2,
      toolErrorCreateCooldownMs: 0,
      ...memory,
    },
  });
  const storePath = `memory://intercept-${Math.random().toString(36).slice(2)}`;
  const hooks = createRagHooks({
    cfg,
    storePath,
    logFilePath: logFile,
    store,
    embedder,
    keywordIndex,
    worktree: testWorktree,
  });
  return {
    hooks,
    store,
    logFile,
    qDeps: { embedder, store, keywordIndex, cfg, storePath },
  };
}

describe("error interception on the completed branch", () => {
  it("records a quirk for a failure the host reported as success", async () => {
    const { hooks, store } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-out", callID: "call-1", status: "completed" } as never,
      { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1, "expected exactly one auto-created quirk");
    const quirk = quirks[0]!;
    assert.match(quirk.content, /shell/);
    assert.match(quirk.content, /Exited with code 1/);
    assert.ok(quirk.tags?.includes("tool-error"), "expected the tool-error tag");
    assert.ok(quirk.tags?.includes("tool:shell"), "expected the per-tool tag");
    assert.ok(quirk.tags?.includes("cause:exit-code"), "expected the cause tag");
  });

  it("does NOT inject into the failing turn — the freshly recorded quirk is for later", async () => {
    const { hooks } = makeHarness();
    const after = hooks["tool.execute.after"];
    const transform = hooks["experimental.chat.system.transform"];
    assert.ok(after);
    assert.ok(transform);

    const delivered = { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} };
    await after(
      { tool: "shell", sessionID: "session-first", callID: "call-1", status: "completed" } as never,
      delivered as never,
    );

    assert.equal(
      delivered.output,
      SHELL_FAILURE_OUTPUT,
      "a freshly recorded quirk must not be appended to the call that produced it",
    );

    const output = { system: [] as string[] };
    await transform(
      { sessionID: "session-first", model: { providerID: "test", modelID: "test" }, tools: {} } as never,
      output as never,
    );

    assert.equal(
      output.system.find((s) => /Tool error/.test(s)),
      undefined,
      "nothing lands in the system prompt either",
    );
  });

  it("recalls the stored quirk onto the repeat failure's own result — never the system prompt", async () => {
    // Issue #47: the recalled block used to be flushed into the system prompt
    // on the next request, rewriting the provider's cached prefix. It now
    // rides on the failing call's own result — the newest content the next
    // model request reads, so the cache survives.
    const { hooks } = makeHarness({ toolErrorCooldownMs: 0 });
    const after = hooks["tool.execute.after"];
    const transform = hooks["experimental.chat.system.transform"];
    assert.ok(after);
    assert.ok(transform);

    const first = { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} };
    await after(
      { tool: "shell", sessionID: "session-inject", callID: "call-1", status: "completed" } as never,
      first as never,
    );
    const second = { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} };
    await after(
      { tool: "shell", sessionID: "session-inject", callID: "call-2", status: "completed" } as never,
      second as never,
    );

    assert.ok(
      second.output.length > SHELL_FAILURE_OUTPUT.length,
      "the repeat failure's delivered result must carry the recalled quirk",
    );
    assert.match(second.output, /Tool error/);
    assert.match(second.output, /Exited with code 1/);
    assert.ok(
      second.output.startsWith(SHELL_FAILURE_OUTPUT),
      "the tool's own output must be preserved and the block appended after it",
    );

    const output = { system: [] as string[] };
    await transform(
      { sessionID: "session-inject", model: { providerID: "test", modelID: "test" }, tools: {} } as never,
      output as never,
    );
    assert.equal(
      output.system.find((s) => /Tool error/.test(s)),
      undefined,
      "the system prompt must stay free of per-turn blocks (prompt-cache stability)",
    );
  });

  it("recalls and injects the stored quirk on a repeat, without creating a second one", async () => {
    const { hooks, store } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    const call = (id: string) =>
      after(
        { tool: "shell", sessionID: "session-repeat", callID: id, status: "completed" } as never,
        { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} } as never,
      );

    await call("call-1");
    await call("call-2");

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1, "the duplicate must not create a second quirk");
  });

  it("leaves a successful tool call alone", async () => {
    const { hooks, store } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-ok", callID: "call-1", status: "completed" } as never,
      { title: "shell", output: "total 42\nREADME.md\n", metadata: {} } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 0, "a successful call must not create a quirk");
  });

  it("detects a failure from the structured exit code alone", async () => {
    // The shell tool reports `{ status, truncated, exit }` in its result
    // metadata, and its text carries no marker in some shapes.
    const { hooks, store } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-exit", callID: "call-1", status: "completed" } as never,
      {
        title: "shell",
        output: "npm run build\nfail: script exited",
        metadata: { status: "completed", truncated: false, exit: 7 },
      } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1, "a non-zero exit code is a failure");
    assert.ok(quirks[0]!.tags?.includes("cause:exit-code"), "expected the exit-code cause");
  });

  it("does not treat a zero exit code as a failure", async () => {
    const { hooks, store } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-zero", callID: "call-1", status: "completed" } as never,
      { title: "shell", output: "all good", metadata: { status: "completed", exit: 0 } } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 0);
  });

  it("respects memory.interceptAllErrors=false", async () => {
    const { hooks, store } = makeHarness({ interceptAllErrors: false });
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-off", callID: "call-1", status: "completed" } as never,
      { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 0, "interception is disabled");
  });

  it("respects memory.autoCreateOnInterceptedError=false — recall only", async () => {
    const { hooks, store } = makeHarness({ autoCreateOnInterceptedError: false });
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-nocreate", callID: "call-1", status: "completed" } as never,
      { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 0, "creation is disabled for intercepted errors");
  });

  it("still handles the host-reported error branch unchanged", async () => {
    const { hooks, store } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "edit", sessionID: "session-host", callID: "call-1", status: "error" } as never,
      {
        title: "edit",
        output: "",
        metadata: {},
        error: "Invalid arguments for tool \"edit\":\n- oldString: Missing key",
      } as never,
    );

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1, "the host branch must keep working");
    assert.ok(quirks[0]!.tags?.includes("cause:schema"), "expected the schema cause");
  });

  it("intercepts a session-level failure reported on the event stream", async () => {
    const { hooks, store } = makeHarness();
    const event = hooks["event"];
    assert.ok(event);

    // The V2 event is `session.execution.failed` (measured live 2026-10-21);
    // `session.error` is the legacy name V2 never emits.
    await event({
      event: {
        type: "session.execution.failed",
        // V2 carries the payload in `data`, V1 in `properties`.
        data: { sessionID: "session-err", error: { name: "ProviderError", message: "model is overloaded" } },
      },
    } as never);

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1, "expected a quirk for the session failure");
    assert.match(quirks[0]!.content, /model is overloaded/);
    assert.ok(quirks[0]!.tags?.includes("tool:session"), "expected the session tool tag");
  });

  it("also accepts the legacy session.error event name", async () => {
    const { hooks, store } = makeHarness();
    const event = hooks["event"];
    assert.ok(event);

    await event({
      event: {
        type: "session.error",
        data: { sessionID: "session-legacy", error: { message: "provider refused the request" } },
      },
    } as never);

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 1);
    assert.match(quirks[0]!.content, /provider refused the request/);
  });

  it("ignores events that are not session errors", async () => {
    const { hooks, store } = makeHarness();
    const event = hooks["event"];
    assert.ok(event);

    await event({ event: { type: "message.updated", data: { sessionID: "session-other" } } } as never);

    const quirks = (await store.getChunks(0, 50)).filter((c) => c.kind === "quirk");
    assert.equal(quirks.length, 0);
  });

  it("logs the interception so the behaviour is observable", async () => {
    const { hooks, logFile } = makeHarness();
    const after = hooks["tool.execute.after"];
    assert.ok(after);

    await after(
      { tool: "shell", sessionID: "session-log", callID: "call-1", status: "completed" } as never,
      { title: "shell", output: SHELL_FAILURE_OUTPUT, metadata: {} } as never,
    );

    const log = readFileSync(logFile, "utf-8");
    assert.match(log, /status=completed but its output reports a failure/);
    assert.match(log, /source=output/);
  });
});

describe("session-level failure queue (issue #47)", () => {
  const SESSION_ERROR = "provider overloaded: upstream 503 from the model gateway";

  function queuedHarness() {
    return makeHarness({
      toolErrorCooldownMs: 0,
      autoCreateOnInterceptedError: false,
    });
  }

  async function seedRecalledQuirk(qDeps: Awaited<ReturnType<typeof queuedHarness>>["qDeps"]) {
    // The harness embedder returns a constant vector, so any stored quirk
    // recalls at similarity 1.0 — the session failure below will find this.
    await addQuirk(qDeps, {
      content: `Tool \`session\` failed: ${SESSION_ERROR}. Retry the request after the provider recovers.`,
      quirkType: "gotcha",
      tags: ["tool-error", "tool:session"],
      confidence: 0.8,
    });
  }

  function fireSessionFailure(hooks: ReturnType<typeof queuedHarness>["hooks"], sessionID: string) {
    const event = hooks.event;
    assert.ok(event);
    return event({
      event: { type: "session.execution.failed", data: { sessionID, error: SESSION_ERROR } },
    } as never);
  }

  it("queues the recall and rides it on the next user message — surviving a slash command that replaces the text", async () => {
    // A session failure has no tool result to carry the block. It must wait
    // (TTL) for a cache-safe carrier. The `/doc`, `/wiki` and `/quirk`
    // handlers REPLACE parts[0].text wholesale and return early — a block
    // appended BEFORE them would be deleted but counted as delivered.
    const { hooks, qDeps } = queuedHarness();
    await seedRecalledQuirk(qDeps);
    await fireSessionFailure(hooks, "session-queue");

    const chat = hooks["chat.message"];
    assert.ok(chat);
    const msg = (sessionID: string, text: string) => ({
      message: { id: "m", role: "user", sessionID, parts: [{ type: "text", text }] },
      parts: [{ type: "text", text, id: "p", messageID: "m", sessionID }],
    });

    // 1) Slash command: handler replaces the text and returns early. The
    //    queued block must NOT be reported as delivered here.
    const slash = msg("session-queue", "/doc start");
    await chat({ sessionID: "session-queue" } as never, slash as never);
    assert.ok(
      !(slash.parts[0] as { text: string }).text.includes("provider overloaded"),
      "a slash command must not consume the queued block",
    );

    // 2) The next plain user message carries it — append, message preserved.
    const plain = msg("session-queue", "continue the refactor");
    await chat({ sessionID: "session-queue" } as never, plain as never);
    const plainText = (plain.parts[0] as { text: string }).text;
    assert.ok(plainText.startsWith("continue the refactor"), "the user's own text must be preserved");
    assert.match(plainText, /provider overloaded/, "the queued recall block must ride the user message");

    // 3) Delivered exactly once — the queue is drained.
    const plain2 = msg("session-queue", "and now run the tests");
    await chat({ sessionID: "session-queue" } as never, plain2 as never);
    assert.ok(
      !(plain2.parts[0] as { text: string }).text.includes("provider overloaded"),
      "the queued block must not be delivered twice",
    );
  });

  it("flushes a queued session block onto the next tool result instead", async () => {
    const { hooks, qDeps } = queuedHarness();
    await seedRecalledQuirk(qDeps);
    await fireSessionFailure(hooks, "session-queue-tool");

    const after = hooks["tool.execute.after"];
    assert.ok(after);
    const delivered = { title: "bash", output: "hello\n", metadata: {} };
    await after(
      { tool: "bash", sessionID: "session-queue-tool", callID: "call-1", status: "completed" } as never,
      delivered as never,
    );

    assert.ok(delivered.output.startsWith("hello\n"), "the tool's own output must be preserved");
    assert.match(delivered.output, /provider overloaded/, "the queued block rides the next tool result");

    // Drained: a later tool result must not repeat it.
    const next = { title: "bash", output: "again\n", metadata: {} };
    await after(
      { tool: "bash", sessionID: "session-queue-tool", callID: "call-2", status: "completed" } as never,
      next as never,
    );
    assert.ok(!next.output.includes("provider overloaded"), "delivery happens once");
  });

  it("never touches the system prompt on the session-error path", async () => {
    const { hooks, qDeps } = queuedHarness();
    await seedRecalledQuirk(qDeps);
    await fireSessionFailure(hooks, "session-queue-sys");

    const transform = hooks["experimental.chat.system.transform"];
    assert.ok(transform);
    const output = { system: [] as string[] };
    await transform(
      { sessionID: "session-queue-sys", model: { providerID: "test", modelID: "test" }, tools: {} } as never,
      output as never,
    );
    assert.equal(
      output.system.find((s) => /provider overloaded|Tool error/i.test(s)),
      undefined,
      "the queued session block must not surface in the system prompt (prompt-cache stability)",
    );
  });
});
