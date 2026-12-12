/**
 * @fileoverview Skills over MCP + `server/discover` for the MCP server.
 *
 * Serves the same generated skill content that `init`/auto-scaffold write to
 * `.opencode/skills/<name>/SKILL.md` over MCP, following the Skills extension
 * (`io.modelcontextprotocol/skills`, SEP-2640): entries are listed via
 * `skills/list`, looked up via `skills/get`, and the files themselves are
 * read through the standard Resources primitive (`resources/read`). Each
 * entry carries a complete manifest (URI + SHA-256 digest + byte size) so
 * hosts can verify content before loading it.
 *
 * The installed TypeScript SDK (1.x, protocol 2025-11-25) has no native
 * Skills/Discover support — SDK 2.0 (protocol 2026-07-28) is not published on
 * npm yet — so the two extension methods are registered as custom JSON-RPC
 * handlers on the underlying low-level `Server` (`mcpServer.server`), and the
 * results carry the 2026 fields (`resultType`, `ttlMs`, `cacheScope`) that
 * 2025-11-25 clients simply ignore. Legacy clients keep working through the
 * ordinary `initialize` handshake; a 2026 client probing with
 * `server/discover` gets an honest answer (this server speaks 2025-11-25 and
 * below, not the stateless revision) and falls back.
 */
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { generateDecisionSkillFile, generateSkillFile } from "../cli/commands/workspace-helpers.js";

/** Server identity reported in `initialize` and `server/discover`. */
export const MCP_SERVER_NAME = "opencode-rag-mcp";
export const MCP_SERVER_VERSION = "1.0.0";

/** Extension id for Skills over MCP (SEP-2640). */
export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
/** Extension id for MCP Tasks (SEP-2663; served here via the SDK 1.x experimental task kernel). */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

/**
 * Server instructions returned in `initialize` (and `server/discover`).
 * Hosts with tool search (e.g. Claude Code) surface this text to the model
 * up front, so it leads with WHEN to reach for the tools. Keep well under
 * the 4,096-character truncation hosts apply to upfront text.
 */
export const MCP_SERVER_INSTRUCTIONS =
  "OpenCodeRAG provides local semantic code retrieval over this workspace's index. " +
  "Use search_semantic BEFORE planning, editing, or answering questions about code behavior — " +
  "find_usages before editing any symbol, get_file_skeleton before reading an unfamiliar file, " +
  "and describe_image when the user refers to an image or screenshot. " +
  "The server also publishes Agent Skills (skills/list): load the `opencode-rag` skill for the full workflow, " +
  "and `make-decision` when the decision tool is enabled. " +
  "Results come from a local index — if a search finds nothing, the workspace may not be indexed yet.";

/** Freshness hint for list/discover results (2026 `CacheableResult.ttlMs`). */
export const SKILLS_TTL_MS = 300_000;
/** Discover results describe static server identity — safe to cache longer. */
export const DISCOVER_TTL_MS = 3_600_000;

/** One file of a served skill, as listed in the manifest. */
export interface McpSkillFileEntry {
  uri: string;
  digest: string;
  size: number;
}

/** A skill served over MCP: manifest entry plus the file contents behind it. */
export interface McpSkillEntry {
  /** Skill name from SKILL.md frontmatter (matches the URI's directory segment). */
  name: string;
  /** `skill://<name>/SKILL.md` URI. */
  uri: string;
  /** Parsed YAML frontmatter (`name`, `description`). */
  frontmatter: { name: string; description: string };
  /** Complete file manifest (SKILL.md today; supporting files would join here). */
  resources: McpSkillFileEntry[];
  /** File contents keyed by URI, served via `resources/read`. */
  files: Map<string, string>;
}

/** Parse the leading YAML frontmatter block (`name:` / `description:` lines). */
export function parseSkillFrontmatter(content: string): { name: string; description: string } {
  const frontmatter: { name: string; description: string } = { name: "", description: "" };
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return frontmatter;
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1] ?? "";
    const value = (kv[2] ?? "").trim().replace(/^["']|["']$/g, "");
    if (key === "name") frontmatter.name = value;
    else if (key === "description") frontmatter.description = value;
  }
  return frontmatter;
}

