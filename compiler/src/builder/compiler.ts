import {
  isPureFixtureFunction,
  lookup,
  softcodeEngine,
} from "../engine/index.ts";
import type { SoftcodeWorld } from "../fixture/index.ts";

export type MuxDirective =
  | { kind: "create"; name: string; line: number }
  | { kind: "dig"; name: string; line: number }
  | { kind: "set"; target: string; flag: string; line: number }
  | { kind: "parent"; target: string; parent: string; line: number }
  | { kind: "zone"; target: string; zone: string; line: number }
  | { kind: "attr"; attr: string; target: string; value: string; line: number }
  | { kind: "command"; raw: string; line: number };

export interface LintDiagnostic {
  severity: "error" | "warning";
  message: string;
  line?: number;
  attr?: string;
}

export interface LintOptions {
  /**
   * Extra function names to treat as known (e.g. from a fixtures file):
   * builtins of the target server or game @functions defined elsewhere.
   */
  knownFunctions?: Iterable<string>;
}

export interface BuildResult {
  directives: MuxDirective[];
  diagnostics: LintDiagnostic[];
  bundle: string;
  ok: boolean;
}

/** `@@ text` is a comment line; `@@( ... )` is MUX's null function, i.e. code. */
function isAtAtComment(trimmed: string): boolean {
  return trimmed.startsWith("@@") && !trimmed.startsWith("@@(");
}

/**
 * Parse a TinyMUX/PennMUSH-style `.mux` / `.mush` / `.txt` source script into
 * directives. Supports `@@`, `#`, `//` line comments, C-style block
 * comments, `\` line continuations, and indented multi-line continuations.
 */
export function parseMuxScript(source: string): MuxDirective[] {
  const rawLines = source.split(/\r?\n/);
  const logicalLines: Array<{ text: string; line: number }> = [];

  let buf = "";
  let startLine = 1;
  let inBlockComment = false;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = raw.trim();

    if (inBlockComment) {
      if (trimmed.includes("*/")) {
        inBlockComment = false;
      }
      continue;
    }

    const isBlockCommentStart =
      trimmed === "/*" ||
      trimmed.startsWith("/* ") ||
      trimmed.startsWith("/*\t") ||
      trimmed.startsWith("/**");

    if (!buf) {
      if (isBlockCommentStart) {
        if (!trimmed.endsWith("*/") || trimmed === "/*") {
          inBlockComment = true;
        }
        continue;
      }
      if (
        !trimmed ||
        isAtAtComment(trimmed) ||
        trimmed.startsWith("#") ||
        trimmed.startsWith("//")
      ) {
        continue;
      }
      startLine = i + 1;
    } else {
      if (isBlockCommentStart) {
        if (!trimmed.endsWith("*/") || trimmed === "/*") {
          inBlockComment = true;
        }
        continue;
      }
      if (!trimmed || isAtAtComment(trimmed) || trimmed.startsWith("//")) {
        continue;
      }
      const isIndented = raw.startsWith(" ") || raw.startsWith("\t");
      const insideDelims =
        (buf.match(/\{/g) ?? []).length > (buf.match(/\}/g) ?? []).length ||
        (buf.match(/\(/g) ?? []).length > (buf.match(/\)/g) ?? []).length ||
        (buf.match(/\[/g) ?? []).length > (buf.match(/\]/g) ?? []).length;
      // An indented @-command under an `&attr obj=` line is part of that
      // attribute's value (action lists), not a new directive.
      const indentOf = (l: string) => l.length - l.trimStart().length;
      const insideAttrValue = buf.startsWith("&") &&
        indentOf(raw) > indentOf(rawLines[startLine - 1] ?? "");
      const startsNewDirective =
        !insideDelims &&
        (trimmed.startsWith("&") ||
          (!insideAttrValue &&
            /^@(create|dig|set|parent|zone|edit|mvattr|force)\b/i.test(trimmed)));
      if (
        !buf.endsWith("\x00CONT") &&
        (!isIndented || startsNewDirective)
      ) {
        const finalized = buf.replace(/\x00CONT$/, "").trim();
        if (finalized) logicalLines.push({ text: finalized, line: startLine });
        buf = "";
        i--;
        continue;
      }
    }

    const afterBackslash = buf.endsWith("\x00CONT");
    if (afterBackslash) {
      buf = buf.slice(0, -5);
    }

    if (raw.endsWith("\\")) {
      const part = (buf ? trimmed : raw).slice(0, -1).trimEnd();
      buf += part + "\x00CONT";
    } else {
      // Indented continuations join directly: only a trailing space on the
      // previous line separates them (Thenomain/GMCCG convention).
      // An explicit `\` continuation still joins with one space.
      buf += afterBackslash && buf
        ? " " + trimmed
        : raw.replace(/\r$/, "").trimStart();
    }
  }
  if (buf.replace(/\x00CONT$/, "").trim()) {
    logicalLines.push({
      text: buf.replace(/\x00CONT$/, "").trim(),
      line: startLine,
    });
  }

  const directives: MuxDirective[] = [];
  for (const { text, line } of logicalLines) {
    if (text.startsWith("&")) {
      const eq = text.indexOf("=");
      if (eq !== -1) {
        const lhs = text.slice(1, eq).trim();
        const value = text.slice(eq + 1);
        const sp = lhs.search(/\s+/);
        if (sp !== -1) {
          const attr = lhs.slice(0, sp).trim();
          const target = lhs.slice(sp + 1).trim();
          directives.push({ kind: "attr", attr, target, value, line });
          continue;
        }
      }
    }

    const low = text.toLowerCase();
    if (low.startsWith("@create ")) {
      const name = text.slice(8).split("=")[0].trim();
      directives.push({ kind: "create", name, line });
    } else if (low.startsWith("@dig ")) {
      const name = text.slice(5).split("=")[0].trim();
      directives.push({ kind: "dig", name, line });
    } else if (low.startsWith("@set ")) {
      const eq = text.indexOf("=", 5);
      if (eq !== -1) {
        directives.push({
          kind: "set",
          target: text.slice(5, eq).trim(),
          flag: text.slice(eq + 1).trim(),
          line,
        });
      }
    } else if (low.startsWith("@parent ")) {
      const eq = text.indexOf("=", 8);
      if (eq !== -1) {
        directives.push({
          kind: "parent",
          target: text.slice(8, eq).trim(),
          parent: text.slice(eq + 1).trim(),
          line,
        });
      }
    } else if (low.startsWith("@zone ")) {
      const eq = text.indexOf("=", 6);
      if (eq !== -1) {
        directives.push({
          kind: "zone",
          target: text.slice(6, eq).trim(),
          zone: text.slice(eq + 1).trim(),
          line,
        });
      }
    } else {
      directives.push({ kind: "command", raw: text, line });
    }
  }

  return directives;
}

