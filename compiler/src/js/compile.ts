/**
 * softjs: compile a small, friendly subset of JavaScript to TinyMUX softcode.
 *
 * One .js file describes one object:
 *
 *   object("FF1 Rest", { flags: "SAFE INHERIT" });
 *   attr("WIPE.HP", 1);
 *   function isKO(p) { return words(setinter(p["_STATUS"], "KO PETRIFY")) > 0; }
 *   command("+rest", (p) => { if (isKO(p)) return "You can't."; p["_HP"] = p["_HP.MAX"]; });
 *
 * The compiler owns the softcode traps so the author never sees them:
 *  - literal text is escaped for the place it lands (\, outside lazy
 *    functions, [chr(44)] inside if()/iter()/cand()/cor() branches, which the
 *    server evaluates twice);
 *  - control flow becomes if()/iter(), never case()/switch(), so side
 *    effects only run on the branch taken;
 *  - early `return` is rewritten into nested if() branches;
 *  - `let`/`const` become setq() registers, user functions are called with
 *    ulocal() so a call never clobbers the caller's registers;
 *  - set() is wrapped in null(); loop variables use itext(n), never ##;
 *  - `await sleep(n)` inside a command becomes @wait, with a register flag
 *    so a `return` before the sleep also cancels what comes after it.
 */
import * as acorn from "npm:acorn@8.14.0";
import { tsPlugin } from "npm:@sveltejs/acorn-typescript@1.0.5";

// TypeScript is parsed directly (types kept as ESTree TS* nodes), so error
// positions are exact. Plain JavaScript parses with the same parser.
// deno-lint-ignore no-explicit-any
const TsParser = acorn.Parser.extend(tsPlugin() as any);

/** TS-only nodes that compile to nothing. */
const TS_DECLS = new Set([
  "TSTypeAliasDeclaration", "TSInterfaceDeclaration", "TSDeclareFunction", "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
]);
/** TS wrappers around an expression that compile to the expression. */
const TS_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

// deno-lint-ignore no-explicit-any
type Node = any;

export interface JsDiagnostic {
  severity: "error" | "warning";
  message: string;
  line?: number;
  column?: number;
}

export interface JsCompileResult {
  ok: boolean;
  /** The generated .mux script (empty when there were errors). */
  mux: string;
  diagnostics: JsDiagnostic[];
  /** The file's first object (its "main" object, which holds its functions). */
  objectName?: string;
  /** Every object the file declares, with its final attributes (for upgrades and hot-push). */
  objects: JsObjectInfo[];
  /** Tables the file declares (attribute-backed records with SQL views). */
  tables: JsTableInfo[];
  /** SQLite views over the game database for this file's tables ("" when it has none). */
  sql: string;
  /** Where each generated attribute came from. */
  sourceMap: JsSourceEntry[];
  /** Extra SQL views declared with sqlView(). */
  views: { name: string; sql: string }[];
}

export interface JsObjectInfo {
  name: string;
  /** DB.<key> is the attribute other objects use to find this one. */
  key: string;
  flags: string[];
  /** Parent object name. */
  parent?: string;
  /** "master" (the Master Room) or a dbref; empty = stays with whoever installs it. */
  location?: string;
  /** Final attribute values, one line each, in install order. */
  attrs: [string, string][];
  /** Objects this one calls or reads: DB.<key> -> object name. */
  refs: [string, string][];
  /** Attributes to @trigger once installed (STARTUP). */
  startup: boolean;
}

export interface JsTableColumn {
  name: string;
  attr: string;
  type: ColumnType;
}

export interface JsTableInfo {
  object: string;
  /** Attribute prefix: rows live in <name>.<id>.<COLUMN>. */
  name: string;
  /** SQL view name. */
  view: string;
  columns: JsTableColumn[];
  /** Indexed columns: id lists in <name>.BY.<COLUMN>.<value>, so where() needn't scan every row. */
  indexes: string[];
}

export interface JsSourceEntry {
  object: string;
  attr: string;
  file?: string;
  line?: number;
}

export type ColumnType = "int" | "num" | "text" | "dbref" | "time" | "list" | "bool";

/** Something another file exports, as the importing file sees it. */
export type JsImport =
  | { kind: "function"; attr: string; params: number; object: { name: string; key: string } }
  | { kind: "object"; name: string; key: string }
  | { kind: "table"; table: JsTableInfo; object: { name: string; key: string } }
  | { kind: "const"; value: string | number }
  /** A function from a library file (no object()): its code is copied into the importer. */
  | { kind: "inline"; node: Node; file?: string };

export interface JsCompileOptions {
  /** Source file name, shown in the generated header. */
  file?: string;
  /** Names this file imports, resolved by compileProject(). */
  imports?: Record<string, JsImport>;
  /** Server profile; see TARGETS. Default "tinymux-2.14-fork". */
  target?: string;
}

/**
 * What the generated code may assume about the server. Only Lem's TinyMUX 2.14
 * fork is supported today; the numbers come from its conf.cpp and alloc.h.
 */
export interface TargetProfile {
  id: string;
  description: string;
  /** Longest attribute value / command line (LBUF_SIZE - 1). */
  lbuf: number;
  /** function_recursion_limit. */
  nestLimit: number;
  /** function_invocation_limit (per command). */
  invokeLimit: number;
}

export const TARGETS: Record<string, TargetProfile> = {
  "tinymux-2.14-fork": {
    id: "tinymux-2.14-fork",
    description:
      "TinyMUX 2.14 (lcanady fork): lazy if/iter args are evaluated twice, itext(0) is the innermost loop, @wait keeps registers, empty @pemit sends nothing, attributes are stored in SQLite.",
    lbuf: 32767,
    nestLimit: 500,
    invokeLimit: 25000,
  },
};

class CompileError extends Error {
  constructor(message: string, public node?: Node) {
    super(message);
  }
}

type T = "num" | "str" | "list" | "bool" | "obj" | "any";

/** A compiled expression. `call` = code is a bare fn(...) that needs [] to be concatenated. */
interface Expr {
  code: string;
  call: boolean;
  type: T;
}

const REGISTERS = "abcdefghijklmnopqrstuvwxyz0123456789".split("");

// Characters that mean something to the MUX parser inside function text.
const SPECIAL: Record<string, number> = {
  ",": 44, "(": 40, ")": 41, "[": 91, "]": 93, "{": 123, "}": 125, "\\": 92, "%": 37, ";": 59,
};

// Functions whose arguments TinyMUX evaluates lazily (FN_NOEVAL): the branch
// text goes through a no-eval pass and then a real eval, so \-escapes in it are
// consumed twice. Literal text in them is written with chr() instead.
const LAZY_FUNCS = new Set(["if", "ifelse", "iter", "cand", "cor", "switch", "case", "letq", "list", "parse"]);

// Builtins whose result is known to be empty, so a statement needs no null().
const EMPTY_FUNCS = new Set(["pemit", "remit", "oemit", "setq", "null", "think", "trigger"]);

// Result types of common MUX functions (for + and == choices).
const NUM_FUNCS = new Set([
  "add", "sub", "mul", "div", "fdiv", "mod", "remainder", "abs", "max", "min", "floor", "ceil", "round", "trunc",
  "money", "words", "strlen", "rand", "die", "member", "pos", "gt", "gte", "lt", "lte", "eq", "neq", "t", "not",
  "and", "or", "cand", "cor", "hasattr", "hasflag", "isdbref", "isnum", "comp", "secs", "dist2d", "inc", "dec",
  "bound", "sign", "power", "sqrt", "conn", "idle", "hasattrp", "elock", "match", "strmatch", "visible", "nearby",
]);
// Predicates: 0/1 results, so && and || can use cand()/cor() directly.
const BOOL_FUNCS = new Set([
  "eq", "neq", "gt", "gte", "lt", "lte", "t", "not", "and", "or", "cand", "cor", "hasattr", "hasattrp", "hasflag",
  "isdbref", "isnum", "isint", "isword", "strmatch", "regmatch", "controls", "visible", "nearby", "elock",
]);
const STR_FUNCS = new Set([
  "name", "ucstr", "lcstr", "capstr", "trim", "squish", "strcat", "mid", "left", "right", "space", "repeat",
  "ljust", "rjust", "center", "ansi", "edit", "get", "v", "default", "u", "ulocal", "lit", "itemize", "time",
]);
const LIST_FUNCS = new Set([
  "lnum", "lcon", "lexits", "lattr", "setunion", "setinter", "setdiff", "sort", "remove", "extract", "iter",
  "filter", "map", "revwords", "shuffle", "lwho", "graball", "grab", "elements", "first", "rest", "last",
]);

// TinyMUX 2.14 functions the compiler passes through without a warning.
const KNOWN_FUNCS = new Set([
  ...NUM_FUNCS, ...STR_FUNCS, ...LIST_FUNCS, ...EMPTY_FUNCS, ...LAZY_FUNCS,
  "loc", "owner", "num", "home", "parent", "type", "flags", "lock", "con", "exit", "next", "zone", "where",
  "set", "tel", "trigger", "create", "pemit", "chr", "ord", "r", "itext", "inum", "ilev", "words", "lnum",
  "after", "before", "delete", "insert", "replace", "ldelete", "splice", "wordpos", "index", "pickrand",
  "ladd", "lmax", "lmin", "vadd", "vsub", "vmul", "convsecs", "timefmt", "isword", "isint", "valid",
  "objeval", "eval", "s", "subeval", "xget", "hasflag", "orflags", "andflags", "controls", "gmcp", "json",
  "sql", "mail", "channels", "cwho", "lpos", "squish", "tr", "translate", "strtrunc", "regmatch", "wrap",
  "table", "columns", "step", "foreach", "munge", "sortby", "fold", "isdbref", "locate", "pmatch", "lstack",
  "playmem", "objmem", "dec", "inc", "lflags", "andflag", "orflag", "default", "edefault", "udefault", "attrcnt",
  "dumping", "mudname", "version", "starttime", "beep", "stripansi", "strip", "escape", "secure", "encrypt",
  "decrypt", "baseconv", "crc32", "sha1", "digest", "isalnum", "isalpha", "isspace", "isupper", "islower",
]);

const MATH: Record<string, string> = {
  max: "max", min: "min", abs: "abs", floor: "floor", ceil: "ceil", trunc: "trunc", sqrt: "sqrt", pow: "power",
};

interface VarInfo {
  kind: "reg" | "param" | "enactor" | "loop" | "const";
  code: string;
  type: T;
  level?: number; // loop nesting level of a loop variable
}

interface FnInfo {
  attr: string;
  params: number;
}

interface ObjInfo {
  name: string;
  key: string;
  flags: string[];
  parent?: string;
  location?: string;
  attrLines: string[];
  bodyLines: string[];
  usedAttrs: Set<string>;
  refs: Map<string, string>;
  records: { attr: string; value: string; line?: number; file?: string }[];
  runCount: number;
  startup: boolean;
  imported: boolean;
}

interface TableRef {
  info: JsTableInfo;
  owner: ObjInfo;
}

interface Ctx {
  mode: "fn" | "cmd";
  scopes: Map<string, VarInfo>[];
  regs: { next: number };
  loopDepth: number;
  lazy: number;
}

interface Block {
  pieces: string[];
  returns: boolean;
  mayReturn: boolean;
}

export function compileJs(source: string, opts: JsCompileOptions = {}): JsCompileResult {
  const c = new Compiler(source, opts);
  return c.run();
}

/** What a file declares, for other files to import. */
export interface JsFileExports {
  /** True when the file declares no object(): its functions are copied into importers. */
  library: boolean;
  symbols: Record<string, JsImport>;
  /** Import declarations: local name -> { from, imported }. */
  imports: { local: string; imported: string; from: string; node: Node }[];
  diagnostics: JsDiagnostic[];
}

/** Read a file's declarations without compiling bodies (compileProject's first pass). */
export function scanJs(source: string, opts: JsCompileOptions = {}): JsFileExports {
  return new Compiler(source, opts).scan();
}

const NO_RESULT = { objects: [], tables: [], sql: "", sourceMap: [], views: [] };

class Compiler {
  diagnostics: JsDiagnostic[] = [];
  objects: ObjInfo[] = [];
  handles = new Map<string, ObjInfo>();
  tables = new Map<string, TableRef>();
  cur!: ObjInfo;
  consts = new Map<string, Expr>();
  functions = new Map<string, FnInfo>();
  /** Imported functions that live on another object: name -> where. */
  remoteFns = new Map<string, { attr: string; params: number; owner: ObjInfo }>();
  inlined: Node[] = [];
  views: { name: string; sql: string }[] = [];
  target: TargetProfile;
  program: Node;
  tmp = 0;

