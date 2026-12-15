/**
 * Softcode evaluation context types for @ursamu/mush.
 *
 * Merges the old src/services/Softcode/context.ts (DbAccessor, OutputAccessor,
 * EvalContext) and src/services/Softcode/ursamu-context.ts (UrsaEvalContext)
 * into a single module so stdlib files only need one import.
 */
import type {
  EvalContext as LibEvalContext,
  IEvalEngine,
  IterFrame,
} from "@ursamu/mushcode/eval";
import type { IDBObj } from "./types.ts";

export type { IterFrame };
export type { LibEvalContext };

// ── Function fixtures ─────────────────────────────────────────────────────────

/** Details passed to a JS function fixture on every call. */
export interface FunctionFixtureCall {
  name: string;
  args: string[];
  actorId: string;
  executorId: string;
}

/**
 * A function fixture is either:
 * - a softcode body string, evaluated like `ulocal()` with `%0..%9` = args
 * - a JS handler returning the function's result
 */
export type FunctionFixtureImpl =
  | string
  | ((args: string[], call: FunctionFixtureCall) => string | Promise<string>);

export interface FunctionFixtureEntry {
  impl: FunctionFixtureImpl;
  calls: FunctionFixtureCall[];
}

// ── DbAccessor ────────────────────────────────────────────────────────────────

export interface DbAccessor {
  queryById(id: string): Promise<IDBObj | null>;
  queryByName(name: string): Promise<IDBObj | null>;
  lcon(locationId: string): Promise<IDBObj[]>;
  lwho(): Promise<IDBObj[]>;
  lattr(objId: string): Promise<string[]>;
  getAttribute(obj: IDBObj, attrName: string): Promise<string | null>;
  getTagById(tagName: string): Promise<string | null>;
  getPlayerTagById(actorId: string, tagName: string): Promise<string | null>;
  lsearch(opts: {
    type?: "PLAYER" | "ROOM" | "EXIT" | "THING";
    owner?: string;
    flags?: string;
    attr?: string;
    attrVal?: string;
  }): Promise<string[]>;
  children(parentId: string): Promise<IDBObj[]>;
  lchannels(): Promise<string>;
  channelsFor(playerId: string): Promise<string>;
  mailCount(playerId: string): Promise<number>;
  queueLength(executorId: string): Promise<number>;
  getIdleSecs(playerId: string): Promise<number>;
  getConnSecs?: (playerId: string) => Promise<number>;
  getUserFn(name: string): Promise<string | null>;
  createObj?: (
    name: string,
    cost: number,
    actorId: string,
  ) => Promise<string | null>;
}

// ── OutputAccessor ────────────────────────────────────────────────────────────

export interface OutputAccessor {
  send(message: string, targetId?: string): void;
  roomBroadcast(message: string, roomId: string, excludeId?: string): void;
  broadcast(message: string): void;
}

// ── EvalContext ───────────────────────────────────────────────────────────────

export interface EvalContext {
  actor: IDBObj;
  executor: IDBObj;
  caller: IDBObj | null;
  args: string[];
  registers: Map<string, string>;
  iterStack: Array<{ item: string; pos: number }>;
  depth: number;
  deadline: number;
  db: DbAccessor;
  output: OutputAccessor;
  /** Per-eval object-ref memo used by resolveObj (stdlib side-channel). */
  _objCache?: Map<string, IDBObj | null>;
}

// ── UrsaEvalContext ───────────────────────────────────────────────────────────

export interface UrsaEvalContext {
  enactor: string;
  executor: IDBObj;
  caller: IDBObj | null;
  args: string[];
  registers: Map<string, string>;
  iterStack: IterFrame[];
  depth: number;
  maxDepth: number;
  maxOutputLen: number;
  signal?: AbortSignal;
  commandContext?: {
    lastCommand?: string;
    lastArgs?: string;
    pipedOutput?: string;
  };
  actor: IDBObj;
  db: DbAccessor;
  output: OutputAccessor;
  deadline: number;
  _engine: IEvalEngine;
  /**
   * Per-world function fixtures (stubs/mocks for missing or overridden
   * softcode functions). Copied into sub-contexts by `makeSubCtx`.
   */
  fnFixtures?: Map<string, FunctionFixtureEntry>;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function toLibCtx(ctx: UrsaEvalContext): LibEvalContext {
  return ctx as unknown as LibEvalContext;
}

export function makeSubCtx(
  ctx: UrsaEvalContext,
  newExecutor: IDBObj,
  args: string[],
  local: boolean,
): UrsaEvalContext {
  return {
    ...ctx,
    enactor: ctx.enactor,
    executor: newExecutor,
    caller: ctx.executor,
    args,
    registers: local ? new Map(ctx.registers) : ctx.registers,
    iterStack: ctx.iterStack,
    depth: ctx.depth + 1,
  };
}

export function snapshotRegisters(ctx: UrsaEvalContext): Map<string, string> {
  return new Map(ctx.registers);
}

export function restoreRegisters(
  ctx: UrsaEvalContext,
  snap: Map<string, string>,
): void {
  ctx.registers.clear();
  for (const [k, v] of snap) ctx.registers.set(k, v);
}

export function isTooDeep(ctx: UrsaEvalContext): boolean {
  return ctx.depth >= ctx.maxDepth;
}

export function isTimedOut(ctx: UrsaEvalContext): boolean {
  return Date.now() >= ctx.deadline;
}

/** TinyMUX-style timeout signal returned when deadline is exceeded. */
export const TIMEOUT_MSG = "#-1 TIMEOUT";

/**
 * If the eval deadline has passed, return the timeout signal; otherwise null.
 * Call at loop heads and before nested evalString / ufun entry.
 */
export function checkTimedOut(ctx: UrsaEvalContext): string | null {
  return isTimedOut(ctx) ? TIMEOUT_MSG : null;
}

/**
 * Truncate eval output to ctx.maxOutputLen (no-op when already within limit).
 */
export function clampOutput(ctx: UrsaEvalContext, result: string): string {
  if (result.length <= ctx.maxOutputLen) return result;
  return result.slice(0, ctx.maxOutputLen);
}
