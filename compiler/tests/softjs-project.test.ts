// softjs projects: several objects, imports, tables with SQL views, the
// standard library, install/upgrade scripts, lints, and push over telnet.
import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import {
  compileJs,
  compileProject,
  loadProjectIntoWorld,
  muxSideEffects,
  parseLockLine,
  pushLines,
  readProject,
  SoftcodeWorld,
  upgradeScript,
  whereFrom,
  worldToSqlite,
} from "../mod.ts";

const ROOT = new URL("./fixtures/softjs-project/", import.meta.url).pathname.replace(/\/$/, "");

function world() {
  const w = new SoftcodeWorld();
  w.room("Master Room", { id: "2" });
  w.masterRoomId = "2";
  w.room("Hall", { id: "10" });
  w.player("Alice", { id: "20", location: "10" });
  w.player("Bob", { id: "21", location: "10" });
  muxSideEffects(w);
  let now = 1_700_000_000;
  w.functionFixture("secs", () => String(now++));
  return w;
}

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function run(w: SoftcodeWorld, who: string, cmd: string) {
  w.output.clear();
  const res = await w.runCommand(who, cmd);
  assert(res.matched, `no command matched ${cmd}`);
  return w.output.sentTo(who).map(strip).join("\n");
}

Deno.test("softjs project: objects, imports, tables and std work together", async () => {
  const w = world();
  const res = await loadProjectIntoWorld(w, ["notes.ts"], { root: ROOT, defaultLocation: "2" });
  assertEquals(res.manifest.objects.map((o) => o.name), ["Shout Lib", "Notes", "Notes DB"]);
  // Cross-object references are wired like the install script does it.
  const notes = w.getObject("Notes")!.id, db = w.getObject("Notes DB")!.id;
  assertEquals(await w.getAttr(notes, "DB.NOTESDB"), `#${db}`);

  assertEquals(await run(w, "20", "+note buy milk"), "====== Notes ======= Saved note 1. 1 note. BUY MILK!");
  await run(w, "20", "+note call mom");
  await run(w, "21", "+note bob's note");
  assertEquals(await run(w, "20", "+notes"), "1:buy milk | 2:call mom");
  assertEquals(await run(w, "20", "+pin call mom"), "Pinned 2.");
  assertEquals(await run(w, "20", "+notes"), "1:buy milk | 2:call mom*");
  assertEquals(await run(w, "21", "+pin call mom"), "No such note.");
  assertEquals(await run(w, "20", "+unnote buy milk"), "Deleted 1.");
  assertEquals(await run(w, "20", "+notes"), "2:call mom*");
  assertEquals(await w.getAttr(db, "NOTE.IDS"), "2 3");
  // author is indexed: where({ author }) reads one list.
  assertEquals(await w.getAttr(db, "NOTE.BY.AUTHOR.20"), "2");
  assertEquals(await w.getAttr(db, "NOTE.BY.AUTHOR.21"), "3");
  assertEquals(await w.getAttr(db, "NOTE.1.TEXT"), null);
  assertEquals(await w.getAttr(db, "LAST.DELETED"), "1");
  await run(w, "20", "+note a");
  await run(w, "20", "+note b");
  assertEquals(await run(w, "20", "+note c"), "Too many notes.");
});

Deno.test("softjs project: generated SQL views read what the softcode wrote", async () => {
  const w = world();
  const res = await loadProjectIntoWorld(w, ["notes.ts"], { root: ROOT, defaultLocation: "2" });
  await run(w, "20", "+note buy milk");
  await run(w, "21", "+note hello, world");
  await run(w, "20", "+pin buy milk");
  const db = worldToSqlite(w);
  db.exec(res.sql);
  const rows = db.prepare("SELECT id, text, author, author_name, at, at_at, pinned FROM notes ORDER BY id").all();
  assertEquals(rows.map((r) => ({ ...r })), [
    { id: 1, text: "buy milk", author: 20, author_name: "Alice", at: 1_700_000_000, at_at: "2023-11-14 22:13:20", pinned: 1 },
    { id: 2, text: "hello, world", author: 21, author_name: "Bob", at: 1_700_000_001, at_at: "2023-11-14 22:13:21", pinned: 0 },
  ]);
});

