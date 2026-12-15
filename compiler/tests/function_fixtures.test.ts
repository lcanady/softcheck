import { describe, context, expect, it } from "../src/test/index.ts";
import { SoftcodeWorld } from "../src/fixture/index.ts";
import {
  applyFixtures,
  buildSoftcode,
  findUnknownFunctions,
  loadFixtures,
  parseFixtureSpec,
  scaffoldFixtures,
} from "../src/builder/index.ts";

function throwsWith(fn: () => unknown, substr: string): void {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err instanceof Error).to.equal(true);
  expect((err as Error).message).to.contain(substr);
}

function newWorld(): SoftcodeWorld {
  const w = new SoftcodeWorld();
  const room = w.room("Hall", { id: "10" });
  w.player("Alice", { id: "2", location: room.id });
  return w;
}

const unknownWarning = (src: string, opts = {}) =>
  buildSoftcode(src, opts).diagnostics.filter((d) =>
    d.severity === "warning" && d.message.includes("Unknown softcode function")
  );

describe("Function fixtures", () => {
  context("world.functionFixture()", () => {
    it("evaluates a softcode body with %0..%9 bound to the args", async () => {
      const w = newWorld();
      w.functionFixture("fx_hdr", "<<[ucstr(%0)]:%1>>");
      expect(await w.eval("[fx_hdr(title,80)]", { actor: "2" }))
        .to.equal("<<TITLE:80>>");
    });

    it("runs a JS handler and records every call", async () => {
      const w = newWorld();
      const stub = w.functionFixture("fx_isstaff", (args) => args[0] === "#2" ? "1" : "0");
      expect(await w.eval("[fx_isstaff(#2)][fx_isstaff(#3)]", { actor: "2" }))
        .to.equal("10");
      expect(stub.callCount).to.equal(2);
      expect(stub.calls[0].args).to.equal(["#2"]);
      expect(stub.calls[0].actorId).to.equal("2");
      stub.reset();
      expect(stub.called).to.equal(false);
    });

    it("defaults to a stub that returns an empty string", async () => {
      const w = newWorld();
      w.functionFixture("fx_silent");
      expect(await w.eval("a[fx_silent(x)]b")).to.equal("ab");
    });

    it("does not leak into other worlds", async () => {
      const a = newWorld();
      a.functionFixture("fx_leak", "yes");
      const b = newWorld();
      expect(await b.eval("[fx_leak()]")).to.contain("NOT FOUND");
      expect(await a.eval("[fx_leak()]")).to.equal("yes");
    });

    it("can override a builtin, only in the world that declares it", async () => {
      const mocked = newWorld();
      mocked.functionFixture("rand", "4");
      expect(await mocked.eval("[rand(10)][rand(10)]")).to.equal("44");
      const real = newWorld();
      const r = await real.eval("[rand(10)]");
      expect(/^\d+$/.test(r)).to.equal(true);
    });

    it("keeps a builtin's arg-count errors when no fixture applies", async () => {
      const baseline = await newWorld().eval("[strlen()]");
      newWorld().functionFixture("strlen", "0");
      expect(await newWorld().eval("[strlen()]")).to.equal(baseline);
      expect(await newWorld().eval("[strlen(abc)]")).to.equal("3");
    });

    it("resolves inside u() and nested evaluation", async () => {
      const w = newWorld();
      w.functionFixture("fx_tag", "<%0>");
      const obj = w.thing("Lib", { attrs: { FN: "[fx_tag(%0)]!" } });
      expect(await w.eval(`[u(#${obj.id}/FN,hi)]`, { actor: "2" }))
        .to.equal("<hi>!");
    });

    it("makes setUserFn() actually callable", async () => {
      const w = newWorld();
      w.setUserFn("fx_userfn", "[add(%0,%1)]");
      expect(await w.eval("[fx_userfn(2,3)]")).to.equal("5");
    });
  });

  context("fixtures spec (softcheck.fixtures.json)", () => {
    it("applies functions: softcode, literal, and null stubs", async () => {
      const w = newWorld();
      const applied = applyFixtures(w, parseFixtureSpec({
        functions: {
          fx_body: "[mul(%0,2)]",
          fx_lit: { returns: "[not evaluated]" },
          fx_null: null,
        },
      }));
      expect(await w.eval("[fx_body(21)]|[fx_lit()]|[fx_null()]"))
        .to.equal("42|[not evaluated]|");
      expect(applied.functions.fx_body.callCount).to.equal(1);
    });

    it("applies commands with %0 args, %1 switches, literal and silent stubs", async () => {
      const w = newWorld();
      const applied = await loadFixtures(w, {
        commands: {
          "+award": "Awarded %0 via %1",
          "+ping": { reply: "[pong]" },
          "@mail": null,
        },
      });
      await w.runCommand("2", "+award/xp Bob=5");
      await w.runCommand("2", "+ping");
      await w.runCommand("2", "@mail Bob=hi");
      expect(w.output.sentTo("2")).to.equal([
        "Awarded Bob=5 via xp",
        "[pong]",
      ]);
      expect(applied.commands["@mail"].callCount).to.equal(1);
    });

    it("accepts an array of names, 'name()' keys, and ignores $ keys", () => {
      const spec = parseFixtureSpec({
        $comment: "hi",
        functions: ["hdr", "isstaff"],
      });
      expect(Object.keys(spec.functions!)).to.equal(["hdr", "isstaff"]);
      const spec2 = parseFixtureSpec({ functions: { "hdr()": "x" } });
      expect(Object.keys(spec2.functions!)).to.equal(["hdr"]);
    });

    it("rejects malformed specs with a precise message", () => {
      throwsWith(() => parseFixtureSpec({ functons: {} }), 'unknown key "functons"');
      throwsWith(() => parseFixtureSpec({ functions: { "bad name": "x" } }), "invalid function name");
      throwsWith(() => parseFixtureSpec({ functions: { hdr: 5 } }), "functions.hdr");
      throwsWith(() => parseFixtureSpec({ commands: { "+a b": "x" } }), "single word");
    });
  });

  context("lint integration", () => {
    const SRC = "&FN_A #1=[fx_lintme(x)] [strlen(y)]\n";

    it("warns on unknown functions unless declared as known", () => {
      expect(unknownWarning(SRC).length).to.equal(1);
      expect(unknownWarning(SRC, { knownFunctions: ["fx_lintme"] }).length).to.equal(0);
    });

    it("does not treat a world's fixture as a builtin when linting", () => {
      newWorld().functionFixture("fx_lintme", "x");
      expect(unknownWarning(SRC).length).to.equal(1);
    });

    it("findUnknownFunctions lists distinct unknown names", () => {
      const src = "&A #1=[fx_one()][fx_two()][fx_one()][strlen(z)]\n";
      expect(findUnknownFunctions(src)).to.equal(["fx_one", "fx_two"]);
    });

    it("scaffoldFixtures keeps existing entries and lists new ones under $todo", () => {
      const src = "&A #1=[fx_one()][fx_two()]\n";
      const out = scaffoldFixtures([src], {
        functions: { fx_one: "already" },
        commands: { "+x": null },
      });
      expect(out.functions).to.equal({ fx_one: "already", fx_two: null });
      expect(out.$todo).to.equal(["fx_two"]);
      expect(out.commands).to.equal({ "+x": null });
    });
  });
});
