# Softcode Compiler & Test Harness (`~/compiler`)

Standalone TinyMUX/UrsaMU softcode engine extracted from `~/github/ursamu`, paired with an in-memory world fixture, Mocha-style BDD test runner, and `.mux` softcode builder/linter.

## Structure

- `src/engine/` — Extracted softcode evaluator (`@ursamu/mushcode` + full UrsaMU stdlib, substitutions, parent-walking attribute resolution, and `$pattern` matching) with zero `@ursamu/core` or KV database dependencies.
- `src/fixture/` — `SoftcodeWorld` in-memory object database, `OutputCapture` (`sentTo`, `roomMessages`, `cemits`, `commands`), `$pattern` command dispatcher, and `commandFixture()` / `functionFixture()` stubs/mocks (per-world; function fixtures can stand in for missing functions or override builtins).
- `src/test/` — Mocha-style BDD API (`describe`, `context`, `it`, `before`, `after`, `beforeEach`, `afterEach`, `useWorldFixture`, `expect`) that runs under both `deno test` and the standalone Mocha-style CLI reporter.
- `src/builder/` — `.mux` script parser (`parseMuxScript`), static linter (`lintSoftcode`), bundler (`buildSoftcode`), fixture loader (`loadMuxIntoWorld`), and the `softcheck.fixtures.json` support (`loadFixtures`, `applyFixtures`, `scaffoldFixtures`, `findUnknownFunctions`).
- `src/engine/function-fixtures.ts`: per-world dispatcher that routes fixture function calls without leaking between worlds.
- `src/cli.ts` — CLI for `build`, `lint`, and `test`.

## Usage

Run all tests via `deno test`:

```bash
deno task test
```

Run tests with the Mocha-style CLI reporter:

```bash
deno task cli test tests/engine.test.ts tests/fixture_bdd.test.ts tests/builder.test.ts
```

Lint or build a `.mux` softcode file:

```bash
deno task cli lint examples/greeter.mux
deno task cli build examples/greeter.mux --out dist/greeter.mux
```

## Example Mocha-Style Softcode Test

```ts
import { describe, expect, it, useWorldFixture } from "./mod.ts";

describe("My Softcode", () => {
  const getWorld = useWorldFixture((w) => {
    const room = w.room("Lobby", { id: "10" });
    w.player("Alice", { id: "2", location: room.id });
  });

  it("handles $pattern commands and command fixtures", async () => {
    const w = getWorld();
    const award = w.commandFixture("+award", (call) => `Awarded ${call.args}`);
    w.thing("NPC", {
      location: "10",
      attrs: { "$quest": "+award %#/100xp" },
    });

    await w.runCommand("2", "quest");
    expect(award).to.be.called;
    expect(w.output.sentTo("2")).to.equal(["Awarded #2/100xp"]);
  });
});
```
