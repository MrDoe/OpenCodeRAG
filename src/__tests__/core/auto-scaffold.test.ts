import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoScaffoldWorkspace } from "../../core/auto-scaffold.js";

/**
 * The auto-scaffold opt-out consults the EFFECTIVE config (defaults < global <
 * workspace), so this file must isolate the user-level config layer: the real
 * machine global file (e.g. `setup.autoScaffold:false` on a dev machine) would
 * otherwise flip every fresh-temp-workspace case. Pattern mirrors
 * src/__tests__/core/bootstrap.test.ts.
 */
const originalUserProfile = process.env.USERPROFILE;
const originalHome = process.env.HOME;
const originalXdgConfig = process.env.XDG_CONFIG_HOME;

let dir = "";
let isolatedHome = "";

/** Path of the machine-global config under the isolated home. */
function globalConfigFile(): string {
  return join(process.env.XDG_CONFIG_HOME!, "opencode", "opencode-rag.json");
}

/** Write the machine-global layer (creating $XDG_CONFIG_HOME/opencode/). */
function writeGlobalConfig(content: string): void {
  const target = globalConfigFile();
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf-8");
}

function removeGlobalConfig(): void {
  try {
    rmSync(globalConfigFile(), { force: true });
  } catch {
    // ignore
  }
}

before(() => {
  isolatedHome = mkdtempSync(join(tmpdir(), "opencode-rag-autoscaffold-home-"));
  process.env.USERPROFILE = isolatedHome;
  process.env.HOME = isolatedHome;
  process.env.XDG_CONFIG_HOME = join(isolatedHome, ".config");
});

after(() => {
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdgConfig;
  try {
    rmSync(isolatedHome, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "opencode-rag-autoscaffold-"));
  writeFileSync(join(dir, "package.json"), "{}", "utf-8");
});

afterEach(() => {
  removeGlobalConfig();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe("autoScaffoldWorkspace", () => {
  it("creates the missing workspace files once", () => {
    const first = autoScaffoldWorkspace(dir);
    assert.ok(first.created.includes(".opencode/opencode-rag.json"));
    assert.ok(first.created.includes(".opencode/.gitignore"));
    assert.ok(first.created.includes(".opencode/skills/opencode-rag/SKILL.md"));
    assert.ok(first.created.includes(".opencode/skills/make-decision/SKILL.md"));
    assert.ok(first.created.includes("AGENTS.md"));

    const config = JSON.parse(readFileSync(join(dir, ".opencode", "opencode-rag.json"), "utf-8")) as Record<string, unknown>;
    assert.equal(config.embedding, undefined, "provider settings stay global");
    assert.equal(config.setup !== undefined && (config.setup as { autoScaffold: boolean }).autoScaffold, true);
    assert.ok(readFileSync(join(dir, "AGENTS.md"), "utf-8").includes("<!-- BEGIN opencode-rag -->"));

    const second = autoScaffoldWorkspace(dir);
    assert.deepEqual(second.created, [], "second run is a no-op");
  });

  it("respects setup.autoScaffold: false", () => {
    autoScaffoldWorkspace(dir);
    const configPath = join(dir, ".opencode", "opencode-rag.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    config.setup = { autoScaffold: false };
    writeFileSync(configPath, JSON.stringify(config), "utf-8");
    rmSync(join(dir, ".opencode", "skills", "make-decision"), { recursive: true, force: true });

    const result = autoScaffoldWorkspace(dir);
    assert.deepEqual(result.created, []);
    assert.equal(existsSync(join(dir, ".opencode", "skills", "make-decision")), false);
  });

  it("never overwrites an existing AGENTS.md or config", () => {
    writeFileSync(join(dir, "AGENTS.md"), "# Custom\n", "utf-8");
    autoScaffoldWorkspace(dir);
    assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf-8"), "# Custom\n");
    const config = JSON.parse(readFileSync(join(dir, ".opencode", "opencode-rag.json"), "utf-8")) as Record<string, unknown>;
    assert.equal(config.embedding, undefined);
  });

  // --- issue #45: the global layer must reach fresh workspaces ---

  it("honors a GLOBAL setup.autoScaffold:false in a fresh workspace (#45)", () => {
    writeGlobalConfig(JSON.stringify({ setup: { autoScaffold: false } }));

    const result = autoScaffoldWorkspace(dir);
    assert.deepEqual(result.created, [], "global opt-out must suppress scaffolding");
    assert.equal(existsSync(join(dir, ".opencode", "opencode-rag.json")), false);
    assert.equal(existsSync(join(dir, ".opencode", ".gitignore")), false);
    assert.equal(existsSync(join(dir, ".opencode", "skills")), false);
    assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  });

  it("lets a workspace setup.autoScaffold:true win over a global false (#45)", () => {
    writeGlobalConfig(JSON.stringify({ setup: { autoScaffold: false } }));
    const workspaceConfig = { setup: { autoScaffold: true } };
    mkdirSync(join(dir, ".opencode"), { recursive: true });
    const configPath = join(dir, ".opencode", "opencode-rag.json");
    writeFileSync(configPath, JSON.stringify(workspaceConfig), "utf-8");

    const result = autoScaffoldWorkspace(dir);
    assert.ok(!result.created.includes(".opencode/opencode-rag.json"), "existing config is not recreated");
    assert.ok(result.created.includes(".opencode/.gitignore"));
    assert.ok(result.created.includes(".opencode/skills/opencode-rag/SKILL.md"));
    assert.ok(result.created.includes(".opencode/skills/make-decision/SKILL.md"));
    assert.ok(result.created.includes("AGENTS.md"));
    assert.equal(readFileSync(configPath, "utf-8"), JSON.stringify(workspaceConfig), "workspace config untouched");
  });

  it("scaffolds normally when the global config has no setup section (#45)", () => {
    writeGlobalConfig(JSON.stringify({ logging: { level: "none" } }));

    const result = autoScaffoldWorkspace(dir);
    assert.ok(result.created.includes(".opencode/opencode-rag.json"));
    assert.ok(result.created.includes(".opencode/.gitignore"));
    assert.ok(result.created.includes(".opencode/skills/opencode-rag/SKILL.md"));
    assert.ok(result.created.includes(".opencode/skills/make-decision/SKILL.md"));
    assert.ok(result.created.includes("AGENTS.md"));
  });

  it("falls back to scaffolding on a malformed global config, no workspace file (#45)", () => {
    writeGlobalConfig("{ this is not valid JSON");

    const result = autoScaffoldWorkspace(dir);
    assert.ok(result.created.includes(".opencode/opencode-rag.json"), "malformed global layer must not block scaffolding");
    assert.ok(result.created.includes(".opencode/skills/opencode-rag/SKILL.md"));
    assert.ok(result.created.includes("AGENTS.md"));
  });
});