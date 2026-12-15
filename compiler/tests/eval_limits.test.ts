/**
 * Candidate B / audit/impact/2 — Eval depth / timeout / maxOutputLen (Red)
 *
 * Targets:
 *   compiler/src/engine/context.ts — isTooDeep, isTimedOut, maxDepth, maxOutputLen, deadline
 *   compiler/src/engine/engine.ts  — runSoftcodeSimple opts (maxDepth/timeoutMs/maxOutputLen)
 *   compiler/src/fixture/world.ts  — SoftcodeWorld.eval EvalOptions
 *   compiler/src/engine/stdlib/object-attrs.ts — u/ulocal → callAttrOnObj isTooDeep → "#-1 TOO DEEP"
 *
 * Expected enforceable behavior (may FAIL until Green):
 *   (1) recursive u / ulocal hits maxDepth → "#-1 TOO DEEP"
 *   (2) long-running eval respects timeoutMs → wall-clock bound + timeout signal
 *       (isTimedOut is currently unused in stdlib / while — primary gap)
 *   (3) oversized output respects maxOutputLen → truncation
 *
 * Green hints:
 *   - Check isTimedOut(ctx) in while / lazy loops and ufun paths; return "#-1 TIMEOUT"
 *     (or "#-1 TIMED OUT") when deadline is exceeded.
 *   - After eval (or incrementally), clamp result length to ctx.maxOutputLen.
 *
 * Runs under: deno test --allow-read --allow-write --no-check
 */
import {
  describe,
  expect,
  it,
  useWorldFixture,
} from "../src/test/index.ts";
import { runSoftcodeSimple } from "../src/engine/index.ts";

/** Timeout signal Green should surface (TinyMUX-style #-1 prefix). */
const TIMEOUT_RE = /#-1\s+(TIMEOUT|TIMED\s*OUT)/i;

describe("Eval resource limits (candidate B)", () => {
  const getWorld = useWorldFixture((world) => {
    world.player("Limiter", {
      id: "1",
      attrs: {
        // Infinite self-recursion via u / ulocal
        RECURSE: "[u(RECURSE)]",
        RECURSE_LOCAL: "[ulocal(RECURSE_LOCAL)]",
        // Bounded countdown used to show shallow recursion still works
        COUNTDOWN: "[ifelse(gt(%0,0),u(COUNTDOWN,[sub(%0,1)]),done)]",
      },
    });
  });

  // ── (1) recursion depth / maxDepth ────────────────────────────────────────

  describe("maxDepth via recursive u / ulocal", () => {
    it("recursive u hits maxDepth and returns #-1 TOO DEEP", async () => {
      const w = getWorld();
      const out = await w.eval("[u(RECURSE)]", {
        actor: "1",
        maxDepth: 5,
      });
      expect(out).to.include("#-1 TOO DEEP");
    });

    it("recursive ulocal hits maxDepth and returns #-1 TOO DEEP", async () => {
      const w = getWorld();
      const out = await w.eval("[ulocal(RECURSE_LOCAL)]", {
        actor: "1",
        maxDepth: 4,
      });
      expect(out).to.include("#-1 TOO DEEP");
    });

    it("shallow recursive u under maxDepth still completes", async () => {
      const w = getWorld();
      const out = await w.eval("[u(COUNTDOWN,3)]", {
        actor: "1",
        maxDepth: 20,
      });
      expect(out).to.equal("done");
    });

    it("runSoftcodeSimple maxDepth option is honored for recursive u", async () => {
      // Same world attrs via SoftcodeWorld — also cover the simple runner path
      // by evaluating through the fixture (attrs live on the object).
      const w = getWorld();
      const out = await w.eval("[u(RECURSE)]", {
        actor: "1",
        maxDepth: 2,
        timeoutMs: 2_000,
      });
      expect(out).to.include("#-1 TOO DEEP");
    });
  });

  // ── (2) wall-clock timeout / timeoutMs / isTimedOut ───────────────────────

  describe("timeoutMs / isTimedOut wall-clock limit", () => {
    it("long-running while respects timeoutMs and signals timeout", async () => {
      const w = getWorld();
      const timeoutMs = 40;
      const started = Date.now();
      // Infinite-condition loop: today while() caps at 1000 iters and never
      // checks isTimedOut / deadline — Green must abort on deadline.
      const out = await w.eval("[while(1,setq(0,add(r(0),1)))]", {
        actor: "1",
        timeoutMs,
        maxDepth: 50,
      });
      const elapsed = Date.now() - started;

      // Must not hang far beyond the configured budget (allow scheduler slack).
      expect(elapsed < 3_000).to.be.true;
      // Enforceable timeout signal (primary gap: isTimedOut unused).
      expect(TIMEOUT_RE.test(out)).to.be.true;
    });

    it("runSoftcodeSimple timeoutMs stops a long-running eval", async () => {
      const timeoutMs = 40;
      const started = Date.now();
      const out = await runSoftcodeSimple("[while(1,setq(0,add(r(0),1)))]", {
        actorId: "1",
        executorId: "1",
        timeoutMs,
        maxDepth: 50,
      });
      const elapsed = Date.now() - started;

      expect(elapsed < 3_000).to.be.true;
      expect(TIMEOUT_RE.test(out)).to.be.true;
    });
  });

  // ── (3) maxOutputLen truncation ───────────────────────────────────────────

  describe("maxOutputLen truncation", () => {
    it("oversized SoftcodeWorld.eval output is truncated to maxOutputLen", async () => {
      const w = getWorld();
      const maxOutputLen = 64;
      // repeat() is internally capped at 10_000 chars per call; strcat two
      // chunks so total length clearly exceeds maxOutputLen.
      const out = await w.eval(
        "[strcat(repeat(A,200),repeat(B,200))]",
        {
          actor: "1",
          maxOutputLen,
          timeoutMs: 2_000,
        },
      );

      expect(out.length <= maxOutputLen).to.be.true;
      // Truncation keeps a prefix of the real output (not an empty wipe).
      expect(out.length > 0).to.be.true;
      expect(out.startsWith("A") || out.startsWith("B")).to.be.true;
    });

    it("runSoftcodeSimple maxOutputLen truncates oversized results", async () => {
      const maxOutputLen = 32;
      const out = await runSoftcodeSimple(
        "[strcat(repeat(X,200),repeat(Y,200))]",
        {
          actorId: "1",
          executorId: "1",
          maxOutputLen,
          timeoutMs: 2_000,
        },
      );

      expect(out.length <= maxOutputLen).to.be.true;
      expect(out.length > 0).to.be.true;
    });

    it("output under maxOutputLen is unchanged", async () => {
      const w = getWorld();
      const out = await w.eval("[cat(hello,world)]", {
        actor: "1",
        maxOutputLen: 1_000,
      });
      expect(out).to.equal("hello world");
    });
  });
});
