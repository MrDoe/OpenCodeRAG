/**
 * @fileoverview Claude/2026 integration surface of the MCP server:
 * Skills over MCP (`skills/list`/`skills/get` + `skill://` resources),
 * `server/discover`, extension capabilities + server instructions in
 * `initialize`, tool-search hints (`anthropic/alwaysLoad`), the task-backed
 * `describe_image` tool (optional taskSupport: pollable handle when the
 * client augments, synchronous result otherwise), the elicitation gate for
 * out-of-workspace files, and `structuredContent` on `search_semantic`.
 *
 * Boots the real server over an in-memory transport with an injected
 * context, mirroring tool-list-drift.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";

import type { EmbeddingProvider, VectorStore } from "../../core/interfaces.js";
import { DEFAULT_CONFIG, type RagConfig } from "../../core/config.js";
import type { RagContext } from "../../core/bootstrap.js";
import { KeywordIndex } from "../../retriever/keyword-index.js";
import { createMcpServer, type RagMcpInstance } from "../../mcp/server.js";
import {
  MCP_SERVER_INSTRUCTIONS,
  SKILLS_EXTENSION_ID,
  TASKS_EXTENSION_ID,
} from "../../mcp/skills.js";

function emptyStore(): VectorStore {
  return {
    addChunks: async () => {},
    search: async () => [],
    async searchWithFilter(embedding: number[], topK: number) {
      return this.search(embedding, topK);
    },
    count: async () => 0,
    clear: async () => {},
    deleteByFilePath: async () => {},
    close: async () => {},
    getFilePaths: async () => [],
    getChunks: async () => [],
    listFiles: async () => [],
    getChunksByFilePath: async () => [],
  };
}

function testContext(storePath: string, decisionEnabled = true): RagContext {
  const config = structuredClone(DEFAULT_CONFIG) as RagConfig;
  config.decision = {
    enabled: decisionEnabled,
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434/api",
    model: "tev1:0.8b",
    timeoutMs: 1000,
  };
  const embedder: EmbeddingProvider = { name: "claude-integration-test", embed: async () => [] };
  return {
    config,
    embedder,
    store: emptyStore(),
    storePath,
    keywordIndex: new KeywordIndex(storePath),
    dimension: 384,
    logFilePath: join(storePath, "claude-integration-test.log"),
  };
}

interface Booted {
  instance: RagMcpInstance;
  client: Client;
  tmpDir: string;
  cleanup: () => Promise<void>;
}

async function boot(opts?: {
  decisionEnabled?: boolean;
  cwd?: string;
  clientOptions?: ConstructorParameters<typeof Client>[1];
}): Promise<Booted> {
  const tmpDir = mkdtempSync(join(tmpdir(), "rag-claude-it-"));
  const storePath = join(tmpDir, "db");
  mkdirSync(storePath, { recursive: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const instance = await createMcpServer({
    context: testContext(storePath, opts?.decisionEnabled ?? true),
    transport: serverTransport,
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
  });
  const client = new Client({ name: "claude-integration-test", version: "0.0.0" }, opts?.clientOptions);
  await client.connect(clientTransport);
  return {
    instance,
    client,
    tmpDir,
    cleanup: async () => {
      await client.close().catch(() => {});
      await instance.close();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

/** Call an off-spec JSON-RPC method (skills/*, server/discover, tasks/*). */
async function rawRequest<T>(client: Client, method: string, params: unknown, schema: z.ZodType<T>): Promise<T> {
  const raw = client as unknown as {
    request: (request: unknown, resultSchema: z.ZodType) => Promise<unknown>;
  };
  return (await raw.request({ method, params }, schema)) as T;
}

const SkillEntrySchema = z.looseObject({
  uri: z.string(),
  frontmatter: z.looseObject({ name: z.string(), description: z.string() }),
  resources: z.array(z.looseObject({ uri: z.string(), digest: z.string(), size: z.number() })),
});
const SkillsListResultSchema = z.looseObject({
  resultType: z.string().optional(),
  skills: z.array(SkillEntrySchema),
  ttlMs: z.number(),
  cacheScope: z.string(),
});
const SkillsGetResultSchema = z.looseObject({
  resultType: z.string().optional(),
  skill: SkillEntrySchema,
  ttlMs: z.number(),
  cacheScope: z.string(),
});

