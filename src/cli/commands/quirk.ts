/**
 * @fileoverview Quirk command — manage experiential agent memory
 * (add, update, list, rm, lint, sanitize, test).
 */
import type { Command } from "commander";
import { resolveCliContext, cleanupContext, logCliInfo, logCliError, c } from "../format.js";
import { addQuirk, listQuirks, lintQuirks, recallQuirks, removeQuirk, updateQuirk, sanitizeQuirks, formatSanitizeFindings } from "../../quirks/quirk-store.js";
import { collectSanitizeEvidence } from "../../quirks/auto-sanitize.js";

/**
 * Register the `quirk` command on the given Commander program.
 *
 * @param program - The Commander `Command` instance to register on.
 */
export function registerQuirkCommand(program: Command): void {
  const quirkCmd = program
    .command("quirk")
    .description("Manage experiential quirk memory (gotchas, preferences, decisions, constraints)");

  quirkCmd
    .command("add")
    .description("Add a new quirk")
    .argument("<content>", "quirk text")
    .option("-t, --type <type>", "quirk type: gotcha, preference, decision, environment-constraint")
    .option("--tag <tags...>", "tags for filtering")
    .option("--source-ref <path>", "source file path reference")
    .option("-c, --config <path>", "path to config file")
    .action(async (content: string, options: Record<string, string | string[] | undefined>) => {
      try {
        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;

        const quirk = await addQuirk(
          { embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() },
          {
            content,
            quirkType: options.type as string | undefined,
            tags: options.tag ? (Array.isArray(options.tag) ? options.tag : [options.tag as string]) : undefined,
            sourceRef: options.sourceRef as string | undefined,
          },
        );

        logCliInfo(ctx.logFilePath, "quirk add", `\n${c.success("Quirk added:")}`);
        logCliInfo(ctx.logFilePath, "quirk add", `  ${c.label("ID:")} ${quirk.id}`);
        logCliInfo(ctx.logFilePath, "quirk add", `  ${c.label("Type:")} ${quirk.quirkType ?? "general"}`);
        logCliInfo(ctx.logFilePath, "quirk add", `  ${c.label("Confidence:")} ${(quirk.confidence * 100).toFixed(0)}%`);
        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk add", `Failed to add quirk: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });

  quirkCmd
    .command("update")
    .description("Update a quirk by ID (content, type, tags, confidence, source ref)")
    .argument("<id>", "quirk ID")
    .option("--content <text>", "replacement quirk text")
    .option("-t, --type <type>", "quirk type: gotcha, preference, decision, environment-constraint")
    .option("--tag <tags...>", "replacement tags for filtering")
    .option("--confidence <0-1>", "replacement confidence", parseFloat)
    .option("--source-ref <path>", "source file path reference")
    .option("-c, --config <path>", "path to config file")
    .action(async (id: string, options: Record<string, unknown>) => {
      try {
        const confidence = options.confidence as number | undefined;
        if (confidence !== undefined && (Number.isNaN(confidence) || confidence < 0 || confidence > 1)) {
          logCliError(resolveLogPath(), "quirk update", "Failed to update quirk: --confidence must be a number between 0 and 1");
          process.exit(1);
        }

        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;
        const tags = options.tag as string | string[] | undefined;

        const quirk = await updateQuirk(
          { embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() },
          id,
          {
            content: options.content as string | undefined,
            quirkType: options.type as string | undefined,
            tags: tags ? (Array.isArray(tags) ? tags : [tags]) : undefined,
            confidence,
            sourceRef: options.sourceRef as string | undefined,
          },
        );

        logCliInfo(ctx.logFilePath, "quirk update", `\n${c.success("Quirk updated:")}`);
        logCliInfo(ctx.logFilePath, "quirk update", `  ${c.label("ID:")} ${quirk.id}`);
        logCliInfo(ctx.logFilePath, "quirk update", `  ${c.label("Type:")} ${quirk.quirkType ?? "general"}`);
        logCliInfo(ctx.logFilePath, "quirk update", `  ${c.label("Confidence:")} ${(quirk.confidence * 100).toFixed(0)}%`);
        logCliInfo(ctx.logFilePath, "quirk update", `  ${c.label("Content:")} ${quirk.content}`);
        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk update", `Failed to update quirk: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });

  quirkCmd
    .command("list")
    .description("List all quirks")
    .option("-c, --config <path>", "path to config file")
    .action(async (options: Record<string, string | undefined>) => {
      try {
        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;
        const quirks = await listQuirks({ embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() });

        logCliInfo(ctx.logFilePath, "quirk list", `\n${c.num(quirks.length)} quirk(s):\n`);
        for (const q of quirks) {
          const badge = q.quirkType ? `[${q.quirkType}] ` : "";
          const tags = q.tags.length > 0 ? ` (${q.tags.join(", ")})` : "";
          const date = q.lastObserved ? new Date(q.lastObserved).toLocaleDateString() : "";
          logCliInfo(ctx.logFilePath, "quirk list", `  ${c.value(badge)}${c.file(q.content)}${c.dim(tags)} ${c.dim(date)}`);
          logCliInfo(ctx.logFilePath, "quirk list", `    ${c.dim(`id: ${q.id}`)}`);
        }
        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk list", `Failed to list quirks: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });

  quirkCmd
    .command("rm")
    .description("Remove a quirk by ID")
    .argument("<id>", "quirk ID")
    .option("-c, --config <path>", "path to config file")
    .action(async (id: string, options: Record<string, string | undefined>) => {
      try {
        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;
        await removeQuirk({ embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() }, id);
        logCliInfo(ctx.logFilePath, "quirk rm", `\n${c.success("Quirk removed:")} ${id}`);
        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk rm", `Failed to remove quirk: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });

  quirkCmd
    .command("lint")
    .description("Health-check quirks (low confidence, stale, duplicates)")
    .option("-c, --config <path>", "path to config file")
    .action(async (options: Record<string, string | undefined>) => {
      try {
        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;
        const issues = await lintQuirks({ embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() });

        if (issues.length === 0) {
          logCliInfo(ctx.logFilePath, "quirk lint", c.success("\nNo issues found. All quirks look healthy."));
        } else {
          logCliInfo(ctx.logFilePath, "quirk lint", `\n${c.warn(`${issues.length} issue(s) found:`)}\n`);
          for (const issue of issues) {
            logCliInfo(ctx.logFilePath, "quirk lint", `  • ${issue}`);
          }
        }
        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk lint", `Failed to lint quirks: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });

  quirkCmd
    .command("sanitize")
    .description("Find outdated quirks (low confidence, near-duplicates, dead sourceRefs, contradiction candidates); --apply removes the deterministic ones")
    .option("--apply", "mutate: tombstone (or reduce, per memory.sanitize.action) the deterministic findings")
    .option("--no-evidence", "skip the git/wiki contradiction walk")
    .option("-c, --config <path>", "path to config file")
    .action(async (options: Record<string, unknown>) => {
      try {
        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;
        const san = config.memory?.sanitize;
        const deps = { embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() };
        const quirksPre = await listQuirks(deps);
        // The CLI runs at the workspace root; a non-git checkout simply
        // yields no commit evidence (the signal degrades, the run proceeds).
        const evidence = options.evidence === false
          ? {
              commitTouches: null as null,
              wikiMatches: () => [] as { pageId: string; title: string; lastReviewedRaw?: string }[],
            }
          : collectSanitizeEvidence(process.cwd(), quirksPre, config);
        if (options.apply && san?.enabled === false) {
          logCliError(resolveLogPath(), "quirk sanitize", "--apply is disabled: memory.sanitize.enabled is false in the config");
          await cleanupContext(ctx);
          process.exit(1);
        }
        const result = await sanitizeQuirks(deps, {
          apply: options.apply === true,
          worktree: process.cwd(),
          commitTouches: evidence.commitTouches,
          wikiMatches: evidence.wikiMatches,
        });
        for (const line of formatSanitizeFindings(result, options.apply === true)) {
          logCliInfo(ctx.logFilePath, "quirk sanitize", line);
        }
        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk sanitize", `Failed to sanitize quirks: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });

  quirkCmd
    .command("test")
    .description("Test whether a quirk with similar content already exists")
    .argument("<content>", "quirk text to test")
    .option("-c, --config <path>", "path to config file")
    .action(async (content: string, options: Record<string, string | undefined>) => {
      try {
        const ctx = await resolveCliContext(options, resolveLogPath());
        const { config, embedder, store, keywordIndex } = ctx;

        const results = await recallQuirks(
          { embedder, store, keywordIndex: keywordIndex!, cfg: config, storePath: ctx.storePath, flushState: () => ctx.stateSync?.flush(["quirks"]) ?? Promise.resolve() },
          content,
          { topK: 5 },
        );

        if (results.length > 0) {
          logCliInfo(ctx.logFilePath, "quirk test", c.warn("\n✗ Similar quirk(s) already exist — quirk has NOT been appended:\n"));
          for (const r of results) {
            const badge = r.chunk.metadata.quirkType ? `[${r.chunk.metadata.quirkType}] ` : "";
            const tags = r.chunk.metadata.tags?.length ? ` (${r.chunk.metadata.tags.join(", ")})` : "";
            const confidence = r.chunk.metadata.confidence ? `${(r.chunk.metadata.confidence * 100).toFixed(0)}% confidence` : "";
            logCliInfo(ctx.logFilePath, "quirk test", `  ${c.value(badge)}${c.file(r.chunk.content)}${c.dim(tags)}`);
            logCliInfo(ctx.logFilePath, "quirk test", `  ${c.dim(confidence)}`);
            logCliInfo(ctx.logFilePath, "quirk test", "");
          }
        } else {
          logCliInfo(ctx.logFilePath, "quirk test", c.success("\n✓ No matching quirk found — safe to append\n"));
        }

        await cleanupContext(ctx);
      } catch (err) {
        logCliError(resolveLogPath(), "quirk test", `Failed to test quirk: ${(err as Error).message}`, err);
        process.exit(1);
      }
    });
}

function resolveLogPath(): string {
  return "./.opencode/opencode-rag.log";
}
