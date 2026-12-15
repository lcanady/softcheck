/**
 * Function fixtures: let a test harness stub missing softcode functions
 * (server builtins the engine doesn't implement, game-defined @functions)
 * or override real ones (e.g. make `rand()` deterministic).
 *
 * The engine is a process-wide singleton, so fixtures are NOT registered
 * into it directly. Instead a small dispatcher is installed under the
 * function's name once; at call time it looks up the fixture on the
 * evaluation context (`ctx.fnFixtures`, set per SoftcodeWorld). A world
 * without that fixture falls through to the real builtin, or to the normal
 * `#-1 FUNCTION (NAME) NOT FOUND` error if there is none. Nothing leaks
 * between worlds or tests.
 */
import type { EvalThunk, FunctionImpl } from "@ursamu/mushcode/eval";
import type { FunctionFixtureCall, UrsaEvalContext } from "./context.ts";
import { makeSubCtx, toLibCtx } from "./context.ts";
import { softcodeEngine } from "./engine.ts";

const functions = (
  softcodeEngine as unknown as { functions: Map<string, FunctionImpl> }
).functions;

/** Names whose dispatcher was installed with no real builtin behind it. */
const pureFixtureNames = new Set<string>();
const dispatched = new Set<string>();

/** True if `name` only exists in the engine because a fixture was declared. */
export function isPureFixtureFunction(name: string): boolean {
  return pureFixtureNames.has(name.toLowerCase());
}

async function runFixture(
  name: string,
  args: string[],
  uctx: UrsaEvalContext,
): Promise<string> {
  const entry = uctx.fnFixtures!.get(name)!;
  const call: FunctionFixtureCall = {
    name,
    args,
    actorId: uctx.actor?.id ?? uctx.enactor,
    executorId: uctx.executor?.id ?? uctx.enactor,
  };
  entry.calls.push(call);
  if (typeof entry.impl === "function") {
    return String((await entry.impl(args, call)) ?? "");
  }
  const sub = makeSubCtx(uctx, uctx.executor, args, true);
  return await softcodeEngine.evalString(entry.impl, toLibCtx(sub));
}

/** Install (once) the dispatcher that routes `name()` to world fixtures. */
export function ensureFunctionFixtureSlot(rawName: string): void {
  const name = rawName.trim().toLowerCase();
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid function fixture name: ${rawName}`);
  }
  if (dispatched.has(name)) return;
  dispatched.add(name);

  const original = functions.get(name);
  if (!original) pureFixtureNames.add(name);
  const notFound = `#-1 FUNCTION (${name}) NOT FOUND`;
  // The dispatcher accepts any arg count (fixtures are variadic), so re-apply
  // the real builtin's limits when falling through to it.
  const arity = (n: number): string | null => {
    if (!original) return null;
    if (n < original.minArgs) {
      return `#-1 FUNCTION (${name}) REQUIRES AT LEAST ${original.minArgs} ARGUMENT(S)`;
    }
    if (n > original.maxArgs) {
      return `#-1 FUNCTION (${name}) TAKES AT MOST ${original.maxArgs} ARGUMENT(S)`;
    }
    return null;
  };
  const hasFixture = (ctx: unknown) =>
    (ctx as UrsaEvalContext).fnFixtures?.has(name) ?? false;

  if (original?.eval === "lazy") {
    softcodeEngine.registerFunction(name, {
      ...original,
      minArgs: 0,
      maxArgs: Infinity,
      async exec(args, ctx, engine) {
        if (!hasFixture(ctx)) {
          return arity(args.length) ??
            await original.exec(args, ctx, engine);
        }
        const vals = await Promise.all(
          (args as EvalThunk[]).map((t) => t()),
        );
        return await runFixture(name, vals, ctx as unknown as UrsaEvalContext);
      },
    });
    return;
  }

  softcodeEngine.registerFunction(name, {
    ...(original ?? {}),
    minArgs: 0,
    maxArgs: Infinity,
    async exec(args, ctx, engine) {
      if (hasFixture(ctx)) {
        return await runFixture(
          name,
          args as string[],
          ctx as unknown as UrsaEvalContext,
        );
      }
      if (original) {
        return arity(args.length) ?? await original.exec(args, ctx, engine);
      }
      return notFound;
    },
  } as FunctionImpl);
}
