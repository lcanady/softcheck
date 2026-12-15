# How softcheck works

Softcheck is a standalone TinyMUX and PennMUSH softcode compiler, linter, in-memory world fixture, and BDD test runner written in Deno TypeScript (`compiler/`). It parses `.mux`, `.mush`, and `.txt` scripts, checks syntax and function calls, bundles clean `.mux` output, and runs unit tests against an in-memory object database without a live game server.

## Project layout

- `plugin.json` and `skills/softcheck/SKILL.md` define the agent plugin and workflow instructions.
- `compiler/src/builder/` parses scripts, lints softcode, builds `.mux` bundles, loads scripts into a test world, and manages `softcheck.fixtures.json`.
- `compiler/src/engine/` wraps `@ursamu/mushcode` with UrsaMU's stdlib functions, substitution handlers, `$pattern` matching, and per-world function fixture dispatch.
- `compiler/src/fixture/` implements `SoftcodeWorld`, `OutputCapture`, built-in `@`-command execution, and command/function stubs.
- `compiler/src/test/` provides the Mocha-style BDD runner (`describe`, `it`, `useWorldFixture`, `expect`) used by both `deno test` and the CLI.
- `compiler/src/cli.ts` exposes the `lint`, `build`, `test`, and `fixtures` commands.

## Parsing, linting, and building (`builder/`)

`parseMuxScript()` reads a raw script line by line and turns it into typed directives (`create`, `dig`, `set`, `parent`, `zone`, `attr`, `command`). It strips `@@`, `#`, and `//` line comments along with `/* ... */` block comments, while keeping `@@( ... )` calls because `@@()` is MUX's null function. Backslash (`\`) continuations, unclosed `{}`/`()`/`[]` blocks, and indented lines under `&attr obj=` are joined into single logical directives.

`lintSoftcode()` runs two checks on each softcode body:

1. A delimiter pass tracks `[...]`, `{...}`, and `(...)`, skipping `\` and `%` escapes and ignoring standalone `1)` list markers when no `(` is open. Mismatched or unclosed delimiters produce `error` diagnostics and fail `lint` and `build` with exit code 1.
2. A function-name pass scans calls against the built-in stdlib and any `knownFunctions` passed in from fixtures. Unknown functions produce `warning` diagnostics.

`buildSoftcode()` runs the parser and linter, then emits one flat directive per line as an upload-ready `.mux` bundle. `loadMuxIntoWorld()` replays those directives into a `SoftcodeWorld` (`@create`, `@dig`, `@set`, `@parent`, `@zone`, `&attr`, `@edit`, and `@force`) so a script can be unit-tested directly.

## Softcode evaluation (`engine/`)

`softcodeEngine` in `compiler/src/engine/engine.ts` creates a singleton `EvalEngine` from `@ursamu/mushcode/eval`, registers the `@ursamu/mushcode` stdlib, and overlays UrsaMU's stdlib modules (`math`, `logic`, `string`, `list`, `object`, `register`, `output`, and compatibility helpers) plus custom substitution handlers.

During evaluation, a bridge `ObjectAccessor` connects the engine to the active `UrsaEvalContext`. It resolves `me`, `here`, `enactor`, `#dbref` numbers, personal and global tags, and object names, and walks up to 20 parent levels when looking up inherited attributes.

Because `softcodeEngine` is a singleton, `function-fixtures.ts` registers a single dispatcher slot per fixture function name on the engine and routes each call through the active world's `functionFixtures` map. That keeps function stubs and `world.setUserFn()` overrides isolated to the `SoftcodeWorld` that declared them.

## In-memory world and command dispatch (`fixture/`)

`SoftcodeWorld` (`compiler/src/fixture/world.ts`) stores objects (`ROOM`, `PLAYER`, `THING`, `EXIT`), flags, attributes, tags, channels, and mail counts in memory, with an `OutputCapture` instance recording `send`, `room`, `broadcast`, `cemit`, and `atcmd` events.

Calling `world.runCommand(actor, input)` follows this path:

1. `findDollarPattern()` checks `$pattern` attributes on the actor, objects in the actor's location, and objects in the master room using case-insensitive left-to-right globbing (`matchGlob()`).
2. If a `$pattern` matches, wildcard captures are bound to `%0` through `%9` and the attribute body is evaluated with `world.eval()`.
3. Any non-empty evaluation result (or the original `input` when no `$pattern` matched) is checked against `commandFixture()` stubs by its first word and `/switches`.
4. Pending `@`-commands and `&attr` assignments captured during evaluation are dispatched against command fixtures first, then handled by built-in in-memory implementations (`@set`, `@pemit`, `@npemit`, `@emit`, `@remit`, `@oemit`, `@trigger`, `@force`, `@edit`, and `&attr obj=val`).

## Fixtures (`softcheck.fixtures.json`)

Scripts often call server-specific functions, `@functions` defined in another file, or `$commands` from another system. Declare stand-ins for them in `softcheck.fixtures.json`.

`deno task cli fixtures <files...> --out softcheck.fixtures.json` scans the given scripts with `findUnknownFunctions()`, preserves existing entries in the output file, and adds newly found names as `null` stubs listed under `$todo`.

- Function values can be a softcode string (evaluated like `ulocal()` with `%0` through `%9`), `{"returns": "..."}` (returned literally without evaluation), or `null` (returns `""`). They can also override built-in functions such as `rand` for deterministic tests.
- Command values match the command's first word and can be a softcode reply (`%0` = args, `%1` = switches joined by `/`, `%2` = raw input, `%#` = actor), `{"reply": "..."}` (literal reply), or `null` (silent, with the call still recorded). Any non-empty reply is sent to the actor.
- Top-level keys starting with `$` (such as `$todo` or `$comment`) are ignored.

`lint`, `build`, and `test` auto-discover `softcheck.fixtures.json` next to the input file or in the current working directory. Pass `--fixtures <file>` to choose another file or `--no-fixtures` to skip discovery.

## BDD test runner (`test/`) and CLI (`cli.ts`)

`compiler/src/test/bdd.ts` implements `describe`, `context`, `it`, `before`, `after`, `beforeEach`, `afterEach`, `useWorldFixture`, and `expect`. When tests run under `deno task test`, suites register with `Deno.test`. When run via `deno task cli test <files...>`, `setCliRunnerMode(true)` collects suites into an in-process runner with a Mocha-style reporter and applies any discovered `softcheck.fixtures.json` to each `SoftcodeWorld` created by `useWorldFixture()`.

The CLI enforces workspace path containment via `resolveSafePath()` and `resolveSafeTestImport()`: input paths, `--out` targets, `--fixtures` paths, and `.ts` / `.test.ts` test imports must stay within the current working directory.
