---
name: softcheck
description: Lint, build, convert to .mux, and unit-test TinyMUX/PennMUSH softcode using the standalone softcode compiler, in-memory SoftcodeWorld fixtures, and Mocha-style BDD test runner. Use when validating .mux/.mush/.txt softcode, diagnosing unbalanced delimiters or missing functions, converting unformatted PennMUSH/GMCCG scripts to .mux, or writing unit tests with command fixtures.
---

# Softcheck

Standalone TinyMUX/PennMUSH softcode compiler, linter, `.mux` bundler, and Mocha-style BDD unit test harness located in `compiler/` relative to this plugin's root (`~/softcheck/compiler`).

## Workflows

### 1. Lint Softcode
Check `.mux`, `.mush`, or `.txt` files for unbalanced delimiters (`[]`, `{}`, `()`) and unknown stdlib functions:

```bash
cd ~/softcheck/compiler && deno task cli lint /path/to/file.mux
```

- Supports `@@`, `#`, `//` line comments, `/* ... */` block comments, `\` continuations, and indented multi-line `&attr` blocks.
- Exit code `1` on any `error`-severity diagnostic.

### 2. Build / Convert to `.mux`
Strip comments and collapse multi-line/indented softcode into clean, upload-ready `.mux` directives:

```bash
cd ~/softcheck/compiler && deno task cli build /path/to/input.txt --out /path/to/output.mux
```

### 3. Unit Test Softcode with Command Fixtures (Mocha-Style BDD)
Import `describe`, `context`, `it`, `beforeEach`, `afterEach`, `useWorldFixture`, `expect`, and `loadMuxIntoWorld` from `~/softcheck/compiler/mod.ts`:

```ts
import {
  describe,
  expect,
  it,
  loadMuxIntoWorld,
  useWorldFixture,
} from "/Users/kumakun/softcheck/compiler/mod.ts";

describe("My Softcode", () => {
  const getWorld = useWorldFixture(async (w) => {
    const room = w.room("Arena", { id: "10" });
    w.player("Alice", { id: "2", location: room.id });
    const src = await Deno.readTextFile("/path/to/system.mux");
    loadMuxIntoWorld(w, src, { defaultLocation: room.id });
  });

  it("handles $pattern commands and command stubs", async () => {
    const w = getWorld();
    const award = w.commandFixture("+award", (call) => `Awarded ${call.args}`);
    await w.runCommand("2", "finish quest");
    expect(award).to.be.called;
    expect(w.output.sentTo("2")).to.equal(["Awarded #2/100xp"]);
  });
});
```

Run tests with either `deno test` or the Mocha-style CLI reporter:

```bash
cd ~/softcheck/compiler && deno task cli test /path/to/my.test.ts
cd ~/softcheck/compiler && deno task test
```

## Rules
- Always fix real softcode syntax errors (missing `)`, `]`, `}`) with TDD Red-Green-Refactor: write a failing test first, apply the minimal fix, then verify all tests pass.
- Do not silence `lintSoftcode` errors by skipping files; only distinguish PennMUSH/Rhost UDF `warning`s from structural `error`s.
