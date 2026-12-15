import { dirname, resolve, SEPARATOR } from "@std/path";
import {
  applyFixtures,
  buildSoftcode,
  DEFAULT_FIXTURES_FILE,
  fixtureFunctionNames,
  readFixtureFile,
  scaffoldFixtures,
} from "./builder/index.ts";
import type { FixtureSpec } from "./builder/index.ts";
import { addDefaultWorldSetup } from "./fixture/index.ts";
import { compileJs } from "./js/index.ts";
import { runSuites, setCliRunnerMode } from "./test/index.ts";

/**
 * Resolve a user-supplied path under an allowed workspace root (default: cwd).
 * Rejects path traversal and absolute paths that escape the root.
 */
export function resolveSafePath(userPath: string, cwd?: string): string {
  const root = resolve(cwd ?? Deno.cwd());
  const target = resolve(root, userPath);
  const rootPrefix = root.endsWith(SEPARATOR) ? root : root + SEPARATOR;
  if (target !== root && !target.startsWith(rootPrefix)) {
    throw new Error(
      `Path escapes allowed workspace root (${root}): ${userPath}`,
    );
  }
  return target;
}

/**
 * Resolve a CLI test-import path under the workspace root and allowlist
 * .ts / .test.ts extensions (reject traversal and non-ts targets).
 */