Deno.test("softjs project: install script order, lock line and upgrade diff", async () => {
  const files = await readProject(["notes.ts"], ROOT);
  const res = compileProject(files, { name: "notes" });
  assert(res.ok, JSON.stringify(res.diagnostics));
  const lines = res.install.split("\n");
  const idx = (re: RegExp) => lines.findIndex((l) => re.test(l));
  // Every object exists before any attribute or reference is set.
  assert(idx(/^@create Notes DB$/) < idx(/^&/));
  assert(idx(/^think set\(Notes,DB\.NOTESDB:\[num\(Notes DB\)\]\)$/) > idx(/^&CMD\.NOTE /));
  assert(idx(/^think softjs-lock /) < idx(/^@tel Notes=\[config\(master_room\)\]$/));
  // Each command is one line, ready to paste into a MUX.
  assert(lines.every((l) => !l.startsWith(" ")));

  // Upgrade: change one function, drop another attribute.
  const before = res.manifest;
  const changed = { ...files };
  const notesPath = Object.keys(files).find((f) => f.endsWith("/notes.ts"))!;
  changed[notesPath] = files[notesPath].replace("Saved note", "Kept note");
  const after = compileProject(changed, { name: "notes" }).manifest;
  const lock = parseLockLine("softjs-lock Shout Lib=#30|Notes=#31|Notes DB=#32");
  const up = upgradeScript(before, after, lock);
  const sent = up.split("\n").filter((l) => l && !l.startsWith("@@"));
  assertEquals(sent.length, 1, up);
  assertMatch(sent[0], /^&CMD\.NOTE #31=\$\+note \*:.*Kept note/);
  assertStringIncludes(upgradeScript(before, before, lock), "Nothing changed.");

  // Where did an attribute come from?
  const hit = whereFrom(res.manifest, "Notes/CMD.PIN");
  assertEquals(hit.length, 1);
  assert(hit[0].file!.endsWith("notes.ts"));
  assertEquals(hit[0].line, 22);
});

Deno.test("softjs project: lints catch player text that could run code", () => {
  const res = compileJs(`
object("Wiz", { flags: ["WIZARD"] });
function doIt(x: string) { return eval(x); }
command("+do *", (p, what) => doIt(what));
command("+force *", (p, what) => { run(\`@force me=\${what}\`); });
command("+safe *", (p, what) => { run(\`@force me=\${secure(what)}\`); });
command("+nm *", (p, who) => { set(who, "X", 1); });
const T = table("T", { a: "text" });
command("+del *", (p, id) => { T.delete(id); });
command("+del2 *", (p, id) => { const n = T.find({ a: id }); T.delete(n); });
`);
  const msgs = res.diagnostics.map((d) => `${d.severity}:${d.line}:${d.message.slice(0, 40)}`);
  assert(msgs.some((m) => m.startsWith("error:3:Player-typed text is evaluated")), msgs.join("\n"));
  assert(msgs.some((m) => m.startsWith("error:5:Player-typed text reaches a command")), msgs.join("\n"));
  assert(!msgs.some((m) => m.includes(":6:")), msgs.join("\n"));
  assert(msgs.some((m) => m.startsWith("warning:7:This WIZARD object writes")), msgs.join("\n"));
  assert(msgs.some((m) => m.startsWith("warning:9:A player-typed id")), msgs.join("\n"));
  assert(!msgs.some((m) => m.includes(":10:")), msgs.join("\n"));
});

Deno.test("softjs project: budget checks use the target's limits", () => {
  const big = `object("Big");\nfunction f() { return "${"x".repeat(26000)}"; }`;
  const warn = compileJs(big);
  assert(warn.diagnostics.some((d) => d.severity === "warning" && /close to the 32767 limit/.test(d.message)));
  const tooBig = compileJs(`object("Big");\nfunction f() { return "${"x".repeat(33000)}"; }`);
  assert(!tooBig.ok);
  assert(tooBig.diagnostics.some((d) => /allows 32767/.test(d.message)));
  const bad = compileJs(`object("X");`, { target: "pennmush" });
  assert(bad.diagnostics.some((d) => /Unknown target "pennmush"/.test(d.message)));
});

Deno.test("softjs project: push logs in, sends the script, and reads the lock line", async () => {
  // A tiny fake MUX: answers think lines and echoes everything else.
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  const received: string[] = [];
  const server = (async () => {
    const conn = await listener.accept();
    const enc = new TextEncoder(), dec = new TextDecoder();
    await conn.write(new Uint8Array([255, 251, 1])); // IAC WILL ECHO, to be ignored
    await conn.write(enc.encode("Welcome!\r\n"));
    let buf = "";
    const chunk = new Uint8Array(4096);
    outer: while (true) {
      const n = await conn.read(chunk);
      if (n === null) break;
      buf += dec.decode(chunk.subarray(0, n));
      let i;
      while ((i = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        received.push(line);
        if (line === "QUIT") break outer;
        const think = /^(?:@wait 0=)?think (.*)$/.exec(line);
        if (think) {
          const text = think[1].replace(/\[num\(([^)]*)\)\]/g, (_, name) => `#${100 + name.length}`);
          await conn.write(enc.encode(text + "\r\n"));
        }
      }
    }
    conn.close();
    listener.close();
  })();
  const files = await readProject(["notes.ts"], ROOT);
  const res = compileProject(files, { name: "notes" });
  const out = await pushLines({
    host: "127.0.0.1",
    port,
    user: "Wizard",
    password: "secret",
    lines: res.install.split("\n"),
    timeoutMs: 5000,
  });
  await server;
  assert(out.ok, out.output.join("\n"));
  assertEquals(received[0], "connect Wizard secret");
  assert(received.some((l) => l.startsWith("&CMD.NOTE Notes=")));
  assert(!received.some((l) => l.startsWith("@@")));
  assertEquals(out.lockLine, "softjs-lock Shout Lib=#109|Notes=#105|Notes DB=#108");
  assertEquals(parseLockLine(out.lockLine!).objects["Notes DB"], "#108");
});
