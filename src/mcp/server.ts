/**
 * @fileoverview MCP server setup exposing search_semantic, get_file_skeleton, find_usages, and describe_image tools (plus make_decision when `decision.enabled`).
 *
 * Claude/2026 integration surface (all on the negotiated 2025-11-25 wire —
 * the installed SDK 1.x has no native 2026-07-28 support yet):
 * - Skills over MCP: the generated skill files are also served as MCP
 *   resources (`skill://…`) with `skills/list`/`skills/get`/`server/discover`
 *   (see ./skills.ts).
 * - Tasks: `describe_image` is a task-capable tool (`taskSupport: "optional"`)
 *   because a vision-provider call is the one genuinely long-running
 *   operation here. Clients that don't augment the call with a task get the
 *   identical synchronous result (the SDK polls internally).
 * - Elicitation: before a task starts, files outside the workspace cwd
 *   require an elicitation confirmation when the client declared the
 *   elicitation capability — the file would otherwise leave the machine to
 *   the configured vision provider unasked.
 * - Server `instructions` (surfaced by tool-search hosts such as Claude
 *   Code) and `anthropic/alwaysLoad` on `search_semantic` so the core tool
 *   loads upfront instead of behind tool search.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Request, RequestId, Result, Task } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTaskMessageQueue, type TaskStore } from "@modelcontextprotocol/sdk/experimental";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { resolveRagContext, type RagContext } from "../core/bootstrap.js";
import { resolveUserPath } from "../core/paths.js";
import { retrieve } from "../retriever/retriever.js";
import {
  MCP_SERVER_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  SKILLS_EXTENSION_ID,
  TASKS_EXTENSION_ID,
  buildSkillEntries,
  registerSkillsExtension,
} from "./skills.js";
import process from "node:process";
import {
  handleSearchSemantic,
  handleFileSkeleton,
  handleFindUsages,
  handleDescribeImage,
  handleMakeDecision,
  type SearchSemanticParams,
  type FileSkeletonParams,
  type FindUsagesParams,
  type DescribeImageParams,
  type MakeDecisionParams,
} from "./handlers.js";
import { SYSTEMONE_MAX_QUESTIONS } from "../decision/systemone.js";

/** Options for creating the MCP server. */
export interface McpServerOptions {
  /** Path to the RAG config file. */
  configPath?: string;
  /** Working directory for resolving paths. */
  cwd?: string;
  /** Custom transport (defaults to stdio). */
  transport?: Transport;
  /**
   * Pre-resolved pipeline context. When provided, the caller owns its lifecycle —
   * the server will not close the store or HTTP pools. Used by tests (and any
   * embedder that boots the server in-process) so `tools/list` can be verified
   * against the real registrations without resolving config or probing providers.
   */
  context?: RagContext;
}

/** A running MCP server instance with a close method. */
export interface RagMcpInstance {
  /** The underlying MCP server. */
  server: McpServer;
  /** Gracefully close the server and release resources. */
  close: () => Promise<void>;
}

/**
 * Process-lifetime task store for the experimental task kernel.
 *
 * Deliberately timer-free: the SDK's `InMemoryTaskStore` arms a cleanup
 * timer per task that keeps the host process alive until the TTL fires —
 * fatal for the stdio server's exit-on-stdin-end lifecycle (and for tests).
 * Expiry is enforced lazily on access instead; a stdio MCP server's tasks
 * die with the process anyway, so retention beyond the TTL only matters
 * within one session. The map is pruned on every create to stay bounded.
 */
class LocalTaskStore implements TaskStore {
  private readonly tasks = new Map<string, { task: Task; result?: Result; sessionId?: string }>();

  private pruneExpired(): void {
    const now = Date.now();
    for (const [taskId, entry] of this.tasks) {
      const ttl = entry.task.ttl;
      if (ttl != null && now - Date.parse(entry.task.createdAt) > ttl) this.tasks.delete(taskId);
    }
  }