  constructor(private source: string, private opts: JsCompileOptions) {
    const t = TARGETS[opts.target ?? "tinymux-2.14-fork"];
    if (!t) {
      this.error(`Unknown target "${opts.target}". Supported: ${Object.keys(TARGETS).join(", ")}.`);
    }
    this.target = t ?? TARGETS["tinymux-2.14-fork"];
  }

  get main(): ObjInfo | undefined {
    return this.objects.find((o) => !o.imported);
  }

  /** Parse and flatten the program; false on a syntax error. */
  parse(): boolean {
    try {
      this.program = TsParser.parse(this.source, { ecmaVersion: "latest", sourceType: "module", locations: true });
    } catch (e) {
      const err = e as { message: string; loc?: { line: number; column: number } };
      this.diagnostics.push({ severity: "error", message: err.message, line: err.loc?.line, column: err.loc?.column });
      return false;
    }
    // `export function` / `export const` are allowed; type-only statements compile to nothing.
    this.program.body = this.program.body.flatMap((s: Node) => {
      if (s.type === "ExportNamedDeclaration" && s.declaration) return [s.declaration];
      if (TS_DECLS.has(s.type) || s.type === "EmptyStatement") return [];
      if (s.type === "ImportDeclaration" && s.importKind === "type") return [];
      if (s.type === "ExportNamedDeclaration" && (s.exportKind === "type" || !s.source)) return [];
      return [s];
    });
    return true;
  }

  importDecls(): JsFileExports["imports"] {
    const out: JsFileExports["imports"] = [];
    for (const s of this.program.body) {
      if (s.type !== "ImportDeclaration") continue;
      for (const spec of s.specifiers) {
        if (spec.importKind === "type") continue;
        if (spec.type !== "ImportSpecifier") {
          this.error("Use named imports: import { thing } from \"./file.ts\".", spec);
          continue;
        }
        out.push({ local: spec.local.name, imported: spec.imported.name ?? spec.imported.value, from: s.source.value, node: spec });
      }
    }
    return out;
  }

  scan(): JsFileExports {
    if (!this.parse()) return { library: false, symbols: {}, imports: [], diagnostics: this.diagnostics };
    const imports = this.importDecls();
    for (const stmt of this.program.body) {
      if (stmt.type === "ImportDeclaration") continue;
      this.guard(stmt, () => this.declare(stmt));
    }
    const main = this.main;
    const symbols: Record<string, JsImport> = {};
    if (main) {
      for (const [name, fn] of this.functions) {
        symbols[name] = { kind: "function", attr: fn.attr, params: fn.params, object: { name: main.name, key: main.key } };
      }
    } else {
      for (const stmt of this.program.body) {
        if (stmt.type === "FunctionDeclaration") symbols[stmt.id.name] = { kind: "inline", node: stmt, file: this.opts.file };
      }
    }
    for (const [h, o] of this.handles) if (!o.imported) symbols[h] = { kind: "object", name: o.name, key: o.key };
    for (const [h, t] of this.tables) {
      if (!t.owner.imported) symbols[h] = { kind: "table", table: t.info, object: { name: t.owner.name, key: t.owner.key } };
    }
    for (const [n, e] of this.consts) {
      if (e.type === "num") symbols[n] = { kind: "const", value: Number(e.code) };
      else symbols[n] = { kind: "const", value: unescapeText(e.code) };
    }
    return { library: !main, symbols, imports, diagnostics: this.diagnostics };
  }

  /** Bring the resolved imports into scope. */
  bindImports() {
    const imports = this.opts.imports ?? {};
    for (const imp of this.importDecls()) {
      const sym = imports[imp.local];
      if (!sym) {
        this.error(
          `Can't import ${imp.imported} from "${imp.from}". Imports are resolved when the whole project is compiled (softjs build, or compileProject()).`,
          imp.node,
        );
        continue;
      }
      switch (sym.kind) {
        case "object":
          this.handles.set(imp.local, this.objectStub(sym.name, sym.key));
          break;
        case "function":
          this.remoteFns.set(imp.local, { attr: sym.attr, params: sym.params, owner: this.objectStub(sym.object.name, sym.object.key) });
          break;
        case "table":
          this.tables.set(imp.local, { info: sym.table, owner: this.objectStub(sym.object.name, sym.object.key) });
          break;
        case "const":
          this.consts.set(imp.local, typeof sym.value === "number"
            ? { code: String(sym.value), call: false, type: "num" }
            : { code: escapeText(sym.value, false), call: false, type: "str" });
          break;
        case "inline": {
          // Library code is copied in under its own name.
          const node = { ...sym.node, id: { ...sym.node.id, name: imp.local }, __file: sym.file };
          this.inlined.push(node);
          break;
        }
      }
    }
  }

  objectStub(name: string, key: string): ObjInfo {
    const found = this.objects.find((o) => o.name === name);
    if (found) return found;
    const o = newObj(name, key, true);
    this.objects.push(o);
    return o;
  }

  run(): JsCompileResult {
    if (!this.parse()) return { ok: false, mux: "", diagnostics: this.diagnostics, ...NO_RESULT };
    this.bindImports();
    const body = [...this.inlined, ...this.program.body.filter((s: Node) => s.type !== "ImportDeclaration")];
    for (const s of body) {
      if (s.type.startsWith("Export")) this.error("Only `export function`, `export const` and `export {}` are supported.", s);
      if (s.type === "TSEnumDeclaration") this.error("Enums aren't supported. Use const values.", s);
    }

    // Pass 1: objects, tables, constants and function names (so calls can come before declarations).
    for (const stmt of body) {
      this.guard(stmt, () => this.declare(stmt));
    }
    if (!this.main) {
      this.error('Declare an object first: const Thing = object("Object Name"), or object("Object Name").', body[0]);
    }
    // Pass 2: bodies.
    for (const stmt of this.main ? body : []) {
      this.cur = this.main!;
      this.guard(stmt, () => this.emitTopLevel(stmt));
    }
    if (this.main) securityLint(body, this);

    const seen = new Set<string>();
    this.diagnostics = this.diagnostics.filter((d) => {
      const k = `${d.severity}|${d.line}|${d.column}|${d.message}`;
      return seen.has(k) ? false : (seen.add(k), true);
    });
    let ok = !this.diagnostics.some((d) => d.severity === "error");
    if (!ok) return { ok, mux: "", diagnostics: this.diagnostics, objectName: this.main?.name, ...NO_RESULT };

    const own = this.objects.filter((o) => !o.imported);
    for (const o of own) this.checkBudget(o);
    ok = !this.diagnostics.some((d) => d.severity === "error");
    if (!ok) return { ok, mux: "", diagnostics: this.diagnostics, objectName: this.main?.name, ...NO_RESULT };

    const out: string[] = [];
    out.push("@@ " + "=".repeat(75));
    out.push(`@@ ${own.map((o) => o.name).join(", ")} -- compiled by softjs${this.opts.file ? ` from ${this.opts.file}` : ""}.`);
    out.push("@@ Edit the TypeScript source, not this file.");
    out.push("@@ " + "=".repeat(75));
    out.push("");
    for (const o of own) {
      out.push(`@create ${o.name}`);
      for (const f of o.flags) out.push(`@set ${o.name}=${f}`);
    }
    out.push("");
    for (const o of own) {
      out.push(...o.attrLines);
      if (o.attrLines.length) out.push("");
      out.push(...o.bodyLines);
    }
    const tail: string[] = [];
    for (const o of own) {
      if (o.parent) tail.push(`@parent ${o.name}=${o.parent}`);
      for (const [key, name] of o.refs) tail.push(`think set(${o.name},DB.${key}:[num(${name})])`);
    }
    if (tail.length) out.push(...tail, "");
    const objects: JsObjectInfo[] = own.map((o) => ({
      name: o.name,
      key: o.key,
      flags: o.flags,
      parent: o.parent,
      location: o.location,
      attrs: o.records.map((r) => [r.attr, r.value] as [string, string]),
      refs: [...o.refs],
      startup: o.startup,
    }));
    const tables = [...this.tables.values()].filter((t) => !t.owner.imported).map((t) => t.info);
    const sourceMap = own.flatMap((o) => o.records.map((r) => ({ object: o.name, attr: r.attr, file: r.file, line: r.line })));
    return {
      ok,
      mux: out.join("\n").replace(/\n+$/, "") + "\n",
      diagnostics: this.diagnostics,
      objectName: this.main!.name,
      objects,
      tables,
      sql: tables.length || this.views.length ? tablesSql(tables, this.views) : "",
      sourceMap,
      views: this.views,
    };
  }

  // ── diagnostics ─────────────────────────────────────────────────────────

  error(message: string, node?: Node) {
    this.diagnostics.push({
      severity: "error",
      message,
      line: node?.loc?.start.line,
      column: node?.loc?.start.column,
    });
  }

  warn(message: string, node?: Node) {
    this.diagnostics.push({
      severity: "warning",
      message,
      line: node?.loc?.start.line,
      column: node?.loc?.start.column,
    });
  }

  guard(node: Node, fn: () => void) {
    try {
      fn();
    } catch (e) {
      if (e instanceof CompileError) this.error(e.message, e.node ?? node);
      else throw e;
    }
  }

  /** Server limits: attribute length, nesting, a rough count of function calls. */
  checkBudget(o: ObjInfo) {
    const t = this.target;
    for (const r of o.records) {
      const where = { loc: { start: { line: r.line, column: 0 } } };
      const line = `&${r.attr} ${o.name}=${r.value}`;
      if (line.length > t.lbuf) {
        this.error(`${o.name}/${r.attr} is ${line.length} characters; ${t.id} allows ${t.lbuf}. Split it into functions.`, where);
      } else if (line.length > t.lbuf * 0.75) {
        this.warn(`${o.name}/${r.attr} is ${line.length} characters, close to the ${t.lbuf} limit.`, where);
      }
      let depth = 0, max = 0;
      for (let i = 0; i < r.value.length; i++) {
        const ch = r.value[i];
        if (ch === "\\") i++;
        else if (ch === "(") max = Math.max(max, ++depth);
        else if (ch === ")") depth--;
      }
      if (max > t.nestLimit * 0.5) {
        this.warn(`${o.name}/${r.attr} nests functions ${max} deep (limit ${t.nestLimit}).`, where);
      }
      const calls = (r.value.match(/[a-z][a-z0-9_]*\(/g) ?? []).length;
      if (calls > t.invokeLimit / 10) {
        this.warn(
          `${o.name}/${r.attr} has ${calls} function calls before any loop runs; a command may hit the ${t.invokeLimit}-call limit.`,
          where,
        );
      }
    }
  }

  // ── top level ───────────────────────────────────────────────────────────

  /** object("Name", { flags, parent, location, key }) */
  declareObject(handle: string | null, call: Node) {
    const [nameArg, optsArg] = call.arguments;
    const name = this.staticString(nameArg, "object() needs the object's name as a string");
    if (this.objects.some((o) => o.name === name && !o.imported)) throw new CompileError(`Object "${name}" is declared twice.`, call);
    if (!handle && this.main) {
      throw new CompileError("A file with several objects names each one: const Db = object(\"My DB\").", call);
    }
    let key = name.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    const o = newObj(name, key, false);
    if (optsArg) {
      if (optsArg.type !== "ObjectExpression") throw new CompileError("object()'s options must be { flags, parent, location, key }", optsArg);
      for (const p of optsArg.properties) {
        const k = p.key.name ?? p.key.value;
        if (k === "flags") {
          if (p.value.type === "ArrayExpression") {
            o.flags.push(...p.value.elements.map((e: Node) => this.staticString(e, "flags must be strings")));
          } else {
            o.flags.push(...this.staticString(p.value, "flags must be a string").split(/\s+/).filter(Boolean));
          }
        } else if (k === "parent") {
          if (p.value.type === "Identifier") {
            const parent = this.handles.get(p.value.name);
            if (!parent) throw new CompileError(`parent: ${p.value.name} isn't an object declared above or imported.`, p.value);
            o.parent = parent.name;
          } else {
            o.parent = this.staticString(p.value, "parent must be an object handle or a name");
          }
        } else if (k === "location") {
          o.location = this.staticString(p.value, "location must be \"master\" or a dbref");
          if (o.location !== "master" && !/^#\d+$/.test(o.location)) {
            throw new CompileError("location must be \"master\" (the Master Room) or a dbref like \"#2\".", p.value);
          }
        } else if (k === "key") {
          key = this.staticString(p.value, "key must be a string").toUpperCase();
          if (!/^[A-Z0-9_.]+$/.test(key)) throw new CompileError("key must be letters, digits, _ or .", p.value);
          o.key = key;
        } else {
          throw new CompileError(`Unknown object() option "${k}". Supported: flags, parent, location, key.`, p);
        }
      }
    }
    this.objects.push(o);
    if (handle) this.handles.set(handle, o);
  }

  /** table("POST", { title: "text", ... }, { view: "bbs_posts" }) or Obj.table(...) */
  declareTable(handle: string, call: Node) {
    const callee = call.callee;
    const owner = callee.type === "MemberExpression" ? this.handles.get(callee.object.name) : this.main;
    if (!owner || owner.imported) {
      throw new CompileError("Declare the object before its tables; a table lives on an object of this file.", call);
    }
    const [nameArg, schema, optsArg] = call.arguments;
    const name = this.staticString(nameArg, "table() needs the table's name, like table(\"POST\", {...})").toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*(\.[A-Z0-9_]+)*$/.test(name)) throw new CompileError(`"${name}" isn't a valid table name (letters, digits, _ and .).`, nameArg);
    if (!schema || schema.type !== "ObjectExpression" || !schema.properties.length) {
      throw new CompileError('table() needs its columns: table("POST", { title: "text", author: "dbref" }).', call);
    }
    const columns: JsTableColumn[] = [];
    for (const p of schema.properties) {
      const col = p.key.name ?? p.key.value;
      const type = this.staticString(p.value, "Column types are strings") as ColumnType;
      if (!["int", "num", "text", "dbref", "time", "list", "bool"].includes(type)) {
        throw new CompileError(`Column ${col}: type must be int, num, text, dbref, time, list or bool.`, p.value);
      }
      const attr = camelToAttr(col);
      if (["IDS", "NEXT", "BY"].includes(attr)) throw new CompileError(`Column name ${col} is reserved.`, p);
      columns.push({ name: col, attr, type });
    }
    let view = `${owner.key.toLowerCase()}_${name.toLowerCase().replace(/\./g, "_")}`;
    const indexes: string[] = [];
    if (optsArg) {
      for (const p of optsArg.properties ?? []) {
        const k = p.key.name ?? p.key.value;
        if (k === "view") view = this.staticString(p.value, "view must be a string");
        else if (k === "index") {
          if (p.value.type !== "ArrayExpression") throw new CompileError('index takes a list of columns: index: ["group"].', p.value);
          for (const e of p.value.elements) {
            const colName = this.staticString(e, "index columns are strings");
            const col = columns.find((c) => c.name === colName);
            if (!col) throw new CompileError(`index: there is no column ${colName}.`, e);
            if (col.type !== "int" && col.type !== "dbref" && col.type !== "bool") {
              throw new CompileError(`index: only int, dbref and bool columns can be indexed (${colName} is ${col.type}).`, e);
            }
            indexes.push(colName);
          }
        } else throw new CompileError(`Unknown table() option "${k}". Supported: view, index.`, p);
      }
      if (!/^[a-z_][a-z0-9_]*$/.test(view)) throw new CompileError("A view name is lowercase letters, digits and _.", optsArg);
    }
    for (const t of this.tables.values()) {
      if (t.owner === owner && t.info.name === name) throw new CompileError(`Table ${name} is declared twice on ${owner.name}.`, call);
    }
    for (const a of [`${name}.IDS`, `${name}.NEXT`]) this.claimAttr(a, call, owner);
    this.tables.set(handle, { info: { object: owner.name, name, view, columns, indexes }, owner });
  }

