/**
 * @fileoverview OpenCode V2 adapter for OpenCodeRAG.
 *
 * OpenCode V2 (server API) loads plugins as a default export with `id` and a
 * `setup(ctx)` (or Effect `effect`) function, while OpenCode V1 used a
 * `{ id, server }` default export whose `server` factory returned a hooks
 * object. This adapter keeps the V1 `ragPlugin` factory as the single source
 * of truth for RAG logic and re-registers its returned hooks on the V2
 * context:
 *
 * | V1 hook                      | V2 registration                          |
 * |------------------------------|------------------------------------------|
 * | `tool` map                   | `ctx.tool.transform(...)`                |
 * | `chat.message`               | `ctx.session.hook("prompt", ...)`        |
 * | `experimental.chat.system.transform` | `ctx.session.hook("context", ...)` |
 * | `tool.execute.after`         | `ctx.tool.hook("execute.after", ...)` — text mutations by the V1 hook are
 * |                              |   written back to the delivered result (issue #47) |
 * | `event`                      | `ctx.event.subscribe({ signal })`        |
 *
 * Additional V2-only registrations (no V1 equivalent):
 * - the read-only RAG tools are granted to the built-in `explore` agent via
 *   `ctx.agent.transform` (config `openCode.exploreAgentTools`, default on);
 * - the optional shell guard classifies shell commands and escalates flagged
 *   ones to the confirmation prompt via `ctx.permission.hook("evaluate", …)`
 *   (config `shellGuard`, default off).
 *
 * The V2 prompt hook exposes the user's text as a mutable `event.prompt.text`
 * instead of V1's parts-mutation contract; the adapter shims a V1-shaped
 * `output.parts` view around it and writes the mutated text back.
 *
 * Degradations (documented, non-fatal):
 * - V2 event payloads use `data` instead of V1 `properties`, so the session
 *   logger and assistant-text accumulation skip V2 events; hotkey 2-message
 *   queries and session-end extraction fall back gracefully.
 * - The read-tool override keeps its V1 execute contract (args + sessionID).
 */

import path from "node:path";
import { loadWorkspaceConfig, resolveConfigPaths } from "../core/config.js";
import { autoScaffoldWorkspace } from "../core/auto-scaffold.js";
import { appendDebugLog } from "../core/fileLogger.js";
import { ragPlugin, RAG_TOOL_NAMES } from "../plugin.js";
import {
  createShellGuardForDirectory,
  formatShellGuardReason,
  isShellToolName,
  type ShellGuard,
} from "../safety/shell-guard.js";
import type { Hooks } from "@opencode-ai/plugin";

// ────────────────────────────────────────────────────────────────────────────
// Structural V2 context type (subset of `@opencode/plugin` Context used here).
// Kept local so the compiled bundle has no runtime dependency on the V2
// package; the host provides the real object at load time.
// ────────────────────────────────────────────────────────────────────────────

type V2Registration = { dispose(): Promise<void> };

type V2ToolEditor = { add(tool: V2Tool): void };
type V2ToolDomain = {
  transform(callback: (editor: V2ToolEditor) => void): Promise<V2Registration>;
  hook(
    name: "execute.before" | "execute.after",
    callback: (event: V2ToolExecuteBeforeEvent | V2ToolExecuteAfterEvent) => Promise<void> | void,
  ): Promise<V2Registration>;
};

type V2SessionDomain = {
  hook(
    name: "prompt",
    callback: (event: V2PromptHookEvent) => Promise<void> | void,
  ): Promise<V2Registration>;
  hook(
    name: "context",
    callback: (event: V2ContextHookEvent) => Promise<void> | void,
  ): Promise<V2Registration>;
  hook(
    name: "compaction",
    callback: (event: V2CompactionHookEvent) => Promise<void> | void,
  ): Promise<V2Registration>;
};

type V2EventDomain = {
  subscribe(options: { signal: AbortSignal }): AsyncIterable<unknown>;
};

/** Permission rule shape inside an agent definition (OpenCode V2 schema). */
type V2PermissionRule = {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
};

/** Mutable agent definition subset used by the explore tool grant. */
type V2AgentInfo = { permissions?: V2PermissionRule[] };

type V2AgentEditor = {
  get(id: string): V2AgentInfo | undefined;
  update(id: string, update: (agent: V2AgentInfo) => void): void;
};

type V2AgentDomain = {
  transform(callback: (editor: V2AgentEditor) => void): Promise<V2Registration>;
  reload(): Promise<void>;
};

