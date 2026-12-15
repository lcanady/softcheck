# softcheck

An [agentic-plugins.org](https://agentic-plugins.org) v1.0.0 plugin bundling a standalone TinyMUX/PennMUSH softcode compiler, linter, `.mux` converter, in-memory `SoftcodeWorld` fixture, and Mocha-style BDD unit test runner, with JSON fixtures for missing functions and commands.

## Layout

```text
softcheck/
├── plugin.json                 # agent-plugins.org v1.0.0 manifest
├── README.md
├── assets/logo.svg
├── skills/softcheck/SKILL.md   # Agent skill definition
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
```

Unknown functions/commands (server builtins, game @functions, other systems' `$commands`) can be declared in a `softcheck.fixtures.json`, which `lint`, `build` and `test` pick up automatically. See `skills/softcheck/SKILL.md` for usage and [docs/how-it-works.md](docs/how-it-works.md) for how the parser, evaluator, world fixture, and test runner work.
