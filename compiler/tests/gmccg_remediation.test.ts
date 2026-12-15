import { describe, expect, it } from "../src/test/index.ts";
import { buildSoftcode, lintSoftcode } from "../src/builder/index.ts";

const GMCCG = "/Users/kumakun/github/GMCCG";

/** True when the external GMCCG tree is present; external-file cases skip otherwise. */
async function gmccgAvailable(): Promise<boolean> {
  try {
    const st = await Deno.stat(GMCCG);
    return st.isDirectory;
  } catch {
    return false;
  }
}

const hasGmccg = await gmccgAvailable();
/** Run external-file cases only when GMCCG root exists; otherwise skip cleanly. */
const itGmccg = hasGmccg ? it : it.skip;

describe("TDD Remediation: GMCCG", () => {
  it("allows numbered list items like 1) and 2) in prose", () => {
    const diags = lintSoftcode("Steps:%r 1) Check stats%r 2) Approve");
    expect(diags.filter((d) => d.severity === "error")).to.be.empty;
  });

  itGmccg(
    "9c - Spend and Regain.txt has balanced setr() and valid regain.trigger.* pattern",
    async () => {
      const src = await Deno.readTextFile(
        `${GMCCG}/9 - Critical Sub-Systems/9c - Spend and Regain.txt`,
      );
      const res = buildSoftcode(src);
      expect(res.diagnostics.filter((d) => d.severity === "error")).to.be.empty;
      expect(src).to.not.include("retain.trigger.");
    },
  );

  itGmccg(
    "DtD1 - Core.txt prerequisite.merit.multiple_agendas_() has balanced parens",
    async () => {
      const src = await Deno.readTextFile(
        `${GMCCG}/Z - Game Lines/Demon the Descent/DtD1 - Core.txt`,
      );
      const res = buildSoftcode(src);
      expect(res.diagnostics.filter((d) => d.severity === "error")).to.be.empty;
    },
  );

  itGmccg(
    "VtRz - The Descent - Bloodlines.txt has balanced brackets",
    async () => {
      const src = await Deno.readTextFile(
        `${GMCCG}/Z - Game Lines/Vampire the Requiem/VtRz - The Descent - Bloodlines.txt`,
      );
      const res = buildSoftcode(src);
      expect(res.diagnostics.filter((d) => d.severity === "error")).to.be.empty;
    },
  );
});
