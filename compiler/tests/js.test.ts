// softjs: the JS subset compiles to softcode that runs in the softcheck engine.
import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { compileJs, loadMuxIntoWorld, SoftcodeWorld } from "../mod.ts";

/** Compile, load into a fresh world, and return helpers. Fails on compile errors. */
function load(src: string) {
  const res = compileJs(`object("Obj");\n${src}`);
  const errors = res.diagnostics.filter((d) => d.severity === "error");
  assertEquals(errors, [], res.mux);
  const w = new SoftcodeWorld();
  w.room("Master Room", { id: "2" });
  w.masterRoomId = "2";
  w.room("Hall", { id: "10" });
  w.room("Yard", { id: "11" });
  w.player("Alice", { id: "20", location: "10", state: { money: 50 } });
  w.player("Bob", { id: "21", location: "10" });
  // TinyMUX's set() and tel() act at once; softcheck needs them as fixtures.
  w.functionFixture("set", (args) => {
    const i = (args[1] ?? "").indexOf(":");
    const obj = w.getObject(args[0]);
    if (!obj || i < 1) return "#-1";
    const value = args[1].slice(i + 1);
    if (value === "") w.clearAttr(obj.id, args[1].slice(0, i));
    else w.setAttr(obj.id, args[1].slice(0, i), value);
    return "";
  });
  w.functionFixture("tel", (args) => {
    w.move(args[0], args[1]);
    return "";
  });
  const triggers: string[][] = [];
  w.functionFixture("trigger", (args) => {
    triggers.push(args);
    return "";
  });
  const built = loadMuxIntoWorld(w, res.mux, { defaultLocation: "2" });
  assert(built.ok, JSON.stringify(built.diagnostics));
  const obj = w.getObject("Obj")!.id;
  const call = (fn: string, ...args: string[]) =>
    w.eval(`[u(#${obj}/F.${fn.toUpperCase()}${args.map((a) => "," + a).join("")})]`, { actor: "20", executor: obj });
  const cmd = async (input: string, who = "20") => {
    w.output.clear();
    const r = await w.runCommand(who, input);
    assert(r.matched, `no match for ${input}`);
    return w.output.sentTo(who);
  };
  return { w, res, obj, call, cmd, triggers };
}

function errorsOf(src: string): string[] {
  return compileJs(`object("Obj");\n${src}`).diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
}

Deno.test("softjs: variables, arithmetic and early returns", async () => {
  const { call } = load(`
    function grade(n) {
      let bonus = n * 2;
      bonus += 1;
      if (bonus > 10) return "high";
      if (bonus > 4) { return "mid"; }
      return \`low (\${bonus})\`;
    }
  `);
  assertEquals(await call("grade", "9"), "high");
  assertEquals(await call("grade", "2"), "mid");
  assertEquals(await call("grade", "1"), "low (3)");
});

Deno.test("softjs: commas, parens and brackets in text survive if() branches", async () => {
  const { call, res } = load(`
    function say(x) {
      if (x > 0) return "Yes, it (really) works [ok]; 100%";
      return "No, {it} doesn't \\\\ sadly.";
    }
  `);
  assertEquals(await call("say", "1"), "Yes, it (really) works [ok]; 100%");
  assertEquals(await call("say", "0"), "No, {it} doesn't \\ sadly.");
  // Inside if() the compiler writes specials with chr(), never a backslash.
  assertStringIncludes(res.mux, "Yes[chr(44)] it");
});

Deno.test("softjs: user functions are called with ulocal and keep the caller's registers", async () => {
  const { call, res } = load(`
    function inner(x) { const a = x + 100; return a; }
    function outer(x) {
      const a = 5;
      const b = inner(x);
      return \`\${a}/\${b}\`;
    }
  `);
  assertEquals(await call("outer", "1"), "5/101");
  assertStringIncludes(res.mux, "ulocal(me/F.INNER,%0)");
});

