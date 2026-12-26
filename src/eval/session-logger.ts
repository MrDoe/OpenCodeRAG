/**
 * @fileoverview Creates a SessionLogger that captures OpenCode plugin events and RAG context as JSONL.
 *
 * Handles BOTH event generations (measured live 2026-12-26 against
 * opencode v2.3.2 via a throwaway bus probe):
 * - V1: `message.updated` / `message.part.updated` / `session.created` /
 *   `session.status`, payload in `event.properties`.
 * - V2: `session.execution.*` / `session.step.*` / `session.tool.*`, payload
 *   in `event.data` (V2 never sets `properties`). V2 has NO per-message final
 *   event — the per-step `session.step.ended` carries `{ finish, cost,
 *   tokens }` and `session.step.started` carries `{ model, started }`, so a
 *   completed assistant message is ASSEMBLED from its steps and flushed when
 *   the execution terminates (`session.execution.{succeeded,failed,
 *   interrupted}`) or the next assistant message begins.
 * A handler that listens for a foreign generation's names silently does
 * nothing — that is how the eval log was empty on V2 for months.
 */
import type { SessionEvent, TokenUsage } from "./types.js";
import { appendSessionEvent } from "./storage.js";

interface EventLike {
  type: string;
  properties?: Record<string, unknown>;
  data?: Record<string, unknown>;
  /** Event creation timestamp (epoch ms) — present on V2 bus events. */
  created?: number;
}

interface MessageInfo {
  id: string;
  sessionID: string;
  role: string;
  modelID?: string;
  providerID?: string;
  tokens?: TokenUsage;
  cost?: number;
  finish?: string;
  time?: { created?: number; completed?: number };
  error?: { name?: string };
  title?: string;
}

interface PartInfo {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;
  tool?: string;
  state?: {
    status: string;
    input?: Record<string, unknown>;
    time?: { start?: number; end?: number };
  };
  tokens?: TokenUsage;
  cost?: number;
  reason?: string;
}

/** Bounded growth: at most this many sessions with a pending assistant message. */
const MAX_PENDING_MESSAGES = 50;
/** Bounded growth: in-flight tool calls across all sessions. */
const MAX_PENDING_TOOLS = 256;

/** Accumulated per-assistant-message state assembled from V2 step events. */
interface PendingMessage {
  messageID: string;
  modelID?: string;
  providerID?: string;
  timeCreated?: number;
  lastTs: number;
  tokens: TokenUsage;
  cost: number;
  finish?: string;
}

interface PendingTool {
  tool: string;
  messageID?: string;
  start: number;
}

function emptyTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? v as Record<string, unknown>
    : undefined;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Insert into a Map, evicting oldest entries when over cap (bounded growth). */
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/** Logger interface for capturing OpenCode session events and RAG context injections to disk. */
export interface SessionLogger {
  onEvent(event: EventLike): void;
  onRagContext(sessionID: string, messageID: string | undefined, context: {
    chunkCount: number;
    uniqueFiles: number;
    contextTokens: number;
    topScore: number;
    retrievalTimeMs: number;
  }): void;
}

/**
 * Create a SessionLogger that writes events and RAG context metadata
 * as JSONL into the given store path.
 */
