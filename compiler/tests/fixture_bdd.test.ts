import {
  beforeEach,
  context,
  describe,
  expect,
  it,
  useWorldFixture,
} from "../src/test/index.ts";
import { loadMuxIntoWorld } from "../src/builder/index.ts";

describe("SoftcodeWorld & Mocha BDD Fixtures", () => {
  const getWorld = useWorldFixture((world) => {
    const room = world.room("Town Square", { id: "10" });
    world.player("Alice", { id: "2", location: room.id, attrs: { SEX: "female" } });
    world.player("Bob", { id: "3", location: room.id, attrs: { SEX: "male" } });
  });

  context("in-memory objects and parent inheritance", () => {
    it("resolves attributes along parent chains", async () => {
      const w = getWorld();
      const parent = w.thing("Parent Weapon", {
        attrs: { DAMAGE: "2d6", KIND: "melee" },
      });
      const sword = w.thing("Longsword", {
        location: "10",
        parent: parent.id,
        attrs: { DAMAGE: "3d6" },
      });

      expect(await w.eval(`[get(#${sword.id}/DAMAGE)]`, { actor: "2" })).to.equal("3d6");
      expect(await w.eval(`[get(#${sword.id}/KIND)]`, { actor: "2" })).to.equal("melee");
    });

    it("supports pronoun substitutions from SEX attribute", async () => {
      const w = getWorld();
      expect(await w.eval("%N draws %p sword.", { actor: "2" })).to.equal(
        "Alice draws her sword.",
      );
      expect(await w.eval("%N draws %p sword.", { actor: "3" })).to.equal(
        "Bob draws his sword.",
      );
    });
  });

  context("$pattern commands & output capture", () => {
    beforeEach(() => {
      const w = getWorld();
      w.thing("Teller", {
        location: "10",
        attrs: {
          "$tell * to *": "@pemit %#=%N tells %1: %0",
          "$shout *": "@emit %N shouts: %0",
        },
      });
    });

    it("dispatches $pattern commands with wildcard captures", async () => {
      const w = getWorld();
      const res = await w.runCommand("2", "tell meet at noon to Bob");
      expect(res.matched).to.be.true;
      expect(res.captures).to.equal(["meet at noon", "Bob"]);
      expect(w.output.sentTo("2")).to.equal(["Alice tells Bob: meet at noon"]);
    });

    it("captures room broadcasts from @emit", async () => {
      const w = getWorld();
      const res = await w.runCommand("3", "shout Hello world!");
      expect(res.matched).to.be.true;
      expect(w.output.roomMessages("10")).to.equal(["Bob shouts: Hello world!"]);
    });
  });

  context("command fixtures (stubs & mocks)", () => {
    it("stubs @commands and records call metadata", async () => {
      const w = getWorld();
      const awardStub = w.commandFixture("+award", (call) => {
        return `Awarded: ${call.args}`;
      });

      w.thing("QuestGiver", {
        location: "10",
        attrs: {
          "$finish quest": "+award %#/100xp",
        },
      });

      await w.runCommand("2", "finish quest");
      expect(awardStub).to.be.called;
      expect(awardStub).to.have.callCount(1);
      expect(awardStub.calls[0].args).to.equal("#2/100xp");
      expect(w.output.sentTo("2")).to.equal(["Awarded: #2/100xp"]);
    });

    it("overrides built-in @pemit when stubbed", async () => {
      const w = getWorld();
      const pemitStub = w.commandFixture("@pemit");

      await w.eval("[pemit(#2,direct)]", { actor: "2" });
      // Function pemit() uses OutputAccessor directly, while @pemit command goes through commandFixture:
      w.thing("Notifier", {
        location: "10",
        attrs: { "$ping": "@pemit %#=pong" },
      });
      await w.runCommand("2", "ping");
      expect(pemitStub).to.be.called;
      expect(pemitStub.calls[0].args).to.equal("#2=pong");
    });
  });

  context("loading .mux scripts into fixtures", () => {
    it("loads examples/greeter.mux and tests its commands", async () => {
      const w = getWorld();
      const mux = await Deno.readTextFile(
        new URL("../examples/greeter.mux", import.meta.url),
      );
      const built = loadMuxIntoWorld(w, mux, { defaultLocation: "10" });
      expect(built.ok).to.be.true;

      const res = await w.runCommand("2", "greet World");
      expect(res.matched).to.be.true;
      expect(w.output.sentTo("2")[0]).to.include("Hello, World!");

      const wave = await w.runCommand("3", "wave");
      expect(wave.matched).to.be.true;
      expect(w.output.roomMessages("10")).to.equal(["Bob waves cheerfully."]);
    });
  });
});