Deno.test("softjs: loops, map, filter, join and accumulators", async () => {
  const { call } = load(`
    function total(list) {
      let sum = 0;
      for (const x of list) sum += x;
      return sum;
    }
    function count(n) {
      let out = [];
      for (let i = 0; i < n; i++) out.push(i * i);
      return out;
    }
    function pairs(a, b) {
      return [a, b].map((x) => \`\${x}!\`).join("-");
    }
    function grid() {
      let cells = [];
      for (const r of ["a", "b"]) {
        for (const c of [1, 2]) cells.push(\`\${r}\${c}\`);
      }
      return cells;
    }
    function big(list) { return list.filter((x) => x > 2); }
  `);
  assertEquals(await call("total", "1 2 3 4"), "10");
  assertEquals(await call("count", "4"), "0 1 4 9");
  assertEquals(await call("count", "0"), "");
  assertEquals(await call("pairs", "x", "y"), "x!-y!");
  assertEquals(await call("grid"), "a1 a2 b1 b2");
  assertEquals(await call("big", "1 5 2 7"), "5 7");
});

Deno.test("softjs: switch, ||, ??, ternaries and comparisons", async () => {
  const { call } = load(`
    function job(k) {
      switch (k) {
        case "FI": return "Fighter";
        case "BM":
        case "WM": return "Mage";
        default: return "Unknown";
      }
    }
    function pick(a, b) { return a || b; }
    function maybe(a) { return a ?? "none"; }
    function sign(n) { return n > 0 ? "+" : n < 0 ? "-" : "0"; }
    function same(a, b) { return a === b; }
    function empty(a) { return a === ""; }
  `);
  assertEquals(await call("job", "FI"), "Fighter");
  assertEquals(await call("job", "WM"), "Mage");
  assertEquals(await call("job", "XX"), "Unknown");
  assertEquals(await call("pick", "", "b"), "b");
  assertEquals(await call("pick", "a", "b"), "a");
  assertEquals(await call("maybe", ""), "none");
  assertEquals(await call("sign", "-3"), "-");
  assertEquals(await call("sign", "0"), "0");
  assertEquals(await call("same", "Ab", "Ab"), "1");
  assertEquals(await call("same", "Ab", "ab"), "0");
  assertEquals(await call("empty", ""), "1");
});

Deno.test("softjs: attributes, properties and side effects", async () => {
  const { call, w } = load(`
    attr("START", "#11");
    function heal(p, n) {
      p["_HP"] = Math.min(p["_HP"] + n, 10);
      p["_LOG"] += " healed";
      tel(p, me["START"]);
      return \`\${p.name} has \${p["_HP"]} HP in \${p.loc.name}, \${p.money} gil.\`;
    }
  `);
  w.setAttr("20", "_HP", "7");
  w.setAttr("20", "_LOG", "start");
  assertEquals(await call("heal", "#20", "5"), "Alice has 10 HP in Yard, 50 gil.");
  assertEquals(await w.getAttr("20", "_LOG"), "start healed");
});

Deno.test("softjs: commands with wildcards; returned text goes to the player", async () => {
  const { cmd, w } = load(`
    command("+give * to *", (p, item, who) => {
      const target = pmatch(who);
      if (!isdbref(target)) return \`I don't see \${who} here.\`;
      emit(target, \`\${p.name} gives you \${item}.\`);
      return \`You give \${item} to \${target.name}.\`;
    });
    command("+quiet", (p) => {
      p["_SEEN"] = 1;
    });
    command("+me", (p) => \`You are \${p.name}.\`);
  `);
  w.functionFixture("pmatch", (args) => (args[0].toLowerCase() === "bob" ? "#21" : "#-1"));
  assertEquals(await cmd("+give a rose to Bob"), ["You give a rose to Bob."]);
  assertEquals(w.output.sentTo("21"), ["Alice gives you a rose."]);
  assertEquals(await cmd("+give a rose to Zed"), ["I don't see Zed here."]);
  assertEquals(await cmd("+quiet"), []);
  assertEquals(await w.getAttr("20", "_SEEN"), "1");
  assertEquals(await cmd("+me"), ["You are Alice."]);
});

