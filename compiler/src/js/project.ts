/**
 * softjs projects: several files, several objects, one install.
 *
 *   // softjs.config.ts
 *   export default { name: "bbs", entries: ["js/bbs.ts"], out: "dist" };
 *
 * compileProject() follows imports between files, compiles each file, and
 * produces one install script (objects created first, then attributes, then
 * parents, cross-object references, locations and startups), an upgrade script
 * that touches only what changed since the last build, the SQLite views for
 * every table, and a build manifest (attributes + source map) for hot-push.
 */
import { compileJs, scanJs, tablesSql, TARGETS } from "./compile.ts";
import type {
  JsCompileResult,
  JsDiagnostic,
  JsFileExports,
  JsImport,
  JsObjectInfo,
  JsSourceEntry,
  JsTableInfo,
} from "./compile.ts";

export interface ProjectConfig {
  /** Short name for output files: <out>/<name>.install.mux etc. */
  name: string;
  /** Source files (others are found through imports). */
  entries: string[];
  /** Output folder. Default "dist". */
  out?: string;
  /** Server profile. Default "tinymux-2.14-fork". */
  target?: string;
  /**
   * softcheck test files (deno test). Required: build runs them and writes
   * nothing unless they pass, and every $-command must appear in one of them.
   */
  tests?: string[];
}

/** What validated a build; saved in <name>.build.json. */
export interface TestRecord {
  files: string[];
  passed: number;
  steps: number;
  at: string;
}

export interface ProjectFileDiagnostic extends JsDiagnostic {
  file: string;
}

export interface BuildManifest {
  name: string;
  target: string;
  objects: JsObjectInfo[];
  tables: JsTableInfo[];
  sourceMap: JsSourceEntry[];
  /** The softcheck run this build passed. */
  tested?: TestRecord;
}

export interface ProjectResult {
  ok: boolean;
  diagnostics: ProjectFileDiagnostic[];
  /** Per-file compile results (library files have none). */
  files: Record<string, JsCompileResult>;
  /** Files in dependency order (imports first). */
  order: string[];
  manifest: BuildManifest;
  install: string;
  sql: string;
}

/** The standard library ships with softjs; import it as "softjs/std". */
export const STD_SPECIFIER = "softjs/std";
export const STD_PATH = new URL("./std.ts", import.meta.url);
/** Where softjs.d.ts and std.ts live on GitHub; source files reference these URLs. */
export const REPO_JS = "https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/";

/** Read the entry files and everything they import (including softjs/std). */
export async function readProject(entries: string[], root = "."): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const queue = entries.map((e) => normalize(join(root, e)));
  while (queue.length) {
    const path = queue.shift()!;
    if (path in files) continue;
    files[path] = path === STD_SPECIFIER ? await Deno.readTextFile(STD_PATH) : await Deno.readTextFile(path);
    const scan = scanJs(files[path], { file: path });
    for (const imp of scan.imports) {
      const target = resolveImport(path, imp.from);
      if (!(target in files)) queue.push(target);
    }
  }
  return files;
}

export function resolveImport(from: string, spec: string): string {
  // The std URL always means the std.ts bundled with this compiler.
  if (spec === STD_SPECIFIER || spec === `${REPO_JS}std.ts`) return STD_SPECIFIER;
  if (!spec.startsWith(".")) return spec;
  return normalize(join(dirname(from), spec));
}

