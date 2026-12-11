/**
 * @fileoverview Create-only workspace scaffolding for the OpenCode plugin.
 *
 * With the plugin installed globally, a repository does not need a CLI run
 * before it works: on first load the plugin creates the missing workspace
 * files itself (config, skills, `AGENTS.md`, `.gitignore`). Existing files are
 * never overwritten, and `setup.autoScaffold: false` disables the behaviour.
 */

import path from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { findConfigFile, loadWorkspaceConfig, projectConfigPath } from "./config.js";
import type { OpenCodeShellConfig } from "./config.js";
import type { AgentGuidanceDetail } from "../opencode/system-guidance.js";
import { appendDebugLog } from "./fileLogger.js";
import {
  generateDecisionSkillFile,
  generateDefaultConfigJson,
  generateSkillFile,
  mergeAgentsMdContent,
  mergeGitignoreContent,
} from "../cli/commands/workspace-helpers.js";

/** Result of {@link autoScaffoldWorkspace}. */
export interface AutoScaffoldResult {
  /** Workspace-relative paths created during this call. */
  created: string[];
}

/** Write a file when it does not exist yet. */
function createIfMissing(filePath: string, content: string, created: string[], relativeTo: string): void {
  if (existsSync(filePath)) return;
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
  created.push(path.relative(relativeTo, filePath).replace(/\\/g, "/"));
}

/**
 * Create the missing workspace files for `directory`.
 *
 * Only runs when the effective `setup.autoScaffold` (merged
 * defaults < global < workspace, so a global opt-out reaches fresh
 * workspaces — issue #45) permits it. The function never overwrites an
 * existing file and never throws (plugin load must not break).
 */
export function autoScaffoldWorkspace(directory: string): AutoScaffoldResult {
  const created: string[] = [];
  try {
    const existingConfig = findConfigFile(directory);
    // Issue #45: the opt-out must consult the EFFECTIVE config (defaults <
    // global < workspace), not only an existing workspace file. A FRESH
    // workspace never reached this check, so a machine-wide
    // `setup.autoScaffold: false` was ignored - and the scaffolded file then
    // shadowed global feature toggles. loadWorkspaceConfig already merges the
    // layers; with neither file present it resolves to DEFAULT_CONFIG (gate
    // open) and the create-only behaviour stands. Malformed layer: historical
    // fallback, still fill in the missing files.
    try {
      const cfg = loadWorkspaceConfig(directory, false);
      if (cfg.setup?.autoScaffold === false) return { created };
    } catch {
      // Malformed config: still fill in the missing files.
    }

    const opencodeDir = path.join(directory, ".opencode");
    const configPath = projectConfigPath(directory);
    mkdirSync(opencodeDir, { recursive: true });

    if (!existingConfig) {
      createIfMissing(configPath, generateDefaultConfigJson(), created, directory);
    }

    createIfMissing(
      path.join(opencodeDir, ".gitignore"),
      mergeGitignoreContent(undefined),
      created,
      directory,
    );
    createIfMissing(
      path.join(opencodeDir, "skills", "opencode-rag", "SKILL.md"),
      generateSkillFile(),
      created,
      directory,
    );
    createIfMissing(
      path.join(opencodeDir, "skills", "make-decision", "SKILL.md"),
      generateDecisionSkillFile(),
      created,
      directory,
    );

    const agentsPath = path.join(directory, "AGENTS.md");
    if (!existsSync(agentsPath)) {
      let promptEnforcement = true;
      let decisionEnabled = false;
      let routeBeforeAsking = false;
      let agentsMdDetail: AgentGuidanceDetail = "auto";
      let injectedAtRuntime = true;
      let shellCfg: OpenCodeShellConfig | undefined;
      try {
        const cfg = loadWorkspaceConfig(directory, false);
        promptEnforcement = cfg.memory?.promptEnforcement ?? true;
        decisionEnabled = cfg.decision?.enabled ?? false;
        routeBeforeAsking = cfg.decision?.routeBeforeAsking ?? false;
        agentsMdDetail = cfg.openCode?.agentsMdDetail ?? "auto";
        injectedAtRuntime = cfg.openCode?.injectSystemPrompt !== false;
        shellCfg = cfg.openCode?.shell;
      } catch {
        // Defaults.
      }
      createIfMissing(
        agentsPath,
        mergeAgentsMdContent(undefined, { promptEnforcement, decisionEnabled, routeBeforeAsking, agentsMdDetail, injectedAtRuntime, shell: shellCfg }),
        created,
        directory,
      );
    }

    if (created.length > 0) {
      appendDebugLog(
        path.join(opencodeDir, "opencode-rag.log"),
        {
          scope: "setup",
          message: `auto-scaffolded workspace files: ${created.join(", ")}`,
        },
        "info",
      );
    }
  } catch {
    // Never break plugin load because a workspace could not be scaffolded.
  }
  return { created };
}