function buildSkillEntry(name: string, content: string): McpSkillEntry {
  const uri = `skill://${name}/SKILL.md`;
  const bytes = Buffer.byteLength(content, "utf-8");
  const digest = `sha256:${createHash("sha256").update(content, "utf-8").digest("hex")}`;
  return {
    name,
    uri,
    frontmatter: parseSkillFrontmatter(content),
    resources: [{ uri, digest, size: bytes }],
    files: new Map([[uri, content]]),
  };
}

/**
 * The skills this server publishes: always `opencode-rag`, plus
 * `make-decision` when the decision tool is enabled (mirrors the tool gate).
 * Content is the same generated text `init` writes to disk — one source of
 * truth, pinned by the tool-list drift test.
 */
export function buildSkillEntries(decisionEnabled: boolean): McpSkillEntry[] {
  const entries = [buildSkillEntry("opencode-rag", generateSkillFile())];
  if (decisionEnabled) {
    entries.push(buildSkillEntry("make-decision", generateDecisionSkillFile()));
  }
  return entries;
}

/** Wire shape of one `skills/list` / `skills/get` entry (2026 Skills extension). */
export function skillEntryToWire(entry: McpSkillEntry): {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: McpSkillFileEntry[];
} {
  return { uri: entry.uri, frontmatter: entry.frontmatter, resources: entry.resources };
}

/** Minimal structural view of the low-level Server's handler registration. */
interface LowLevelRequestHandlerServer {
  setRequestHandler(
    schema: z.ZodType,
    handler: (request: { params?: Record<string, unknown> }) => Promise<unknown>,
  ): void;
}

const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).passthrough().optional(),
});
const SkillsGetRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string().min(1) }).passthrough(),
});
const DiscoverRequestSchema = z.object({
  method: z.literal("server/discover"),
  params: z.object({}).passthrough().optional(),
});

/**
 * Register the served skills on an McpServer: one MCP Resource per skill file
 * (readable via `resources/read`, referenceable by clients that surface
 * resources), plus the extension RPCs `skills/list`, `skills/get`, and the
 * 2026 `server/discover` probe. Must be called before `connect()`.
 */
export function registerSkillsExtension(server: McpServer, entries: McpSkillEntry[]): void {
  for (const entry of entries) {
    server.registerResource(
      entry.name,
      entry.uri,
      {
        title: entry.frontmatter.name,
        description: entry.frontmatter.description,
        mimeType: "text/markdown",
      },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: entry.files.get(uri.href) ?? "" }],
      }),
    );
  }

  // The extension methods are not part of the SDK 1.x `ServerResult` union,
  // so registration goes through the structural low-level view above. The
  // Protocol dispatches by the schema's method literal, which is all the
  // custom schemas need.
  const lowLevel = server.server as unknown as LowLevelRequestHandlerServer;

  lowLevel.setRequestHandler(SkillsListRequestSchema, async () => ({
    resultType: "complete",
    skills: entries.map(skillEntryToWire),
    ttlMs: SKILLS_TTL_MS,
    cacheScope: "public",
  }));

  lowLevel.setRequestHandler(SkillsGetRequestSchema, async (request) => {
    const uri = typeof request.params?.uri === "string" ? request.params.uri : "";
    const entry = entries.find((e) => e.uri === uri);
    if (!entry) {
      // -32602 Invalid Params: the Skills extension's "unknown skill" signal.
      throw new McpError(ErrorCode.InvalidParams, `Unknown skill: ${uri}`);
    }
    return {
      resultType: "complete",
      skill: skillEntryToWire(entry),
      ttlMs: SKILLS_TTL_MS,
      cacheScope: "public",
    };
  });

  lowLevel.setRequestHandler(DiscoverRequestSchema, async () => ({
    resultType: "complete",
    // Honest version list: this build speaks the initialize-handshake
    // revisions. A 2026-only client sees no 2026-07-28 entry and falls back
    // to the legacy handshake, exactly as the stdio compat rules intend.
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: {
      tools: {},
      resources: {},
      extensions: {
        [SKILLS_EXTENSION_ID]: {},
        [TASKS_EXTENSION_ID]: {},
      },
    },
    instructions: MCP_SERVER_INSTRUCTIONS,
    ttlMs: DISCOVER_TTL_MS,
    cacheScope: "public",
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    },
  }));
}