  declare(stmt: Node) {
    if (stmt.type === "ExpressionStatement" && stmt.expression.type === "CallExpression" &&
      stmt.expression.callee.type === "Identifier" && stmt.expression.callee.name === "object") {
      this.declareObject(null, stmt.expression);
      return;
    }
    if (stmt.type === "FunctionDeclaration") {
      const name = stmt.id.name;
      if (this.functions.has(name) || this.remoteFns.has(name)) throw new CompileError(`Function ${name} is declared twice.`, stmt);
      const attr = "F." + camelToAttr(name);
      if (this.main) this.claimAttr(attr, stmt, this.main);
      if (stmt.params.length > 10) throw new CompileError("A function can take at most 10 parameters (%0-%9).", stmt);
      this.functions.set(name, { attr, params: stmt.params.length });
      return;
    }
    if (stmt.type === "VariableDeclaration") {
      if (stmt.kind !== "const") {
        throw new CompileError("Top-level variables must be const. Use attr(\"NAME\", value) or table() for data that changes.", stmt);
      }
      for (const d of stmt.declarations) {
        if (d.id.type !== "Identifier") throw new CompileError("Destructuring isn't supported.", d);
        const init = d.init;
        if (init?.type === "CallExpression" && init.callee.type === "Identifier" && init.callee.name === "object") {
          this.declareObject(d.id.name, init);
          continue;
        }
        if (init?.type === "CallExpression" && (
          (init.callee.type === "Identifier" && init.callee.name === "table") ||
          (init.callee.type === "MemberExpression" && init.callee.object.type === "Identifier" &&
            this.handles.has(init.callee.object.name) && init.callee.property.name === "table")
        )) {
          this.declareTable(d.id.name, init);
          continue;
        }
        if (!init || !(init.type === "Literal" || (init.type === "UnaryExpression" && init.operator === "-" && init.argument.type === "Literal"))) {
          throw new CompileError(
            `Top-level const ${d.id.name} must be a plain number or string (it is inlined), an object() or a table(). Use attr() for stored data.`,
            d,
          );
        }
        const ctx = this.newCtx("fn");
        this.consts.set(d.id.name, this.expr(init, ctx));
      }
      return;
    }
  }

  emitTopLevel(stmt: Node) {
    if (stmt.type === "FunctionDeclaration") return this.emitFunction(stmt);
    if (stmt.type === "VariableDeclaration") return;
    if (stmt.type === "EmptyStatement") return;
    if (stmt.type === "ExpressionStatement" && stmt.expression.type === "CallExpression") {
      const call = stmt.expression;
      let what = "";
      if (call.callee.type === "Identifier") {
        what = call.callee.name;
      } else if (call.callee.type === "MemberExpression" && call.callee.object.type === "Identifier" &&
        this.handles.has(call.callee.object.name) && !call.callee.computed) {
        const o = this.handles.get(call.callee.object.name)!;
        if (o.imported) throw new CompileError(`${o.name} belongs to another file; add its commands there.`, call);
        this.cur = o;
        what = call.callee.property.name;
      }
      switch (what) {
        case "object":
          return;
        case "attr":
          return this.emitAttr(call);
        case "command":
          return this.emitCommand(call);
        case "startup":
          return this.emitStartup(call);
        case "sqlView": {
          const [n, q] = call.arguments;
          const name = this.staticString(n, "sqlView() needs a view name");
          if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new CompileError("A view name is lowercase letters, digits and _.", n);
          const sql = this.staticString(q, "sqlView()'s query must be a plain string or template without ${...}").trim();
          if (!/^(select|with)\b/i.test(sql)) throw new CompileError("sqlView()'s query must be a SELECT (views are read-only).", q);
          this.views.push({ name, sql: sql.replace(/;\s*$/, "") });
          return;
        }
      }
    }
    throw new CompileError(
      "At the top level, use object(), table(), attr(), const, function, command() or startup() (or Obj.attr/command/startup).",
      stmt,
    );
  }

  claimAttr(attr: string, node: Node, o: ObjInfo = this.cur) {
    if (o.usedAttrs.has(attr)) throw new CompileError(`Two definitions would both write attribute ${attr} on ${o.name}.`, node);
    o.usedAttrs.add(attr);
  }

  /** Record a finished attribute: the formatted lines for the .mux and one line for installs. */
  writeAttr(o: ObjInfo, attr: string, head: string, pieces: string[], node: Node, into: "attr" | "body" = "body") {
    const lines = formatAttr(`&${attr} ${o.name}=${head}`, pieces);
    const target = into === "attr" ? o.attrLines : o.bodyLines;
    const line = node?.loc?.start.line;
    const file = node?.__file ?? this.opts.file;
    if (into === "body" && line) target.push(`@@ ${file ?? "source"}:${line}`);
    target.push(...lines);
    if (into === "body") target.push("");
    o.records.push({ attr, value: head + pieces.filter((p) => p !== "").join(""), line, file });
  }

  emitAttr(call: Node) {
    const [nameArg, valArg] = call.arguments;
    const name = this.staticString(nameArg, "attr() needs the attribute name as a string").toUpperCase();
    if (!/^[A-Z_][A-Z0-9_.\-`]*$/.test(name)) throw new CompileError(`"${name}" isn't a valid attribute name.`, nameArg);
    this.claimAttr(name, call);
    let value = "";
    if (valArg) {
      if (valArg.type === "Literal" && (typeof valArg.value === "string" || typeof valArg.value === "number")) {
        value = String(valArg.value);
      } else if (valArg.type === "UnaryExpression" && valArg.operator === "-" && valArg.argument.type === "Literal") {
        value = "-" + String(valArg.argument.value);
      } else if (valArg.type === "ArrayExpression") {
        value = valArg.elements.map((e: Node) => this.staticString(e, "attr() list items must be plain strings or numbers", true)).join(" ");
      } else {
        throw new CompileError("attr()'s value must be a plain string, number or list of them.", valArg);
      }
    }
    if (/[\r\n]/.test(value)) throw new CompileError("attr() values can't contain newlines; use %r.", valArg);
    this.writeAttr(this.cur, name, value, [], call, "attr");
  }

  emitFunction(fn: Node) {
    const info = this.functions.get(fn.id.name)!;
    if (fn.async || fn.generator) throw new CompileError("Functions can't be async; only commands can await sleep().", fn);
    const ctx = this.newCtx("fn");
    fn.params.forEach((p: Node, i: number) => {
      if (p.type === "AssignmentPattern") {
        throw new CompileError("Default parameter values aren't supported; MUX passes missing arguments as empty text.", p);
      }
      if (p.type !== "Identifier") throw new CompileError("Parameters must be plain names.", p);
      ctx.scopes[0].set(p.name, { kind: "param", code: `%${i}`, type: tsType(p.typeAnnotation) ?? "any" });
    });
    const block = this.stmts(fn.body.body, ctx);
    this.writeAttr(this.cur, info.attr, "", block.pieces, fn);
  }

  emitStartup(call: Node) {
    const fn = call.arguments[0];
    if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") || fn.params.length) {
      throw new CompileError("startup() takes a function with no parameters: startup(() => { ... }).", call);
    }
    this.claimAttr("STARTUP", call);
    this.cur.startup = true;
    const lines = this.commandBody(fn, this.newCtx("cmd"), "think ");
    this.writeAttr(this.cur, "STARTUP", lines[0], lines.slice(1), call);
  }

  emitCommand(call: Node) {
    const [patArg, fn] = call.arguments;
    const pattern = this.staticString(patArg, "command() needs the command pattern as a string, like \"+rest\"");
    if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) {
      throw new CompileError("command()'s second argument must be a function: (player, ...args) => { ... }.", call);
    }
    const stars = (pattern.match(/\*/g) ?? []).length;
    if (fn.params.length > stars + 1) {
      throw new CompileError(
        `The pattern "${pattern}" has ${stars} wildcard(s), so the function takes at most ${stars + 1} parameters (player first).`,
        fn,
      );
    }
    let attr = "CMD." + (pattern.replace(/\*/g, "").replace(/[^A-Za-z0-9]+/g, "").toUpperCase() || "X");
    if (this.cur.usedAttrs.has(attr)) {
      let n = 2;
      while (this.cur.usedAttrs.has(`${attr}${n}`)) n++;
      attr = `${attr}${n}`;
    }
    this.claimAttr(attr, call);
    const ctx = this.newCtx("cmd");
    fn.params.forEach((p: Node, i: number) => {
      if (p.type !== "Identifier") throw new CompileError("Parameters must be plain names.", p);
      ctx.scopes[0].set(p.name, i === 0
        ? { kind: "enactor", code: "%#", type: "obj" }
        : { kind: "param", code: `%${i - 1}`, type: tsType(p.typeAnnotation) ?? "str" });
    });
    const lines = this.commandBody(fn, ctx);
    const pat = pattern.replace(/:/g, "\\:");
    this.writeAttr(this.cur, attr, `$${pat}:${lines[0]}`, lines.slice(1), call);
  }

  // ── objects and tables in expressions ─────────────────────────────────────

  /** Code for "that object" as a value: %! for the object being compiled, else v(DB.<key>). */
  objValue(o: ObjInfo): Expr {
    if (o === this.cur) return { code: "%!", call: false, type: "obj" };
    this.cur.refs.set(o.key, o.name);
    return { code: `v(DB.${o.key})`, call: true, type: "obj" };
  }

  /** Code for "that object" before a /: me, or [v(DB.<key>)]. */
  objPath(o: ObjInfo): string {
    return o === this.cur ? "me" : br(this.objValue(o));
  }

  tableOf(node: Node): TableRef | undefined {
    return node?.type === "Identifier" ? this.tables.get(node.name) : undefined;
  }