  private lookup(taskId: string, sessionId?: string): { task: Task; result?: Result; sessionId?: string } | undefined {
    this.pruneExpired();
    const entry = this.tasks.get(taskId);
    if (!entry) return undefined;
    if (sessionId !== undefined && entry.sessionId !== undefined && entry.sessionId !== sessionId) return undefined;
    return entry;
  }

  async createTask(
    taskParams: { ttl?: number | null; pollInterval?: number },
    _requestId: RequestId,
    _request: Request,
    sessionId?: string,
  ): Promise<Task> {
    this.pruneExpired();
    const now = new Date().toISOString();
    const task: Task = {
      taskId: randomUUID(),
      status: "working",
      createdAt: now,
      lastUpdatedAt: now,
      ttl: taskParams.ttl ?? null,
      // 2025 wire field is `pollInterval` (2026 renamed it `pollIntervalMs`);
      // the SDK's automatic polling reads exactly this property.
      ...(taskParams.pollInterval !== undefined ? { pollInterval: taskParams.pollInterval } : {}),
    };
    this.tasks.set(task.taskId, { task, sessionId });
    return task;
  }

  async getTask(taskId: string, sessionId?: string): Promise<Task | null> {
    return this.lookup(taskId, sessionId)?.task ?? null;
  }

  async storeTaskResult(taskId: string, status: "completed" | "failed", result: Result, sessionId?: string): Promise<void> {
    const entry = this.lookup(taskId, sessionId);
    if (!entry) throw new Error(`Task not found: ${taskId}`);
    entry.result = result;
    entry.task = { ...entry.task, status, lastUpdatedAt: new Date().toISOString() };
  }

  async getTaskResult(taskId: string, sessionId?: string): Promise<Result> {
    const entry = this.lookup(taskId, sessionId);
    if (!entry) throw new Error(`Task not found: ${taskId}`);
    if (!entry.result) throw new Error(`Task result not ready: ${taskId}`);
    return entry.result;
  }

  async updateTaskStatus(taskId: string, status: Task["status"], statusMessage?: string, sessionId?: string): Promise<void> {
    const entry = this.lookup(taskId, sessionId);
    if (!entry) throw new Error(`Task not found: ${taskId}`);
    entry.task = {
      ...entry.task,
      status,
      lastUpdatedAt: new Date().toISOString(),
      ...(statusMessage !== undefined ? { statusMessage } : {}),
    };
  }

  async listTasks(_cursor?: string, sessionId?: string): Promise<{ tasks: Task[]; nextCursor?: string }> {
    this.pruneExpired();
    const tasks = [...this.tasks.values()]
      .filter((e) => sessionId === undefined || e.sessionId === undefined || e.sessionId === sessionId)
      .map((e) => e.task);
    return { tasks };
  }
}