/** Compile a set of files (path -> source) as one project. */
export function compileProject(
  files: Record<string, string>,
  opts: { name?: string; target?: string } = {},
): ProjectResult {
  const diagnostics: ProjectFileDiagnostic[] = [];
  const scans: Record<string, JsFileExports> = {};
  for (const [path, src] of Object.entries(files)) {
    scans[path] = scanJs(src, { file: path, target: opts.target });
  }

  // Dependency order, so a file's imports are compiled (and created) first.
  const order: string[] = [];
  const state: Record<string, "visiting" | "done"> = {};
  const visit = (path: string, chain: string[]) => {
    if (state[path] === "done") return;
    if (state[path] === "visiting") {
      // Cycles are fine for calls (objects are all created before wiring); just stop here.
      return;
    }
    state[path] = "visiting";
    for (const imp of scans[path]?.imports ?? []) {
      const target = resolveImport(path, imp.from);
      if (scans[target]) visit(target, [...chain, path]);
    }
    state[path] = "done";
    order.push(path);
  };
  for (const path of Object.keys(files)) visit(path, []);

  const results: Record<string, JsCompileResult> = {};
  for (const path of order) {
    const scan = scans[path];
    if (scan.library) {
      // Libraries are compiled into whoever imports them; report their syntax errors once.
      for (const d of scan.diagnostics) diagnostics.push({ ...d, file: path });
      continue;
    }
    const imports: Record<string, JsImport> = {};
    for (const imp of scan.imports) {
      const target = resolveImport(path, imp.from);
      const other = scans[target];
      if (!other) {
        diagnostics.push({
          severity: "error",
          message: `Can't find "${imp.from}" (looked for ${target}).`,
          line: imp.node.loc?.start.line,
          column: imp.node.loc?.start.column,
          file: path,
        });
        continue;
      }
      const sym = other.symbols[imp.imported];
      if (!sym) {
        diagnostics.push({
          severity: "error",
          message: `${target} has no ${imp.imported}. It has: ${Object.keys(other.symbols).join(", ") || "nothing to import"}.`,
          line: imp.node.loc?.start.line,
          column: imp.node.loc?.start.column,
          file: path,
        });
        continue;
      }
      imports[imp.local] = sym;
    }
    const inlineDeps = collectInline(path, scan, scans);
    for (const [local, sym] of Object.entries(inlineDeps)) if (!imports[local]) imports[local] = sym;
    const res = compileJs(files[path], { file: path, imports, target: opts.target });
    results[path] = res;
    for (const d of res.diagnostics) diagnostics.push({ ...d, file: path });
  }

  const ok = !diagnostics.some((d) => d.severity === "error");
  const objects = order.flatMap((p) => results[p]?.objects ?? []);
  const seen = new Map<string, string>();
  for (const p of order) {
    for (const o of results[p]?.objects ?? []) {
      if (seen.has(o.name)) {
        diagnostics.push({ severity: "error", message: `Object "${o.name}" is declared in both ${seen.get(o.name)} and ${p}.`, file: p });
      }
      seen.set(o.name, p);
    }
  }
  const tables = order.flatMap((p) => results[p]?.tables ?? []);
  const views = order.flatMap((p) => results[p]?.views ?? []);
  const viewNames = new Map<string, string>();
  for (const t of [...tables, ...views.map((v) => ({ view: v.name, name: v.name }))]) {
    if (viewNames.has(t.view)) {
      diagnostics.push({ severity: "error", message: `Two tables use the SQL view name ${t.view}. Give one { view: "..." }.`, file: "" });
    }
    viewNames.set(t.view, t.name);
  }
  const manifest: BuildManifest = {
    name: opts.name ?? "softjs",
    target: opts.target ?? "tinymux-2.14-fork",
    objects,
    tables,
    sourceMap: order.flatMap((p) => results[p]?.sourceMap ?? []),
  };
  const finalOk = !diagnostics.some((d) => d.severity === "error");
  return {
    ok: finalOk && ok,
    diagnostics,
    files: results,
    order,
    manifest,
    install: finalOk ? installScript(manifest) : "",
    sql: finalOk && (tables.length || views.length) ? tablesSql(tables, views) : "",
  };
}

/**
 * Library functions a file uses, including the library functions those call
 * (a library function calling another one in its own file needs no import).
 */