  /** Attribute text for one cell: <TABLE>.<id>.<COLUMN>. */
  cellAttr(t: TableRef, id: Expr, col: string): string {
    return `${t.info.name}.${br(id)}.${col}`;
  }

  cellGet(t: TableRef, id: Expr, col: JsTableColumn): Expr {
    const attr = this.cellAttr(t, id, col.attr);
    const type = colT(col.type);
    if (t.owner === this.cur) return call("v", [attr], type);
    return call("get", [`${this.objPath(t.owner)}/${attr}`], type);
  }

  cellSet(t: TableRef, id: Expr, col: JsTableColumn, value: Expr): string {
    let v = value;
    if (col.type === "dbref" && !isEmptyText(v)) v = call("num", [v.code], "obj");
    if (col.type === "bool" && v.type !== "bool" && !isEmptyText(v)) v = call("t", [v.code], "bool");
    return `[null(set(${this.objValue(t.owner).code},${this.cellAttr(t, id, col.attr)}:${br(v)}))]`;
  }

  column(t: TableRef, name: string, node: Node): JsTableColumn {
    const col = t.info.columns.find((c) => c.name === name);
    if (!col) {
      throw new CompileError(`${t.info.name} has no column "${name}". Columns: ${t.info.columns.map((c) => c.name).join(", ")}.`, node);
    }
    return col;
  }

  /** An id used more than once goes into a register first (unless it is already simple). */
  stableId(idNode: Node, ctx: Ctx, pieces: string[]): Expr {
    const id = this.expr(idNode, ctx);
    if (isSimple(id) || /^itext\(\d+\)$/.test(id.code)) return id;
    const reg = this.allocReg(ctx, idNode);
    pieces.push(`[setq(${reg},${id.code})]`);
    return { code: `%q${reg}`, call: false, type: id.type };
  }

  /** Attribute holding the ids whose column equals value (dbrefs drop the #). */
  indexAttr(t: TableRef, col: JsTableColumn, value: Expr): string {
    const key = col.type === "dbref" ? `[after(${value.code},#)]` : br(value);
    return `${t.info.name}.BY.${col.attr}.${key}`;
  }

  indexList(t: TableRef, col: JsTableColumn, value: Expr): Expr {
    const attr = this.indexAttr(t, col, value);
    return t.owner === this.cur ? call("v", [attr], "list") : call("get", [`${this.objPath(t.owner)}/${attr}`], "list");
  }

  indexAdd(t: TableRef, col: JsTableColumn, value: Expr, id: Expr): string {
    const list = this.indexList(t, col, value);
    return `[null(set(${this.objValue(t.owner).code},${this.indexAttr(t, col, value)}:[trim([${list.code}] ${id.code})]))]`;
  }

  indexRemove(t: TableRef, col: JsTableColumn, value: Expr, id: Expr): string {
    const list = this.indexList(t, col, value);
    return `[null(set(${this.objValue(t.owner).code},${this.indexAttr(t, col, value)}:[remove(${list.code},${id.code})]))]`;
  }

  rowPatch(t: TableRef, obj: Node, id: Expr, ctx: Ctx, pieces: string[], fresh = false) {
    if (!obj || obj.type !== "ObjectExpression") throw new CompileError("Pass the row as an object literal: { title: x, body: y }.", obj);
    for (const p of obj.properties) {
      if (p.type !== "Property" || p.computed) throw new CompileError("Use plain column names in a row.", p);
      const col = this.column(t, p.key.name ?? p.key.value, p.key);
      let value = this.expr(p.shorthand ? p.key : p.value, ctx);
      if (t.info.indexes.includes(col.name)) {
        // Normalize once so the cell and the index agree.
        if (col.type === "dbref") value = call("num", [value.code], "obj");
        if (col.type === "bool") value = call("t", [value.code], "bool");
        if (!isSimple(value)) {
          const reg = this.allocReg(ctx, p);
          pieces.push(`[setq(${reg},${value.code})]`);
          value = { code: `%q${reg}`, call: false, type: value.type };
        }
        if (!fresh) pieces.push(this.indexRemove(t, col, this.cellGet(t, id, col), id));
        pieces.push(this.indexAdd(t, col, value, id));
      }
      pieces.push(this.cellSet(t, id, col, value));
    }
  }

  /** Table methods: insert, update, delete, get(id).col, ids, has, count, where, find. */
  tableCall(t: TableRef, node: Node, ctx: Ctx): Expr {
    const method = node.callee.property.name;
    const args = node.arguments;
    const ids = t.owner === this.cur
      ? call("v", [`${t.info.name}.IDS`], "list")
      : call("get", [`${this.objPath(t.owner)}/${t.info.name}.IDS`], "list");
    const objCode = () => this.objValue(t.owner).code;
    switch (method) {
      case "insert": {
        need(args, 1, `${t.info.name}.insert({ column: value, ... })`, node);
        const reg = this.allocReg(ctx, node);
        const id: Expr = { code: `%q${reg}`, call: false, type: "num" };
        const next = t.owner === this.cur ? `v(${t.info.name}.NEXT)` : `get(${this.objPath(t.owner)}/${t.info.name}.NEXT)`;
        const pieces = [
          `[setq(${reg},add(${next},1))]`,
          `[null(set(${objCode()},${t.info.name}.NEXT:%q${reg}))]`,
          `[null(set(${objCode()},${t.info.name}.IDS:[trim([${ids.code}] %q${reg})]))]`,
        ];
        this.rowPatch(t, args[0], id, ctx, pieces, true);
        return { code: pieces.join("") + `%q${reg}`, call: false, type: "num" };
      }
      case "update": {
        need(args, 2, `${t.info.name}.update(id, { column: value, ... })`, node);
        const pieces: string[] = [];
        const id = this.stableId(args[0], ctx, pieces);
        this.rowPatch(t, args[1], id, ctx, pieces);
        return { code: pieces.join(""), call: false, type: "any" };
      }
      case "delete": {
        need(args, 1, `${t.info.name}.delete(id)`, node);
        const pieces: string[] = [];
        const id = this.stableId(args[0], ctx, pieces);
        for (const name of t.info.indexes) {
          const col = this.column(t, name, node);
          pieces.push(this.indexRemove(t, col, this.cellGet(t, id, col), id));
        }
        for (const col of t.info.columns) {
          pieces.push(`[null(set(${objCode()},${this.cellAttr(t, id, col.attr)}:))]`);
        }
        pieces.push(`[null(set(${objCode()},${t.info.name}.IDS:[remove(${ids.code},${id.code})]))]`);
        return { code: pieces.join(""), call: false, type: "any" };
      }
      case "ids":
        need(args, 0, `${t.info.name}.ids()`, node);
        return ids;
      case "count":
        need(args, 0, `${t.info.name}.count()`, node);
        return call("words", [ids.code], "num");
      case "has": {
        need(args, 1, `${t.info.name}.has(id)`, node);
        const id = this.expr(args[0], ctx);
        return call("t", [`member(${ids.code},${id.code})`], "bool");
      }
      case "where":
      case "find": {
        need(args, 1, `${t.info.name}.${method}({ column: value, ... })`, node);
        const where = args[0];
        if (where.type !== "ObjectExpression" || !where.properties.length) {
          throw new CompileError(`${method}() takes the columns to match: ${t.info.name}.${method}({ group: g }).`, where);
        }
        // Desugar to T.ids().filter((id) => T.get(id).a === x && ...), starting
        // from an index list when one of the columns is indexed.
        const param = `__row${++this.tmp}`;
        const idNode = { type: "Identifier", name: param };
        let source = ids;
        let props = where.properties;
        const indexed = props.find((p: Node) => t.info.indexes.includes(p.key.name ?? p.key.value));
        if (indexed) {
          const col = this.column(t, indexed.key.name ?? indexed.key.value, indexed.key);
          let v = this.expr(indexed.shorthand ? indexed.key : indexed.value, { ...ctx, lazy: ctx.lazy + 1 });
          if (col.type === "bool") v = call("t", [v.code], "bool");
          source = this.indexList(t, col, v);
          props = props.filter((p: Node) => p !== indexed);
          if (!props.length) return method === "find" ? call("first", [source.code], "num") : source;
        }
        const tests = props.map((p: Node) => {
          const col = this.column(t, p.key.name ?? p.key.value, p.key);
          return {
            type: "BinaryExpression",
            operator: "===",
            left: { type: "__RawCell", table: t, col, id: idNode },
            right: p.shorthand ? p.key : p.value,
          };
        });
        const test = tests.reduce((a: Node, b: Node) => ({ type: "LogicalExpression", operator: "&&", left: a, right: b }));
        const filtered = this.methodCall({
          type: "CallExpression",
          callee: { type: "MemberExpression", computed: false, object: { type: "__RawExpr", expr: source }, property: { name: "filter" } },
          arguments: [{ type: "ArrowFunctionExpression", params: [idNode], body: test }],
          loc: node.loc,
        }, ctx);
        return method === "find" ? call("first", [filtered.code], "num") : filtered;
      }
      case "get":
        throw new CompileError(`Read one column: ${t.info.name}.get(id).${t.info.columns[0].name}.`, node);
    }
    throw new CompileError(
      `.${method}() isn't a table method. Tables have insert, update, delete, get(id).column, ids, has, count, where and find.`,
      node,
    );
  }
  /**
   * A command body becomes `@pemit %#=<segment 1>` (what it returns is shown
   * to the player; empty output sends nothing), and each `await sleep(n)`
   * starts a new segment inside `@wait n={@pemit %#=...}`. A segment that ran to
   * its end sets a flag register; the next segment only runs when it is set,
   * so a `return` before a sleep also cancels what follows it.
   */
  commandBody(fn: Node, ctx: Ctx, out = "@pemit %#="): string[] {
    const body: Node[] = fn.body.type === "BlockStatement" ? fn.body.body : [{ type: "ReturnStatement", argument: fn.body }];
    const segments: Node[][] = [[]];
    const waits: Expr[] = [];
    for (const s of body) {
      if (isSleep(s)) {
        if (!fn.async) throw new CompileError("Use an async function to await sleep(): command(\"+x\", async (p) => { ... }).", s);
        waits.push(this.expr(s.expression.argument.arguments[0], ctx));
        segments.push([]);
      } else {
        segments[segments.length - 1].push(s);
      }
    }
    if (!waits.length) {
      const block = this.stmts(segments[0], ctx);
      return [out, ...block.pieces];
    }
    // Flag registers come first so they don't collide with variables.
    const flags = waits.map(() => this.allocReg(ctx, fn));
    const setFlag = (r: string): Node => ({ type: "__Raw", code: `[setq(${r},1)]` });
    const firstCtx = ctx;
    const first = this.stmts([...segments[0], setFlag(flags[0])], firstCtx);
    let lines: string[] = [out, ...flags.map((r) => `[setq(${r},)]`), ...first.pieces];
    // Build the nested @wait chain from the inside out.
    let inner = "";
    for (let i = waits.length; i >= 1; i--) {
      const segCtx: Ctx = { ...ctx, lazy: 1 };
      const stmts = i < waits.length ? [...segments[i], setFlag(flags[i])] : segments[i];
      const seg = this.stmts(stmts, segCtx);
      const wait = waits[i - 1];
      const segCode = `${out}[if(%q${flags[i - 1]},${seg.pieces.join("")})]`;
      inner = `@wait ${wait.call ? `[${wait.code}]` : wait.code}={${segCode}${inner ? ";" + inner : ""}}`;
    }
    lines = [...lines, ";" + inner];
    return lines;
  }

  // ── statements ──────────────────────────────────────────────────────────

  newCtx(mode: "fn" | "cmd"): Ctx {
    return { mode, scopes: [new Map()], regs: { next: 0 }, loopDepth: 0, lazy: 0 };
  }

  allocReg(ctx: Ctx, node: Node): string {
    if (ctx.regs.next >= REGISTERS.length) {
      throw new CompileError("Too many variables in one function or command (MUX has 36 registers). Split it into functions.", node);
    }
    return REGISTERS[ctx.regs.next++];
  }

  lookup(name: string, ctx: Ctx): VarInfo | undefined {
    for (let i = ctx.scopes.length - 1; i >= 0; i--) {
      const v = ctx.scopes[i].get(name);
      if (v) return v;
    }
    return undefined;
  }