Deno.test("softjs: await sleep() becomes @wait, and a return before it cancels the rest", async () => {
  const { res, cmd } = load(`
    command("+nap", async (p) => {
      if (p["_TIRED"] !== "1") return "You aren't tired.";
      emit(p, "You lie down.");
      await sleep(5);
      emit(p, "You wake up, rested.");
    });
  `);
  assertMatch(res.mux, /@wait 5=\{@pemit %#=\[if\(%q[a-z],/);
  // softcheck runs the @wait body at once, so both halves show here.
  assertEquals(await cmd("+nap"), ["You aren't tired."]);
});

Deno.test("softjs: run() queues a MUX command through trigger()", async () => {
  const { res, call, triggers } = load(`
    function pay(p, n) { if (n > 0) run(\`give/quiet \${p}=-\${n}\`); }
  `);
  assertStringIncludes(res.mux, "&RUN.1 Obj=give/quiet %0=-%1");
  await call("pay", "#20", "0");
  assertEquals(triggers, []);
  await call("pay", "#20", "7");
  assertEquals(triggers, [["me/RUN.1", "#20", "7"]]);
});

Deno.test("softjs: unsupported JS gets an error that says what to write instead", () => {
  assertStringIncludes(errorsOf("function f(x) { while (x) {} }")[0], "no while loop");
  assertStringIncludes(errorsOf("function f(l) { for (const x of l) { break; } }")[0], "break/continue");
  assertStringIncludes(errorsOf("function f(l) { return l.length; }")[0], "words(x)");
  assertStringIncludes(errorsOf("function f() { return y; }")[0], 'Unknown name "y"');
  assertStringIncludes(errorsOf("function f(p) { return p.hp; }")[0], 'obj["HP"]');
  assertStringIncludes(errorsOf("function f(l) { for (const x of l) { return x; } }")[0], "return inside a loop");
  assertStringIncludes(errorsOf("command('+x', async (p) => { if (p) { await sleep(1); } })")[0], "directly in a command");
  assertStringIncludes(compileJs("function f() {}").diagnostics[0].message, "object(");
});

Deno.test("softjs: TypeScript sources compile, and type annotations pick + as add or join", async () => {
  const { call, res } = load(`
    declare global { interface MuxAttrs { _HP: number } }
    type Job = "FI" | "BM";
    interface Thing { a: number }
    export function join2(a: string, b: string): string { return a + b; }
    function sum(a: number, b: number): number { return a + b; }
    function cast(x: unknown) { return (x as number) + 1; }
    function hp(p: MuxObj): number { const n: number = p["_HP"]!; return n; }
    export { sum };
  `);
  assertEquals(await call("join2", "4", "2"), "42");
  assertEquals(await call("sum", "4", "2"), "6");
  assertEquals(await call("cast", "4"), "5");
  assertEquals(res.diagnostics.filter((d) => d.severity === "error"), []);
  assertEquals(errorsOf("enum E { A }").length > 0, true);
});

Deno.test("softjs: the examples/inn.ts walkthrough works end to end", async () => {
  const src = await Deno.readTextFile(new URL("../examples/inn.ts", import.meta.url));
  const res = compileJs(src, { file: "inn.ts" });
  assertEquals(res.diagnostics, []);
  const w = new SoftcodeWorld();
  w.room("Master Room", { id: "2" });
  w.masterRoomId = "2";
  w.room("Inn", { id: "10" });
  w.player("Alice", { id: "20", location: "10", state: { money: 50 } });
  w.player("Bob", { id: "21", location: "10" });
  w.functionFixture("set", (args) => {
    const i = args[1].indexOf(":");
    w.setAttr(args[0], args[1].slice(0, i), args[1].slice(i + 1));
    return "";
  });
  const queued: string[][] = [];
  w.functionFixture("trigger", (args) => (queued.push(args), ""));
  assert(loadMuxIntoWorld(w, res.mux, { defaultLocation: "2" }).ok);
  const cmd = async (input: string) => {
    w.output.clear();
    await w.runCommand("20", input);
    return w.output.sentTo("20");
  };
  w.setAttr("20", "_HP", "3");
  w.setAttr("20", "_HP.MAX", "30");
  w.setAttr("20", "_STATUS", "BLIND");
  assertEquals(await cmd("+inn"), ["A night here costs 10 gil. Type +inn/stay."]);
  // softcheck runs the @wait part at once, so both halves show.
  assertEquals(await cmd("+inn/stay"), ["You pay 10 gil and go to bed.", "You wake up rested. HP restored."]);
  assertEquals(w.output.roomMessages("10"), ["Alice heads upstairs to sleep."]);
  assertEquals(queued, [["me/RUN.1", "#20", "10"]]);
  assertEquals(await w.getAttr("20", "_HP"), "30");
  assertEquals(await w.getAttr("20", "_STATUS"), "");
  w.setAttr("20", "_STATUS", "KO");
  assertEquals(await cmd("+inn/stay"), ["The innkeeper won't take someone who's knocked out."]);
});