type ToolResultLike = {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

describe("MCP Claude integration", () => {
  it("advertises skills+tasks extensions and server instructions in initialize", async () => {
    const { client, cleanup } = await boot();
    try {
      const capabilities = client.getServerCapabilities();
      const extensions = (capabilities?.extensions ?? {}) as Record<string, unknown>;
      assert.ok(SKILLS_EXTENSION_ID in extensions, "skills extension declared");
      assert.ok(TASKS_EXTENSION_ID in extensions, "tasks extension declared");

      const instructions = client.getInstructions() ?? "";
      assert.equal(instructions, MCP_SERVER_INSTRUCTIONS);
      assert.ok(instructions.length < 4096, "instructions stay under the upfront truncation limit");
      assert.match(instructions, /search_semantic/);
    } finally {
      await cleanup();
    }
  });

  it("lists tools in deterministic registration order with Claude hints", async () => {
    const { client, cleanup } = await boot();
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ["search_semantic", "get_file_skeleton", "find_usages", "describe_image", "make_decision"],
        "tools/list order is the registration order (2026 SHOULD; stable for prompt caching)",
      );
      const search = tools.find((t) => t.name === "search_semantic");
      assert.equal(search?._meta?.["anthropic/alwaysLoad"], true, "search_semantic loads upfront in Claude Code");
      const describe = tools.find((t) => t.name === "describe_image");
      assert.equal(describe?.execution?.taskSupport, "optional", "describe_image is task-capable");
    } finally {
      await cleanup();
    }
  });

  it("search_semantic returns structuredContent alongside the text block", async () => {
    const { client, cleanup } = await boot();
    try {
      const raw = await client.callTool({ name: "search_semantic", arguments: { query: "anything" } });
      const result = raw as ToolResultLike;
      assert.equal(result.content?.[0]?.type, "text");
      assert.deepEqual(result.structuredContent, { query: "anything", results: [] });
    } finally {
      await cleanup();
    }
  });

  it("skills/list + skills/get serve manifest entries; unknown URI is -32602", async () => {
    const { client, cleanup } = await boot();
    try {
      const list = await rawRequest(client, "skills/list", {}, SkillsListResultSchema);
      assert.deepEqual(
        list.skills.map((s) => s.uri),
        ["skill://opencode-rag/SKILL.md", "skill://make-decision/SKILL.md"],
      );
      assert.equal(list.skills[0]?.frontmatter.name, "opencode-rag");
      assert.equal(list.skills[1]?.frontmatter.name, "make-decision");
      assert.equal(list.cacheScope, "public");
      for (const skill of list.skills) {
        assert.equal(skill.resources.length, 1);
        assert.match(skill.resources[0]?.digest ?? "", /^sha256:[0-9a-f]{64}$/);
        assert.ok((skill.resources[0]?.size ?? 0) > 0);
      }

      const got = await rawRequest(
        client,
        "skills/get",
        { uri: "skill://opencode-rag/SKILL.md" },
        SkillsGetResultSchema,
      );
      assert.equal(got.skill.uri, "skill://opencode-rag/SKILL.md");
      assert.deepEqual(got.skill, list.skills[0]);

      await assert.rejects(
        rawRequest(client, "skills/get", { uri: "skill://nope/SKILL.md" }, SkillsGetResultSchema),
        (err: unknown) => {
          assert.ok(err instanceof McpError, `expected McpError, got ${String(err)}`);
          assert.equal((err as McpError).code, ErrorCode.InvalidParams);
          assert.match((err as Error).message, /Unknown skill/);
          return true;
        },
      );
    } finally {
      await cleanup();
    }
  });

  it("serves only the opencode-rag skill when the decision tool is disabled", async () => {
    const { client, cleanup } = await boot({ decisionEnabled: false });
    try {
      const list = await rawRequest(client, "skills/list", {}, SkillsListResultSchema);
      assert.deepEqual(
        list.skills.map((s) => s.uri),
        ["skill://opencode-rag/SKILL.md"],
      );
      const { tools } = await client.listTools();
      assert.ok(!tools.some((t) => t.name === "make_decision"));
    } finally {
      await cleanup();
    }
  });

  it("skill files are MCP resources whose bytes match the manifest digest", async () => {
    const { client, cleanup } = await boot();
    try {
      const { resources } = await client.listResources();
      const uris = resources.map((r) => r.uri);
      assert.ok(uris.includes("skill://opencode-rag/SKILL.md"));
      assert.ok(uris.includes("skill://make-decision/SKILL.md"));

      const list = await rawRequest(client, "skills/list", {}, SkillsListResultSchema);
      const manifest = list.skills[0]?.resources[0];
      const read = await client.readResource({ uri: "skill://opencode-rag/SKILL.md" });
      const contents = read.contents as Array<{ uri: string; text?: string; mimeType?: string }>;
      const text = contents[0]?.text ?? "";
      assert.match(text, /^---\r?\nname: opencode-rag\r?\n/);
      const digest = `sha256:${createHash("sha256").update(text, "utf-8").digest("hex")}`;
      assert.equal(digest, manifest?.digest, "served bytes match the manifest digest");
      assert.equal(Buffer.byteLength(text, "utf-8"), manifest?.size);
    } finally {
      await cleanup();
    }
  });

  it("server/discover answers the 2026 probe with the honest version list", async () => {
    const { client, cleanup } = await boot();
    try {
      const discovered = await rawRequest(
        client,
        "server/discover",
        {},
        z.looseObject({
          resultType: z.string().optional(),
          supportedVersions: z.array(z.string()),
          capabilities: z.looseObject({ extensions: z.record(z.string(), z.unknown()) }),
          instructions: z.string(),
          ttlMs: z.number(),
          cacheScope: z.string(),
        }),
      );
      assert.ok(discovered.supportedVersions.includes("2025-11-25"));
      assert.ok(!discovered.supportedVersions.includes("2026-07-28"), "no false 2026 claim — clients fall back to initialize");
      assert.ok(SKILLS_EXTENSION_ID in discovered.capabilities.extensions);
      assert.ok(TASKS_EXTENSION_ID in discovered.capabilities.extensions);
      assert.equal(discovered.instructions, MCP_SERVER_INSTRUCTIONS);
    } finally {
      await cleanup();
    }
  });

  it("describe_image without task augmentation still returns a synchronous result", async () => {
    const { client, cleanup } = await boot();
    try {
      const raw = await client.callTool({ name: "describe_image", arguments: { filePath: "nope.png" } });
      const result = raw as ToolResultLike;
      assert.equal(result.isError, true);
      assert.match(result.content?.[0]?.text ?? "", /Failed to describe image: File not found/);
    } finally {
      await cleanup();
    }
  });

  it("describe_image with task augmentation returns a pollable handle", async () => {
    const { client, cleanup } = await boot();
    try {
      // 2025 task augmentation: the reply is a CreateTaskResult ({task}) —
      // status via tasks/get, the tool result itself via tasks/result.
      const created = await rawRequest(
        client,
        "tools/call",
        { name: "describe_image", arguments: { filePath: "nope.png" }, task: { ttl: 60_000 } },
        z.looseObject({ task: z.looseObject({ taskId: z.string(), status: z.string() }) }),
      );
      assert.equal(created.task.status, "working");

      let finalStatus: string | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        const polled = await rawRequest(
          client,
          "tasks/get",
          { taskId: created.task.taskId },
          z.looseObject({ taskId: z.string(), status: z.string() }),
        );
        finalStatus = polled.status;
        if (finalStatus === "completed" || finalStatus === "failed" || finalStatus === "cancelled") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(finalStatus, "completed");

      const payload = await rawRequest(
        client,
        "tasks/result",
        { taskId: created.task.taskId },
        z.looseObject({
          content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
          isError: z.boolean().optional(),
        }),
      );
      assert.match(payload.content?.[0]?.text ?? "", /Failed to describe image: File not found/);
    } finally {
      await cleanup();
    }
  });

  it("elicitation gates out-of-workspace describe_image (decline cancels, accept proceeds)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "rag-claude-elicit-"));
    const workspace = join(tmpDir, "ws");
    mkdirSync(workspace, { recursive: true });
    const outsideFile = join(tmpDir, "outside.png");

    let answer: { action: "accept"; content: { confirm: boolean } } | { action: "decline" } = { action: "decline" };
    const elicitedMessages: string[] = [];
    const { client, cleanup } = await boot({
      cwd: workspace,
      clientOptions: { capabilities: { elicitation: { form: {}, url: {} } } },
    });
    try {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        elicitedMessages.push(request.params.message);
        return answer;
      });

      // Decline: nothing is sent; the (nonexistent) file is never touched.
      const declined = (await client.callTool({
        name: "describe_image",
        arguments: { filePath: outsideFile },
      })) as ToolResultLike;
      assert.equal(declined.isError, true);
      assert.match(declined.content?.[0]?.text ?? "", /not confirmed/);
      assert.equal(elicitedMessages.length, 1);
      assert.match(elicitedMessages[0] ?? "", /outside the workspace/);

      // Accept: the gate passes and the normal path runs (file missing here).
      answer = { action: "accept", content: { confirm: true } };
      const accepted = (await client.callTool({
        name: "describe_image",
        arguments: { filePath: outsideFile },
      })) as ToolResultLike;
      assert.match(accepted.content?.[0]?.text ?? "", /Failed to describe image: File not found/);
      assert.equal(elicitedMessages.length, 2);
    } finally {
      await cleanup();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