  /** Compile a statement list into concatenated pieces. Early returns become if() branches. */
  stmts(list: Node[], ctx: Ctx): Block {
    const pieces: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      switch (s.type) {
        case "__Raw":
          pieces.push(s.code);
          break;
        case "TSTypeAliasDeclaration":
        case "TSInterfaceDeclaration":
        case "TSDeclareFunction":
          break;
        case "EmptyStatement":
          break;
        case "BlockStatement": {
          // Splice the block in so returns inside it see the statements after it.
          ctx.scopes.push(new Map());
          const rest = this.stmts([...s.body, ...list.slice(i + 1)], ctx);
          ctx.scopes.pop();
          pieces.push(...rest.pieces);
          return { pieces, returns: rest.returns, mayReturn: rest.mayReturn };
        }
        case "ReturnStatement": {
          if (s.argument) {
            pieces.push(br(this.expr(s.argument, ctx)));
          }
          return { pieces, returns: true, mayReturn: true };
        }
        case "VariableDeclaration": {
          for (const d of s.declarations) {
            if (d.id.type !== "Identifier") throw new CompileError("Destructuring isn't supported.", d);
            const reg = this.allocReg(ctx, d);
            const e = d.init ? this.expr(d.init, ctx) : { code: "", call: false, type: "any" as T };
            const declared = tsType(d.id.typeAnnotation);
            ctx.scopes[ctx.scopes.length - 1].set(d.id.name, { kind: "reg", code: `%q${reg}`, type: declared ?? e.type });
            pieces.push(`[setq(${reg},${e.code})]`);
          }
          break;
        }
        case "ExpressionStatement":
          pieces.push(this.statementExpr(s.expression, ctx));
          break;
        case "IfStatement": {
          const rest = list.slice(i + 1);
          const cons = asList(s.consequent);
          const alt = s.alternate ? asList(s.alternate) : [];
          const lazy = { ...ctx, lazy: ctx.lazy + 1 };
          const cond = this.cond(s.test, lazy);
          // If neither branch can return, the if is just one piece. Otherwise
          // the statements after it move into both branches, so a return in
          // a branch skips them and a fall-through still runs them.
          if (!mayReturn(cons) && !mayReturn(alt)) {
            const a = this.stmts(cons, this.scoped(lazy));
            const b = this.stmts(alt, this.scoped(lazy));
            pieces.push(ifCode(cond, a.pieces.join(""), b.pieces.join("")));
            break;
          }
          const a = this.stmts([...cons, ...rest], this.scoped(lazy));
          const b = this.stmts([...alt, ...rest], this.scoped(lazy));
          pieces.push(ifCode(cond, a.pieces.join(""), b.pieces.join("")));
          return { pieces, returns: a.returns && b.returns, mayReturn: true };
        }
        case "ForOfStatement":
        case "ForStatement":
          pieces.push(this.loop(s, ctx));
          break;
        case "SwitchStatement": {
          const desugared = this.desugarSwitch(s, ctx, pieces);
          const rest = this.stmts([desugared, ...list.slice(i + 1)], ctx);
          pieces.push(...rest.pieces);
          return { pieces, returns: rest.returns, mayReturn: rest.mayReturn };
        }
        case "WhileStatement":
        case "DoWhileStatement":
          throw new CompileError(
            "MUX has no while loop. Loop over a list with for (const x of list), or count with for (let i = 0; i < n; i++).",
            s,
          );
        case "BreakStatement":
        case "ContinueStatement":
          throw new CompileError("break/continue aren't supported (iter() always visits every item). Use if inside the loop.", s);
        case "FunctionDeclaration":
          throw new CompileError("Declare functions at the top level of the file.", s);
        default:
          throw new CompileError(`${s.type} isn't supported.`, s);
      }
    }
    return { pieces, returns: false, mayReturn: false };
  }

  /** A child scope that shares the register counter. */
  scoped(ctx: Ctx): Ctx {
    return { ...ctx, scopes: [...ctx.scopes, new Map()] };
  }

  desugarSwitch(s: Node, ctx: Ctx, pieces: string[]): Node {
    // Evaluate the discriminant once into a register unless it is already simple.
    let disc: Node = s.discriminant;
    if (!(disc.type === "Identifier" || disc.type === "Literal")) {
      const reg = this.allocReg(ctx, s);
      const e = this.expr(disc, ctx);
      pieces.push(`[setq(${reg},${e.code})]`);
      disc = { type: "__RawExpr", expr: { code: `%q${reg}`, call: false, type: e.type } };
    }
    // Group empty fallthrough cases, require break/return at the end of each group.
    const groups: { tests: Node[]; body: Node[]; isDefault: boolean }[] = [];
    let pending: Node[] = [];
    let pendingDefault = false;
    for (const c of s.cases) {
      if (c.test) pending.push(c.test);
      else pendingDefault = true;
      if (!c.consequent.length) continue;
      let body = c.consequent;
      const last = body[body.length - 1];
      if (last.type === "BreakStatement") body = body.slice(0, -1);
      else if (last.type !== "ReturnStatement" && c !== s.cases[s.cases.length - 1]) {
        throw new CompileError("Each case must end with break or return (no fallthrough).", c);
      }
      if (body.some((b: Node) => b.type === "BreakStatement")) {
        throw new CompileError("break is only allowed as the last statement of a case.", c);
      }
      groups.push({ tests: pending, body, isDefault: pendingDefault });
      pending = [];
      pendingDefault = false;
    }
    const def = groups.find((g) => g.isDefault);
    let node: Node | null = def ? { type: "BlockStatement", body: def.body } : null;
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (g.isDefault && !g.tests.length) continue;
      const test = g.tests.map((t) => ({ type: "BinaryExpression", operator: "===", left: disc, right: t }))
        .reduce((a: Node, b: Node) => ({ type: "LogicalExpression", operator: "||", left: a, right: b }));
      node = { type: "IfStatement", test, consequent: { type: "BlockStatement", body: g.body }, alternate: node };
    }
    void ctx;
    return node ?? { type: "EmptyStatement" };
  }

  loop(s: Node, ctx: Ctx): string {
    let listCode: string;
    let varName: string;
    if (s.type === "ForOfStatement") {
      if (s.left.type !== "VariableDeclaration" || s.left.declarations[0].id.type !== "Identifier") {
        throw new CompileError("Write loops as for (const x of list).", s.left);
      }
      varName = s.left.declarations[0].id.name;
      listCode = this.expr(s.right, { ...ctx, lazy: ctx.lazy + 1 }).code;
    } else {
      // for (let i = a; i < b; i++)  ->  iter(lnum(a, b-1), ...)
      const init = s.init, test = s.test, update = s.update;
      const ok = init?.type === "VariableDeclaration" && init.declarations.length === 1 &&
        init.declarations[0].id.type === "Identifier" && init.declarations[0].init &&
        test?.type === "BinaryExpression" && (test.operator === "<" || test.operator === "<=") &&
        test.left.type === "Identifier" && test.left.name === init.declarations[0].id.name &&
        update && ((update.type === "UpdateExpression" && update.operator === "++" && update.argument.name === test.left.name) ||
          (update.type === "AssignmentExpression" && update.operator === "+=" && update.left.name === test.left.name &&
            update.right.type === "Literal" && update.right.value === 1));
      if (!ok) {
        throw new CompileError("Only counting loops are supported: for (let i = a; i < b; i++). Or use for (const x of list).", s);
      }
      varName = init.declarations[0].id.name;
      const lazy = { ...ctx, lazy: ctx.lazy + 1 };
      const from = this.expr(init.declarations[0].init, lazy);
      let to = this.expr(test.right, lazy);
      if (test.operator === "<") to = numLit(to) !== null ? lit_(String(numLit(to)! - 1), "num") : call("sub", [to.code, "1"], "num");
      const fromN = numLit(from), toN = numLit(to);
      if (fromN !== null && toN !== null) {
        listCode = toN < fromN ? "" : fromN === 0 ? `lnum(${toN + 1})` : `lnum(${fromN},${toN})`;
      } else {
        listCode = `if(lte(${from.code},${to.code}),lnum(${from.code},${to.code}))`;
      }
    }
    const body = asList(s.body);
    const inner: Ctx = {
      ...ctx,
      scopes: [...ctx.scopes, new Map([[varName, { kind: "loop", code: "", type: "any", level: ctx.loopDepth }]])],
      loopDepth: ctx.loopDepth + 1,
      lazy: ctx.lazy + 1,
    };
    const block = this.stmts(body, inner);
    if (block.mayReturn) {
      throw new CompileError("return inside a loop isn't supported. Collect a result in a variable and return after the loop.", s);
    }
    if (!listCode) return "";
    return `[null(iter(${listCode},${block.pieces.join("")}))]`;
  }

  /** An expression used as a statement: output must be empty. */
  statementExpr(e: Node, ctx: Ctx): string {
    if (TS_WRAPPERS.has(e.type)) return this.statementExpr(e.expression, ctx);
    if (e.type === "AssignmentExpression") return this.assign(e, ctx);
    if (e.type === "UpdateExpression") {
      const fake = {
        type: "AssignmentExpression",
        operator: e.operator === "++" ? "+=" : "-=",
        left: e.argument,
        right: { type: "Literal", value: 1 },
        loc: e.loc,
      };
      return this.assign(fake, ctx);
    }
    if (e.type === "AwaitExpression") {
      throw new CompileError("await sleep(n) is only allowed as a statement directly in a command's body (not inside if or loops).", e);
    }
    if (e.type === "CallExpression" && e.callee.type === "MemberExpression" && !e.callee.computed &&
      e.callee.property.name === "push") {
      return this.push(e, ctx);
    }
    if (e.type === "CallExpression" && e.callee.type === "MemberExpression" && !e.callee.computed &&
      e.callee.property.name === "forEach") {
      const fn = e.arguments[0];
      return this.loop({
        type: "ForOfStatement",
        left: { type: "VariableDeclaration", declarations: [{ id: fn.params[0] }] },
        right: e.callee.object,
        body: fn.body.type === "BlockStatement" ? fn.body : { type: "ExpressionStatement", expression: fn.body },
        loc: e.loc,
      }, ctx);
    }
    if (e.type === "CallExpression" && e.callee.type === "MemberExpression" && this.tableOf(e.callee.object) &&
      ["update", "delete"].includes(e.callee.property.name)) {
      return this.tableCall(this.tableOf(e.callee.object)!, e, ctx).code;
    }
    const x = this.expr(e, ctx);
    if (isEmptyCall(x)) return br(x);
    return `[null(${x.code})]`;
  }

  push(e: Node, ctx: Ctx): string {
    const target = e.callee.object;
    const v = target.type === "Identifier" ? this.lookup(target.name, ctx) : undefined;
    if (!v || v.kind !== "reg") throw new CompileError(".push() works on let variables holding a list.", e);
    const reg = v.code.slice(2);
    const items = e.arguments.map((a: Node) => br(this.expr(a, ctx))).join(" ");
    return `[setq(${reg},trim(${v.code} ${items}))]`;
  }

  assign(e: Node, ctx: Ctx): string {
    const left = e.left;
    if (left.type === "Identifier") {
      const v = this.lookup(left.name, ctx);
      if (!v) throw new CompileError(`Declare ${left.name} with let before assigning it.`, left);
      if (v.kind !== "reg") throw new CompileError(`${left.name} can't be assigned (only let/const variables can).`, left);
      const reg = v.code.slice(2);
      const value = this.compound(e, { code: v.code, call: false, type: v.type }, ctx);
      v.type = e.operator === "=" ? value.type : v.type;
      return `[setq(${reg},${value.code})]`;
    }
    if (left.type === "MemberExpression") {
      const { obj, attr } = this.attrRef(left, ctx);
      const current = { code: `get(${br(obj)}/${attr})`, call: true, type: "any" as T };
      const value = this.compound(e, current, ctx);
      return `[null(set(${obj.code},${attr}:${br(value)}))]`;
    }
    throw new CompileError("Only variables and obj[\"ATTR\"] can be assigned.", left);
  }

  compound(e: Node, current: Expr, ctx: Ctx): Expr {
    const right = this.expr(e.right, ctx);
    switch (e.operator) {
      case "=":
        return right;
      case "+=":
        return current.type === "str" || right.type === "str"
          ? concat([current, right])
          : call("add", [current.code, right.code], "num");
      case "-=":
        return call("sub", [current.code, right.code], "num");
      case "*=":
        return call("mul", [current.code, right.code], "num");
      default:
        throw new CompileError(`Operator ${e.operator} isn't supported.`, e);
    }
  }

  // ── expressions ─────────────────────────────────────────────────────────

  /** A condition; comparisons already give 0/1. */
  cond(node: Node, ctx: Ctx): Expr {
    return this.expr(node, ctx);
  }

  text(s: string, ctx: Ctx, edges = { start: true, end: true }): Expr {
    return { code: escapeText(s, ctx.lazy > 0, edges), call: false, type: "str" };
  }

  expr(node: Node, ctx: Ctx): Expr {
    switch (node.type) {
      case "__RawExpr":
        return node.expr;
      case "__RawCell":
        return this.cellGet(node.table, this.expr(node.id, ctx), node.col);
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion": {
        // `x as number` also tells the compiler how to treat x (add vs concat).
        const e = this.expr(node.expression, ctx);
        const t = tsType({ typeAnnotation: node.typeAnnotation });
        return t ? { ...e, type: t } : e;
      }
      case "TSNonNullExpression":
        return this.expr(node.expression, ctx);
      case "Literal": {
        if (typeof node.value === "string") return this.text(node.value, ctx);
        if (typeof node.value === "number") return { code: String(node.value), call: false, type: "num" };
        if (typeof node.value === "boolean") return { code: node.value ? "1" : "0", call: false, type: "bool" };
        if (node.value === null) return { code: "", call: false, type: "any" };
        throw new CompileError("Regular expressions aren't supported.", node);
      }
      case "TemplateLiteral": {
        const parts: Expr[] = [];
        const last = node.quasis.length - 1;
        node.quasis.forEach((q: Node, i: number) => {
          // Spaces next to a ${...} are safe; only the ends of the whole text get %b.
          if (q.value.cooked) parts.push(this.text(q.value.cooked, ctx, { start: i === 0, end: i === last }));
          if (i < node.expressions.length) parts.push(this.expr(node.expressions[i], ctx));
        });
        const e = concat(parts);
        return { ...e, type: "str" };
      }
      case "TaggedTemplateExpression": {
        if (node.tag.type === "Identifier" && node.tag.name === "mux") {
          if (node.quasi.expressions.length) {
            throw new CompileError("mux`...` is raw softcode and can't contain ${...}.", node);
          }
          return { code: node.quasi.quasis[0].value.raw, call: false, type: "any" };
        }
        throw new CompileError("Only the mux`...` tag (raw softcode) is supported.", node);
      }
      case "Identifier":
        return this.ident(node, ctx);
      case "ArrayExpression": {
        // [a, ...list] joins lists (space-separated words).
        const parts = node.elements.map((el: Node) => br(this.expr(el.type === "SpreadElement" ? el.argument : el, ctx)));
        return { code: parts.join(" "), call: false, type: "list" };
      }
      case "UnaryExpression":
        return this.unary(node, ctx);
      case "BinaryExpression":
        return this.binary(node, ctx);
      case "LogicalExpression":
        return this.logical(node, ctx);
      case "ConditionalExpression": {
        const lazy = { ...ctx, lazy: ctx.lazy + 1 };
        const c = this.cond(node.test, lazy);
        const a = this.expr(node.consequent, lazy);
        const b = this.expr(node.alternate, lazy);
        return { code: `if(${c.code},${a.code},${b.code})`, call: true, type: a.type === b.type ? a.type : "any" };
      }
      case "CallExpression":
        return this.callExpr(node, ctx);
      case "MemberExpression":
        return this.member(node, ctx);
      case "AssignmentExpression":
      case "UpdateExpression":
        throw new CompileError("Assignments are statements here; put them on their own line.", node);
      case "AwaitExpression":
        throw new CompileError("await is only for `await sleep(n);` in a command body.", node);
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        throw new CompileError("Function values are only allowed in command(), startup(), .map(), .filter() and .forEach().", node);
      case "ObjectExpression":
        throw new CompileError("Objects aren't supported. MUX values are text and space-separated lists.", node);
      default:
        throw new CompileError(`${node.type} isn't supported.`, node);
    }
  }

  ident(node: Node, ctx: Ctx): Expr {
    const name = node.name;
    const v = this.lookup(name, ctx);
    if (v) {
      if (v.kind === "loop") {
        const n = ctx.loopDepth - 1 - (v.level ?? 0);
        return { code: `itext(${n})`, call: true, type: v.type };
      }
      return { code: v.code, call: false, type: v.type };
    }
    const k = this.consts.get(name);
    if (k) return k.type === "str" ? this.text(unescapeText(k.code), ctx) : k;
    switch (name) {
      case "me":
        return { code: "%!", call: false, type: "obj" };
      case "here":
        return { code: "%l", call: false, type: "obj" };
      case "undefined":
        return { code: "", call: false, type: "any" };
      case "enactor":
        return { code: "%#", call: false, type: "obj" };
    }
    const o = this.handles.get(name);
    if (o) return this.objValue(o);
    if (this.tables.has(name)) {
      throw new CompileError(`${name} is a table; use ${name}.get(id).column, ${name}.ids(), ${name}.insert({...}) and so on.`, node);
    }
    if (this.functions.has(name) || this.remoteFns.has(name)) {
      throw new CompileError(`${name} is a function; call it with ${name}(...).`, node);
    }
    throw new CompileError(`Unknown name "${name}". Declare it with let/const, or pass it as a parameter.`, node);
  }

  unary(node: Node, ctx: Ctx): Expr {
    const a = this.expr(node.argument, ctx);
    switch (node.operator) {
      case "!":
        return call("not", [a.code], "bool");
      case "-": {
        const n = numLit(a);
        if (n !== null) return { code: String(-n), call: false, type: "num" };
        return call("sub", ["0", a.code], "num");
      }
      case "+":
        return call("add", [a.code, "0"], "num");
      default:
        throw new CompileError(`Operator ${node.operator} isn't supported.`, node);
    }
  }

  binary(node: Node, ctx: Ctx): Expr {
    const op = node.operator;
    const a = this.expr(node.left, ctx);
    const b = this.expr(node.right, ctx);
    switch (op) {
      case "+":
        if (a.type === "str" || b.type === "str") return concat([a, b]);
        return call("add", [a.code, b.code], "num");
      case "-":
        return call("sub", [a.code, b.code], "num");
      case "*":
        return call("mul", [a.code, b.code], "num");
      case "/":
        return call("fdiv", [a.code, b.code], "num");
      case "%":
        return call("remainder", [a.code, b.code], "num");
      case "<":
        return call("lt", [a.code, b.code], "bool");
      case ">":
        return call("gt", [a.code, b.code], "bool");
      case "<=":
        return call("lte", [a.code, b.code], "bool");
      case ">=":
        return call("gte", [a.code, b.code], "bool");
      case "==":
      case "===":
      case "!=":
      case "!==": {
        const neg = op.startsWith("!");
        if (isEmptyText(a) || isEmptyText(b)) {
          const other = isEmptyText(a) ? b : a;
          return neg ? call("t", [`strlen(${other.code})`], "bool") : call("not", [`strlen(${other.code})`], "bool");
        }
        if (a.type === "num" || b.type === "num" || a.type === "bool" || b.type === "bool") {
          return call(neg ? "neq" : "eq", [a.code, b.code], "bool");
        }
        return neg ? call("t", [`comp(${a.code},${b.code})`], "bool") : call("not", [`comp(${a.code},${b.code})`], "bool");
      }
      default:
        throw new CompileError(`Operator ${op} isn't supported.`, node);
    }
  }

  logical(node: Node, ctx: Ctx): Expr {
    const lazy = { ...ctx, lazy: ctx.lazy + 1 };
    const a = this.expr(node.left, lazy);
    const b = this.expr(node.right, lazy);
    if (node.operator === "&&") return call("cand", [a.code, b.code], "bool");
    if (node.operator === "||" && a.type === "bool" && b.type === "bool") return call("cor", [a.code, b.code], "bool");
    // Value fallback: a || b gives a when a is true, else b (a ?? b: when a is non-empty).
    const test = node.operator === "??" ? (x: string) => `strlen(${x})` : (x: string) => x;
    if (isSimple(a)) return { code: `if(${test(a.code)},${a.code},${b.code})`, call: true, type: b.type };
    const reg = this.allocReg(ctx, node);
    return {
      code: `[setq(${reg},${a.code})][if(${test(`%q${reg}`)},%q${reg},${b.code})]`,
      call: false,
      type: b.type,
    };
  }

  /** obj["ATTR"] or obj.ATTR on the left of = : returns object code and attribute name text. */
  attrRef(node: Node, ctx: Ctx): { obj: Expr; attr: string } {
    const obj = this.expr(node.object, ctx);
    if (!node.computed) {
      throw new CompileError(`Write attributes with brackets: obj["${node.property.name}"].`, node.property);
    }
    const attr = this.attrName(node.property, ctx);
    return { obj, attr };
  }

  attrName(node: Node, ctx: Ctx): string {
    if (node.type === "Literal" && typeof node.value === "string") {
      if (!/^[A-Za-z_][A-Za-z0-9_.\-`]*$/.test(node.value)) {
        throw new CompileError(`"${node.value}" isn't a valid attribute name.`, node);
      }
      return node.value.toUpperCase();
    }
    const e = this.expr(node, ctx);
    if (e.type === "num") throw new CompileError("Numeric indexes only work on lists, not objects.", node);
    return br(e);
  }

  member(node: Node, ctx: Ctx): Expr {
    if (node.computed) {
      const prop = node.property;
      const objExpr = this.expr(node.object, ctx);
      // list[i]
      const isIndex = (prop.type === "Literal" && typeof prop.value === "number") ||
        (objExpr.type === "list");
      if (isIndex) {
        const i = this.expr(prop, ctx);
        const n = numLit(i);
        const pos = n !== null ? String(n + 1) : `add(${i.code},1)`;
        return call("extract", [objExpr.code, pos, "1"], "str");
      }
      const attr = this.attrName(prop, ctx);
      if (node.object.type === "Identifier" && node.object.name === "me") return call("v", [attr], "any");
      if (objExpr.code === "%!" && !objExpr.call) return call("v", [attr], "any");
      return call("get", [`${br(objExpr)}/${attr}`], "any");
    }
    const prop = node.property.name;
    // Table.get(id).column
    const o0 = node.object;
    if (o0.type === "CallExpression" && o0.callee.type === "MemberExpression" && !o0.callee.computed &&
      o0.callee.property.name === "get" && this.tableOf(o0.callee.object)) {
      const t = this.tableOf(o0.callee.object)!;
      need(o0.arguments, 1, `${t.info.name}.get(id).column`, o0);
      return this.cellGet(t, this.expr(o0.arguments[0], ctx), this.column(t, prop, node.property));
    }
    if (node.object.type === "Identifier" && node.object.name === "Math") {
      throw new CompileError(`Math.${prop} must be called, like Math.${prop}(x).`, node);
    }
    const o = this.expr(node.object, ctx);
    switch (prop) {
      case "length":
        if (o.type === "list") return call("words", [o.code], "num");
        if (o.type === "str") return call("strlen", [o.code], "num");
        throw new CompileError(
          "Not sure if this is text or a list. Use words(x) for the number of list items, strlen(x) for text length.",
          node,
        );
      case "name":
        return call("name", [o.code], "str");
      case "loc":
      case "location":
        return call("loc", [o.code], "obj");
      case "money":
      case "gil":
        return call("money", [o.code], "num");
      case "owner":
        return call("owner", [o.code], "obj");
      case "dbref":
        return call("num", [o.code], "obj");
      case "contents":
        return call("lcon", [o.code], "list");
      case "exits":
        return call("lexits", [o.code], "list");
    }
    throw new CompileError(
      `.${prop} isn't a known property (name, loc, money, owner, dbref, contents, exits, length). For an attribute write obj["${prop.toUpperCase()}"].`,
      node.property,
    );
  }

  callExpr(node: Node, ctx: Ctx): Expr {
    const callee = node.callee;
    if (callee.type === "MemberExpression") return this.methodCall(node, ctx);
    if (callee.type !== "Identifier") throw new CompileError("Only named functions can be called.", node);
    const name = callee.name;
    const args = node.arguments;
    const argE = (lazy = false) => args.map((a: Node) => this.expr(a, lazy ? { ...ctx, lazy: ctx.lazy + 1 } : ctx));

    const user = this.functions.get(name);
    if (user && !this.lookup(name, ctx)) {
      if (args.length > user.params) {
        throw new CompileError(`${name} takes ${user.params} argument(s), got ${args.length}.`, node);
      }
      const a = argE().map((e: Expr) => e.code);
      return call("ulocal", [`${this.objPath(this.main!)}/${user.attr}`, ...a], "any");
    }
    const remote = this.remoteFns.get(name);
    if (remote && !this.lookup(name, ctx)) {
      if (args.length > remote.params) {
        throw new CompileError(`${name} takes ${remote.params} argument(s), got ${args.length}.`, node);
      }
      const a = argE().map((e: Expr) => e.code);
      return call("ulocal", [`${this.objPath(remote.owner)}/${remote.attr}`, ...a], "any");
    }

    switch (name) {
      case "emit": {
        need(args, 2, "emit(who, message)", node);
        const [w, m] = argE();
        return call("pemit", [w.code, m.code], "any");
      }
      case "emitRoom": {
        need(args, 2, "emitRoom(room, message)", node);
        const [w, m] = argE();
        return call("remit", [w.code, m.code], "any");
      }
      case "emitOthers": {
        need(args, 2, "emitOthers(who, message)", node);
        const [w, m] = argE();
        return call("oemit", [w.code, m.code], "any");
      }
      case "get": {
        need(args, 2, "get(obj, \"ATTR\")", node);
        const o = this.expr(args[0], ctx);
        return call("get", [`${br(o)}/${this.attrName(args[1], ctx)}`], "any");
      }
      case "has": {
        need(args, 2, "has(obj, \"ATTR\")", node);
        const o = this.expr(args[0], ctx);
        return call("hasattr", [o.code, this.attrName(args[1], ctx)], "bool");
      }
      case "set": {
        need(args, 3, "set(obj, \"ATTR\", value)", node);
        const o = this.expr(args[0], ctx);
        const attr = this.attrName(args[1], ctx);
        const v = this.expr(args[2], ctx);
        return call("null", [`set(${o.code},${attr}:${br(v)})`], "any");
      }
      case "trigger": {
        if (args.length < 2) throw new CompileError("Use trigger(obj, \"ATTR\", ...args).", node);
        const o = this.expr(args[0], ctx);
        const attr = this.attrName(args[1], ctx);
        const rest = args.slice(2).map((a: Node) => this.expr(a, ctx).code);
        return call("trigger", [`${br(o)}/${attr}`, ...rest], "any");
      }
      case "tel": {
        need(args, 2, "tel(who, where)", node);
        const [w, d] = argE();
        return call("null", [`tel(${w.code},${d.code})`], "any");
      }
      case "run":
        return this.runCommand(node, ctx);
      case "sleep":
        throw new CompileError("sleep() must be awaited as its own statement in a command: await sleep(5);", node);
      case "asList":
      case "asObjs":
        need(args, 1, `${name}(value)`, node);
        return { ...this.expr(args[0], ctx), type: "list" };
      case "Number":
        return call("add", [this.expr(args[0], ctx).code, "0"], "num");
      case "String":
        return { ...this.expr(args[0], ctx), type: "str" };
      case "Boolean":
        return call("t", [this.expr(args[0], ctx).code], "bool");
    }

    if (this.lookup(name, ctx)) throw new CompileError(`${name} is a variable, not a function.`, node);
    // Anything else is passed straight through as a MUX function.
    const lower = name.toLowerCase();
    if (!KNOWN_FUNCS.has(lower)) {
      this.warn(`${name}() isn't a function softjs knows. It is passed through to MUX as ${lower}().`, node);
    }
    const lazy = LAZY_FUNCS.has(lower);
    const a = argE(lazy).map((e: Expr) => e.code);
    const type: T = BOOL_FUNCS.has(lower) ? "bool" : NUM_FUNCS.has(lower) ? "num" : LIST_FUNCS.has(lower) ? "list"
      : STR_FUNCS.has(lower) ? "str" : "any";
    return call(lower, a, type);
  }

  /**
   * run(`give/quiet ${p}=-${cost}`): a MUX command, which no function can
   * do. The command text goes into its own RUN.n attribute with each ${...}
   * as %0..%9, and the call site becomes trigger(me/RUN.n, values...), so it
   * works inside if() and loops. The command is queued: it runs right after
   * the current command finishes, in order.
   */
  runCommand(node: Node, ctx: Ctx): Expr {
    const arg = node.arguments[0];
    if (node.arguments.length !== 1 || !arg || !(arg.type === "TemplateLiteral" || (arg.type === "Literal" && typeof arg.value === "string"))) {
      throw new CompileError("Use run(`command text ${value}`) with one string or template.", node);
    }
    let text = "";
    const values: string[] = [];
    if (arg.type === "Literal") {
      text = arg.value;
    } else {
      if (arg.expressions.length > 10) throw new CompileError("run() can pass at most 10 values.", arg);
      arg.quasis.forEach((q: Node, i: number) => {
        text += q.value.cooked;
        if (i < arg.expressions.length) {
          text += `%${i}`;
          values.push(this.expr(arg.expressions[i], ctx).code);
        }
      });
    }
    if (/[\r\n]/.test(text)) throw new CompileError("run() commands can't contain newlines.", arg);
    const attr = `RUN.${++this.cur.runCount}`;
    this.claimAttr(attr, node);
    this.writeAttr(this.cur, attr, text, [], node);
    return call("trigger", [`me/${attr}`, ...values], "any");
  }

  methodCall(node: Node, ctx: Ctx): Expr {
    const callee = node.callee;
    if (callee.computed) throw new CompileError("Computed method calls aren't supported.", node);
    const prop = callee.property.name;
    const args = node.arguments;
    const table = this.tableOf(callee.object);
    if (table) return this.tableCall(table, node, ctx);
    if (callee.object.type === "Identifier" && this.handles.has(callee.object.name) &&
      ["command", "attr", "startup", "table"].includes(prop)) {
      throw new CompileError(`${callee.object.name}.${prop}() goes at the top level of the file.`, node);
    }
    if (callee.object.type === "Identifier" && callee.object.name === "Math") {
      if (prop === "random") throw new CompileError("Use rand(n) for a random integer 0..n-1.", node);
      const fn = MATH[prop];
      if (!fn) throw new CompileError(`Math.${prop} isn't supported.`, node);
      const a = args.map((x: Node) => this.expr(x, ctx).code);
      if (prop === "round") return call("round", [a[0], "0"], "num");
      return call(fn, a, "num");
    }
    const o = this.expr(callee.object, ctx);
    const lazy = { ...ctx, lazy: ctx.lazy + 1 };
    switch (prop) {
      case "toUpperCase":
        return call("ucstr", [o.code], "str");
      case "toLowerCase":
        return call("lcstr", [o.code], "str");
      case "trim":
        return call("trim", [o.code], "str");
      case "includes": {
        const x = this.expr(args[0], ctx);
        if (o.type === "str") return call("gt", [`pos(${x.code},${o.code})`, "0"], "bool");
        return call("t", [`member(${o.code},${x.code})`], "bool");
      }
      case "join": {
        const sep = args.length ? this.expr(args[0], lazy) : { code: escapeText(",", true), call: false, type: "str" as T };
        // list.map(f).join(sep): one iter() with sep as its output separator, so
        // items that contain spaces stay whole.
        const inner = callee.object;
        if (inner.type === "CallExpression" && inner.callee.type === "MemberExpression" && !inner.callee.computed &&
          inner.callee.property.name === "map" && !this.tableOf(inner.callee.object)) {
          const m = this.methodCall(inner, ctx);
          return call("iter", [m.code.slice(5, -1), "", sep.code], "str");
        }
        return call("iter", [o.code, "itext(0)", "", sep.code], "str");
      }
      case "map":
      case "filter": {
        const fn = args[0];
        if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") || fn.params.length !== 1) {
          throw new CompileError(`.${prop}() takes one function with one parameter: list.${prop}((x) => ...).`, node);
        }
        const inner: Ctx = {
          ...ctx,
          scopes: [...ctx.scopes, new Map([[fn.params[0].name, { kind: "loop", code: "", type: "any", level: ctx.loopDepth }]])],
          loopDepth: ctx.loopDepth + 1,
          lazy: ctx.lazy + 1,
        };
        if (fn.body.type === "BlockStatement") {
          throw new CompileError(`Use an expression body in .${prop}(): list.${prop}((x) => x * 2).`, fn.body);
        }
        const body = this.expr(fn.body, inner);
        const listCode = this.expr(callee.object, lazy).code;
        if (prop === "map") return call("iter", [listCode, body.code], "list");
        return call("trim", [`squish(iter(${listCode},if(${body.code},itext(0))))`], "list");
      }
    }
    throw new CompileError(
      `.${prop}() isn't supported. Supported: map, filter, forEach, join, includes, push, toUpperCase, toLowerCase, trim.`,
      node,
    );
  }

  staticString(node: Node, msg: string, allowNum = false): string {
    if (node?.type === "Literal" && (typeof node.value === "string" || (allowNum && typeof node.value === "number"))) {
      return String(node.value);
    }
    if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
    throw new CompileError(msg + ".", node);
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

/** Map a TS type annotation to the compiler's value kinds (undefined = no hint). */
function tsType(ann: Node): T | undefined {
  const t = ann?.typeAnnotation;
  if (!t) return undefined;
  switch (t.type) {
    case "TSNumberKeyword":
      return "num";
    case "TSStringKeyword":
      return "str";
    case "TSBooleanKeyword":
      return "bool";
    case "TSArrayType":
    case "TSTupleType":
      return "list";
    case "TSLiteralType":
      return typeof t.literal?.value === "number" ? "num" : typeof t.literal?.value === "string" ? "str" : undefined;
    case "TSTypeReference": {
      const n = t.typeName?.name;
      if (n === "MuxObj" || n === "Dbref") return "obj";
      if (n === "MuxList" || n === "Array") return "list";
      return undefined;
    }
  }
  return undefined;
}

/** Does a statement list contain a return (outside nested functions)? */
function mayReturn(list: Node[]): boolean {
  const walk = (n: Node): boolean => {
    if (!n || typeof n !== "object") return false;
    if (Array.isArray(n)) return n.some(walk);
    if (n.type === "ReturnStatement") return true;
    if (/Function/.test(n.type ?? "")) return false;
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      const v = n[k];
      if (v && typeof v === "object" && walk(v)) return true;
    }
    return false;
  };
  return walk(list);
}

