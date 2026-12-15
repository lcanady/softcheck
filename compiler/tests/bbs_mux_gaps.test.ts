import { describe, expect, it } from "../src/test/index.ts";
import { runSoftcodeSimple, softcodeEngine } from "../src/engine/index.ts";
import { SoftcodeWorld } from "../src/fixture/index.ts";
import { loadMuxIntoWorld, parseMuxScript } from "../src/builder/index.ts";

async function sc(code: string, args: string[] = []): Promise<string> {
  return await runSoftcodeSimple(code, {
    actorId: "1",
    executorId: "1",
    args,
  });
}

describe("BBS.mux gaps: nsiter, ansi hex, @force/@edit/@mvattr", () => {
  it("registers nsiter in lookup/listfunctions", async () => {
    const names = await sc("[listfunctions()]");
    expect(names.split(/\s+/).includes("nsiter")).to.be.true;
    const map = (
      softcodeEngine as unknown as { functions?: Map<string, unknown> }
    ).functions;
    expect(map?.has("nsiter")).to.be.true;
  });

  it("nsiter joins with empty default odelim (unlike iter)", async () => {
    expect(await sc("[nsiter(a b c,##)]")).to.equal("abc");
    expect(await sc("[iter(a b c,##)]")).to.equal("a b c");
    // Explicit odelim still works
    expect(await sc("[nsiter(a b c,##, ,|)]")).to.equal("a|b|c");
  });

  it("ansi() emits 24-bit truecolor for #RRGGBB and <#RRGGBB>", async () => {
    const hex = await sc("[ansi(#ff0000,red)]");
    expect(hex).to.include("\x1b[38;2;255;0;0m");
    expect(hex).to.include("red");
    expect(hex).to.include("\x1b[0m");

    const angled = await sc("[ansi(<#00ff00>,green)]");
    expect(angled).to.include("\x1b[38;2;0;255;0m");

    const bg = await sc("[ansi(X#0000ff,bluebg)]");
    expect(bg).to.include("\x1b[48;2;0;0;255m");

    // Letter codes still work
    const letter = await sc("[ansi(hr,boldred)]");
    expect(letter).to.include("\x1b[1m");
    expect(letter).to.include("\x1b[31m");
  });

  it("SoftcodeWorld executeBuiltinAtCmd handles @force/@edit/@mvattr", async () => {
    const w = new SoftcodeWorld();
    const room = w.room("Hall", { id: "10" });
    const alice = w.player("Alice", { id: "2", location: room.id });
    const bob = w.player("Bob", {
      id: "3",
      location: room.id,
      attrs: { DESC: "a quiet fellow", NOTE: "keep" },
    });
    w.thing("Helper", {
      id: "20",
      location: room.id,
      attrs: {
        "$wave": "@pemit %#=Bob waves.",
      },
    });

    // @edit: replace substring in attr (first comma splits from/to)
    await w.eval(`@edit #${bob.id}/DESC=quiet,loud`, { actor: alice.id });
    expect(await w.getAttr(bob.id, "DESC")).to.equal("a loud fellow");

    // @mvattr: rename attr
    await w.eval(`@mvattr #${bob.id}/NOTE=MEMO`, { actor: alice.id });
    expect(await w.getAttr(bob.id, "NOTE")).to.equal(null);
    expect(await w.getAttr(bob.id, "MEMO")).to.equal("keep");

    // @force: target runs a $pattern command
    await w.eval(`@force #${bob.id}=wave`, { actor: alice.id });
    expect(w.output.sentTo(bob.id)).to.include("Bob waves.");

    // @force: target runs nested @pemit
    w.output.clear();
    await w.eval(
      `@force #${bob.id}=@pemit #${alice.id}=forced hi`,
      { actor: alice.id },
    );
    expect(w.output.sentTo(alice.id)).to.include("forced hi");
  });

  it("parseMux keeps kind:command; loadMux applies @edit/@mvattr", async () => {
    const src = `
      @create Box
      &DESC Box=old value here
      &TEMP Box=tempdata
      @edit Box/DESC=old,new
      @mvattr Box/TEMP=FINAL
    `;
    const dirs = parseMuxScript(src);
    const cmds = dirs.filter((d) => d.kind === "command");
    expect(cmds.length).to.equal(2);
    expect(cmds[0].kind === "command" && cmds[0].raw.toLowerCase().startsWith("@edit"))
      .to.be.true;
    expect(
      cmds[1].kind === "command" && cmds[1].raw.toLowerCase().startsWith("@mvattr"),
    ).to.be.true;

    const w = new SoftcodeWorld();
    loadMuxIntoWorld(w, src);
    const box = w.getObject("Box");
    expect(box).to.not.equal(null);
    expect(await w.getAttr(box!.id, "DESC")).to.equal("new value here");
    expect(await w.getAttr(box!.id, "TEMP")).to.equal(null);
    expect(await w.getAttr(box!.id, "FINAL")).to.equal("tempdata");
  });
});