function collectInline(path: string, scan: JsFileExports, scans: Record<string, JsFileExports>): Record<string, JsImport> {
  const out: Record<string, JsImport> = {};
  const add = (libPath: string, name: string, local: string) => {
    if (out[local]) return;
    const lib = scans[libPath];
    const sym = lib?.symbols[name];
    if (!sym || sym.kind !== "inline") return;
    out[local] = sym;
    // Same-file callees of this library function come along too.
    const called = new Set<string>();
    const walk = (n: unknown) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(walk);
      const node = n as Record<string, unknown> & { type?: string; callee?: { type: string; name: string } };
      if (node.type === "CallExpression" && node.callee?.type === "Identifier") called.add(node.callee.name);
      for (const k of Object.keys(node)) if (k !== "loc") walk(node[k]);
    };
    walk(sym.node);
    for (const c of called) if (lib.symbols[c]?.kind === "inline") add(libPath, c, c);
    // And the library's own imports from other libraries.
    for (const imp of lib.imports) {
      if (called.has(imp.local)) add(resolveImport(libPath, imp.from), imp.imported, imp.local);
    }
  };
  for (const imp of scan.imports) {
    const target = resolveImport(path, imp.from);
    if (scans[target]?.library) add(target, imp.imported, imp.local);
  }
  return out;
}

/** A fresh-database install: one command per line, ready to paste or send. */
export function installScript(m: BuildManifest): string {
  const out: string[] = [
    "@@ " + "=".repeat(75),
    `@@ ${m.name} -- install script generated by softjs (target ${m.target}).`,
    "@@ Run as a wizard on a database without these objects. For changes later, use the upgrade script.",
    "@@ " + "=".repeat(75),
  ];
  for (const o of m.objects) {
    out.push(`@create ${o.name}`);
    for (const f of o.flags) out.push(`@set ${o.name}=${f}`);
  }
  for (const o of m.objects) {
    out.push(`@@ ${o.name}`);
    for (const [attr, value] of o.attrs) out.push(`&${attr} ${o.name}=${value}`);
  }
  for (const o of m.objects) {
    if (o.parent) out.push(`@parent ${o.name}=${o.parent}`);
    for (const [key, name] of o.refs) out.push(`think set(${o.name},DB.${key}:[num(${name})])`);
  }
  out.push(lockLine(m.objects));
  for (const o of m.objects) {
    if (o.location === "master") out.push(`@tel ${o.name}=[config(master_room)]`);
    else if (o.location) out.push(`@tel ${o.name}=${o.location}`);
  }
  for (const o of m.objects) if (o.startup) out.push(`@trigger ${o.name}/STARTUP`);
  out.push(`@@ Done. Save the softjs lock line above (softjs lock "<line>") so upgrades and push can find the objects.`);
  return out.join("\n") + "\n";
}

/** Prints "softjs-lock Name=#123|Other=#456" while the objects are still in the installer's hands. */
export function lockLine(objects: JsObjectInfo[]): string {
  return `think softjs-lock ${objects.map((o) => `${o.name}=[num(${o.name})]`).join("|")}`;
}

export type LockFile = { objects: Record<string, string> };

