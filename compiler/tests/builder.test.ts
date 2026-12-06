import { describe, expect, it } from "../src/test/index.ts";
import { buildSoftcode, lintSoftcode, parseMuxScript } from "../src/builder/index.ts";

describe("Softcode Builder", () => {
  it("parses comments, continuations, and directives", () => {
    const src = `
      @@ Header comment
      # Another comment
      @create MyObj
      @set MyObj=SAFE
      &GREET MyObj=[cat(\\
        Hello,\\
        World)]
    `;
    const dirs = parseMuxScript(src);
    expect(dirs).to.have.length(3);
    expect(dirs[0].kind).to.equal("create");
    expect(dirs[1].kind).to.equal("set");
    expect(dirs[2].kind).to.equal("attr");
    if (dirs[2].kind === "attr") {
      expect(dirs[2].value).to.equal("[cat(Hello, World)]");
    }
  });

  it("reports unbalanced delimiters as lint errors", () => {
    const diags = lintSoftcode("[add(1,2)");
    expect(diags.some((d) => d.severity === "error")).to.be.true;
  });

  it("warns on unknown softcode functions", () => {
    const diags = lintSoftcode("[totally_fake_fn(1,2)]");
    expect(diags.some((d) => d.severity === "warning")).to.be.true;
  });

  it("builds clean .mux bundle output", () => {
    const res = buildSoftcode(`
      @@ Comment
      @create Box
      &DESC Box=A wooden box with [add(1,2)] locks.
    `);
    expect(res.ok).to.be.true;
    expect(res.diagnostics).to.be.empty;
    expect(res.bundle).to.equal(
      "@create Box\n&DESC Box=A wooden box with [add(1,2)] locks.",
    );
  });
});