/**
 * Permission evaluation event (OpenCode V2 `ctx.permission.hook("evaluate")`).
 *
 * Runs after configured rules are evaluated and before the action runs or a
 * prompt is published — for `allow` and `ask` decisions (`deny` is final).
 * Mutating `effect`/`message` is the documented way to escalate an allowed
 * action to a confirmation prompt.
 */
export type V2PermissionEvaluation = {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly metadata?: Record<string, unknown>;
  readonly source?: { type: "tool"; messageID: string; id: string };
  effect: "allow" | "ask" | "deny";
  message?: string;
};

type V2PermissionDomain = {
  hook(
    name: "evaluate",
    callback: (event: V2PermissionEvaluation) => Promise<void> | void,
  ): Promise<V2Registration>;
};

/** Structural subset of the OpenCode V2 plugin context. */
export type V2Context = {
  location: { directory: string };
  options: Record<string, unknown>;
  tool: V2ToolDomain;
  session: V2SessionDomain;
  event: V2EventDomain;
  agent?: V2AgentDomain;
  /** Permission surface — present in OpenCode V2 hosts; absent on older builds. */
  permission?: V2PermissionDomain;
};

/** A registered V2 tool definition (structural subset of Tool.Info). */
type V2Tool = {
  name: string;
  description: string;
  input: Record<string, unknown>;
  /**
   * Registered tool options. `codemode: false` is REQUIRED for the tool to be
   * offered directly to the agent: in OpenCode v2 (2.0.x) tools registered
   * without an explicit `codemode: false` are only reachable through the Code
   * Mode `execute` runtime's `tools.*` catalog (plugin and MCP tools alike —
   * see `Mcp.LocalConfigEncoded.codemode`), which surfaces as "No tool named
   * ... is currently available" for every direct call. The crosstalk plugin
   * uses the same `options: { codemode: false }` pattern for its top-level
   * tools.
   */
  options: { codemode: boolean };
  execute(
    input: unknown,
    context: { sessionID?: string },
  ): Promise<{ content?: string; output?: unknown; metadata?: Record<string, unknown> }>;
};

/** V2 `execute.before` hook event — fires before a tool runs. */
type V2ToolExecuteBeforeEvent = {
  tool: string;
  sessionID: string;
  id: unknown;
  input?: unknown;
};

/** V2 `execute.after` hook event — fires for BOTH the completed and the error branch. */
type V2ToolExecuteAfterEvent = {
  tool: string;
  sessionID: string;
  id: unknown;
  status: "completed" | "error";
  result?: { output?: unknown; content?: string | readonly unknown[]; error?: unknown; message?: unknown };
  /** Error payload fields observed on the error branch (defensively optional). */
  error?: unknown;
  message?: unknown;
};

/**
 * Join the text parts of a tool result's `content`.
 *
 * V2 delivers a completed tool result as an array of content parts. The
 * shell tool uses one part per output line plus a separate part for the
 * `Exited with code N` marker, so every part matters.
 */
export function extractContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.length > 0) texts.push(text);
    }
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

/**
 * Extract the raw text from a tool result's structured `output`.
 *
 * The shell tool reports `{ exit, truncated, output, status }` — the `output`
 * field is the command's real stdout+stderr. Returning the whole object
 * would hand the failure detector a JSON blob in which the command's text is
 * escaped, which defeats every text rule.
 */
export function extractStructuredOutput(output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  const text = (output as { output?: unknown }).output;
  return typeof text === "string" && text.length > 0 ? text : undefined;
}

/**
 * Fold a text mutation made by the V1 `tool.execute.after` hook back into the
 * V2 event so the extra text reaches the model inside the delivered result.
 *
 * Issue #47: per-turn blocks (tool-error quirk recall, long-shell nudge) used
 * to ride on the system prompt, which rewrote the provider's cached prefix
 * and forced a full re-prefill. They are now appended to the tool call's own
 * result — the newest content at the END of the conversation, where an edit
 * costs no cache. This is the write-back half of that move; OpenCode's own
 * promise-plugin adapter does the equivalent (`event.result = adapted.result`
 * / `event.error = adapted.error`), which is the evidence that the core
 * honors a mutated event after `execute.after` hooks run.
 *
 * Completed branch: original content parts are preserved and the delta is
 * appended as one new trailing text part; if the parts are unrecognizable or
 * the hook rewrote rather than appended, `content` is replaced with the full
 * text. Error branch: the message the hook saw is replaced with the appended
 * text on whichever carrier the event uses. If no shape matches, the
 * mutation is dropped (the V1-side handler already logged its intent — a lost
 * nudge must never corrupt the error payload).
 */