function getKnownFunctions(): Set<string> {
  const known = new Set<string>();
  const map = (
    softcodeEngine as unknown as { functions?: Map<string, unknown> }
  ).functions;
  if (map) {
    for (const k of map.keys()) {
      // A world's fixture is not a builtin; don't let it hide lint warnings.
      if (!isPureFixtureFunction(k)) known.add(k.toLowerCase());
    }
  }
  return known;
}

const FN_CALL_RE = /(?:^|[\[({,\s;])([a-zA-Z_][a-zA-Z0-9_]*)\(/g;

function softcodeBodies(source: string): string[] {
  const out: string[] = [];
  for (const d of parseMuxScript(source)) {
    if (d.kind !== "attr") continue;
    let body = d.value;
    if (d.attr.startsWith("$") || d.attr.startsWith("^")) {
      const colon = d.value.indexOf(":");
      if (colon !== -1) body = d.value.slice(colon + 1);
    }
    out.push(body);
  }
  return out;
}

/**
 * List the distinct function names (lowercased, sorted) called in a `.mux`
 * script that the engine doesn't know and `opts.knownFunctions` doesn't cover.
 */
export function findUnknownFunctions(
  source: string,
  opts: LintOptions = {},
): string[] {
  const known = getKnownFunctions();
  for (const k of opts.knownFunctions ?? []) known.add(k.toLowerCase());
  const found = new Set<string>();
  for (const body of softcodeBodies(source)) {
    for (const m of body.matchAll(FN_CALL_RE)) {
      const fn = m[1].toLowerCase();
      if (!known.has(fn) && !lookup(fn)) found.add(fn);
    }
  }
  return [...found].sort();
}

/**
 * Lint a softcode expression for unbalanced delimiters (`[]`, `{}`, `()`)
 * and unknown function names.
 */
export function lintSoftcode(
  code: string,
  meta?: { line?: number; attr?: string },
  opts: LintOptions = {},
): LintDiagnostic[] {
  const diags: LintDiagnostic[] = [];
  const stack: string[] = [];
  const pairs: Record<string, string> = { "[": "]", "{": "}", "(": ")" };
  const closeToOpen: Record<string, string> = { "]": "[", "}": "{", ")": "(" };

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "\\" || ch === "%") {
      i++;
      continue;
    }
    if (ch in pairs) {
      stack.push(ch);
    } else if (ch in closeToOpen) {
      if (ch === ")" && stack.length === 0 && i > 0 && /\d/.test(code[i - 1])) {
        continue;
      }
      const expected = closeToOpen[ch];
      const top = stack.pop();
      if (top !== expected) {
        diags.push({
          severity: "error",
          message: `Unbalanced delimiter '${ch}' at offset ${i}`,
          ...meta,
        });
      }
    }
  }

  if (stack.length > 0) {
    diags.push({
      severity: "error",
      message: `Unclosed delimiter(s): ${stack.join(" ")}`,
      ...meta,
    });
  }

  const known = getKnownFunctions();
  for (const k of opts.knownFunctions ?? []) known.add(k.toLowerCase());
  for (const m of code.matchAll(FN_CALL_RE)) {
    const fnName = m[1].toLowerCase();
    if (!known.has(fnName) && !lookup(fnName)) {
      diags.push({
        severity: "warning",
        message: `Unknown softcode function '${m[1]}()' ` +
          `(declare it in softcheck.fixtures.json if the server provides it)`,
        ...meta,
      });
    }
  }

  return diags;
}

/**
 * Compile/build a `.mux` softcode script: parse, lint, and emit a clean bundle.
 */
export function buildSoftcode(
  source: string,
  opts: LintOptions = {},
): BuildResult {
  const directives = parseMuxScript(source);
  const diagnostics: LintDiagnostic[] = [];
  const bundleLines: string[] = [];

  for (const d of directives) {
    if (d.kind === "attr") {
      let bodyToLint = d.value;
      if (d.attr.startsWith("$") || d.attr.startsWith("^")) {
        const colon = d.value.indexOf(":");
        if (colon !== -1) bodyToLint = d.value.slice(colon + 1);
      }
      diagnostics.push(
        ...lintSoftcode(bodyToLint, { line: d.line, attr: d.attr }, opts),
      );
      bundleLines.push(`&${d.attr} ${d.target}=${d.value}`);
    } else if (d.kind === "create") {
      bundleLines.push(`@create ${d.name}`);
    } else if (d.kind === "dig") {
      bundleLines.push(`@dig ${d.name}`);
    } else if (d.kind === "set") {
      bundleLines.push(`@set ${d.target}=${d.flag}`);
    } else if (d.kind === "parent") {
      bundleLines.push(`@parent ${d.target}=${d.parent}`);
    } else if (d.kind === "zone") {
      bundleLines.push(`@zone ${d.target}=${d.zone}`);
    } else {
      bundleLines.push(d.raw);
    }
  }

  const ok = !diagnostics.some((d) => d.severity === "error");
  return {
    directives,
    diagnostics,
    bundle: bundleLines.join("\n"),
    ok,
  };
}

/**
 * Load a `.mux` script into a `SoftcodeWorld` fixture so its objects and
 * attributes can be unit-tested immediately.
 */
export function loadMuxIntoWorld(
  world: SoftcodeWorld,
  source: string,
  opts: { defaultLocation?: string } = {},
): BuildResult {
  const built = buildSoftcode(source);
  const ensureObj = (ref: string) => {
    const existing = world.getObject(ref);
    if (existing) return existing;
    return world.thing(ref.replace(/^#/, ""), {
      location: opts.defaultLocation,
    });
  };

  for (const d of built.directives) {
    if (d.kind === "create") {
      if (!world.getObject(d.name)) {
        world.thing(d.name, { location: opts.defaultLocation });
      }
    } else if (d.kind === "dig") {
      if (!world.getObject(d.name)) {
        world.room(d.name);
      }
    } else if (d.kind === "set") {
      const obj = ensureObj(d.target);
      if (d.flag.startsWith("!")) {
        world.clearFlag(obj.id, d.flag.slice(1));
      } else {
        world.setFlag(obj.id, d.flag);
      }
    } else if (d.kind === "parent") {
      const obj = ensureObj(d.target);
      const parent = ensureObj(d.parent);
      obj.state.parent = parent.id;
    } else if (d.kind === "zone") {
      const obj = ensureObj(d.target);
      const zone = ensureObj(d.zone);
      obj.state.zone = zone.id;
    } else if (d.kind === "attr") {
      const obj = ensureObj(d.target);
      let attrName = d.attr;
      let attrVal = d.value;
      if (!attrName.startsWith("$") && attrVal.startsWith("$")) {
        const colon = attrVal.indexOf(":");
        if (colon !== -1) {
          attrName = `${attrVal.slice(0, colon)}/${attrName}`;
          attrVal = attrVal.slice(colon + 1);
        }
      }
      world.setAttr(obj.id, attrName, attrVal);
    }
  }

  // Second pass: apply @edit / @mvattr / @force after objects & attrs exist.
  // @edit/@mvattr are applied synchronously via local attrs. @force is applied
  // only when the forced body is itself @edit/@mvattr (sync-safe); other
  // @force forms run at runtime via SoftcodeWorld.executeBuiltinAtCmd.
  for (const d of built.directives) {
    if (d.kind !== "command") continue;
    applyLoadMuxCommand(world, d.raw, ensureObj);
  }

  return built;
}

function localAttrValue(
  world: SoftcodeWorld,
  ref: string,
  attrName: string,
): string | null {
  const obj = world.getObject(ref);
  if (!obj) return null;
  const attrs = (obj.state?.attributes as Array<{ name: string; value: string }> | undefined) ??
    [];
  const want = attrName.toUpperCase();
  const hit = attrs.find((a) => a.name.toUpperCase() === want);
  return hit ? hit.value : null;
}

function applyLoadMuxCommand(
  world: SoftcodeWorld,
  raw: string,
  ensureObj: (ref: string) => { id: string },
): void {
  const trimmed = raw.trim();
  const spaceIdx = trimmed.search(/\s/);
  const head = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx))
    .toLowerCase();
  const base = head.split("/")[0];
  const body = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);

  if (base === "@edit") {
    const eq = body.indexOf("=");
    if (eq === -1) return;
    const spec = body.slice(0, eq).trim();
    const repl = body.slice(eq + 1);
    const slash = spec.indexOf("/");
    if (slash === -1) return;
    const objRef = spec.slice(0, slash).trim();
    const attrName = spec.slice(slash + 1).trim();
    const comma = repl.indexOf(",");
    if (comma === -1) return;
    const from = repl.slice(0, comma);
    const to = repl.slice(comma + 1);
    const obj = ensureObj(objRef);
    const cur = localAttrValue(world, obj.id, attrName);
    if (cur === null) return;
    world.setAttr(obj.id, attrName, cur.split(from).join(to));
  } else if (base === "@mvattr") {
    const eq = body.indexOf("=");
    if (eq === -1) return;
    const spec = body.slice(0, eq).trim();
    const newName = body.slice(eq + 1).trim();
    const slash = spec.indexOf("/");
    if (slash === -1) return;
    const objRef = spec.slice(0, slash).trim();
    const oldName = spec.slice(slash + 1).trim();
    if (!newName) return;
    const obj = ensureObj(objRef);
    const val = localAttrValue(world, obj.id, oldName);
    if (val === null) return;
    world.setAttr(obj.id, newName, val);
    world.clearAttr(obj.id, oldName);
  } else if (base === "@force") {
    const eq = body.indexOf("=");
    if (eq === -1) return;
    const forced = body.slice(eq + 1).trim();
    const low = forced.toLowerCase();
    // Only apply nested @edit/@mvattr at load time (sync-safe).
    if (low.startsWith("@edit ") || low.startsWith("@mvattr ")) {
      applyLoadMuxCommand(world, forced, ensureObj);
    }
  }
}

