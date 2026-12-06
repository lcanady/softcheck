import { describe, expect, it } from "../src/test/index.ts";
import { entries, lookup, runSoftcodeSimple } from "../src/engine/index.ts";

async function sc(code: string, args: string[] = []): Promise<string> {
  return await runSoftcodeSimple(code, {
    actorId: "1",
    executorId: "1",
    args,
  });
}

describe("Softcode Engine", () => {
  it("populates the stdlib registry", () => {
    const names = [...entries()].map(([n]) => n);
    expect(names.length > 50).to.be.true;
    expect(typeof lookup("add")).to.equal("function");
    expect(typeof lookup("strlen")).to.equal("function");
    expect(typeof lookup("if")).to.equal("function");
    expect(typeof lookup("first")).to.equal("function");
  });

  it("evaluates math functions", async () => {
    expect(await sc("[add(2,3)]")).to.equal("5");
    expect(await sc("[sub(10,4)]")).to.equal("6");
    expect(await sc("[mul(3,4)]")).to.equal("12");
    expect(await sc("[div(15,3)]")).to.equal("5");
    expect(await sc("[abs(-7)]")).to.equal("7");
    expect(await sc("[max(1,9,3)]")).to.equal("9");
  });

  it("evaluates string and list functions", async () => {
    expect(await sc("[strlen(hello)]")).to.equal("5");
    expect(await sc("[ucstr(hi)]")).to.equal("HI");
    expect(await sc("[cat(a,b,c)]")).to.equal("a b c");
    expect(await sc("[words(a b c)]")).to.equal("3");
    expect(await sc("[first(a b c)]")).to.equal("a");
    expect(await sc("[rest(a b c)]")).to.equal("b c");
  });

  it("evaluates logic, registers, and percent args", async () => {
    expect(await sc("[ifelse(0,yes,no)]")).to.equal("no");
    expect(await sc("[setq(0,hello)][r(0)]")).to.equal("hello");
    expect(await sc("[%0]-%1", ["alpha", "beta"])).to.equal("alpha-beta");
  });

  it("evaluates 24-bit hex ansi codes", async () => {
    const out = await sc("%x<#ff0000>red%xn");
    expect(out).to.include("\x1b[38;2;255;0;0m");
    expect(out).to.include("\x1b[0m");
  });
});
