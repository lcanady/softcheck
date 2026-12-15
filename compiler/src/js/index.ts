export { compileJs, escapeText, scanJs, tablesSql, TARGETS } from "./compile.ts";
export type {
  ColumnType,
  JsCompileOptions,
  JsCompileResult,
  JsDiagnostic,
  JsImport,
  JsObjectInfo,
  JsSourceEntry,
  JsTableInfo,
  TargetProfile,
} from "./compile.ts";
export {
  compileProject,
  installScript,
  lockLine,
  normalize,
  parseLockLine,
  readProject,
  STD_PATH,
  STD_SPECIFIER,
  upgradeScript,
  whereFrom,
} from "./project.ts";
export type { BuildManifest, LockFile, ProjectConfig, ProjectResult } from "./project.ts";
export { worldToSqlite } from "./sqlite.ts";
export { pushLines } from "./push.ts";
import { compileJs } from "./compile.ts";
import type { JsCompileResult } from "./compile.ts";
import { compileProject, readProject } from "./project.ts";
import type { ProjectResult } from "./project.ts";
import { loadMuxIntoWorld } from "../builder/index.ts";
import type { SoftcodeWorld } from "../fixture/index.ts";

function throwOnErrors(diags: { severity: string; line?: number; column?: number; message: string; file?: string }[], file?: string) {
  const errors = diags.filter((d) => d.severity === "error");
  if (errors.length) {
    throw new Error(
      errors.map((d) => `${d.file ?? file ?? "source"}:${d.line ?? 0}:${(d.column ?? 0) + 1}: ${d.message}`).join("\n"),
    );
  }
}

/**
 * Compile a softjs (.ts/.js) source and load the result into a test world in
 * one step. Throws with file:line:column messages on any compile error, so a
 * failing test points at the TypeScript, not the generated softcode.
 *
 *   const src = await Deno.readTextFile(new URL("../js/greeter.ts", import.meta.url));
 *   loadJsIntoWorld(w, src, { file: "greeter.ts", defaultLocation: "2" });
 *
 * For files that import each other (or softjs/std), use loadProjectIntoWorld.
 */
export function loadJsIntoWorld(
  world: SoftcodeWorld,
  source: string,
  opts: { file?: string; defaultLocation?: string } = {},
): JsCompileResult {
  const res = compileJs(source, { file: opts.file });
  throwOnErrors(res.diagnostics, opts.file);
  loadCompiled(world, res, opts.defaultLocation);
  wire(world, res.objects);
  return res;
}

/**
 * Read entry files plus everything they import, compile them as one project
 * and load every object into the world, wired together the way the install
 * script does it (DB.<key> attributes, parents).
 *
 *   await loadProjectIntoWorld(w, ["js/bbs.ts"], { root: new URL("..", import.meta.url).pathname });
 */
export async function loadProjectIntoWorld(
  world: SoftcodeWorld,
  entries: string[],
  opts: { root?: string; defaultLocation?: string; target?: string } = {},
): Promise<ProjectResult> {
  const files = await readProject(entries, opts.root ?? ".");
  const res = compileProject(files, { target: opts.target });
  throwOnErrors(res.diagnostics);
  for (const path of res.order) {
    const r = res.files[path];
    if (r) loadCompiled(world, r, opts.defaultLocation);
  }
  wire(world, res.manifest.objects);
  return res;
}

function loadCompiled(world: SoftcodeWorld, res: JsCompileResult, defaultLocation?: string) {
  const built = loadMuxIntoWorld(world, res.mux, { defaultLocation });
  if (!built.ok) {
    throw new Error("compiled softcode failed to load: " + JSON.stringify(built.diagnostics));
  }
}

/** Set DB.<key> references the way the install script's think set(...) lines do. */
function wire(world: SoftcodeWorld, objects: JsCompileResult["objects"]) {
  for (const o of objects) {
    const self = world.getObject(o.name);
    if (!self) continue;
    for (const [key, name] of o.refs) {
      const other = world.getObject(name);
      if (other) world.setAttr(self.id, `DB.${key}`, `#${other.id}`);
    }
  }
}

/**
 * Fixtures that make softcheck behave like TinyMUX for code softjs writes:
 * set() and tel() act at once (set with an empty value clears), trigger()
 * calls are recorded (returned array) instead of queued.
 */
export function muxSideEffects(w: SoftcodeWorld): { triggers: string[][] } {
  w.functionFixture("set", (args) => {
    const i = (args[1] ?? "").indexOf(":");
    const obj = w.getObject(args[0]);
    if (!obj || i < 1) return "#-1";
    const value = args[1].slice(i + 1);
    if (value === "") w.clearAttr(obj.id, args[1].slice(0, i));
    else w.setAttr(obj.id, args[1].slice(0, i), value);
    return "";
  });
  w.functionFixture("tel", (args) => {
    w.move(args[0], args[1]);
    return "";
  });
  const triggers: string[][] = [];
  w.functionFixture("trigger", (args) => {
    triggers.push(args);
    return "";
  });
  return { triggers };
}