export interface MegaInstallerOptions {
  installerName?: string;
  progressLabel?: string;
}

/**
 * Compose one or more subsystem `.mux` sources into a single mega-installer
 * package. Subsystem directives are merged as-is (static @create / &attrs).
 * A wrapper object gains &INSTALL that:
 *   1. @set me=quiet (via set() → atcmd)
 *   2. think() progress at 0%, 25%, 50%, 75%, 100%
 *   3. @set me=!quiet
 * plus `$install` → u(me/INSTALL).
 */
export function buildMegaInstaller(
  systems: string[],
  opts: MegaInstallerOptions = {},
): BuildResult {
  const installerName = opts.installerName ?? "MegaInstaller";
  const label = opts.progressLabel ?? "Installing";
  const percents = [0, 25, 50, 75, 100] as const;
  const thinks = percents
    .map((p) => `[think(${label}... ${p}%%)]`) // %% is a literal %; a bare %) would escape the paren
    .join("");
  const installBody =
    `[null(set(me,quiet))]${thinks}[null(set(me,!quiet))]`;

  const installerBlock = [
    `@@ Mega installer wrapper`,
    `@create ${installerName}`,
    `@set ${installerName}=SAFE`,
    `&INSTALL ${installerName}=${installBody}`,
    `&CMD_INSTALL ${installerName}=$install:u(me/INSTALL)`,
  ].join("\n");

  const merged = [...systems, installerBlock].filter((s) => s.trim()).join(
    "\n\n",
  );
  return buildSoftcode(merged);
}