export function applyToolAfterMutations(
  ev: V2ToolExecuteAfterEvent,
  originalText: string,
  finalText: string,
): void {
  if (finalText === originalText) return;
  if (ev.status === "completed") {
    const prev = ev.result?.content;
    let content: string | unknown[];
    if (originalText === "" || prev === undefined || typeof prev === "string") {
      content = finalText;
    } else if (Array.isArray(prev) && finalText.startsWith(originalText)) {
      // Pure append: keep the original parts, add one trailing text part.
      content = [...prev, { type: "text", text: finalText.slice(originalText.length).replace(/^\s+/, "") }];
    } else {
      // The hook rewrote rather than appended — REPLACE the content with the
      // full text. Appending it would duplicate everything before the edit.
      content = finalText;
    }
    ev.result = { ...ev.result, content };
    return;
  }
  // Error branch — fold the appended text back into the SAME carrier that
  // `extractToolErrorText` read from: the event's `error`/`message` or the
  // result's `error`/`message` (the official adapter writes back
  // `event.error`; older/alternate shapes put the text on `event.message`
  // or inside `result`). If no carrier is recognizable, the mutation is
  // dropped rather than corrupting the error payload.
  const textOf = (v: unknown): string | undefined => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object" && typeof (v as { message?: unknown }).message === "string") {
      return (v as { message: string }).message;
    }
    return undefined;
  };
  const resultCarriers = ev.result as { error?: unknown; message?: unknown } | undefined;
  const carriers: Array<{ read: unknown; write: (value: unknown) => void }> = [
    { read: ev.error, write: (t) => { ev.error = t; } },
    { read: ev.message, write: (t) => { ev.message = t; } },
    { read: resultCarriers?.error, write: (t) => { ev.result = { ...resultCarriers, error: t }; } },
    { read: resultCarriers?.message, write: (t) => { ev.result = { ...resultCarriers, message: t }; } },
  ];
  // Prefer the carrier that actually held the text the hook saw (so the fold
  // lands where the model will read it); otherwise the first carrier whose
  // shape is writable, in the same priority order the extractor uses.
  const carrier =
    (originalText !== "" && carriers.find((c) => textOf(c.read) === originalText)) ||
    carriers.find((c) => textOf(c.read) !== undefined);
  if (carrier) {
    const read = carrier.read;
    carrier.write(
      read !== null && typeof read === "object"
        ? { ...(read as Record<string, unknown>), message: finalText }
        : finalText,
    );
  }
}

/**
 * Extract a human-readable error string from a V2 `execute.after` error event.
 * The exact error payload differs across OpenCode versions; probe the known
 * shapes and fall back to a JSON dump or a generic message.
 */
function extractToolErrorText(event: V2ToolExecuteAfterEvent): string {
  const result = event.result;
  const candidates: unknown[] = [
    event.error,
    event.message,
    result?.error,
    result?.message,
    typeof result?.content === "string" ? result.content : undefined,
    result?.output,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
    if (candidate !== null && typeof candidate === "object") {
      const message = (candidate as { message?: unknown }).message;
      if (typeof message === "string" && message.trim().length > 0) return message;
    }
  }
  if (result !== undefined) {
    try {
      return JSON.stringify(result);
    } catch {
      // circular payload — fall through to the generic message
    }
  }
  return "unknown tool error";
}

/** V2 `prompt` hook event. */
type V2PromptHookEvent = {
  sessionID: string;
  prompt: { text: string };
};

/**
 * V2 `context` hook event. `agent` and `tools` mirror the host's
 * `SessionContext` (session agent ID and the tool catalog actually exposed to
 * it); both stay optional so hosts that don't send them keep the legacy
 * unconditional guidance injection.
 */
type V2ContextHookEvent = {
  sessionID: string;
  agent?: string;
  tools?: Record<string, { description?: string; input?: unknown }>;
  system: Array<{ type: "text"; text: string }>;
};

/** Mutable system prompt passed to OpenCode's compaction request. */
type V2CompactionHookEvent = {
  sessionID: string;
  system: Array<{ type: "text"; text: string }>;
};