/** Create and start an MCP server exposing search_semantic, get_file_skeleton, find_usages, and describe_image tools. */
export async function createMcpServer(options?: McpServerOptions): Promise<RagMcpInstance> {
  // Claude Code sets CLAUDE_PROJECT_DIR for stdio servers it spawns; prefer
  // it over the inherited process cwd, which is not guaranteed to be the
  // project the user is working in.
  const cwd = options?.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const ownedContext = options?.context === undefined;
  const ctx = options?.context ?? await resolveRagContext({
    cwd,
    configPath: options?.configPath,
  });

  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
      capabilities: {
        extensions: {
          [SKILLS_EXTENSION_ID]: {},
          [TASKS_EXTENSION_ID]: {},
        },
        // Required by the task kernel before it honors task augmentation
        // on tools/call ("Server does not support task creation ...").
        tasks: { requests: { tools: { call: {} } } },
      },
      // The experimental task kernel refuses task-capable tools without a
      // store ("No task store provided for task-capable tool").
      taskStore: new LocalTaskStore(),
      taskMessageQueue: new InMemoryTaskMessageQueue(),
    },
  );

  // `registerTool` (not the deprecated `tool()`) so the tool entry can
  // carry `_meta`: `anthropic/alwaysLoad` keeps this core tool loaded
  // upfront in Claude Code instead of deferred behind tool search. The
  // result also carries `structuredContent` alongside the formatted text —
  // clients that consume structured output get machine-readable hits,
  // everyone else keeps the identical text block.
  server.registerTool(
    "search_semantic",
    {
      description:
        "Search the indexed codebase by meaning, not just keywords. Returns relevant code chunks with file paths, line numbers, and relevance scores.",
      inputSchema: {
        query: z.string().min(1, "A search query is required."),
        pathHints: z.array(z.string().min(1)).max(10).optional(),
        languageHints: z.array(z.string().min(1)).max(10).optional(),
        fileExtensions: z.array(z.string().min(1)).max(10).optional(),
        topK: z.number().int().min(1).max(25).optional(),
      },
      _meta: { "anthropic/alwaysLoad": true },
    },
    async (args: SearchSemanticParams) => {
      try {
        const result = await handleSearchSemantic(args, ctx.embedder, ctx.store, ctx.config, ctx.keywordIndex, retrieve);
        return {
          content: [{ type: "text" as const, text: result.formatted }],
          structuredContent: {
            query: args.query,
            results: result.chunks.map((r) => ({
              filePath: r.chunk.metadata.filePath,
              startLine: r.chunk.metadata.startLine,
              endLine: r.chunk.metadata.endLine,
              language: r.chunk.metadata.language,
              score: r.score,
              ...(r.chunk.description ? { description: r.chunk.description } : {}),
            })),
          },
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `Search failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_file_skeleton",
    "Get a quick structural overview of a source file — functions, classes, interfaces, methods, and other top-level declarations with their line numbers.",
    {
      filePath: z.string().min(1, "A file path is required."),
    },
    async (args: FileSkeletonParams) => {
      try {
        const result = await handleFileSkeleton(args, cwd, ctx.config.chunking?.parsers);
        return {
          content: [{ type: "text" as const, text: result.formatted }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Could not read file: ${message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "find_usages",
    "Find usages and references of a symbol (function, variable, class, etc.) across the indexed codebase.",
    {
      symbolName: z.string().min(1, "A symbol name is required."),
      pathHint: z.string().optional(),
      topK: z.number().int().min(1).max(50).optional(),
    },
    async (args: FindUsagesParams) => {
      try {
        const result = await handleFindUsages(args, ctx.embedder, ctx.store, ctx.config, ctx.keywordIndex, retrieve);
        return {
          content: [{ type: "text" as const, text: result.formatted }],
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `Search failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // Task-capable ("optional"): a vision-provider call is the one operation
  // here that can legitimately run for tens of seconds. Clients that
  // augment the call with a task (2025 `params.task`; the 2026 Tasks
  // extension shape) get a durable handle and poll; everyone else gets the
  // identical synchronous result via the SDK's automatic polling.
  server.experimental.tasks.registerToolTask(
    "describe_image",
    {
      description:
        "Describe an image file using a vision model. Reads the file from disk, sends it to the configured vision provider (Ollama, OpenAI, Anthropic, Google Gemini, or OpenCode Zen), and returns a text description of the image contents. Optionally accepts a systemPrompt to steer the description toward specific features.",
      inputSchema: {
        filePath: z.string().min(1, "An image file path is required."),
        systemPrompt: z.string().optional(),
      },
      execution: { taskSupport: "optional" },
    },
    {
      createTask: async (args: DescribeImageParams, extra) => {
        // Elicitation gate: a file outside the workspace cwd is about to
        // leave this machine for the vision provider. When the client
        // declared elicitation (Claude Code declares form+url on stdio),
        // ask first; a decline/cancel completes the task with an error
        // result instead of sending anything. Clients without the
        // capability keep the previous behaviour (no prompt, straight to
        // the provider) — the prompt is an upgrade, never a new failure
        // mode for legacy clients.
        let sendConfirmed = true;
        const resolvedPath = resolveUserPath(cwd, args.filePath);
        const rel = relative(cwd, resolvedPath);
        const outsideWorkspace = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
        const clientElicitation = server.server.getClientCapabilities()?.elicitation;
        if (outsideWorkspace && clientElicitation) {
          try {
            const answer = await server.server.elicitInput({
              message:
                `Describe "${args.filePath}"? This file is outside the workspace and its contents ` +
                "would be sent to the configured vision provider.",
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: {
                    type: "boolean",
                    title: "Send to vision provider",
                    description: "Send this file to the configured vision provider for description",
                  },
                },
                required: ["confirm"],
              },
            });
            sendConfirmed = answer.action === "accept" && answer.content?.confirm === true;
          } catch {
            // Elicitation transport failed (client vanished / no handler):
            // treat as not confirmed — never send on ambiguity.
            sendConfirmed = false;
          }
        }

        const task = await extra.taskStore.createTask({ ttl: 300_000, pollInterval: 1000 });
        void (async () => {
          let result: CallToolResult;
          if (!sendConfirmed) {
            result = {
              content: [
                {
                  type: "text" as const,
                  text: `Image description cancelled: sending "${args.filePath}" (outside the workspace) to the vision provider was not confirmed.`,
                },
              ],
              isError: true,
            };
          } else {
            try {
              const described = await handleDescribeImage(args, ctx.config, cwd);
              result = { content: [{ type: "text" as const, text: described.formatted }] };
            } catch (err) {
              result = {
                content: [
                  {
                    type: "text" as const,
                    text: `Failed to describe image: ${err instanceof Error ? err.message : String(err)}`,
                  },
                ],
                isError: true,
              };
            }
          }
          try {
            await extra.taskStore.storeTaskResult(task.taskId, "completed", result);
          } catch {
            // Task store closed (server shutting down) — nothing to salvage.
          }
        })();
        return { task };
      },
      getTask: async (_args: DescribeImageParams, extra) => extra.taskStore.getTask(extra.taskId),
      getTaskResult: async (_args: DescribeImageParams, extra) =>
        (await extra.taskStore.getTaskResult(extra.taskId)) as CallToolResult,
    }
  );

  // Decision tool — only when explicitly enabled (tev1 requires Ollama >= 0.35
  // and a pulled model). The MCP server resolves config at startup.
  if (ctx.config.decision?.enabled) {
    server.tool(
      "make_decision",
      "Classify, route, or score a short text with a local decision model (tev1 via Ollama /v1/systemone). " +
        "Provide `state` and 1-64 named questions of type `choice`, `noul`, or `score` and get the chosen option, " +
        "true/false verdict, or rubric level with probabilities.",
      {
        state: z.string().min(1, "A state text is required."),
        questions: z
          .array(
            z.object({
              id: z.string().min(1, "A question id is required."),
              type: z.enum(["choice", "noul", "score"]),
              instructions: z.string().min(1, "Question instructions are required."),
              criteria: z
                .union([
                  z.record(z.string(), z.string()),
                  z.array(z.string()),
                  z.object({
                    true: z.string().optional(),
                    false: z.string().optional(),
                  }),
                ])
                .optional(),
            })
          )
          .min(1)
          .max(SYSTEMONE_MAX_QUESTIONS),
      },
      async (args: MakeDecisionParams) => {
        try {
          const result = await handleMakeDecision(args, ctx.config);
          return {
            content: [{ type: "text" as const, text: result.formatted }],
          };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Decision failed: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          };
        }
      }
    );
  }

  // Skills over MCP + server/discover (see ./skills.ts). Registered before
  // connect() so the resources capability is in place for `initialize`.
  registerSkillsExtension(server, buildSkillEntries(ctx.config.decision?.enabled === true));

  const transport = options?.transport ?? new StdioServerTransport();
  await server.connect(transport);

  return {
    server,
    close: async () => {
      await server.close();
      if (!ownedContext) return;
      await ctx.store.close();
      ctx.keywordIndex.close();
      // Release keep-alive sockets held by the embedder/description providers
      const { destroyAllPooledConnections } = await import("../embedder/http.js");
      destroyAllPooledConnections();
    },
  };
}
