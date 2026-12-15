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

## softjs: write softcode in TypeScript (or JavaScript)

`src/js/` compiles a small, friendly subset of TypeScript (or plain
JavaScript) into TinyMUX softcode. One file builds one object. The compiler
owns the softcode traps: text escaping (including inside lazy `if()`/`iter()`
branches, where it uses `[chr(44)]` instead of `\,`), early returns,
registers, `ulocal()` calls, `null(set(...))`, `itext(n)` for loops and
`@wait` for `await sleep()`. `src/js/softjs.d.ts` is the type library.

### A complete example

`examples/inn.ts` is a whole object: an inn with `+inn` (price check) and
`+inn/stay` (pay, sleep three seconds, wake healed). Nothing in it is
defined anywhere else except the softjs built-ins and MUX functions.

```ts
/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
// A complete softjs object: a town inn. Everything it uses is either
// defined in this file, a softjs built-in (softjs.d.ts) or a MUX function.
//
//   deno task js examples/inn.ts --out inn.mux

// 1. The attributes this object reads and writes, with their types.
declare global {
  interface MuxAttrs {
    _HP: number; // on players
    "_HP.MAX": number; // on players
    _STATUS: MuxList; // on players, e.g. ["KO", "BLIND"]
    PRICE: number; // on this object
  }
}

// 2. The object itself, and its stored data.
object("Town Inn", { flags: ["SAFE", "INHERIT"] });
attr("PRICE", 10);

// 3. Constants are inlined wherever they are used.
const KO_MESSAGE = "The innkeeper won't take someone who's knocked out.";

// 4. Your functions. Each one becomes an F.<NAME> attribute on the object.
//    Call them anywhere in this file, before or after their definition.

/** Knocked out? (a built-in MUX function, member(), does the work) */
function isKO(p: MuxObj): boolean {
  return member(p["_STATUS"], "KO") > 0;
}

/** Full HP already? */
function rested(p: MuxObj): boolean {
  return p["_HP"] >= p["_HP.MAX"];
}

/** What a night costs this player: free when already rested. */
function cost(p: MuxObj): number {
  return rested(p) ? 0 : me["PRICE"];
}

/** Why this player can't stay, or "" when they can. */
function whyNot(p: MuxObj): string {
  if (isKO(p)) return KO_MESSAGE;
  if (p.money < cost(p)) return `A night costs ${cost(p)} gil and you have ${p.money}.`;
  return "";
}

/** Take gil from a player. give is a MUX command, so it goes through run(). */
function takeGil(p: MuxObj, amount: number): void {
  if (amount > 0) run(`give/quiet ${p}=-${amount}`);
}

// 5. Commands. The first parameter is the player who typed it; the rest are
//    the pattern's * wildcards. What a command returns is shown to the player.

command("+inn", (p) => {
  const why = whyNot(p);
  if (why) return why;
  return `A night here costs ${cost(p)} gil. Type +inn/stay.`;
});

command("+inn/stay", async (p) => {
  const why = whyNot(p);
  if (why) return why;
  const price = cost(p);
  takeGil(p, price);
  emitOthers(p, `${p.name} heads upstairs to sleep.`);
  emit(p, price ? `You pay ${price} gil and go to bed.` : "You nap for free.");
  await sleep(3);
  p["_HP"] = p["_HP.MAX"];
  p["_STATUS"] = remove(p["_STATUS"], "BLIND");
  emit(p, "You wake up rested. HP restored.");
});

export {};
```

Compile it (this type-checks first, then compiles, then lints the result):

```bash
cd ~/softcheck/compiler
deno task js examples/inn.ts --out inn.mux
```

and you get `inn.mux`, ready to `/quote` or paste into the game:

```
@create Town Inn
@set Town Inn=SAFE
@set Town Inn=INHERIT

&PRICE Town Inn=10

&F.ISKO Town Inn=[gt(member(get(%0/_STATUS),KO),0)]
&F.RESTED Town Inn=[gte(get(%0/_HP),get(%0/_HP.MAX))]
&F.COST Town Inn=[if(ulocal(me/F.RESTED,%0),0,v(PRICE))]
&F.WHYNOT Town Inn=[if(ulocal(me/F.ISKO,%0),The innkeeper won't take someone who's knocked out.,...)]
&RUN.1 Town Inn=give/quiet %0=-%1
&F.TAKEGIL Town Inn=[if(gt(%1,0),[trigger(me/RUN.1,%0,%1)])]

&CMD.INN Town Inn=$+inn:@pemit %#=[setq(a,ulocal(me/F.WHYNOT,%#))]
  [if(%qa,%qa,A night here costs [ulocal(me/F.COST,%#)] gil. Type +inn/stay.)]
&CMD.INNSTAY Town Inn=$+inn/stay:@pemit %#=...;@wait 3={@pemit %#=[if(%qa,...)]}
```