function isSleep(s: Node): boolean {
  return s.type === "ExpressionStatement" && s.expression.type === "AwaitExpression" &&
    s.expression.argument.type === "CallExpression" && s.expression.argument.callee.type === "Identifier" &&
    s.expression.argument.callee.name === "sleep";
}

function need(args: Node[], n: number, usage: string, node: Node) {
  if (args.length !== n) throw new CompileError(`Use ${usage}.`, node);
}

function asList(s: Node): Node[] {
  return s.type === "BlockStatement" ? [{ ...s }] : [s];
}

function call(fn: string, args: string[], type: T): Expr {
  return { code: `${fn}(${args.join(",")})`, call: true, type };
}

function lit_(code: string, type: T): Expr {
  return { code, call: false, type };
}

function br(e: Expr): string {
  return e.call ? `[${e.code}]` : e.code;
}

function concat(parts: Expr[]): Expr {
  const nonEmpty = parts.filter((p) => p.code !== "");
  if (nonEmpty.length === 0) return { code: "", call: false, type: "str" };
  if (nonEmpty.length === 1) return { ...nonEmpty[0], type: "str" };
  return { code: nonEmpty.map(br).join(""), call: false, type: "str" };
}

function numLit(e: Expr): number | null {
  return /^-?\d+(\.\d+)?$/.test(e.code) ? Number(e.code) : null;
}

