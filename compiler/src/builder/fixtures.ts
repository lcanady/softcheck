/**
 * softcheck fixtures file: a plain-JSON way for a harness (or a person) to
 * declare stand-ins for functions and commands the softcode depends on but
 * that softcheck can't see: target-server builtins (Rhost/MUX/Penn), game
 * @functions defined in another file, or $commands from other systems.
 *
 * ```json
 * {
 *   "functions": {
 *     "hdr":      "=====[center(%b%0%b,%1,=)]=====",
 *     "isstaff":  "0",
 *     "strpad":   { "returns": "padded" },
 *     "searchng": null
 *   },
 *   "commands": {
 *     "+award": "Awarded %0",
 *     "@mail":  null
 *   }
 * }
 * ```
 *
 * Function values:
 * - `"softcode"`          body evaluated like ulocal(); %0..%9 = args
 * - `{ "returns": "x" }`  literal result, never evaluated
 * - `null` / `true` / ""  known stub that returns ""
 * A plain array of names (`"functions": ["hdr", "isstaff"]`) stubs them all.
 *
 * Command values (matched on the first word, e.g. "+award", "@mail"):
 * - `"softcode"`          reply evaluated with %0 = args, %1 = switches
 *                          ("a/b"), %2 = raw input, %# = actor; a non-empty
 *                          result is sent to the actor
 * - `{ "reply": "x" }`    literal reply, never evaluated
 * - `null` / `true` / ""  silent stub (call is still recorded)
 *
 * Top-level keys starting with `$` (e.g. "$comment", "$todo") are ignored.
 */
import type { SoftcodeWorld } from "../fixture/index.ts";
import type {
  CommandFixtureStub,
  FunctionFixtureStub,
} from "../fixture/index.ts";
import { findUnknownFunctions } from "./compiler.ts";

export const DEFAULT_FIXTURES_FILE = "softcheck.fixtures.json";

export type FunctionFixtureValue =
  | string
  | null
  | boolean
  | { returns: string };

export type CommandFixtureValue =
  | string
  | null
  | boolean
  | { reply: string };

export interface FixtureSpec {
  functions?: Record<string, FunctionFixtureValue>;
  commands?: Record<string, CommandFixtureValue>;
}

export interface AppliedFixtures {
  functions: Record<string, FunctionFixtureStub>;
  commands: Record<string, CommandFixtureStub>;
}

const FN_NAME_RE = /^[a-z_][a-z0-9_]*$/i;

function normalizeSection<T>(
  raw: unknown,
  section: string,
  where: string,
  check: (name: string, v: unknown) => T,
): Record<string, T> {
  if (raw === undefined || raw === null) return {};
  if (Array.isArray(raw)) {
    const out: Record<string, T> = {};
    for (const n of raw) {
      if (typeof n !== "string") {
        throw new Error(`${where}: "${section}" array must contain names`);
      }
      out[n] = check(n, null);
    }
    return out;
  }
  if (typeof raw !== "object") {
    throw new Error(`${where}: "${section}" must be an object or array`);
  }
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.startsWith("$")) continue;
    out[k] = check(k, v);
  }
  return out;
}

/** Validate a parsed fixtures object. Throws with a precise message. */
export function parseFixtureSpec(raw: unknown, where = "fixtures"): FixtureSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${where}: expected a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!k.startsWith("$") && k !== "functions" && k !== "commands") {
      throw new Error(
        `${where}: unknown key "${k}" (expected "functions" / "commands")`,
      );
    }
  }

  const functions = normalizeSection<FunctionFixtureValue>(
    obj.functions,
    "functions",
    where,
    (name, v) => {
      const clean = name.replace(/\(\)$/, "");
      if (!FN_NAME_RE.test(clean)) {
        throw new Error(`${where}: invalid function name "${name}"`);
      }
      if (v === null || typeof v === "boolean" || typeof v === "string") {
        return v;
      }
      if (
        typeof v === "object" && v !== null &&
        typeof (v as { returns?: unknown }).returns === "string"
      ) {
        return { returns: (v as { returns: string }).returns };
      }
      throw new Error(
        `${where}: functions.${name} must be a softcode string, ` +
          `{ "returns": "..." }, or null`,
      );
    },
  );
  // Allow "hdr()" spelling in keys.
  for (const k of Object.keys(functions)) {
    if (k.endsWith("()")) {
      functions[k.slice(0, -2)] = functions[k];
      delete functions[k];
    }
  }

  const commands = normalizeSection<CommandFixtureValue>(
    obj.commands,
    "commands",
    where,
    (name, v) => {
      if (!name.trim() || /\s/.test(name.trim())) {
        throw new Error(
          `${where}: command fixture "${name}" must be a single word ` +
            `like "+award" or "@mail"`,
        );
      }
      if (v === null || typeof v === "boolean" || typeof v === "string") {
        return v;
      }
      if (
        typeof v === "object" && v !== null &&
        typeof (v as { reply?: unknown }).reply === "string"
      ) {
        return { reply: (v as { reply: string }).reply };
      }
      throw new Error(
        `${where}: commands.${name} must be a softcode string, ` +
          `{ "reply": "..." }, or null`,
      );
    },
  );

  return { functions, commands };
}

