// `softjs build` writes nothing until the project's softcheck tests pass and
// every $-command is exercised by one of them.
import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { compileProject, readProject } from "../mod.ts";
import { commandWords, untestedCommands } from "../src/js/cli.ts";

const ROOT = new URL("./fixtures/softjs-project", import.meta.url).pathname;
const CLI = new URL("../src/js/cli.ts", import.meta.url).pathname;

async function project() {
  return compileProject(await readProject(["notes.ts"], ROOT), { name: "notes" });
}

Deno.test("softjs build: finds every command and the ones no test mentions", async () => {
  const res = await project();
  assertEquals([...commandWords(res).keys()].sort(), ["+note", "+notes", "+pin", "+unnote"]);
  assertEquals(untestedCommands(res, `run(w, "Alice", "+note hi"); "+notes"; "+pin 1"`), ["+unnote (CMD.UNNOTE)"]);
  // "+note" inside "+notes" does not count as a test of +note.
  assertEquals(untestedCommands(res, `"+notes" "+pin 1" "+unnote 1"`), ["+note (CMD.NOTE)"]);
});

async function build(dir: string) {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-all", CLI, "build"],
    cwd: dir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { ok: out.success, log: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
}

async function copyFixture(config: string): Promise<string> {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/lib`);
  for (const f of ["notes.ts", "lib/shout.ts", "lib/limits.ts"]) {
    const text = await Deno.readTextFile(`${ROOT}/${f}`);
    // The fixture reaches softjs.d.ts and std.ts by relative path; point it back at the compiler.
    await Deno.writeTextFile(`${dir}/${f}`, text.replaceAll(/(["'])(\.\.\/)+src\/js\//g, `$1${new URL("../src/js/", import.meta.url).pathname}`));
  }
  await Deno.writeTextFile(`${dir}/softjs.config.ts`, config);
  return dir;
}

Deno.test("softjs build: refuses without tests and writes nothing", async () => {
  const dir = await copyFixture(`export default { name: "notes", entries: ["notes.ts"], out: "dist" };`);
  const r = await build(dir);
  assert(!r.ok);
  assertStringIncludes(r.log, "no tests");
  assertStringIncludes(r.log, "nothing written");
  assertEquals(await Deno.stat(`${dir}/dist`).then(() => true, () => false), false);
});

Deno.test("softjs build: an untested command fails the build", async () => {
  const dir = await copyFixture(`export default { name: "notes", entries: ["notes.ts"], tests: ["t.test.ts"], out: "dist" };`);
  await Deno.writeTextFile(`${dir}/t.test.ts`, `Deno.test("x", () => {}); // +note +notes +pin`);
  const r = await build(dir);
  assert(!r.ok);
  assertStringIncludes(r.log, "no test runs +unnote (CMD.UNNOTE)");
});

Deno.test("softjs build: failing tests fail the build; passing tests stamp the output", async () => {
  const dir = await copyFixture(`export default { name: "notes", entries: ["notes.ts"], tests: ["t.test.ts"], out: "dist" };`);
  await Deno.writeTextFile(`${dir}/t.test.ts`, `Deno.test("x", () => { throw new Error("boom"); }); // +note +notes +pin +unnote`);
  let r = await build(dir);
  assert(!r.ok);
  assertStringIncludes(r.log, "softcheck tests failed");
  await Deno.writeTextFile(`${dir}/t.test.ts`, `Deno.test("x", () => {}); // +note +notes +pin +unnote`);
  r = await build(dir);
  assert(r.ok, r.log);
  assertMatch(r.log, /tests 1 passed/);
  const install = await Deno.readTextFile(`${dir}/dist/notes.install.mux`);
  assertMatch(install.split("\n")[0], /^@@ Validated by softcheck: 1 test\(s\)/);
  const manifest = JSON.parse(await Deno.readTextFile(`${dir}/dist/notes.build.json`));
  assertEquals(manifest.tested.passed, 1);
});