(Shortened here; run the command to see all of it.) In the game the object
must be `WIZARD` to `give/quiet` and to write other players' `_` attributes,
and it goes in the Master Room so everyone can use its commands.
`tests/js.test.ts` loads this example into softcheck and plays both commands.

### Where every name comes from

A name in a softjs file is one of four things, and nothing else:

1. **Something you define in the same file.** `function cost(p) {...}`
   becomes the attribute `F.COST` on the object, and every call to `cost(p)`
   in the file compiles to `ulocal(me/F.COST,%#)`. The order doesn't matter.
   The name is uppercased and `_` becomes `.` (`do_fall` -> `F.DO.FALL`).
   `const X = ...` at the top is inlined; `let`/`const` inside a function are
   registers (`setq`); `attr("PRICE", 10)` is stored data, read as
   `me["PRICE"]`.
2. **A softjs built-in**, declared in `softjs.d.ts`: `object`, `attr`,
   `command`, `startup`, `me`, `here`, `enactor`, `emit`, `emitRoom`,
   `emitOthers`, `get`, `set`, `has`, `trigger`, `tel`, `run`, `sleep`, `mux`,
   plus the object properties `.name .loc .money .owner .dbref .contents
   .exits` and `Math.max/min/floor/ceil/round/abs`.
3. **A MUX function.** Any other call, like `member()`, `words()`, `div()` or
   `setinter()`, is passed straight through as that TinyMUX function.
   `softjs.d.ts` types about 130 of them; an unknown name is a type error
   (and a compiler warning in plain `.js`).
4. **Something on another object.** One file is one object, so call other
   objects through MUX: `trigger(other, "ATTR", ...)`, `get(other, "ATTR")`,
   or raw softcode with `` mux`[u(#123/F.X,%0)]` ``.

Attribute types come from your own `interface MuxAttrs { ... }` (step 1 of the
example). Put a game's attributes in one `.d.ts` file and reference it from
every object's file, as `examples/rest.ts` does with `examples/ff1.d.ts`.

### Quick reference

| TypeScript | Softcode |
| --- | --- |
| `function heal(p: MuxObj, n: number) {...}` | `&F.HEAL obj=...`, called as `ulocal(me/F.HEAL,p,n)` |
| `command("+give * to *", (p, item, who) => ...)` | `&CMD.GIVETO obj=$+give * to *:@pemit %#=...`; `p` is `%#`, wildcards `%0`.. |
| `return "text"` in a command | shown to the player; empty output sends nothing |
| `let x = 5; x += 1` | `setq(a,5)`, `setq(a,add(%qa,1))` |
| `if / else`, early `return`, `switch` | nested `if()`; never `case()`/`switch()` |
| `for (const x of list)`, `for (let i = 0; i < n; i++)` | `iter(list,...)`, `iter(lnum(n),...)`, variable = `itext(depth)` |
| `list.map(x => ...)`, `.filter`, `.join(", ")`, `.includes(x)`, `xs.push(v)` | `iter`, `iter`+`if`, `iter` with osep, `member`, `setq(..,trim(%qx v))` |
| `p["_HP"]`, `p["_HP"] = 3`, `me["DATA"]` | `get(p/_HP)`, `null(set(p,_HP:3))`, `v(DATA)` |
| `p.name`, `p.loc`, `p.money`, `p.dbref` | `name()`, `loc()`, `money()`, `num()` |
| `a && b`, `a \|\| b`, `a ?? b`, `c ? a : b` | `cand`, `cor` (or a fallback value), `if(strlen(a),a,b)`, `if()` |
| `==`/`===` | `eq()` when either side is a number, else exact `comp()` |
| `a + b` | `add()` for numbers, joined text for strings (from the types) |
| `emit(who, msg)`, `emitRoom(room, msg)`, `emitOthers(who, msg)` | `pemit()`, `remit()`, `oemit()` |
| ``run(`give/quiet ${p}=-${n}`)`` | `&RUN.1 obj=give/quiet %0=-%1` + `trigger(me/RUN.1,p,n)` |
| `await sleep(5)` (async command body only) | `@wait 5={@pemit %#=[if(%q<flag>,...)]}` |
| ``mux`[raw(softcode)]` `` | passed through untouched |
| types, interfaces, `declare global`, `as`, `!`, `export` | nothing (type-only) |

Truth follows MUX (0, empty and #-1 are false). Unsupported code (while,
break, objects, closures, enums) is a compile error that says what to write
instead. `deno task check:types` runs the type tests and checks the examples.

