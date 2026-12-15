---
name: softcheck
description: Lint, build, convert to .mux, and unit-test TinyMUX/PennMUSH softcode (for new softcode, write softjs TypeScript; see the softjs skill) using the standalone softcode compiler, in-memory SoftcodeWorld fixtures, and Mocha-style BDD test runner. Use when validating .mux/.mush/.txt softcode, diagnosing unbalanced delimiters or missing functions, converting unformatted PennMUSH/GMCCG scripts to .mux, writing unit tests with command fixtures, or declaring fixtures (softcheck.fixtures.json) for server builtins, game @functions, or commands the softcode calls but softcheck doesn't know.
---

# Softcheck

Standalone TinyMUX/PennMUSH softcode compiler, linter, `.mux` bundler, and Mocha-style BDD unit test harness located in `compiler/` relative to this plugin's root (`~/softcheck/compiler`).

## Running Without Network Access
If `deno` is missing or `jsr.io` is unreachable (sandboxed shells), install Deno from npm and reuse the Mac's Deno cache offline:

```bash
npm i --prefix ~/dn deno && export PATH=~/dn/node_modules/.bin:$PATH
export DENO_DIR=<dir whose remote/ holds ~/Library/Caches/deno/remote>
deno run --cached-only --frozen --config ~/softcheck/compiler/deno.json --allow-read --allow-write ~/softcheck/compiler/src/cli.ts lint file.mux
```

CLI paths must be inside the current directory, so `cd` to the folder holding the source files first.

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
Import `describe`, `context`, `it`, `beforeEach`, `afterEach`, `useWorldFixture`, `expect`, `loadMuxIntoWorld`, and `loadFixtures` from `~/softcheck/compiler/mod.ts`:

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

### 4. Fixtures for Missing Functions and Commands
Softcode often calls things softcheck can't see: target-server builtins (Rhost/MUX/Penn), game `@functions` defined in another file, or `$commands` from other systems. Declare stand-ins in a `softcheck.fixtures.json` instead of ignoring the warnings.

```bash
# 1. Scaffold: finds every unknown function and writes/merges a skeleton.
cd ~/softcheck/compiler && deno task cli fixtures /path/*.mux --out /path/softcheck.fixtures.json
# 2. Fill in the names listed under "$todo" (null = returns "").
# 3. lint/build/test pick up softcheck.fixtures.json automatically
#    (next to the input file, or in the cwd). Override with --fixtures <file>,
#    disable with --no-fixtures.
```

```json
{
  "functions": {
    "hdr":     "=====%b%0%b=====",
    "isstaff": "0",
    "strpad":  { "returns": "[literal, not evaluated]" },
    "searchng": null
  },
  "commands": {
    "+award": "Awarded %0 via %1",
    "@mail":  null
  }
}
```

- Function values: softcode body (`%0..%9` = args, evaluated like `ulocal()`), `{"returns": "..."}` literal, or `null` (returns "").
- Command values (matched on the first word): reply softcode (`%0` = args, `%1` = switches like `a/b`, `%2` = raw input, `%#` = actor), `{"reply": "..."}` literal, or `null` (silent; still recorded). A non-empty reply is sent to the actor.
- Re-running `fixtures` keeps existing entries; only new names are added and listed under `$todo`. Keys starting with `$` are ignored.
- Fixtures can override builtins too (e.g. `"rand": "4"` for deterministic tests).

In TypeScript tests, without a file:

```ts
const w = getWorld();
const isStaff = w.functionFixture("isstaff", (args) => args[0] === "#2" ? "1" : "0");
w.functionFixture("hdr", "=====%b%0%b=====");     // softcode body
await loadFixtures(w, "/path/softcheck.fixtures.json"); // or a spec object
expect(isStaff.callCount).to.equal(1);
```

Fixtures are per-world: nothing leaks between tests, and a world that doesn't declare one gets the real builtin (or the normal `#-1 FUNCTION (...) NOT FOUND`). `world.setUserFn(name, body)` now works the same way.

### 5. Write Softcode in TypeScript (softjs)
For new game logic, write a `.ts` file in the softjs subset and compile it (see the `softjs` skill):

```bash
cd ~/softcheck/compiler && deno task js /path/to/thing.ts --out /path/to/thing.mux
```

## Rules
- Always fix real softcode syntax errors (missing `)`, `]`, `}`) with TDD Red-Green-Refactor: write a failing test first, apply the minimal fix, then verify all tests pass.
- Do not silence `lintSoftcode` errors by skipping files; only distinguish PennMUSH/Rhost UDF `warning`s from structural `error`s.
- Resolve "Unknown softcode function" warnings by declaring the function in `softcheck.fixtures.json` (with realistic behavior when tests depend on it), not by deleting the call.
