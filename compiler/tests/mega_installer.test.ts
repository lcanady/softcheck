import {
  beforeEach,
  context,
  describe,
  expect,
  it,
  useWorldFixture,
} from "../src/test/index.ts";
import { loadMuxIntoWorld } from "../src/builder/index.ts";

describe("Mega Installer System (examples/mega-installer.mux)", () => {
  const getWorld = useWorldFixture(async (world) => {
    const arena = world.room("Installation Arena", { id: "10" });
    world.player("Admin", {
      id: "2",
      location: arena.id,
      attrs: { HP: "20", MAXHP: "20", ATK: "8", DEF: "3" },
    });

    const src = await Deno.readTextFile(
      new URL("../examples/mega-installer.mux", import.meta.url),
    );
    loadMuxIntoWorld(world, src, { defaultLocation: arena.id });
  });

  context("think progress & quiet wrap during installation", () => {
    it("reports progress at five quartiles (0%, 25%, 50%, 75%, 100%) and manages quiet flag", async () => {
      const w = getWorld();
      const adminObj = w.getObject("2");
      if (!adminObj) throw new Error("Admin not found");

      // INSTALL returns nothing; think() sends each progress line to the player.
      w.output.clear();
      const output = await w.eval("[u(MegaInstaller/INSTALL)]", { actor: "2", executor: "2" });
      expect(output).to.equal("");
      expect(w.output.sentTo("2")).to.eql([
        "Installing... 0%",
        "Installing... 25%",
        "Installing... 50%",
        "Installing... 75%",
        "Installing... 100%",
      ]);

      // Test quiet flag setting and clearing
      w.setFlag("2", "quiet");
      expect(w.getObject("2")?.flags.has("quiet")).to.equal(true);
      w.clearFlag("2", "quiet");
      expect(w.getObject("2")?.flags.has("quiet")).to.equal(false);
    });
  });

  context("combined systems post-install behavior (greeter + combat)", () => {
    it("supports greeter $greet and combat $attack after installation", async () => {
      const w = getWorld();

      // Test greeter
      const greetRes = await w.runCommand("2", "greet Tester");
      expect(greetRes.matched).to.equal(true);
      expect(w.output.sentTo("2")[0]).to.include("Hello, Tester!");

      // Setup target for combat test in room
      const dummy = w.player("Dummy", {
        id: "3",
        location: "10",
        attrs: { HP: "10", MAXHP: "20", ATK: "5", DEF: "2" },
      });

      // Test combat attack
      const attackRes = await w.runCommand("2", "attack Dummy");
      expect(attackRes.matched).to.equal(true);
      expect(await w.getAttr("3", "HP")).to.equal("4"); // 8 ATK - 2 DEF = 6 dmg -> 10 - 6 = 4 HP
      expect(w.output.roomMessages("10")).to.include(
        "Admin strikes Dummy for 6 damage! HP: 4",
      );
    });
  });
});
