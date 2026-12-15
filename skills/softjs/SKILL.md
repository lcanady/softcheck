---
name: softjs
description: Write all new TinyMUX softcode as typed TypeScript (softjs) and build, check, test and install it with softcheck. Use whenever you write or change MUX game logic, $-commands, functions or stored data, instead of hand-writing .mux.
---

# softjs

softjs compiles a TypeScript subset into TinyMUX 2.14 softcode (target
`tinymux-2.14-fork`). The compiler, type library and standard library are in
`compiler/src/js/` under this plugin's root (`~/softcheck/compiler`).

**Default to softjs for all new softcode.** Hand-write `.mux` only to patch
existing hand-written files. The types catch mistakes before compiling, and the
compiler owns escaping, registers, lazy branches and `@wait`.

**Nothing ships untested.** `deno task softjs build` type-checks, compiles and lints,
then runs the project's softcheck tests (`tests:` in `softjs.config.ts`), and writes
the install/upgrade scripts only if they pass and every `$-command` appears in a
test. `push` only sends a tested build. Never hand-copy single-file output
(`deno task cli js`, stamped NOT VALIDATED) into a game.

**Data is SQL-first.** Store records in `table()`s, never in ad-hoc attributes
or delimited lists. Tables become SQLite views the website reads straight from
`netmux.sqlite`; the server writes there within about 250 ms.

## Project layout

```
softjs.config.ts    export default { name: "bbs", entries: ["js/bbs.ts"], tests: ["tests/bbs.test.ts"], out: "dist/softjs" };
js/game.d.ts        interface MuxAttrs { _HP: number; ... }   (global, no imports)
js/bbs.ts           objects, tables, functions, commands
tests/bbs.test.ts   loadProjectIntoWorld + softcheck BDD
```

## A file

```ts
/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
/// <reference path="./game.d.ts" />
import { header, isStaff, passes } from "https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/std.ts";
import { notify } from "./notify.ts";                 // another file's function or object

const Bbs = object("FF1 BBS", { flags: ["WIZARD", "SAFE"], location: "master" });
const Db = object("FF1 BBS DB");                       // the file's first object holds its functions
const Post = Db.table("POST", { group: "int", title: "text", author: "dbref", posted: "time" },
  { view: "bbs_posts", index: ["group"] });            // rows: POST.<id>.<COLUMN>; SQL view bbs_posts
sqlView("bbs_reads", `SELECT dbref AS player, value FROM softjs_attr WHERE attr GLOB '_BB.READ.*'`);

function inGroup(g: string): MuxList { return Post.where({ group: g }); }

command("+bbpost *", (p, arg) => {                     // or Bbs.command(...)
  if (!passes(p, "attr:_CG.STATE=approved")) return "Finish chargen first.";
  const id = Post.insert({ group: before(arg, "/"), title: after(arg, "/"), author: p, posted: secs() });
  notify(p, `Posted ${id}.`);
  return `${header("BBS", 78)}\nPosted ${Post.get(id).title}.`;
});
export {};
```

- Tables: `insert({...})` returns the id; `get(id).col`, `update(id, {...})`, `delete(id)`, `ids()`, `has(id)`, `count()`, `where({...})`, `find({...})`. Column types `int num text dbref time list bool`. Index the `int/dbref/bool` columns you filter on (`index: [...]`) so `where` reads one list instead of every row.
- Calls to another object's functions, and reads of another object, compile to `[v(DB.<KEY>)]/...`; the install wires `DB.<KEY>`. A file with no `object()` is a library: the functions you import from it are copied in (that is how `std.ts` works).
- std: `header footer rule row pageOf pageCount pageFooter menu choose isStaff passes date ago cooldownLeft startCooldown plural`.

## Build, check, test, install

```bash
deno task softjs build            # type-check, compile, lint, run the tests; only then writes dist/softjs/<name>.{install,upgrade}.mux, .sql, .build.json
deno task test                    # softcheck tests (loadProjectIntoWorld compiles the .ts directly)
deno task softjs push             # first time: install; after: only changed attributes (needs SOFTJS_USER/PASS)
deno task softjs watch --push     # rebuild + hot-push on every save
deno task softjs where "FF1 BBS/CMD.BBPOST"   # the .ts line behind an attribute
```

In tests:

```ts
const res = await loadProjectIntoWorld(w, ["js/bbs.ts"], { root: ROOT, defaultLocation: "2" });
muxSideEffects(w);               // set()/tel() act at once, trigger() is recorded
w.evalInput = true;              // TinyMUX evaluates typed input as the player first
const db = worldToSqlite(w); db.exec(res.sql);   // query the views the website will use
```

Fix type errors first, then compile errors at their line; each says what to write instead.
Fix every security warning (player text reaching run()/eval, unchecked ids into update/delete, a WIZARD object writing to an object the player named).

## The language

- `let`/`const` are registers (36 per function or command). `if`/`else`, early `return`, `switch`, `? :`, `&&`, `||`, `??`.
- `for (const x of list)`, `for (let i = 0; i < n; i++)`, `.map`, `.filter`, `.forEach`, `.join`, `.includes`, `.push`, `[a, ...list]`.
- Attributes: `p["_HP"]` reads, `p["_HP"] = 3` writes. Properties `.name .loc .money .owner .dbref .contents .exits`.
- `emit emitRoom emitOthers tel trigger`; `run(\`cmd ${x}\`)` queues a MUX command; `await sleep(n)` only in an async command body.
- `attr("NAME", value)` for a few settings; `table()` for records. `` mux`raw` `` passes softcode through.
- Any other call is the MUX function of that name. Not supported: `while`, `break`/`continue`, object values, closures, enums, `return` in loops.

## Rules

- Values are text; lists are `MuxList`. Truth is MUX truth: 0, empty and #-1 are false.
- The server evaluates what a player types (as that player) before your command sees it: `[x]` runs, `%` vanishes. Players type `\[` and `\%` for literal text.
- God (#1) can't be changed by other objects: test staff paths with a separate WIZARD character.
- Keep side effects out of `&&`/`||` operands. Check each file on its own (global `MuxAttrs` clash across games).
- Commit the `.ts`, `dist/softjs/*` and `softjs.lock.json`; install only through `softjs push` or the generated scripts.
