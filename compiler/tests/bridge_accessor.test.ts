/**
 * easy-win/1 — bridgeAccessor.getParentChain (20-hop cap) and getType edges.
 *
 * Softcode type()/lparent are UrsaMU overrides and do not call the bridge;
 * withBridgeAccessor is a thin test seam that binds _activeCtx and exercises
 * the real bridge methods used by mushcode stdlib / EvalEngine.
 *
 * Runs under: deno test --allow-read --allow-write --no-check
 */
import {
  describe,
  expect,
  it,
  useWorldFixture,
} from "../src/test/index.ts";
import {
  softcodeEngine,
  withBridgeAccessor,
} from "../src/engine/index.ts";
import type { UrsaEvalContext } from "../src/engine/index.ts";
import type { SoftcodeWorld } from "../src/fixture/index.ts";

function makeCtx(w: SoftcodeWorld, actorId = "1"): UrsaEvalContext {
  const actor = w.getObject(actorId);
  if (!actor) {
    throw new Error(`makeCtx: actor #${actorId} missing`);
  }
  return {
    enactor: actor.id,
    actor,
    executor: actor,
    caller: null,
    args: [],
    registers: new Map(),
    iterStack: [],
    depth: 0,
    maxDepth: 100,
    maxOutputLen: 65_536,
    deadline: Date.now() + 5_000,
    _engine: softcodeEngine,
    db: w.db,
    output: w.output,
  };
}

describe("bridgeAccessor getParentChain / getType", () => {
  const getWorld = useWorldFixture((world) => {
    world.room("Town Square", { id: "10" });
    world.player("Tester", { id: "1", location: "10" });
  });

  // ── getParentChain: 20-hop cap ─────────────────────────────────────────────

  describe("getParentChain 20-hop cap", () => {
    it("returns self only when object has no parent", async () => {
      const w = getWorld();
      const leaf = w.thing("Lonely", { id: "100", location: "10" });
      const chain = await withBridgeAccessor(makeCtx(w), (acc) =>
        acc.getParentChain(leaf.id)
      );
      expect(chain).to.equal([leaf.id]);
    });

    it("walks a short parent chain including self", async () => {
      const w = getWorld();
      const g = w.thing("Grand", { id: "200" });
      const p = w.thing("Parent", { id: "201", parent: g.id });
      const c = w.thing("Child", { id: "202", parent: p.id, location: "10" });
      const chain = await withBridgeAccessor(makeCtx(w), (acc) =>
        acc.getParentChain(c.id)
      );
      expect(chain).to.equal([c.id, p.id, g.id]);
    });

    it("stops at ≤20 parent hops on a deep linear chain", async () => {
      const w = getWorld();
      // Build ids 300..325: 300 parent of 301 ... parent of 325 (25 hops possible).
      const rootId = "300";
      w.thing("P0", { id: rootId });
      let prev = rootId;
      for (let i = 1; i <= 25; i++) {
        const id = String(300 + i);
        w.thing(`P${i}`, { id, parent: prev });
        prev = id;
      }
      const leafId = "325";
      const chain = await withBridgeAccessor(makeCtx(w), (acc) =>
        acc.getParentChain(leafId)
      );
      // self + at most 20 ancestors → length ≤ 21
      expect(chain.length <= 21).to.be.true;
      expect(chain.length).to.equal(21);
      expect(chain[0]).to.equal(leafId);
      // After 20 hops from 325: 325,324,...,305 — does not reach root 300
      expect(chain[chain.length - 1]).to.equal("305");
      expect(chain.includes(rootId)).to.be.false;
    });

    it("caps at 20 hops on a parent cycle (no infinite walk)", async () => {
      const w = getWorld();
      // A → B → A
      w.thing("CycleA", { id: "400", parent: "401" });
      w.thing("CycleB", { id: "401", parent: "400" });
      const chain = await withBridgeAccessor(makeCtx(w), (acc) =>
        acc.getParentChain("400")
      );
      expect(chain.length <= 21).to.be.true;
      expect(chain.length).to.equal(21);
      expect(chain[0]).to.equal("400");
      // Alternating 400,401,400,401...
      expect(chain[1]).to.equal("401");
      expect(chain[2]).to.equal("400");
    });
  });

  // ── getType flag edges ────────────────────────────────────────────────────

  describe("getType flag edges", () => {
    it("maps room/exit/player/thing flags to type names", async () => {
      const w = getWorld();
      const room = w.room("R", { id: "500" });
      const exit = w.exit("E", { id: "501", location: "10" });
      const player = w.player("P", { id: "502", location: "10" });
      const thing = w.thing("T", { id: "503", location: "10" });

      const types = await withBridgeAccessor(makeCtx(w), async (acc) => ({
        room: await acc.getType(room.id),
        exit: await acc.getType(exit.id),
        player: await acc.getType(player.id),
        thing: await acc.getType(thing.id),
      }));

      expect(types.room).to.equal("ROOM");
      expect(types.exit).to.equal("EXIT");
      expect(types.player).to.equal("PLAYER");
      expect(types.thing).to.equal("THING");
    });

    it("defaults missing object id to THING", async () => {
      const w = getWorld();
      const t = await withBridgeAccessor(makeCtx(w), (acc) =>
        acc.getType("99999")
      );
      expect(t).to.equal("THING");
    });

    it("softcode type() maps the same flags (fixture path)", async () => {
      const w = getWorld();
      const room = w.room("SoftRoom", { id: "600" });
      const exit = w.exit("SoftExit", { id: "601", location: "10" });
      const player = w.player("SoftPlayer", { id: "602", location: "10" });
      const thing = w.thing("SoftThing", { id: "603", location: "10" });

      expect(await w.eval(`[type(#${room.id})]`, { actor: "1" })).to.equal(
        "ROOM",
      );
      expect(await w.eval(`[type(#${exit.id})]`, { actor: "1" })).to.equal(
        "EXIT",
      );
      expect(await w.eval(`[type(#${player.id})]`, { actor: "1" })).to.equal(
        "PLAYER",
      );
      expect(await w.eval(`[type(#${thing.id})]`, { actor: "1" })).to.equal(
        "THING",
      );
    });
  });
});