export function resolveSafeTestImport(userPath: string, cwd?: string): string {
  const target = resolveSafePath(userPath, cwd);
  const base = target.split(/[/\\]/).pop() ?? target;
  if (!(base.endsWith(".test.ts") || base.endsWith(".ts"))) {
    throw new Error(
      `Test import rejects non-.ts/.test.ts extension: ${userPath}`,
    );
  }
  return target;
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/** Pull `--name value` out of an arg list; returns [value, remaining]. */
function takeFlag(args: string[], name: string): [string | undefined, string[]] {
  const i = args.indexOf(name);
  if (i === -1) return [undefined, args];
  const value = args[i + 1];
  if (!value || value.startsWith("--")) {
    console.error(`Missing value for ${name}`);
    Deno.exit(1);
  }
  return [value, [...args.slice(0, i), ...args.slice(i + 2)]];
}

/**
 * Resolve the fixtures spec: an explicit `--fixtures <file>`, else the first
 * `softcheck.fixtures.json` found next to an input file or in the cwd.
 * `--no-fixtures` disables discovery.
 */
async function resolveFixtures(
  explicit: string | undefined,
  inputs: string[],
  disabled: boolean,
): Promise<{ spec: FixtureSpec; path: string } | null> {
  if (explicit) {
    const path = resolveSafePath(explicit);
    return { spec: await readFixtureFile(path), path };
  }
  if (disabled) return null;
  const candidates = [
    ...inputs.map((f) => resolve(dirname(f), DEFAULT_FIXTURES_FILE)),
    resolve(Deno.cwd(), DEFAULT_FIXTURES_FILE),
  ];
  for (const c of candidates) {
    if (await exists(c)) return { spec: await readFixtureFile(c), path: c };
  }
  return null;
}

function printHelp(): void {
  console.log(`softcode-compiler CLI

Usage:
  deno task cli build <file.mux> [--out <bundle.mux>]
  deno task cli lint  <file.mux>
  deno task cli test  <file.test.ts...>
  deno task cli fixtures <file.mux...> [--out softcheck.fixtures.json]

Fixtures (stand-ins for functions/commands the target server provides):
  --fixtures <file>   use this fixtures JSON for lint/build/test
  --no-fixtures       skip auto-discovery of ${DEFAULT_FIXTURES_FILE}
                      (otherwise found next to the input file or in the cwd)

  "fixtures" scans sources for unknown functions and writes/merges a skeleton
  (default: print to stdout). Existing entries are kept; new ones are null
  stubs listed under "$todo" for the harness to fill in.

  deno task cli check <files.ts...>   type-check + compile + lint softjs files, one line each
  deno task cli js    <file.ts|file.js> [--out <file.mux>] [--no-check]
                      compile softjs to softcode (.ts files are type-checked first)
`);
}

async function main(): Promise<void> {
  const [cmd, ...argv] = Deno.args;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  const noFixtures = argv.includes("--no-fixtures");
  const [fixturesFlag, flaglessArgs] = takeFlag(
    argv.filter((a) => a !== "--no-fixtures"),
    "--fixtures",
  );
  let rest = flaglessArgs;

  if (cmd === "fixtures") {
    let outFlag: string | undefined;
    [outFlag, rest] = takeFlag(rest, "--out");
    if (rest.length === 0) {
      console.error("Provide one or more .mux source files");
      Deno.exit(1);
    }
    const sources: string[] = [];
    for (const f of rest) {
      sources.push(await Deno.readTextFile(resolveSafePath(f)));
    }
    const outPath = outFlag ? resolveSafePath(outFlag) : undefined;
    let existing: FixtureSpec = {};
    if (fixturesFlag) {
      existing = await readFixtureFile(resolveSafePath(fixturesFlag));
    } else if (outPath && await exists(outPath)) {
      existing = await readFixtureFile(outPath);
    }
    const spec = scaffoldFixtures(sources, existing);
    const json = JSON.stringify(spec, null, 2) + "\n";
    if (outPath) {
      await Deno.writeTextFile(outPath, json);
      console.log(
        `Wrote ${outFlag}: ${Object.keys(spec.functions ?? {}).length} ` +
          `function(s), ${spec.$todo?.length ?? 0} new to fill in`,
      );
    } else {
      console.log(json.trimEnd());
    }
    return;
  }

  if (cmd === "build" || cmd === "lint") {
    const file = rest[0];
    if (!file) {
      console.error("Missing input .mux file");
      Deno.exit(1);
    }
    let inputPath: string;
    try {
      inputPath = resolveSafePath(file);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      Deno.exit(1);
    }
    const source = await Deno.readTextFile(inputPath);
    let fixtures: Awaited<ReturnType<typeof resolveFixtures>>;
    try {
      fixtures = await resolveFixtures(fixturesFlag, [inputPath], noFixtures);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      Deno.exit(1);
    }
    if (fixtures) console.error(`Using fixtures: ${fixtures.path}`);
    const res = buildSoftcode(source, {
      knownFunctions: fixtures ? fixtureFunctionNames(fixtures.spec) : [],
    });
    for (const d of res.diagnostics) {
      const loc = d.line ? `:${d.line}` : "";
      const attr = d.attr ? ` (${d.attr})` : "";
      console.error(`[${d.severity.toUpperCase()}] ${file}${loc}${attr}: ${d.message}`);
    }
    if (!res.ok) Deno.exit(1);

    if (cmd === "build") {
      const outIdx = rest.indexOf("--out");
      if (outIdx !== -1 && rest[outIdx + 1]) {
        let outPath: string;
        try {
          outPath = resolveSafePath(rest[outIdx + 1]);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          Deno.exit(1);
        }
        await Deno.writeTextFile(outPath, res.bundle + "\n");
        console.log(`Built ${rest[outIdx + 1]} (${res.directives.length} directives)`);
      } else {
        console.log(res.bundle);
      }
    } else {
      console.log(`OK: ${res.directives.length} directives, ${res.diagnostics.length} diagnostics`);
    }
    return;
  }

  if (cmd === "check") {
    // Type-check, compile and lint softjs files; one line per file.
    if (!rest.length) {
      console.error("Provide one or more .ts/.js files");
      Deno.exit(1);
    }
    let failed = 0;
    for (const file of rest.filter((f) => !f.startsWith("--"))) {
      const problems: string[] = [];
      if (file.endsWith(".ts")) {
        const check = await new Deno.Command(Deno.execPath(), {
          args: ["check", "--quiet", resolve(file)],
          stdout: "piped",
          stderr: "piped",
        }).output();
        if (!check.success) {
          problems.push(new TextDecoder().decode(check.stderr).replace(/\x1b\[[0-9;]*m/g, "").trim());
        }
      }
      const res = compileJs(await Deno.readTextFile(resolve(file)), { file: file.split("/").pop() });
      for (const d of res.diagnostics) {
        problems.push(`[${d.severity.toUpperCase()}] ${file}:${d.line ?? 0}:${(d.column ?? 0) + 1}: ${d.message}`);
      }
      let attrs = 0;
      if (res.ok) {
        const built = buildSoftcode(res.mux);
        attrs = built.directives.length;
        for (const d of built.diagnostics) {
          problems.push(`[${d.severity.toUpperCase()}] ${file} compiled${d.attr ? ` (${d.attr})` : ""}: ${d.message}`);
        }
        if (!built.ok) res.ok = false;
      }
      const bad = !res.ok || problems.some((p) => !p.startsWith("[WARNING]"));
      if (bad) failed++;
      console.log(`${bad ? "FAIL" : "ok  "} ${file}${res.ok ? ` (${attrs} directives)` : ""}`);
      for (const p of problems) console.log("     " + p.split("\n").join("\n     "));
    }
    if (failed) Deno.exit(1);
    return;
  }

  if (cmd === "js") {
    const file = rest[0];
    if (!file) {
      console.error("Missing input .js file");
      Deno.exit(1);
    }
    // TypeScript sources are type-checked against softjs.d.ts first.
    if (file.endsWith(".ts") && !rest.includes("--no-check")) {
      const check = await new Deno.Command(Deno.execPath(), {
        args: ["check", "--quiet", resolve(file)],
        stdout: "inherit",
        stderr: "inherit",
      }).output();
      if (!check.success) {
        console.error(`[ERROR] ${file}: type check failed (use --no-check to compile anyway)`);
        Deno.exit(1);
      }
    }
    const source = await Deno.readTextFile(resolve(file));
    const res = compileJs(source, { file: file.split("/").pop() });
    for (const d of res.diagnostics) {
      const loc = d.line ? `:${d.line}:${(d.column ?? 0) + 1}` : "";
      console.error(`[${d.severity.toUpperCase()}] ${file}${loc}: ${d.message}`);
    }
    if (!res.ok) Deno.exit(1);
    // Lint what we produced with the softcode linter too.
    const built = buildSoftcode(res.mux);
    for (const d of built.diagnostics) {
      const attr = d.attr ? ` (${d.attr})` : "";
      console.error(`[${d.severity.toUpperCase()}] compiled${attr}: ${d.message}`);
    }
    const outIdx = rest.indexOf("--out");
    if (outIdx !== -1 && rest[outIdx + 1]) {
      // Single-file output is for trying things out; installable softcode comes from
      // `deno task softjs build`, which only writes after the softcheck tests pass.
      await Deno.writeTextFile(
        resolve(rest[outIdx + 1]),
        `@@ NOT VALIDATED: built without tests. Use \`deno task softjs build\` for anything you install.\n${res.mux}`,
      );
      console.log(`Compiled ${file} -> ${rest[outIdx + 1]} (not validated; use softjs build to test and install)`);
    } else {
      console.log(res.mux);
    }
    if (!built.ok) Deno.exit(1);
    return;
  }

  if (cmd === "test") {
    if (rest.length === 0) {
      console.error("Provide one or more test files");
      Deno.exit(1);
    }
    setCliRunnerMode(true);
    let fixtures: Awaited<ReturnType<typeof resolveFixtures>>;
    try {
      fixtures = await resolveFixtures(
        fixturesFlag,
        rest.map((f) => resolveSafePath(f)),
        noFixtures,
      );
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      Deno.exit(1);
    }
    if (fixtures) {
      const spec = fixtures.spec;
      addDefaultWorldSetup((w) => void applyFixtures(w, spec));
      console.error(`Using fixtures: ${fixtures.path}`);
    }
    for (const f of rest) {
      // endsWith .ts / .test.ts allowlist + workspace root via resolveSafeTestImport
      let importPath: string;
      try {
        importPath = resolveSafeTestImport(f);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        Deno.exit(1);
      }
      await import(`file://${importPath}`);
    }
    const report = await runSuites();
    if (report.failed > 0) Deno.exit(1);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  Deno.exit(1);
}

if (import.meta.main) {
  await main();
}