### Multiple objects, imports and tables (SQL first)

A file can declare several objects. The first one holds the file's functions;
`Obj.command`, `Obj.attr` and `Obj.startup` put code on any of them.

```ts
import { header, passes } from "softjs/std";       // or a relative path to std.ts
import { notify } from "./lib/notify.ts";           // a library file: its functions are copied in

const Bbs = object("FF1 BBS", { flags: ["WIZARD", "SAFE"], location: "master" });
const Db = object("FF1 BBS DB");
const Post = Db.table("POST",
  { group: "int", title: "text", author: "dbref", posted: "time", parent: "int" },
  { view: "bbs_posts", index: ["group", "parent"] });
sqlView("bbs_reads", `SELECT dbref AS player, attr, value FROM softjs_attr WHERE attr GLOB '_BB.READ.*'`);

Bbs.command("+bbpost */*", (p, g, title) => {
  const id = Post.insert({ group: g, title, author: p, posted: secs(), parent: 0 });
  return `${header("BBS", 78)}\nPosted #${id}: ${Post.get(id).title}`;
});
```

- Rows live in attributes `<T>.<id>.<COL>` with `<T>.IDS` and `<T>.NEXT`;
  indexed columns keep `<T>.BY.<COL>.<value>` lists. Operations: `insert`,
  `get(id).col`, `update`, `delete`, `ids`, `count`, `has`, `where`, `find`.
- The fork writes every attribute change to `netmux.sqlite` within about
  250 ms, so a website reads live data. `deno task softjs build` writes
  `<name>.sql`: TEMP views (one per table, plus each `sqlView`) over the
  `objects`/`attributes`/`attrnames` tables. Open the database read-only and
  load them: `sqlite3 "file:netmux.sqlite?mode=ro" -cmd ".read bbs.sql"`.
- Calls and reads across objects compile to `[v(DB.<KEY>)]/F.X`; the install
  script sets `DB.<KEY>` on each object.

### Projects: build, upgrade, push, watch

`softjs.config.ts`: `export default { name: "bbs", entries: ["js/bbs.ts"], tests: ["tests/bbs.test.ts"], out: "dist/softjs", target: "tinymux-2.14-fork" }`.

Softcode is only built once softcheck has tested it. `build` type-checks,
compiles and lints, then runs the `tests` files with `deno test`. It writes
nothing if a test fails, if there are no tests, or if a `$-command` isn't
mentioned in any test file. A passing build stamps the install and upgrade
scripts with `@@ Validated by softcheck: N test(s)...` and records the run in
`<name>.build.json`; `push` refuses a build without that record. Single-file
`deno task cli js --out` output is stamped `NOT VALIDATED`.

```bash
deno task softjs build            # type-check, compile, lint, run the softcheck tests
#  -> <name>.install.mux  creates objects in order, wires refs, @tel to master room, STARTUP
#  -> <name>.upgrade.mux  only what changed since the last build (never destroys objects)
#  -> <name>.sql, <name>.build.json (with a source map), one .mux per file
deno task softjs push             # SOFTJS_HOST/PORT/USER/PASS: install, then upgrades by dbref
deno task softjs watch --push     # rebuild and hot-push on save
deno task softjs where "FF1 BBS/CMD.BBPOST"    # -> js/bbs.ts:260
deno task softjs targets          # limits of each target profile
```

Builds fail on:

- **Budget:** a line over LBUF, function nesting over `func_nest_lim`, or
  register use over 36, checked against the target profile.
- **Security:** player text (command wildcards, and anything derived from them)
  reaching `run()` of a re-evaluating command (`@force`, `@switch`, `@wait`,
  `@trigger`, ...) or `eval`/`s`/`u`. It also warns when a WIZARD object
  `set()`s or `tel()`s an object the player named, or when an unchecked id
  reaches a table `update`/`delete`. Table lookups and clean functions count as
  checks.

### Testing projects

```ts
import { loadProjectIntoWorld, muxSideEffects, worldToSqlite } from "../src/js/index.ts";
const res = await loadProjectIntoWorld(w, ["js/bbs.ts"], { root, defaultLocation: "2" });
muxSideEffects(w);     // set()/tel() take effect, trigger() is recorded
w.evalInput = true;    // evaluate typed input as the player, like TinyMUX does
const db = worldToSqlite(w); db.exec(res.sql);   // query the same views the website uses
```

`std.ts` (`softjs/std`) has `header footer rule row pageOf pageCount
pageFooter menu choose isStaff passes date ago cooldownLeft startCooldown plural`.
`passes(p, lock)` takes `all`, `staff`, `none`, `flag:X` or `attr:A=v`.
