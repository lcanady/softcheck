import { lookup, softcodeEngine } from "../engine/index.ts";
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

export interface BuildResult {
  directives: MuxDirective[];
  diagnostics: LintDiagnostic[];
  bundle: string;
  ok: boolean;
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
        trimmed.startsWith("@@") ||
        trimmed.startsWith("#") ||
        trimmed.startsWith("//")
      ) {
        continue;
      }
      startLine = i + 1;
    } else {
      // Inside a multi-line directive: skip blank lines and comments without
      // terminating `buf` (GMCCG / PennMUSH unformat style puts // and blank
      // lines inside &attr bodies).
      if (isBlockCommentStart) {
        if (!trimmed.endsWith("*/") || trimmed === "/*") {
          inBlockComment = true;
        }
        continue;
      }
      if (!trimmed || trimmed.startsWith("@@") || trimmed.startsWith("//")) {
        continue;
      }
      const isIndented = raw.startsWith(" ") || raw.startsWith("\t");
      const insideDelims =
        (buf.match(/\{/g) ?? []).length > (buf.match(/\}/g) ?? []).length ||
        (buf.match(/\(/g) ?? []).length > (buf.match(/\)/g) ?? []).length ||
        (buf.match(/\[/g) ?? []).length > (buf.match(/\]/g) ?? []).length;
      const startsNewDirective =
        !insideDelims &&
        (trimmed.startsWith("&") ||
          /^@(create|dig|set|parent|zone)\b/i.test(trimmed));
      if (
        !buf.endsWith("\x00CONT") &&
        (!isIndented || startsNewDirective)
      ) {
        const finalized = buf.replace(/\x00CONT$/, "").trim();
        if (finalized) logicalLines.push({ text: finalized, line: startLine });
        buf = "";
        i--; // reprocess this line as a fresh directive
        continue;
      }
    }

    if (buf.endsWith("\x00CONT")) {
      buf = buf.slice(0, -5);
    }

    if (raw.endsWith("\\")) {
      const part = (buf ? trimmed : raw).slice(0, -1).trimEnd();
      buf += part + "\x00CONT";
    } else {
      buf += buf ? " " + trimmed : trimmed;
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
    for (const k of map.keys()) known.add(k.toLowerCase());
  }
  return known;
}

/**
 * Lint a softcode expression for unbalanced delimiters (`[]`, `{}`, `()`)
 * and unknown function names.
 */
export function lintSoftcode(
  code: string,
  meta?: { line?: number; attr?: string },
): LintDiagnostic[] {
  const diags: LintDiagnostic[] = [];
  const stack: string[] = [];
  const pairs: Record<string, string> = { "[": "]", "{": "}", "(": ")" };
  const closeToOpen: Record<string, string> = { "]": "[", "}": "{", ")": "(" };

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "\\" || ch === "%") {
      i++; // skip escaped char / substitution code
      continue;
    }
    if (ch in pairs) {
      stack.push(ch);
    } else if (ch in closeToOpen) {
      // Allow numbered list prose like "1) ..." when no "(" is open.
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

  // Check function calls inside [...] or at top-level
  const known = getKnownFunctions();
  const fnRe = /(?:^|[\[({,\s;])([a-zA-Z_][a-zA-Z0-9_]*)\(/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(code)) !== null) {
    const fnName = m[1].toLowerCase();
    if (!known.has(fnName) && !lookup(fnName)) {
      diags.push({
        severity: "warning",
        message: `Unknown softcode function '${m[1]}()'`,
        ...meta,
      });
    }
  }

  return diags;
}

/**
 * Compile/build a `.mux` softcode script: parse, lint, and emit a clean bundle.
 */
export function buildSoftcode(source: string): BuildResult {
  const directives = parseMuxScript(source);
  const diagnostics: LintDiagnostic[] = [];
  const bundleLines: string[] = [];

  for (const d of directives) {
    if (d.kind === "attr") {
      // For $pattern:body attributes, lint the body after the first `:`
      let bodyToLint = d.value;
      if (d.attr.startsWith("$") || d.attr.startsWith("^")) {
        const colon = d.value.indexOf(":");
        if (colon !== -1) bodyToLint = d.value.slice(colon + 1);
      }
      diagnostics.push(
        ...lintSoftcode(bodyToLint, { line: d.line, attr: d.attr }),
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
      // Support MUX `&CMD obj=$pattern:body` syntax where `$pattern:` is in value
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

  return built;
}
