/**
 * softjs project CLI.
 *
 *   deno task softjs build  [softjs.config.ts]      compile, check, run the tests, write install/upgrade/sql/build files
 *   deno task softjs push   [softjs.config.ts]      build, then send install or upgrade to a MUX
 *   deno task softjs watch  [softjs.config.ts] [--push]   rebuild (and push) on every save
 *   deno task softjs lock   "softjs-lock A=#1|B=#2"  save the dbrefs an install printed
 *   deno task softjs where  <Object/ATTR>           which TypeScript line made an attribute
 *   deno task softjs targets                        list server profiles
 *
 * push/watch --push read SOFTJS_HOST (default localhost), SOFTJS_PORT (4201),
 * SOFTJS_USER and SOFTJS_PASS from the environment.
 */
import { buildSoftcode } from "../builder/index.ts";
import { TARGETS } from "./compile.ts";
import {
  compileProject,
  parseLockLine,
  readProject,
  upgradeScript,
  whereFrom,
} from "./project.ts";
import type { BuildManifest, LockFile, ProjectConfig, ProjectResult, TestRecord } from "./project.ts";
import { pushLines } from "./push.ts";

const USAGE = `softjs: build TypeScript softcode projects

  build  [config]            type-check + compile + lint + run the softcheck tests; only then
                             write <out>/<name>.install.mux, .upgrade.mux (changes since the
                             last build), .sql, .build.json. Every $-command needs a test.
  push   [config]            build, then send the install (first time) or upgrade to a MUX
  watch  [config] [--push]   rebuild on every save (and push)
  lock   "<softjs-lock line>"   save dbrefs printed by an install (softjs.lock.json)
  where  <Object/ATTR>       the TypeScript line behind a generated attribute
  targets                    server profiles

config defaults to ./softjs.config.ts:
  export default { name: "bbs", entries: ["js/bbs.ts"], tests: ["tests/bbs.test.ts"], out: "dist" };
push reads SOFTJS_HOST, SOFTJS_PORT, SOFTJS_USER, SOFTJS_PASS.`;

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "." : p.slice(0, i) || "/";
}

async function loadConfig(path = "softjs.config.ts"): Promise<{ config: ProjectConfig; root: string }> {
  const abs = path.startsWith("/") ? path : `${Deno.cwd()}/${path}`;
  const mod = await import(`file://${abs}`);
  const config = (mod.default ?? mod.config) as ProjectConfig;
  if (!config?.name || !Array.isArray(config.entries)) {
    throw new Error(`${path} must export default { name, entries: [...], tests: [...], out?, target? }`);
  }
  return { config, root: dirOf(abs) };
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } catch {
    return null;
  }
}

