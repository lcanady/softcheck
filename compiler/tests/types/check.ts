// Type tests for softjs.d.ts: `deno check tests/types/check.ts` must pass.
// Each @ts-expect-error line must really be an error.
/// <reference path="../../src/js/softjs.d.ts" />

declare global {
  interface MuxAttrs {
    _HP: number;
    "_HP.MAX": number;
    _STATUS: MuxList;
    _JOB: "FIGHTER" | "THIEF";
  }
}

const Types = object("Types", { flags: ["SAFE", "INHERIT"], location: "master" });
const Db = object("Types DB", { parent: Types });
const Post = Db.table("POST", { title: "text", author: "dbref", at: "time", tags: "list", hidden: "bool" });
// @ts-expect-error: location is "master" or a dbref
object("Bad", { location: "the attic" });
// @ts-expect-error: not a column type
table("BAD", { x: "string" });
attr("WIPE.HP", 1);

function heal(p: MuxObj, n: number): string {
  p["_HP"] = Math.min(p["_HP"] + n, p["_HP.MAX"]);
  p["_STATUS"] = remove(p["_STATUS"], "BLIND");
  const job = p["_JOB"];
  if (job === "THIEF") return `${p.name} the thief`;
  // @ts-expect-error: _HP is a number
  p["_HP"] = "lots";
  // @ts-expect-error: not a declared job
  if (job === "NINJA") return "";
  // @ts-expect-error: properties other than name/loc/money/... are attributes, written obj["ATTR"]
  return p.hp;
}

command("+give * to *", (p, item, who) => {
  const target = pmatch(who);
  if (!isdbref(target)) return `I don't see ${who}.`;
  emit(target, `${p.name} gives you ${item}.`);
  return `You give ${item} to ${target.name}.`;
});

// @ts-expect-error: the pattern has one wildcard, so at most one argument after the player
command("+look *", (p, a, b) => `${a}${b}`);

command("+nap", async (p) => {
  emit(p, "You lie down.");
  await sleep(5);
  run(`give/quiet ${p}=-${div(p.money, 2)}`);
});

function total(list: MuxList): number {
  let sum = 0;
  for (const x of list) sum += Number(x);
  // @ts-expect-error: words() needs a list or text, not an object
  words({ n: sum });
  return sum;
}

Types.command("+post *", (p, title) => {
  const id = Post.insert({ title, author: p, at: secs() });
  Post.update(id, { tags: ["new"], hidden: false });
  const t: string = Post.get(id).title;
  const when: number = Post.get(id).at;
  // @ts-expect-error: no such column
  Post.insert({ body: "x" });
  // @ts-expect-error: at is a time (number), not a list
  Post.update(id, { at: ["x"] });
  Db["LAST"] = id;
  return `${t} ${when} ${Post.where({ author: p }).length} ${Post.count()} ${Post.find({ title: "x" })}`;
});

// @ts-expect-error: not a MUX function softjs knows
frobnicate(1);

export { heal, total };