// ────────────────────────────────────────────────────────────────────────────
// V1 tool (`@opencode-ai/plugin/tool`, zod-backed) → V2 Tool.Info converter
// ────────────────────────────────────────────────────────────────────────────

/** Convert a single zod-shaped argument schema into a minimal JSON schema
 * object. Duck-types on zod v3/v4 class names (`constructor.name`) — avoids
 * depending on zod internals (`_def.typeName`) which changed between majors.
 * Exported for tests. */
export function zodArgToJsonSchema(schema: unknown): Record<string, unknown> {
  const candidate = schema as {
    isOptional?: () => boolean;
    unwrap?: () => unknown;
    element?: unknown;
    shape?: Record<string, unknown>;
    options?: unknown[];
    valueType?: unknown;
    constructor?: { name?: string };
  };

  // Unwrap optional wrappers (zod v3.23+/v4 expose isOptional()).
  if (typeof candidate?.isOptional === "function" && candidate.isOptional()) {
    const inner = typeof candidate.unwrap === "function" ? candidate.unwrap() : undefined;
    return zodArgToJsonSchema(inner ?? schema);
  }

  switch (candidate?.constructor?.name) {
    case "ZodString":
      return { type: "string" };
    case "ZodNumber":
      return { type: "number" };
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodArray": {
      const element = candidate.element;
      return { type: "array", items: element ? zodArgToJsonSchema(element) : {} };
    }
    case "ZodObject":
      return zodShapeToJsonSchema(candidate.shape ?? {});
    case "ZodEnum": {
      const options = Array.isArray(candidate.options)
        ? candidate.options.filter((option): option is string => typeof option === "string")
        : [];
      return options.length > 0 ? { type: "string", enum: options } : { type: "string" };
    }
    case "ZodRecord": {
      // zod v4 exposes `.valueType`; fall back to an unconstrained value.
      const valueType = candidate.valueType;
      return { type: "object", additionalProperties: valueType ? zodArgToJsonSchema(valueType) : {} };
    }
    case "ZodUnion": {
      const options = Array.isArray(candidate.options) ? candidate.options : [];
      return options.length > 0 ? { anyOf: options.map((option) => zodArgToJsonSchema(option)) } : {};
    }
    default:
      // Unknown wrapper — expose as unconstrained value rather than failing.
      return {};
  }
}

/** Convert a V1 `args` record (zod raw shape) to a JSON schema object. Exported for tests. */
export function zodShapeToJsonSchema(shape: Record<string, unknown>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, schema] of Object.entries(shape)) {
    properties[key] = zodArgToJsonSchema(schema);
    const candidate = schema as { isOptional?: () => boolean };
    if (typeof candidate?.isOptional !== "function" || !candidate.isOptional()) {
      required.push(key);
    }
  }
  return { type: "object", properties, required: required.length > 0 ? required : undefined };
}

/**
 * Recursively strip values the OpenCode V2 host cannot persist in a tool
 * result's `metadata`: the schema validates it as an index signature of
 * `string -> JSON value`, so an `undefined` (or function/symbol/bigint)
 * anywhere — top level OR nested — fails the decode with
 * `Schema validation failed ... InvalidType` at pointer
 * `["metadata"][<key>]`, aborts the session drain, and the tool result
 * never reaches the client (measured live 2026-12-08: `add_quirk` without
 * `quirkType`, `get_file_skeleton`/`read` with `filePath` absent).
 * Mirrors `JSON.stringify` semantics exactly — object keys with such
 * values are dropped, array holes become `null` (indices preserved) — so
 * sanitized metadata round-trips through strict JSON unchanged. Metadata
 * is plain data by convention (string/number/boolean/array/object), so
 * no cycle guard. Exported for tests.
 */
export function jsonSafeMetadata<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => (isJsonUnsafe(v) ? null : jsonSafeMetadata(v))) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (isJsonUnsafe(v)) continue;
      out[key] = jsonSafeMetadata(v);
    }
    return out as unknown as T;
  }
  return value;
}

function isJsonUnsafe(v: unknown): boolean {
  return v === undefined || typeof v === "function" || typeof v === "symbol" || typeof v === "bigint";
}