async function typeCheck(files: string[]): Promise<string[]> {
  const problems: string[] = [];
  // One file per run: projects declare global MuxAttrs per file. The compiler's
  // deno.json maps the GitHub URLs in source files to this checkout, so the
  // types always match the compiler doing the build (and no network is needed).
  for (const f of files.filter((f) => f.endsWith(".ts"))) {
    const res = await new Deno.Command(Deno.execPath(), { args: ["check", "--quiet", "--config", COMPILER_CONFIG, f], stdout: "piped", stderr: "piped" })
      .output();
    if (!res.success) problems.push(new TextDecoder().decode(res.stderr).replace(/\x1b\[[0-9;]*m/g, "").trim());
  }
  return problems;
}

/** The softcheck compiler's deno.json, so test files resolve its imports. */
const COMPILER_CONFIG = new URL("../../deno.json", import.meta.url).pathname;

/** First word of each $-command the build makes (for "+bbpost <wildcards>" it is "+bbpost"). */
export function commandWords(res: ProjectResult): Map<string, string> {
  const words = new Map<string, string>();
  for (const path of res.order) {
    for (const line of (res.files[path]?.mux ?? "").split("\n")) {
      const m = line.match(/^&(\S+) [^=]+=\$([^:]+):/);
      if (!m) continue;
      const word = m[2].trim().split(/[ *?=]/)[0].toLowerCase();
      if (word) words.set(word, m[1]);
    }
  }
  return words;
}

/** Commands no test file mentions. */
export function untestedCommands(res: ProjectResult, testText: string): string[] {
  const text = testText.toLowerCase();
  const missing: string[] = [];
  for (const [word, attr] of commandWords(res)) {
    const re = new RegExp(`(^|[^a-z0-9_+/@-])${word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}($|[^a-z0-9_-])`);
    if (!re.test(text)) missing.push(`${word} (${attr})`);
  }
  return missing;
}

async function runTests(config: ProjectConfig, root: string, res: ProjectResult): Promise<TestRecord | string[]> {
  const files = config.tests ?? [];
  if (!files.length) {
    return [`no tests: add tests: ["tests/<name>.test.ts"] to softjs.config.ts (softcode is only built once softcheck has tested it)`];
  }
  let text = "";
  for (const f of files) {
    try {
      text += await Deno.readTextFile(`${root}/${f}`) + "\n";
    } catch {
      return [`test file ${f} not found`];
    }
  }
  const missing = untestedCommands(res, text);
  if (missing.length) return missing.map((m) => `no test runs ${m}; add one to ${files.join(" or ")}`);
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["test", "--config", COMPILER_CONFIG, "--allow-all", "--no-check", ...files],
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const log = (new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)).replace(/\x1b\[[0-9;]*m/g, "");
  const sum = log.match(/(ok|FAILED) \| (\d+) passed(?: \((\d+) steps?\))? \| (\d+) failed/);
  if (!out.success || !sum || Number(sum[4]) > 0) {
    const fails = log.split("\n").filter((l) => /FAILED|=> |error:|AssertionError|Error:/.test(l)).slice(0, 40);
    return [`softcheck tests failed (${files.join(", ")}):`, ...(fails.length ? fails : log.trim().split("\n").slice(-30))];
  }
  return { files, passed: Number(sum[2]), steps: Number(sum[3] ?? 0), at: new Date().toISOString() };
}

interface Built {
  res: ProjectResult;
  outDir: string;
  config: ProjectConfig;
  root: string;
  previous: BuildManifest | null;
}

async function build(configPath?: string, opts: { quiet?: boolean } = {}): Promise<Built | null> {
  const { config, root } = await loadConfig(configPath);
  // Relative paths when building from the project folder keep machine paths out of the output.
  const files = await readProject(config.entries, root === Deno.cwd() ? "." : root);
  const own = Object.keys(files).filter((f) => f !== "softjs/std");
  const typeProblems = await typeCheck(own);
  const res = compileProject(files, { name: config.name, target: config.target });
  const rel = (f: string) => f.startsWith(root + "/") ? f.slice(root.length + 1) : f;
  let errors = typeProblems.length;
  for (const p of typeProblems) console.log(p);
  for (const d of res.diagnostics) {
    if (d.severity === "error") errors++;
    console.log(`[${d.severity.toUpperCase()}] ${rel(d.file)}:${d.line ?? 0}:${(d.column ?? 0) + 1}: ${d.message}`);
  }
  // The generated softcode goes through softcheck's own linter too.
  for (const path of res.order) {
    const r = res.files[path];
    if (!r?.ok) continue;
    const linted = buildSoftcode(r.mux);
    for (const d of linted.diagnostics) {
      if (d.severity === "error") errors++;
      console.log(`[${d.severity.toUpperCase()}] ${rel(path)} compiled${d.attr ? ` (${d.attr})` : ""}: ${d.message}`);
    }
  }
  if (errors || !res.ok) {
    console.log(`FAIL ${config.name}: ${errors} error(s)`);
    return null;
  }
  // Nothing is written until softcheck has run the project's tests.
  const tested = await runTests(config, root, res);
  if (Array.isArray(tested)) {
    for (const p of tested) console.log(`[TEST] ${p}`);
    console.log(`FAIL ${config.name}: not validated by softcheck tests; nothing written`);
    return null;
  }
  res.manifest.tested = tested;
  const stamp = `@@ Validated by softcheck: ${tested.passed} test(s), ${tested.steps} step(s) in ${tested.files.join(", ")} at ${tested.at}\n`;
  res.install = stamp + res.install;
  const outDir = `${root}/${config.out ?? "dist"}`;
  await Deno.mkdir(outDir, { recursive: true });
  const base = `${outDir}/${config.name}`;
  const previous = await readJson<BuildManifest>(`${base}.build.json`);
  const lock = (await readJson<LockFile>(`${root}/softjs.lock.json`)) ?? { objects: {} };
  await Deno.writeTextFile(`${base}.install.mux`, res.install);
  await Deno.writeTextFile(`${base}.upgrade.mux`, stamp + upgradeScript(previous, res.manifest, lock));
  if (res.sql) await Deno.writeTextFile(`${base}.sql`, res.sql);
  // Source paths relative to the project, so the manifest is the same on every machine.
  res.manifest.sourceMap = res.manifest.sourceMap.map((e) => ({ ...e, file: e.file && rel(e.file) }));
  await Deno.writeTextFile(`${base}.build.json`, JSON.stringify(res.manifest, null, 1) + "\n");
  for (const path of res.order) {
    const r = res.files[path];
    if (r) await Deno.writeTextFile(`${outDir}/${path.split("/").pop()!.replace(/\.[jt]s$/, "")}.mux`, r.mux);
  }
  const attrs = res.manifest.objects.reduce((n, o) => n + o.attrs.length, 0);
  if (!opts.quiet) {
    console.log(
      `ok   ${config.name}: ${res.manifest.objects.length} object(s), ${attrs} attribute(s), ${res.manifest.tables.length} table(s), tests ${tested.passed} passed (${tested.steps} steps) -> ${
        rel(outDir)
      }/`,
    );
  }
  return { res, outDir, config, root, previous };
}

async function push(b: Built) {
  if (!b.res.manifest.tested) throw new Error("refusing to push a build softcheck has not tested");
  const env = (k: string, d?: string) => Deno.env.get(k) ?? d;
  const user = env("SOFTJS_USER"), password = env("SOFTJS_PASS");
  if (!user || !password) throw new Error("Set SOFTJS_USER and SOFTJS_PASS (a wizard character) to push.");
  const lockPath = `${b.root}/softjs.lock.json`;
  const lock = (await readJson<LockFile>(lockPath)) ?? { objects: {} };
  const pushedPath = `${b.outDir}/.${b.config.name}.pushed.json`;
  const pushed = await readJson<BuildManifest>(pushedPath);
  const known = b.res.manifest.objects.every((o) => lock.objects[o.name]);
  const script = pushed && known ? upgradeScript(pushed, b.res.manifest, lock) : upgradeScript(
    // Objects already in the lock file are upgraded; the rest are created.
    pushed && Object.keys(lock.objects).length ? pushed : null,
    b.res.manifest,
    lock,
  );
  const lines = script.split("\n");
  const sent = lines.filter((l) => l.trim() && !l.startsWith("@@")).length;
  if (!sent) {
    console.log("push: nothing changed");
    return;
  }
  const res = await pushLines({
    host: env("SOFTJS_HOST", "localhost")!,
    port: Number(env("SOFTJS_PORT", "4201")),
    user,
    password,
    lines,
  });
  if (res.lockLine) {
    parseLockLine(res.lockLine, lock);
    await Deno.writeTextFile(lockPath, JSON.stringify(lock, null, 2) + "\n");
  }
  for (const p of res.problems) console.log(`[SERVER] ${p}`);
  if (res.ok) {
    await Deno.writeTextFile(pushedPath, JSON.stringify(b.res.manifest) + "\n");
    console.log(`push: sent ${sent} command(s)${res.lockLine ? "; saved dbrefs to softjs.lock.json" : ""}`);
  } else {
    console.log(`push: FAILED (${res.problems.length ? "server complained" : "no end marker; is the server up?"})`);
  }
}

async function watch(configPath: string | undefined, doPush: boolean) {
  const first = await build(configPath);
  if (first && doPush) await push(first);
  const files = first ? Object.keys(first.res.files) : [];
  const dirs = [...new Set((files.length ? files : ["."]).map(dirOf))].filter((d) => d !== "softjs");
  console.log(`watching ${dirs.join(", ")} (Ctrl-C to stop)`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  for await (const ev of Deno.watchFs(dirs)) {
    if (!ev.paths.some((p) => /\.(ts|js)$/.test(p))) continue;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const b = await build(configPath, { quiet: false });
      if (b && doPush) await push(b).catch((e) => console.log(`push: ${e.message}`));
    }, 300);
  }
}

