import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { registerSetupCommand } from "../../cli/commands/setup.js";

describe("setup CLI — compatibility", () => {
  it("still registers --no-ui as a deprecated no-op", () => {
    // The Configuration UI hand-off was removed (setup always returns to the
    // CLI), but the flag stays registered so existing scripts that pass
    // --no-ui do not break on an unknown option.
    const program = new Command();
    registerSetupCommand(program);
    const setup = program.commands.find((cmd) => cmd.name() === "setup");
    assert.ok(setup, "setup command should be registered");
    assert.ok(
      setup.options.some((option) => option.long === "--no-ui"),
      "setup should still expose --no-ui (deprecated no-op)",
    );
  });
});