/** Read and validate a fixtures JSON file. */
export async function readFixtureFile(path: string): Promise<FixtureSpec> {
  const text = await Deno.readTextFile(path);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(
      `${path}: invalid JSON (${e instanceof Error ? e.message : e})`,
    );
  }
  return parseFixtureSpec(raw, path);
}

/** Function names declared in a spec (for lint `knownFunctions`). */
export function fixtureFunctionNames(spec: FixtureSpec): string[] {
  return Object.keys(spec.functions ?? {}).map((n) => n.toLowerCase());
}

/** Install a spec's fixtures on a world. Returns the stubs by name. */
export function applyFixtures(
  world: SoftcodeWorld,
  spec: FixtureSpec,
): AppliedFixtures {
  const applied: AppliedFixtures = { functions: {}, commands: {} };

  for (const [name, v] of Object.entries(spec.functions ?? {})) {
    let stub: FunctionFixtureStub;
    if (v === null || typeof v === "boolean" || v === "") {
      stub = world.functionFixture(name, "");
    } else if (typeof v === "string") {
      stub = world.functionFixture(name, v);
    } else {
      const lit = v.returns;
      stub = world.functionFixture(name, () => lit);
    }
    applied.functions[name.toLowerCase()] = stub;
  }

  for (const [name, v] of Object.entries(spec.commands ?? {})) {
    let stub: CommandFixtureStub;
    if (v === null || typeof v === "boolean" || v === "") {
      stub = world.commandFixture(name);
    } else if (typeof v === "string") {
      const body = v;
      stub = world.commandFixture(name, (call, w) =>
        w.eval(body, {
          actor: call.actorId,
          executor: call.executorId,
          args: [call.args, call.switches.join("/"), call.raw],
        }));
    } else {
      const lit = v.reply;
      stub = world.commandFixture(name, () => lit);
    }
    applied.commands[name.trim().toLowerCase()] = stub;
  }

  return applied;
}

/** Apply a spec object, or read one from a JSON file path, onto a world. */
export async function loadFixtures(
  world: SoftcodeWorld,
  specOrPath: FixtureSpec | string,
): Promise<AppliedFixtures> {
  const spec = typeof specOrPath === "string"
    ? await readFixtureFile(specOrPath)
    : parseFixtureSpec(specOrPath);
  return applyFixtures(world, spec);
}

/**
 * Build a fixtures skeleton for every unknown function in the given `.mux`
 * sources, merged into an existing spec (existing entries are kept as-is).
 * New entries are `null` stubs (return "") and are listed under `$todo` so a
 * harness knows which ones to fill in with real behavior.
 */
export function scaffoldFixtures(
  sources: string[],
  existing: FixtureSpec = {},
): FixtureSpec & { $comment?: string; $todo?: string[] } {
  const known = fixtureFunctionNames(existing);
  const unknown = new Set<string>();
  for (const src of sources) {
    for (const fn of findUnknownFunctions(src, { knownFunctions: known })) {
      unknown.add(fn);
    }
  }
  const functions: Record<string, FunctionFixtureValue> = {
    ...(existing.functions ?? {}),
  };
  const todo = [...unknown].sort();
  for (const fn of todo) functions[fn] = null;

  const out: FixtureSpec & { $comment?: string; $todo?: string[] } = {
    $comment: "softcheck fixtures. functions: softcode body (%0..%9 = args), " +
      '{"returns":"literal"}, or null (returns ""). commands: reply softcode ' +
      '(%0 = args, %1 = switches, %2 = raw), {"reply":"literal"}, or null.',
  };
  if (todo.length) out.$todo = todo;
  out.functions = functions;
  out.commands = { ...(existing.commands ?? {}) };
  return out;
}