/** Read "softjs-lock A=#1|B=#2" output into a lock file. */
export function parseLockLine(line: string, lock: LockFile = { objects: {} }): LockFile {
  const m = /softjs-lock\s+(.*)$/.exec(line.trim());
  if (!m) throw new Error('Expected a line like "softjs-lock FF1 BBS=#123|FF1 BBS DB=#124".');
  for (const part of m[1].split("|")) {
    const eq = part.lastIndexOf("=");
    const name = part.slice(0, eq).trim(), ref = part.slice(eq + 1).trim();
    if (!/^#\d+$/.test(ref)) throw new Error(`${name} has no dbref (${ref}); was it created?`);
    lock.objects[name] = ref;
  }
  return lock;
}

/**
 * Commands that turn the `before` build into the `after` build: new objects are
 * created, changed attributes rewritten, removed ones cleared. Objects are named
 * by dbref when the lock file knows them (otherwise by name, which only matches
 * objects in the room or inventory). Nothing is ever destroyed.
 */
export function upgradeScript(before: BuildManifest | null, after: BuildManifest, lock: LockFile = { objects: {} }): string {
  const out: string[] = [
    "@@ " + "=".repeat(75),
    `@@ ${after.name} -- upgrade script generated by softjs (target ${after.target}).`,
    before ? "@@ Only what changed since the last build." : "@@ No previous build: this is the full install.",
    "@@ " + "=".repeat(75),
  ];
  if (!before) return installScript(after);
  const ref = (name: string) => lock.objects[name] ?? name;
  const old = new Map(before.objects.map((o) => [o.name, o]));
  const fresh = after.objects.filter((o) => !old.has(o.name));
  const unlocked = after.objects.filter((o) => old.has(o.name) && !lock.objects[o.name]).map((o) => o.name);
  if (unlocked.length) {
    out.push(`@@ No dbref in softjs.lock.json for: ${unlocked.join(", ")}. Stand where those objects are (e.g. the Master Room).`);
  }
  for (const o of fresh) {
    out.push(`@create ${o.name}`);
    for (const f of o.flags) out.push(`@set ${o.name}=${f}`);
  }
  let changes = 0;
  for (const o of after.objects) {
    const prev = old.get(o.name);
    const target = prev ? ref(o.name) : o.name;
    const lines: string[] = [];
    if (prev) {
      for (const f of o.flags) if (!prev.flags.includes(f)) lines.push(`@set ${target}=${f}`);
      for (const f of prev.flags) if (!o.flags.includes(f)) lines.push(`@set ${target}=!${f}`);
    }
    const prevAttrs = new Map(prev?.attrs ?? []);
    for (const [attr, value] of o.attrs) {
      if (prevAttrs.get(attr) !== value) lines.push(`&${attr} ${target}=${value}`);
    }
    const now = new Set(o.attrs.map(([a]) => a));
    for (const [attr] of prev?.attrs ?? []) if (!now.has(attr)) lines.push(`&${attr} ${target}=`);
    if ((prev?.parent ?? "") !== (o.parent ?? "")) lines.push(`@parent ${target}=${o.parent ? ref(o.parent) : ""}`);
    const prevRefs = new Map(prev?.refs ?? []);
    for (const [key, name] of o.refs) {
      if (prevRefs.get(key) !== name) lines.push(`think set(${target},DB.${key}:[num(${ref(name)})])`);
    }
    if (lines.length) {
      out.push(`@@ ${o.name}`, ...lines);
      changes += lines.length;
    }
  }
  if (fresh.length) {
    out.push(lockLine(fresh));
    for (const o of fresh) {
      if (o.location === "master") out.push(`@tel ${o.name}=[config(master_room)]`);
      else if (o.location) out.push(`@tel ${o.name}=${o.location}`);
    }
  }
  for (const o of after.objects) {
    const prev = old.get(o.name);
    const startup = o.attrs.find(([a]) => a === "STARTUP")?.[1];
    const prevStartup = prev?.attrs.find(([a]) => a === "STARTUP")?.[1];
    if (o.startup && startup !== prevStartup) out.push(`@trigger ${prev ? ref(o.name) : o.name}/STARTUP`);
  }
  for (const o of before.objects) {
    if (!after.objects.some((n) => n.name === o.name)) {
      out.push(`@@ ${o.name} is no longer in the project. Destroy it by hand if you mean to: @destroy ${ref(o.name)}`);
    }
  }
  if (!changes && !fresh.length) out.push("@@ Nothing changed.");
  return out.join("\n") + "\n";
}

/** Find the TypeScript line behind a generated attribute ("Obj/ATTR" or "ATTR"). */
export function whereFrom(m: BuildManifest, spec: string): JsSourceEntry[] {
  const [obj, attr] = spec.includes("/") ? spec.split("/") : ["", spec];
  return m.sourceMap.filter((e) =>
    e.attr.toUpperCase() === attr.toUpperCase() && (!obj || e.object.toLowerCase() === obj.toLowerCase())
  );
}

export function isTarget(id: string): boolean {
  return id in TARGETS;
}

// ── tiny path helpers (posix-style, no deps) ──────────────────────────────

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "." : p.slice(0, i) || "/";
}

function join(a: string, b: string): string {
  if (b.startsWith("/")) return b;
  return a === "." ? b : `${a}/${b}`;
}

export function normalize(p: string): string {
  const abs = p.startsWith("/");
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(seg);
  }
  return (abs ? "/" : "") + parts.join("/");
}
