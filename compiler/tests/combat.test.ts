import {
  beforeEach,
  context,
  describe,
  expect,
  it,
  useWorldFixture,
} from "../src/test/index.ts";
import { loadMuxIntoWorld } from "../src/builder/index.ts";

describe("Softcode Combat System (examples/combat.mux)", () => {
  const getWorld = useWorldFixture(async (world) => {
    const arena = world.room("Arena", { id: "10" });
    world.player("Alice", {
      id: "2",
      location: arena.id,
      attrs: { HP: "20", MAXHP: "20", ATK: "8", DEF: "3" },
    });
    world.player("Bob", {
      id: "3",
      location: arena.id,
      attrs: { HP: "10", MAXHP: "20", ATK: "5", DEF: "3" },
    });

    const src = await Deno.readTextFile(
      new URL("../examples/combat.mux", import.meta.url),
    );
    const built = loadMuxIntoWorld(world, src, { defaultLocation: arena.id });
    expect(built.ok).to.be.true;
  });

  context("combat status", () => {
    it("reports the actor's HP, ATK, and DEF", async () => {
      const w = getWorld();
      const res = await w.runCommand("2", "combat status");
      expect(res.matched).to.be.true;
      expect(w.output.sentTo("2")).to.equal([
        "HP: 20/20 | ATK: 8 | DEF: 3",
      ]);
    });
  });

  context("attacking", () => {
    it("deals ATK - DEF damage, updates target HP, and broadcasts to the room", async () => {
      const w = getWorld();
      // Alice (ATK 8) attacks Bob (DEF 3, HP 10) -> 5 damage -> Bob HP = 5
      const res = await w.runCommand("2", "attack Bob");
      expect(res.matched).to.be.true;
      expect(await w.getAttr("3", "HP")).to.equal("5");
      expect(w.output.roomMessages("10")).to.equal([
        "Alice strikes Bob for 5 damage! HP: 5",
      ]);
    });

    it("enforces minimum 1 damage when DEF >= ATK", async () => {
      const w = getWorld();
      w.setAttr("2", "ATK", "2");
      w.setAttr("3", "DEF", "10");
      await w.runCommand("2", "attack Bob");
      expect(await w.getAttr("3", "HP")).to.equal("9");
    });

    it("announces defeat when HP reaches 0", async () => {
      const w = getWorld();
      w.setAttr("3", "HP", "4");
      await w.runCommand("2", "attack Bob");
      expect(await w.getAttr("3", "HP")).to.equal("0");
      expect(w.output.roomMessages("10")).to.equal([
        "Alice strikes Bob for 5 damage! HP: 0",
        "Bob has been defeated!",
      ]);
    });

    it("notifies attacker on unknown target without mutating state", async () => {
      const w = getWorld();
      await w.runCommand("2", "attack Goblin");
      expect(w.output.sentTo("2")).to.equal(["No such target: Goblin"]);
      expect(w.output.roomMessages("10")).to.be.empty;
    });
  });

  context("healing", () => {
    beforeEach(() => {
      const w = getWorld();
      w.setAttr("3", "HP", "17");
    });

    it("restores up to 5 HP capped at MAXHP", async () => {
      const w = getWorld();
      await w.runCommand("2", "heal Bob");
      expect(await w.getAttr("3", "HP")).to.equal("20");
      expect(w.output.roomMessages("10")).to.equal([
        "Alice heals Bob to 20/20 HP.",
      ]);
    });
  });
});
