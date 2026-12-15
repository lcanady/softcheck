import { describe, expect, it } from "../src/test/index.ts";
import { buildSoftcode } from "../src/builder/index.ts";

// Thenomain-style source: an indented line continues the previous one.
// A trailing space on the previous line is the only separator kept; without
// one, the lines join directly. GMCCG depends on both cases.
describe("Indented continuation joins", () => {
  it("joins without a space when the previous line has no trailing space", () => {
    const src = "&d.list obj=\n\tAcademics.Medicine.\n\tOccult.Politics\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal("&d.list obj=Academics.Medicine.Occult.Politics");
  });

  it("keeps the space when the previous line ends with one", () => {
    const src = "&d.text obj=Dexterity 3+, 'type' is an \n\texisting specialty\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal(
      "&d.text obj=Dexterity 3+, 'type' is an existing specialty",
    );
  });

  it("adds no output whitespace between bracket groups on separate lines", () => {
    const src = "&f.x obj=\n\t[setq( s, )][setq( p, )]\n\t[case( 0, 1, a )]\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal("&f.x obj=[setq( s, )][setq( p, )][case( 0, 1, a )]");
  });

  it("keeps an indented @@( ... ) function call as code", () => {
    const src = "&f.x obj=\n\tcase( %qs, \n\t\t@@( null ), \n\t\tempty, \n\t\tfull )\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal("&f.x obj=case( %qs, @@( null ), empty, full )");
  });

  it("still drops @@ comment lines", () => {
    const src = "@@ a comment\n&f.y obj=1\n\t@@ inline note\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal("&f.y obj=1");
  });

  it("keeps indented @-commands inside an attribute value", () => {
    const src = "&trig.x/approve obj=\n\t@set %1=approved !unapproved; \n\t@set %1=_frozen:; \n\n@set obj/c.x=regexp\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal(
      "&trig.x/approve obj=@set %1=approved !unapproved; @set %1=_frozen:;\n@set obj/c.x=regexp",
    );
  });

  it("still splits an indented @set that follows a non-attribute command", () => {
    const src = "@create Foo\n  @set Foo=safe\n";
    const res = buildSoftcode(src);
    expect(res.bundle).to.equal("@create Foo\n@set Foo=safe");
  });
});