function isEmptyText(e: Expr): boolean {
  return e.code === "" && !e.call;
}

/** Cheap to evaluate twice: a register, an argument, a literal. */
function isSimple(e: Expr): boolean {
  return !e.call && /^(%q[a-z0-9]|%[0-9#!l]|[A-Za-z0-9 ]*)$/.test(e.code);
}

function isEmptyCall(e: Expr): boolean {
  const m = /^([a-z]+)\(/.exec(e.code);
  return e.call && !!m && EMPTY_FUNCS.has(m[1]);
}

function ifCode(cond: Expr, a: string, b: string): string {
  if (a === "" && b === "") return "";
  if (b === "") return `[if(${cond.code},${a})]`;
  if (a === "") return `[if(${negate(cond)},${b})]`;
  return `[if(${cond.code},${a},${b})]`;
}

function negate(c: Expr): string {
  const m = /^not\((.*)\)$/.exec(c.code);
  if (m && balanced(m[1])) return m[1];
  return `not(${c.code})`;
}

function balanced(s: string): boolean {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "(") d++;
    if (s[i] === ")" && --d < 0) return false;
  }
  return d === 0;
}

/**
 * Literal text for MUX. Outside lazy functions specials get a backslash.
 * Inside if()/iter()/cand()/cor() the server evaluates the branch twice
 * (a no-eval pass, then eval), which would eat the backslash, so specials
 * become [chr(N)], which survives any number of passes. Leading, trailing
 * and repeated spaces become %b so they aren't trimmed or squeezed.
 */
export function escapeText(s: string, lazy: boolean, edges = { start: true, end: true }): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\n") {
      out += "%r";
    } else if (ch === "\t") {
      out += "%t";
    } else if (ch === " ") {
      const edge = (i === 0 && edges.start) || (i === s.length - 1 && edges.end);
      const run = s[i - 1] === " " || s[i + 1] === " ";
      out += edge || run ? "%b" : " ";
    } else if (ch in SPECIAL) {
      out += lazy ? `[chr(${SPECIAL[ch]})]` : `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function unescapeText(code: string): string {
  return code
    .replace(/\[chr\((\d+)\)\]/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/%b/g, " ").replace(/%r/g, "\n").replace(/%t/g, "\t")
    .replace(/\\(.)/g, "$1");
}

function newObj(name: string, key: string, imported: boolean): ObjInfo {
  return {
    name, key, flags: [], attrLines: [], bodyLines: [], usedAttrs: new Set(), refs: new Map(), records: [],
    runCount: 0, startup: false, imported,
  };
}

function colT(type: ColumnType): T {
  switch (type) {
    case "int":
    case "num":
    case "time":
      return "num";
    case "dbref":
      return "obj";
    case "list":
      return "list";
    case "bool":
      return "bool";
    default:
      return "str";
  }
}

/**
 * SQLite views over TinyMUX's netmux.sqlite for softjs tables. The fork writes
 * attribute changes to SQLite within about 250 ms (WAL mode), so a website that
 * opens the file read-only sees near-live rows. Views are TEMP: run this file
 * on each read-only connection; nothing is written to the game's database.
 */
export function tablesSql(tables: JsTableInfo[], views: { name: string; sql: string }[] = []): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const out: string[] = [
    "-- Generated by softjs. Open the game database read-only and run this on each connection:",
    "--   sqlite3 \"file:netmux.sqlite?mode=ro\" -cmd \".read this.sql\"",
    "-- Every attribute by name, as text (values are NUL-terminated blobs).",
    "CREATE TEMP VIEW IF NOT EXISTS softjs_attr AS",
    "SELECT a.object AS dbref, n.name AS attr,",
    "       CAST(CASE WHEN hex(substr(a.value, -1)) = '00' THEN substr(a.value, 1, length(a.value) - 1)",
    "                 ELSE a.value END AS TEXT) AS value",
    "FROM attributes a JOIN attrnames n ON n.attrnum = a.attrnum;",
    "-- Object names (built-in attribute 43).",
    "CREATE TEMP VIEW IF NOT EXISTS softjs_names AS",
    "SELECT object AS dbref, CAST(CASE WHEN hex(substr(value, -1)) = '00' THEN substr(value, 1, length(value) - 1)",
    "                             ELSE value END AS TEXT) AS name",
    "FROM attributes WHERE attrnum = 43;",
    "",
  ];
  for (const t of tables) {
    const n = `${t.name}.`.length;
    const raw = t.columns.map((c) => `       MAX(CASE field WHEN ${q(c.attr)} THEN value END) AS "c_${c.name}"`);
    const cols = t.columns.map((c) => {
      const v = `"c_${c.name}"`;
      const name = `"${c.name}"`;
      switch (c.type) {
        case "int":
        case "bool":
          // MUX stores nothing for "" (it reads as 0).
          return [`COALESCE(CAST(${v} AS INTEGER), 0) AS ${name}`];
        case "time":
          return [`CAST(${v} AS INTEGER) AS ${name}`, `datetime(CAST(${v} AS INTEGER), 'unixepoch') AS "${c.name}_at"`];
        case "num":
          return [`COALESCE(CAST(${v} AS REAL), 0) AS ${name}`];
        case "dbref":
          return [
            `CAST(substr(${v}, 2) AS INTEGER) AS ${name}`,
            `(SELECT name FROM softjs_names WHERE dbref = CAST(substr(${v}, 2) AS INTEGER)) AS "${c.name}_name"`,
          ];
        default:
          return [`COALESCE(${v}, '') AS ${name}`];
      }
    }).flat();
    out.push(
      `-- ${t.object}: table ${t.name} (rows in ${t.name}.<id>.<COLUMN>, ids in ${t.name}.IDS).`,
      `CREATE TEMP VIEW IF NOT EXISTS ${t.view} AS`,
      `WITH cells AS (`,
      `  SELECT CAST(substr(attr, ${n + 1}, instr(substr(attr, ${n + 1}), '.') - 1) AS INTEGER) AS id,`,
      `         substr(substr(attr, ${n + 1}), instr(substr(attr, ${n + 1}), '.') + 1) AS field, value`,
      `  FROM softjs_attr`,
      `  WHERE dbref = (SELECT MIN(dbref) FROM softjs_names WHERE name = ${q(t.object)})`,
      `    AND attr GLOB ${q(`${t.name}.[0-9]*.*`)}`,
      `), pivot AS (`,
      `  SELECT id,`,
      raw.join(",\n"),
      `  FROM cells GROUP BY id`,
      `)`,
      `SELECT id,`,
      cols.map((c) => `       ${c}`).join(",\n"),
      `FROM pivot;`,
      "",
    );
  }
  for (const v of views) {
    out.push(`-- sqlView ${v.name}`, `CREATE TEMP VIEW IF NOT EXISTS ${v.name} AS`, v.sql + ";", "");
  }
  return out.join("\n");
}

/** innPrice -> INNPRICE, do_fall -> DO.FALL (the ff1-mux naming style). */
function camelToAttr(name: string): string {
  return name.replace(/_/g, ".").toUpperCase();
}

/** Lay an attribute out over several lines; softcheck's builder joins indented lines with no space. */
function formatAttr(head: string, pieces: string[]): string[] {
  const parts = pieces.filter((p) => p !== "");
  if (!parts.length) return [head];
  const lines: string[] = [];
  let cur = head + parts[0];
  for (const p of parts.slice(1)) {
    if (cur.length + p.length <= 110 || cur === head) {
      cur += p;
    } else {
      lines.push(cur);
      cur = "  " + p;
    }
  }
  lines.push(cur);
  return lines;
}

// ── security lint ─────────────────────────────────────────────────────────

/** Calls that turn player text into something safe to run or evaluate. */
const SANITIZERS = new Set(["secure", "escape", "Number", "isnum", "isint", "isdbref", "num", "pmatch", "words", "strlen", "add"]);
/** Functions that evaluate their first argument as softcode. */
const EVALUATORS = new Set(["eval", "s", "subeval", "objeval", "u", "ulocal"]);
/** Commands that evaluate their arguments again, so player text in them can run code. */
const REEVAL_COMMANDS = /^\s*(@force|@fo|@switch|@sw|@select|@dolist|@dol|@wait|@trigger|@tr|@program|@include|@if)\b/i;

/**
 * Flags player-typed text (a command's wildcard arguments, and anything
 * computed from them, followed into the functions they are passed to) that
 * reaches code: run() of a command that re-evaluates, eval()-style functions,
 * and, on WIZARD objects, set()/tel() on an object the player named.
 */
function securityLint(body: Node[], c: Compiler) {
  const fns = new Map<string, Node>();
  for (const s of body) if (s.type === "FunctionDeclaration") fns.set(s.id.name, s);
  const taintedParams = new Map<string, Set<number>>();
  /** Functions whose result never carries their arguments through (lookups, checks). */
  const clean = new Set<string>();
  const wizard = (c.main?.flags ?? []).some((f) => /^wiz/i.test(f));

  const mentions = (n: Node, tainted: Set<string>): boolean => {
    if (!n || typeof n !== "object") return false;
    if (Array.isArray(n)) return n.some((x) => mentions(x, tainted));
    if (n.type === "Identifier") return tainted.has(n.name);
    if (n.type === "CallExpression" && n.callee.type === "Identifier" && (SANITIZERS.has(n.callee.name) || clean.has(n.callee.name))) {
      return false;
    }
    // A table lookup returns ids that exist, whatever the player typed.
    if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && n.callee.object.type === "Identifier" &&
      c.tables.has(n.callee.object.name) && ["find", "where", "has", "ids", "count"].includes(n.callee.property?.name)) return false;
    if (n.type === "MemberExpression" && !n.computed) return mentions(n.object, tainted);
    if (/Function/.test(n.type)) return false;
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end" || k === "typeAnnotation") continue;
      if (mentions(n[k], tainted)) return true;
    }
    return false;
  };

  const scan = (fnBody: Node, tainted: Set<string>, report: boolean) => {
    const walk = (n: Node) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init && mentions(n.init, tainted)) tainted.add(n.id.name);
      if (n.type === "AssignmentExpression" && n.left.type === "Identifier" && mentions(n.right, tainted)) tainted.add(n.left.name);
      if (n.type === "CallExpression" && n.callee.type === "Identifier") {
        const name = n.callee.name;
        const fn = fns.get(name);
        if (fn) {
          n.arguments.forEach((a: Node, i: number) => {
            if (mentions(a, tainted)) {
              const set = taintedParams.get(name) ?? new Set();
              set.add(i);
              taintedParams.set(name, set);
            }
          });
        }
        if (report) {
          const a0 = n.arguments[0];
          if (name === "run" && a0?.type === "TemplateLiteral" && a0.expressions.some((e: Node) => mentions(e, tainted))) {
            const text = a0.quasis.map((q: Node) => q.value.cooked).join("");
            if (REEVAL_COMMANDS.test(text) || /[{}]/.test(text)) {
              c.error(
                "Player-typed text reaches a command that evaluates it again, so a player could run code. Pass it through secure(x) or check it first.",
                n,
              );
            } else {
              c.warn("Player-typed text goes into a run() command; make sure that command can't be misused (secure(x) strips specials).", n);
            }
          }
          if (EVALUATORS.has(name) && a0 && mentions(a0, tainted)) {
            c.error(`Player-typed text is evaluated as code by ${name}(). Never evaluate what a player typed.`, n);
          }
          if (wizard && (name === "set" || name === "tel") && a0 && mentions(a0, tainted)) {
            c.warn(
              `This WIZARD object ${name === "set" ? "writes to" : "moves"} an object the player named. Check permission first (controls(), or a lookup like pmatch()).`,
              n,
            );
          }
        }
      }
      if (report && n.type === "CallExpression" && n.callee.type === "MemberExpression" &&
        n.callee.object.type === "Identifier" && c.tables.has(n.callee.object.name) &&
        ["update", "delete"].includes(n.callee.property?.name) && mentions(n.arguments[0], tainted)) {
        c.warn(
          `A player-typed id goes straight into ${n.callee.object.name}.${n.callee.property.name}(). Look the row up first (find(), or Number(id) and has()).`,
          n,
        );
      }
      for (const k of Object.keys(n)) {
        if (k === "loc" || k === "start" || k === "end") continue;
        const v = n[k];
        if (v && typeof v === "object") walk(v);
      }
    };
    walk(fnBody);
  };

  // A function is clean when, with every parameter tainted, no return value is.
  const returnsTainted = (fn: Node): boolean => {
    const tainted = new Set<string>(fn.params.map((p: Node) => p.name));
    let hit = false;
    const walk = (n: Node) => {
      if (!n || typeof n !== "object" || hit) return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init && mentions(n.init, tainted)) tainted.add(n.id.name);
      if (n.type === "AssignmentExpression" && n.left.type === "Identifier" && mentions(n.right, tainted)) tainted.add(n.left.name);
      if (n.type === "ReturnStatement" && n.argument && mentions(n.argument, tainted)) hit = true;
      if (/Function/.test(n.type) && n !== fn) return;
      for (const k of Object.keys(n)) if (k !== "loc" && k !== "start" && k !== "end") walk(n[k]);
    };
    walk(fn.body);
    return hit;
  };
  for (let round = 0; round < 10; round++) {
    const size = clean.size;
    for (const [name, fn] of fns) if (!clean.has(name) && !returnsTainted(fn)) clean.add(name);
    if (clean.size === size) break;
  }

  const commands: { fn: Node; tainted: Set<string> }[] = [];
  const visitCommand = (call: Node) => {
    const fn = call.arguments[1];
    if (!fn?.params) return;
    commands.push({ fn, tainted: new Set(fn.params.slice(1).map((p: Node) => p.name)) });
  };
  for (const s of body) {
    if (s.type !== "ExpressionStatement" || s.expression.type !== "CallExpression") continue;
    const callee = s.expression.callee;
    const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" ? callee.property.name : "";
    if (name === "command") visitCommand(s.expression);
  }
  // Propagate into functions until nothing changes, then report.
  for (const cmd of commands) scan(cmd.fn.body, cmd.tainted, false);
  for (let round = 0; round < 10; round++) {
    const before = JSON.stringify([...taintedParams].map(([k, v]) => [k, [...v]]));
    for (const [name, idx] of taintedParams) {
      const fn = fns.get(name)!;
      scan(fn.body, new Set([...idx].map((i) => fn.params[i]?.name).filter(Boolean)), false);
    }
    if (JSON.stringify([...taintedParams].map(([k, v]) => [k, [...v]])) === before) break;
  }
  for (const cmd of commands) scan(cmd.fn.body, new Set(cmd.tainted), true);
  for (const [name, idx] of taintedParams) {
    const fn = fns.get(name)!;
    scan(fn.body, new Set([...idx].map((i) => fn.params[i]?.name).filter(Boolean)), true);
  }
}
