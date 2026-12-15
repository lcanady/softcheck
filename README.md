# softcheck

An [agentic-plugins.org](https://agentic-plugins.org) v1.0.0 plugin bundling a standalone TinyMUX/PennMUSH softcode compiler, linter, `.mux` converter, in-memory `SoftcodeWorld` fixture, and Mocha-style BDD unit test runner, with JSON fixtures for missing functions and commands.

## Layout

```text
softcheck/
├── plugin.json                 # agent-plugins.org v1.0.0 manifest
├── README.md
├── assets/logo.svg
├── skills/softcheck/SKILL.md   # Agent skill: lint, build, test softcode
├── skills/softjs/SKILL.md      # Agent skill: write softcode in TypeScript
└── compiler/                   # Standalone Deno softcode engine, fixture, builder & CLI
```

## Quick Commands

```bash
cd ~/softcheck/compiler
deno task test
deno task cli lint examples/combat.mux
deno task cli build examples/combat.mux
deno task cli test tests/combat.test.ts
deno task cli fixtures examples/combat.mux --out softcheck.fixtures.json
deno task js examples/greeter.ts          # softjs: TypeScript -> .mux
```

Unknown functions/commands (server builtins, game @functions, other systems' `$commands`) can be declared in a `softcheck.fixtures.json`, which `lint`, `build` and `test` pick up automatically. See `skills/softcheck/SKILL.md` for usage and [docs/how-it-works.md](docs/how-it-works.md) for how the parser, evaluator, world fixture, and test runner work.

## softjs

`compiler/src/js/` compiles a small TypeScript (or JavaScript) subset to TinyMUX softcode, handling escaping, registers, `if()` branches and `@wait` for you. `compiler/src/js/softjs.d.ts` is the type library: typed objects and attributes, lists, `command()` wildcards and MUX functions. `examples/greeter.ts` and `examples/rest.ts` (with `examples/ff1.d.ts` for its attributes) show it in use. A file can hold several objects, import other files and `softjs/std`, and store records in `table()`s that become SQLite views a website can read. `deno task softjs build|push|watch|where` builds install and upgrade scripts, pushes them to a live game and maps attributes back to source lines. See `compiler/README.md` and `skills/softjs/SKILL.md`.