export function createSessionLogger(storePath: string): SessionLogger {
  // V2 message assembly state (per session) and in-flight tool state.
  const pendingMessages = new Map<string, PendingMessage>();
  const pendingTools = new Map<string, PendingTool>();

  const flushPendingMessage = (sessionID: string, extra?: { finish?: string; errorName?: string }): void => {
    const agg = pendingMessages.get(sessionID);
    if (!agg) return;
    pendingMessages.delete(sessionID);
    appendSessionEvent(storePath, {
      ts: Date.now(),
      event: "message",
      sessionID,
      messageID: agg.messageID,
      role: "assistant",
      modelID: agg.modelID,
      providerID: agg.providerID,
      tokens: agg.tokens,
      cost: agg.cost,
      finish: extra?.finish ?? agg.finish,
      timeCreated: agg.timeCreated,
      timeCompleted: agg.lastTs,
      errorName: extra?.errorName,
    });
  };

  return {
    onEvent(event: EventLike): void {
      try {
        // V1 carries the payload in `properties`, V2 in `data` — never both.
        const props = event.properties ?? event.data;
        if (!props) return;
        const evTs = typeof event.created === "number" ? event.created : Date.now();

        switch (event.type) {
          case "message.updated": {
            const info = props.info as MessageInfo | undefined;
            if (!info || info.role !== "assistant") return;

            // message.updated fires repeatedly DURING streaming — only record
            // completed messages (time.completed/finish/error set), otherwise
            // every token chunk triggers a synchronous disk write on the
            // event hot path and the log fills with redundant entries.
            const isFinal = !!info.time?.completed || !!info.finish || !!info.error;
            if (!isFinal) return;

            const ev: SessionEvent = {
              ts: Date.now(),
              event: "message",
              sessionID: info.sessionID,
              messageID: info.id,
              role: "assistant",
              modelID: info.modelID,
              providerID: info.providerID,
              tokens: info.tokens,
              cost: info.cost,
              finish: info.finish,
              timeCreated: info.time?.created,
              timeCompleted: info.time?.completed,
              errorName: info.error?.name,
            };
            appendSessionEvent(storePath, ev);
            break;
          }

          case "message.part.updated": {
            const part = props.part as PartInfo | undefined;
            if (!part) return;

            if (part.type === "step-finish") {
              const ev: SessionEvent = {
                ts: Date.now(),
                event: "step",
                sessionID: part.sessionID,
                messageID: part.messageID,
                stepTokens: part.tokens,
                stepCost: part.cost,
                stepReason: part.reason,
              };
              appendSessionEvent(storePath, ev);
            }

            if (part.type === "tool") {
              const state = part.state;
              const status = state?.status as SessionEvent["toolStatus"];
              const timeStart = state?.time?.start;
              const timeEnd = state?.time?.end;
              const duration = (timeStart != null && timeEnd != null) ? timeEnd - timeStart : undefined;

              const ev: SessionEvent = {
                ts: Date.now(),
                event: "tool",
                sessionID: part.sessionID,
                messageID: part.messageID,
                tool: part.tool,
                toolStatus: status,
                toolTimeStart: timeStart,
                toolTimeEnd: timeEnd,
                toolDurationMs: duration,
              };
              appendSessionEvent(storePath, ev);
            }
            break;
          }

          case "session.created": {
            const info = props.info as { id?: string; title?: string } | undefined;
            if (!info?.id) return;

            const ev: SessionEvent = {
              ts: Date.now(),
              event: "session.created",
              sessionID: info.id,
              sessionTitle: info.title,
            };
            appendSessionEvent(storePath, ev);
            break;
          }

          case "session.status": {
            const sessionID = props.sessionID as string | undefined;
            const status = props.status as { type?: string } | undefined;
            if (!sessionID) return;

            const ev: SessionEvent = {
              ts: Date.now(),
              event: "session.status",
              sessionID,
              sessionStatus: status?.type,
            };
            appendSessionEvent(storePath, ev);
            break;
          }

          // ── OpenCode V2 (payload in `data`) ─────────────────────────────

          case "session.step.started": {
            const sessionID = props.sessionID as string | undefined;
            const messageID = props.assistantMessageID as string | undefined;
            if (!sessionID || !messageID) return;

            const existing = pendingMessages.get(sessionID);
            // A different assistant message began without the execution
            // terminating (retry/crash) — flush what we have first.
            if (existing && existing.messageID !== messageID) {
              flushPendingMessage(sessionID);
            }
            if (existing && existing.messageID === messageID) break;

            const model = asRecord(props.model);
            const agg: PendingMessage = {
              messageID,
              modelID: typeof model?.id === "string" ? model.id : undefined,
              providerID: typeof model?.providerID === "string" ? model.providerID : undefined,
              timeCreated: typeof props.started === "number" ? props.started : evTs,
              lastTs: evTs,
              tokens: emptyTokens(),
              cost: 0,
            };
            boundedSet(pendingMessages, sessionID, agg, MAX_PENDING_MESSAGES);
            break;
          }

          case "session.step.ended": {
            const sessionID = props.sessionID as string | undefined;
            const messageID = props.assistantMessageID as string | undefined;
            if (!sessionID || !messageID) return;

            const tokens = asRecord(props.tokens);
            const cache = asRecord(tokens?.cache);
            const stepTokens: TokenUsage = tokens
              ? {
                  input: num(tokens.input),
                  output: num(tokens.output),
                  reasoning: num(tokens.reasoning),
                  cache: { read: num(cache?.read), write: num(cache?.write) },
                }
              : emptyTokens();
            const cost = num(props.cost);
            const finish = typeof props.finish === "string" ? props.finish : undefined;

            const ev: SessionEvent = {
              ts: Date.now(),
              event: "step",
              sessionID,
              messageID,
              stepTokens,
              stepCost: cost,
              stepReason: finish,
            };
            appendSessionEvent(storePath, ev);

            // Accumulate toward the per-message total flushed at execution end.
            let agg = pendingMessages.get(sessionID);
            if (!agg || agg.messageID !== messageID) {
              if (agg) flushPendingMessage(sessionID);
              agg = { messageID, timeCreated: evTs, lastTs: evTs, tokens: emptyTokens(), cost: 0 };
              boundedSet(pendingMessages, sessionID, agg, MAX_PENDING_MESSAGES);
            }
            agg.tokens.input += stepTokens.input;
            agg.tokens.output += stepTokens.output;
            agg.tokens.reasoning += stepTokens.reasoning;
            agg.tokens.cache.read += stepTokens.cache.read;
            agg.tokens.cache.write += stepTokens.cache.write;
            agg.cost += cost;
            agg.lastTs = evTs;
            if (finish) agg.finish = finish;
            break;
          }

          case "session.execution.succeeded": {
            const sessionID = props.sessionID as string | undefined;
            if (sessionID) flushPendingMessage(sessionID);
            break;
          }

          case "session.execution.failed": {
            const sessionID = props.sessionID as string | undefined;
            if (!sessionID) break;
            const err = props.error;
            const errorName =
              (typeof err === "object" && err !== null && typeof (err as { name?: unknown }).name === "string"
                ? (err as { name: string }).name
                : undefined) ?? (typeof err === "string" ? "Error" : undefined);
            flushPendingMessage(sessionID, { finish: "error", errorName });
            break;
          }

          case "session.execution.interrupted": {
            const sessionID = props.sessionID as string | undefined;
            if (sessionID) flushPendingMessage(sessionID, { finish: "interrupted" });
            break;
          }

          case "session.tool.input.started": {
            const sessionID = props.sessionID as string | undefined;
            const callID = typeof props.id === "string" ? props.id : undefined;
            const tool = typeof props.name === "string" ? props.name : undefined;
            if (!sessionID || !callID || !tool) return;
            boundedSet(
              pendingTools,
              `${sessionID}|${callID}`,
              {
                tool,
                messageID: typeof props.assistantMessageID === "string" ? props.assistantMessageID : undefined,
                start: evTs,
              },
              MAX_PENDING_TOOLS,
            );
            break;
          }

          case "session.tool.success":
          case "session.tool.failed": {
            const sessionID = props.sessionID as string | undefined;
            const callID = typeof props.id === "string" ? props.id : undefined;
            if (!sessionID || !callID) return;
            const key = `${sessionID}|${callID}`;
            const pending = pendingTools.get(key);
            if (!pending) return; // started-event missed — no tool name to record
            pendingTools.delete(key);

            const end = evTs;
            const ev: SessionEvent = {
              ts: Date.now(),
              event: "tool",
              sessionID,
              messageID: pending.messageID,
              tool: pending.tool,
              toolStatus: event.type === "session.tool.success" ? "completed" : "error",
              toolTimeStart: pending.start,
              toolTimeEnd: end,
              toolDurationMs: end - pending.start,
            };
            appendSessionEvent(storePath, ev);
            break;
          }

          default:
            break;
        }
      } catch {
        // Event logging must never break the plugin.
      }
    },

    onRagContext(sessionID, messageID, context): void {
      try {
        const ev: SessionEvent = {
          ts: Date.now(),
          event: "rag.context",
          sessionID,
          messageID,
          ragInjected: context.chunkCount > 0,
          ragChunkCount: context.chunkCount,
          ragUniqueFiles: context.uniqueFiles,
          ragContextTokens: context.contextTokens,
          ragTopScore: context.topScore,
          ragRetrievalTimeMs: context.retrievalTimeMs,
        };
        appendSessionEvent(storePath, ev);
      } catch {
        // Logging must never break the plugin.
      }
    },
  };
}
