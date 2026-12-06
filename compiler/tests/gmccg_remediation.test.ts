import { describe, expect, it, useWorldFixture } from "../src/test/index.ts";
import { buildSoftcode, lintSoftcode } from "../src/builder/index.ts";

const GMCCG = "/Users/kumakun/github/GMCCG";

describe("TDD Remediation: GMCCG", () => {
  it("allows numbered list items like 1) and 2) in prose", () => {
    const diags = lintSoftcode("Steps:%r 1) Check stats%r 2) Approve");
    expect(diags.filter((d) => d.severity === "error")).to.be.empty;
  });

  it("9c - Spend and Regain.txt has balanced setr() and valid regain.trigger.* pattern", async () => {
    const src = await Deno.readTextFile(
      `${GMCCG}/9 - Critical Sub-Systems/9c - Spend and Regain.txt`,
    );
    const res = buildSoftcode(src);
    expect(res.diagnostics.filter((d) => d.severity === "error")).to.be.empty;
    expect(src).to.not.include("retain.trigger.");
  });

  it("DtD1 - Core.txt prerequisite.merit.multiple_agendas_() has balanced parens", async () => {
    const src = await Deno.readTextFile(
      `${GMCCG}/Z - Game Lines/Demon the Descent/DtD1 - Core.txt`,
    );
    const res = buildSoftcode(src);
    expect(res.diagnostics.filter((d) => d.severity === "error")).to.be.empty;
  });

  it("VtRz - The Descent - Bloodlines.txt has balanced brackets", async () => {
    const src = await Deno.readTextFile(
      `${GMCCG}/Z - Game Lines/Vampire the Requiem/VtRz - The Descent - Bloodlines.txt`,
    );
    const res = buildSoftcode(src);
    expect(res.diagnostics.filter((d) => d.severity === "error")).to.be.empty;
  });
});