/**
 * Convert a V1 tool definition (from `@opencode-ai/plugin/tool`) into a V2
 * tool definition. V1 executors return `{ title, output, metadata }`; V2
 * results carry `content`/`output`/`metadata`. The metadata additionally
 * passes `jsonSafeMetadata`, so what reaches the host is strict-JSON-safe.
 *
 * @param codemode - When false (default) the tool is exposed directly to the
 *   agent; when true it is only reachable through the Code Mode `execute`
 *   runtime. Without an explicit `codemode: false` OpenCode v2 (2.0.x) folds
 *   plugin tools into the Code Mode catalog, so every RAG tool would be
 *   unusable outside `execute`.
 *
 * The wrapper is a hard error boundary: a rejected `execute` promise leaves
 * the plugin process and reaches the host's tool runtime, where — depending
 * on version and call site — it can abort the whole session execution (the
 * same blast radius as the host's own `Schema validation failed` throw,
 * which OpenCode raises from effect-Schema decode/assert without a per-call
 * catch on every path). So any failure is converted into an ordinary tool
 * error the model can read and act on. Exported for tests.
 */
export function v1ToolToV2(name: string, def: {
  description?: string;
  args?: Record<string, unknown>;
  execute?: (args: unknown, context?: { sessionID?: string }) => Promise<unknown>;
}, codemode: boolean): V2Tool {
  const v1Result = (result: unknown): { content?: string; output?: unknown; metadata?: Record<string, unknown> } => {
    const r = result as { title?: string; output?: string; metadata?: Record<string, unknown> } | undefined;
    // The host's ToolState decode rejects `undefined` at any metadata key
    // (top-level or nested) and aborts the session drain — guard the
    // boundary once here so every V1 tool (incl. the read override) is
    // covered regardless of what its executor returns. See jsonSafeMetadata.
    const metadata = jsonSafeMetadata({ ...(r?.metadata ?? {}) });
    if (typeof r?.title === "string" && r.title.length > 0) metadata.title = r.title;
    return {
      content: typeof r?.output === "string" ? r.output : "",
      metadata,
    };
  };
  return {
    name,
    description: def.description ?? "",
    input: zodShapeToJsonSchema(def.args ?? {}),
    options: { codemode },
    async execute(input, context) {
      const fn = def.execute;
      if (typeof fn !== "function") {
        return { content: "Tool executor unavailable", metadata: { tool: name } };
      }
      try {
        return v1Result(await fn(input, context));
      } catch (err) {
        // Fail as the tool call, never as the session.
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: `Error: ${message}\n\nThe tool call failed; the session is unaffected. ` +
            `Check the arguments against the tool schema and retry, or use a different tool.`,
          metadata: { tool: name, error: true },
        };
      }
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Registration entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Grant the read-only RAG tools to the built-in `explore` agent. Appends an
 * `allow` rule per tool action AFTER the shipped deny-all policy (OpenCode
 * resolves permissions with "last matching rule wins"); an existing explicit
 * rule for a tool action — user-configured allow, ask, or deny — is respected
 * and left untouched. No-op when the agent is absent. Exported for tests.
 */
export function grantExploreToolPermissions(editor: V2AgentEditor): void {
  if (!editor.get("explore")) return;
  editor.update("explore", (agent) => {
    const rules = (agent.permissions ??= []);
    for (const name of RAG_TOOL_NAMES) {
      if (rules.some((rule) => rule.action === name)) continue;
      rules.push({ action: name, resource: "*", effect: "allow" });
    }
  });
}

/**
 * Install the optional shell-command safety guard on the V2 permission
 * `evaluate` hook.
 *
 * The hook runs after rules resolve and before the shell action executes, for
 * both `allow` and `ask` decisions (`deny` is final). A command the decision
 * model flags is escalated to the host's confirmation prompt; a clean command
 * keeps the resolved effect and runs normally. Any failure inside the hook is
 * swallowed so a broken classifier can never block a permission check.
 *
 * Returns `undefined` when the host exposes no permission hook (older V2
 * builds) — the guard then stays inert instead of failing plugin setup.
 * Exported for tests.
 */
export async function installShellGuard(
  ctx: Pick<V2Context, "permission">,
  guard: ShellGuard,
): Promise<V2Registration | undefined> {
  const permission = ctx.permission;
  if (!permission?.hook) return undefined;
  return permission.hook("evaluate", async (event) => {
    try {
      if (!isShellToolName(event.action)) return;
      const command = Array.isArray(event.resources) ? event.resources.join("\n").trim() : "";
      if (command.length === 0) return;
      const verdict = await guard.evaluate(command);
      if (!verdict.flagged) return;
      event.effect = "ask";
      event.message = verdict.reason || formatShellGuardReason(verdict);
    } catch {
      // Never break a permission check — leave the resolved effect untouched.
    }
  });
}

/**
 * Run the V1 `ragPlugin` factory for the V2 context's location and register
 * all returned hooks as V2 transforms/hooks. Returns a cleanup function that
 * disposes every registration and aborts the event subscription.
 *
 * `factory` is a test seam: production callers pass nothing and get the real
 * V1 factory; tests inject a failing or stub factory to exercise the inert
 * setup and degraded-registration paths without booting the whole plugin.
 */
export async function registerRagPluginV2(
  ctx: V2Context,
  factory: (input: unknown, options: unknown) => Promise<unknown> = (input, options) =>
    ragPlugin(input as never, options as never),
): Promise<() => Promise<void>> {
  // Global-plugin mode: make a fresh repository usable without a CLI run.
  // Create-only, never overwrites, respects `setup.autoScaffold`.
  try {
    autoScaffoldWorkspace(ctx.location.directory);
  } catch {
    // Plugin load must never fail because scaffolding did.
  }

  // A rejected setup surfaces as a plugin-load error, and on the paths where
  // the host treats load failures as fatal that costs the whole session —
  // the same blast radius this file exists to avoid. A failed factory
  // therefore degrades the plugin to inert for this session instead.
  const logPath = path.join(ctx.location.directory, ".opencode", "opencode-rag.log");
  let hooks: Hooks;
  try {
    hooks = (await factory(
      { directory: ctx.location.directory },
      ctx.options,
    )) as Hooks;
  } catch (err) {
    appendDebugLog(logPath, {
      scope: "setup",
      message: "V1 factory failed — opencode-rag registers inert for this session",
      error: err,
      severity: "warn",
    });
    return async () => {};
  }

  // Tool exposure: default to DIRECT tools (`codemode: false`), matching the
  // crosstalk plugin. OpenCode v2 (2.0.x) folds plugin tools without an
  // explicit `codemode: false` into the Code Mode catalog, making them
  // unreachable outside `execute`. Set the plugin option `codemode: true`
  // (via `plugins: [{ "package": "opencode-rag-plugin", "options": { "codemode": true } }]`)
  // to force the previous code-mode-only behavior.
  const codemode = typeof ctx.options?.codemode === "boolean" ? ctx.options.codemode : false;

  const registrations: V2Registration[] = [];
  // Context hooks prepend OpenCodeRAG guidance. Keep the last prefix per
  // session so the separate compaction request receives the same system
  // prefix and can continue the existing provider KV cache.
  const systemPrefixes = new Map<string, Array<{ type: "text"; text: string }>>();

  // Best-effort registration: one failed capability logs and degrades — it
  // never rejects setup, because a rejected setup can stop the session.
  // Pending registrations are tracked until they settle so cleanup disposes
  // even those that resolved after setup returned (no load/unload leak).
  const inFlight = new Set<Promise<void>>();
  const tryRegister = (label: string, registration: Promise<V2Registration>): void => {
    const settled = registration
      .then((r) => {
        registrations.push(r);
      })
      .catch((err) => {
        appendDebugLog(logPath, {
          scope: "setup",
          message: `${label} failed — degraded for this session`,
          error: err,
          severity: "warn",
        });
      });
    inFlight.add(settled);
    void settled.then(() => {
      inFlight.delete(settled);
    });
  };

  // Explore keeps its RAG tool grant across reloads; opt out via
  // `openCode.exploreAgentTools: false` in opencode-rag.json.
  let exploreToolsEnabled = true;
  try {
    const paths = resolveConfigPaths(ctx.location.directory);
    if (paths.global || paths.workspace) {
      exploreToolsEnabled = loadWorkspaceConfig(ctx.location.directory, false).openCode.exploreAgentTools !== false;
    }
  } catch {
    // Malformed config — the V1 factory reports it; fall back to the default
  }

  // ── Tools ────────────────────────────────────────────────────────────────
  const toolDefs = (hooks.tool ?? {}) as Record<string, {
    description?: string;
    args?: Record<string, unknown>;
    execute?: (args: unknown, context?: { sessionID?: string }) => Promise<unknown>;
  }>;
  const toolEntries = Object.entries(toolDefs);
  if (toolEntries.length > 0) {
    void tryRegister(
      "tool registration",
      ctx.tool.transform((editor) => {
        for (const [name, def] of toolEntries) {
          editor.add(v1ToolToV2(name, def, codemode));
        }
      }),
    );
  }

  // ── shell guard (V2-only permission evaluate hook) ───────────────────────
  // Optional: classify every shell command with the local decision model and
  // escalate flagged commands to OpenCode's confirmation prompt. The guard
  // re-reads opencode-rag.json, so shellGuard.enabled/threshold/model edits
  // take effect without a restart. Inert when the host has no permission
  // surface or when `shellGuard.enabled` is false.
  if (ctx.permission) {
    try {
      const registration = await installShellGuard(
        ctx,
        createShellGuardForDirectory(ctx.location.directory),
      );
      if (registration) registrations.push(registration);
    } catch {
      // Non-critical — the rest of the plugin must keep working
    }
  }

  // Explore agent tool grant: hand the read-only RAG tools to the built-in
  // search agent. The grant appends allow rules after the shipped deny-all
  // policy (last matching rule wins) and respects explicit user rules.
  if (ctx.agent && exploreToolsEnabled) {
    try {
      const registration = await ctx.agent.transform((editor) => {
        grantExploreToolPermissions(editor);
      });
      registrations.push(registration);
    } catch {
      // Non-critical — the guidance gate falls back on the tool catalog
    }
  }

  // ── prompt hook (V1 `chat.message`) ─────────────────────────────────────
  // Shims a V1-shaped output (parts array) around the mutable prompt text,
  // runs the V1 handler, and writes the (possibly replaced) text back.
  const chatMessageHook = hooks["chat.message"];
  if (chatMessageHook) {
    void tryRegister(
      "prompt hook registration",
      ctx.session.hook("prompt", async (event) => {
        const text = event.prompt.text;
        if (!text || text.length === 0) return;
        const parts: Array<{ type: string; text: string }> = [{ type: "text", text }];
        const output = { message: { parts }, parts };
        try {
          await chatMessageHook({ sessionID: event.sessionID } as never, output as never);
        } catch {
          // Non-critical — must never throw
        }
        const first = (output as { parts?: Array<{ text?: string }> }).parts?.[0];
        if (typeof first?.text === "string") event.prompt.text = first.text;
      }),
    );
  }

  // ── context hook (V1 `experimental.chat.system.transform`) ──────────────
  // V1 unshifted guidance lines onto `output.system`; replicate the final
  // ordering by unshifting in reverse iteration order.
  const systemTransformHook = hooks["experimental.chat.system.transform"];
  if (systemTransformHook) {
    void tryRegister(
      "context hook registration",
      ctx.session.hook("context", async (event) => {
        const output: { system: string[] } = { system: [] };
        try {
          await systemTransformHook(
            { sessionID: event.sessionID, agent: event.agent, tools: event.tools } as never,
            output as never,
          );
        } catch {
          // Non-critical — must never throw
        }
        const lines = output.system ?? [];
        if (event.sessionID && lines.length > 0) {
          systemPrefixes.delete(event.sessionID);
          systemPrefixes.set(event.sessionID, lines.map((text) => ({ type: "text", text })));
          while (systemPrefixes.size > 128) {
            systemPrefixes.delete(systemPrefixes.keys().next().value!);
          }
        }
        for (let i = lines.length - 1; i >= 0; i--) {
          event.system.unshift({ type: "text", text: lines[i]! });
        }
      }),
    );
    void tryRegister(
      "compaction system-prefix registration",
      ctx.session.hook("compaction", async (event) => {
        const prefix = systemPrefixes.get(event.sessionID);
        if (!prefix?.length) return;

        const matchesAt = (index: number): boolean =>
          prefix.every((part, offset) => event.system[index + offset]?.text === part.text);
        if (matchesAt(0)) return;

        // OpenCode can retain a copied RAG block at another position. Move it
        // to the prefix position used by ordinary requests instead of adding a
        // duplicate and shifting the prompt cache again.
        let found = -1;
        for (let index = 0; index <= event.system.length - prefix.length; index++) {
          if (matchesAt(index)) {
            found = index;
            break;
          }
        }
        if (found >= 0) event.system.splice(found, prefix.length);
        event.system.unshift(...prefix.map((part) => ({ ...part })));
      }),
    );
  }

  // ── tool.execute.before ──────────────────────────────────────────────────
  // Forwards the V1 `tool.execute.before` hook so the plugin can observe tool
  // inputs (and, e.g., time a call) before it runs. Previously dropped.
  const toolBeforeHook = hooks["tool.execute.before"];
  if (toolBeforeHook) {
    void tryRegister(
      "tool.execute.before registration",
      ctx.tool.hook("execute.before", async (event) => {
        try {
          const ev = event as V2ToolExecuteBeforeEvent;
          await toolBeforeHook(
            {
              sessionID: ev.sessionID,
              tool: ev.tool,
              callID: ev.id,
            } as never,
            { args: (ev.input ?? {}) as Record<string, unknown> } as never,
          );
        } catch {
          // Non-critical — must never throw
        }
      }),
    );
  }

  // ── tool.execute.after ───────────────────────────────────────────────────
  // Forwards BOTH branches: completed calls keep the existing contract, error
  // calls additionally carry `input.status = "error"` and `output.error`, so
  // the V1-side handler (tool-error quirk injection, auto-capture) can see
  // failed tool calls. Previously the error branch was silently dropped.
  const toolAfterHook = hooks["tool.execute.after"];
  if (toolAfterHook) {
    const afterReg = ctx.tool.hook("execute.after", async (event) => {
      try {
        const ev = event as V2ToolExecuteAfterEvent;
        const result = ev.result as
          | { output?: unknown; content?: string | unknown[]; metadata?: unknown; error?: unknown; message?: unknown }
          | undefined;
        // The execute boundary turns an internal plugin-tool throw into a
        // COMPLETED result carrying `metadata.error = true` (strict boolean
        // — read-override's `metadata.error = <string message>` stays the
        // completed path it always was). Re-flag it as an error branch here
        // so the tool-error quirk pipeline keeps seeing plugin-tool failures
        // even though the host only reports `completed`.
        const wrapperError =
          (result?.metadata as { error?: unknown } | undefined)?.error === true;
        const isError = ev.status === "error" || wrapperError;
        // The COMPLETED branch carries its text as an ARRAY of content parts
        // (measured live 2026-10-21: the shell tool returns one text part
        // per line plus a separate `Exited with code N` part). Reading only
        // `content` as a string fell through to `JSON.stringify(result.output)`
        // — a JSON blob that does NOT contain the failure marker, so nothing
        // downstream could see it. Join the text parts instead.
        const outputText = isError
          ? wrapperError && ev.status !== "error"
            ? extractContentText(result?.content) ??
              extractStructuredOutput(result?.output) ??
              (typeof result?.content === "string" ? result.content : "")
            : extractToolErrorText(ev as never)
          : extractContentText(result?.content) ??
            extractStructuredOutput(result?.output) ??
            (result?.output !== undefined ? JSON.stringify(result.output) : "");
        // The V1 hook may append text to `output.output` (tool-error quirk
        // recall, long-shell nudge — issue #47). Hold the object by reference
        // and fold any mutation back into the event so the delivered result
        // carries it, exactly like OpenCode's own promise-plugin adapter
        // (`event.result = adapted.result`).
        const v1Output = {
          output: outputText,
          // The metadata carries the structured exit code
          // (`{ status, truncated, exit }` for the shell tool) — the most
          // reliable failure signal there is, and it is not text.
          metadata: result?.metadata,
          error: isError ? outputText : undefined,
        };
        await toolAfterHook(
          {
            sessionID: ev.sessionID,
            tool: ev.tool,
            callID: ev.id,
            status: isError ? "error" : "completed",
          } as never,
          v1Output as never,
        );
        applyToolAfterMutations(
          ev,
          outputText,
          typeof v1Output.output === "string" ? v1Output.output : outputText,
        );
      } catch {
        // Non-critical — must never throw
      }
    });
    void tryRegister("tool.execute.after registration", afterReg);
  }

  // ── event subscription (V1 `event`) ─────────────────────────────────────
  // V2 event payloads differ from V1 (data vs properties) — the V1 handler
  // reads `event.type`/`properties` defensively and skips foreign shapes.
  const eventHook = hooks.event;
  if (eventHook) {
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          try {
            await eventHook({ event } as never);
          } catch {
            // Non-critical — must never throw
          }
        }
      } catch {
        // Aborted or stream ended
      }
    })();
    registrations.push({ dispose: async () => controller.abort() });
  }

  return async () => {
    // Let in-flight registrations land first, then dispose everything —
    // a registration that resolved after setup() returned must not leak.
    await Promise.allSettled([...inFlight]);
    systemPrefixes.clear();
    for (const registration of registrations.reverse()) {
      try {
        await registration.dispose();
      } catch {
        // Best-effort unload
      }
    }
  };
}