if (import.meta.main) {
  const [cmd, ...rest] = Deno.args;
  const config = rest.find((a) => !a.startsWith("--"));
  try {
    switch (cmd) {
      case "build": {
        const b = await build(config);
        if (!b) Deno.exit(1);
        break;
      }
      case "push": {
        const b = await build(config);
        if (!b) Deno.exit(1);
        await push(b);
        break;
      }
      case "watch":
        await watch(config, rest.includes("--push"));
        break;
      case "lock": {
        if (!rest.length) throw new Error('Paste the line the install printed: softjs lock "softjs-lock A=#1|B=#2"');
        const lock = (await readJson<LockFile>("softjs.lock.json")) ?? { objects: {} };
        parseLockLine(rest.join(" "), lock);
        await Deno.writeTextFile("softjs.lock.json", JSON.stringify(lock, null, 2) + "\n");
        console.log(`saved ${Object.keys(lock.objects).length} object(s) to softjs.lock.json`);
        break;
      }
      case "where": {
        const spec = rest[0];
        if (!spec) throw new Error("Use: softjs where <Object/ATTR>");
        const { config: cfg, root } = await loadConfig(rest[1]);
        const m = await readJson<BuildManifest>(`${root}/${cfg.out ?? "dist"}/${cfg.name}.build.json`);
        if (!m) throw new Error("No build yet; run softjs build first.");
        const hits = whereFrom(m, spec);
        if (!hits.length) console.log(`${spec}: not generated by softjs`);
        for (const h of hits) console.log(`${h.object}/${h.attr}: ${h.file}:${h.line}`);
        break;
      }
      case "targets":
        for (const t of Object.values(TARGETS)) {
          console.log(`${t.id}\n  ${t.description}\n  attribute limit ${t.lbuf}, nesting ${t.nestLimit}, calls ${t.invokeLimit}`);
        }
        break;
      default:
        console.log(USAGE);
        if (cmd) Deno.exit(1);
    }
  } catch (e) {
    console.error(`softjs: ${(e as Error).message}`);
    Deno.exit(1);
  }
}
