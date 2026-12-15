/**
 * A SQLite copy of a softcheck world in TinyMUX 2.14's netmux.sqlite layout
 * (objects, attributes with NUL-terminated values, attrnames), so tests can
 * run the SQL views softjs generates against what the softcode wrote:
 *
 *   const db = worldToSqlite(world);
 *   db.exec(result.sql);
 *   db.prepare("SELECT * FROM bbs_posts").all();
 *
 * Uses node:sqlite (built into Deno 2.2+).
 */
import { DatabaseSync } from "node:sqlite";
import type { SoftcodeWorld } from "../fixture/index.ts";

export function worldToSqlite(world: SoftcodeWorld, db: DatabaseSync = new DatabaseSync(":memory:")): DatabaseSync {
  db.exec(`
    CREATE TABLE IF NOT EXISTS objects (dbref INTEGER PRIMARY KEY, location INTEGER NOT NULL DEFAULT -1,
      owner INTEGER NOT NULL DEFAULT -1, parent INTEGER NOT NULL DEFAULT -1, flags1 INTEGER NOT NULL DEFAULT 0,
      pennies INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS attributes (object INTEGER NOT NULL, attrnum INTEGER NOT NULL, value BLOB NOT NULL,
      owner INTEGER NOT NULL DEFAULT -1, flags INTEGER NOT NULL DEFAULT 0, mod_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (object, attrnum)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS attrnames (attrnum INTEGER PRIMARY KEY, name TEXT NOT NULL, flags INTEGER NOT NULL DEFAULT 0);
    DELETE FROM objects; DELETE FROM attributes; DELETE FROM attrnames;
  `);
  const enc = new TextEncoder();
  const blob = (s: string) => {
    const b = enc.encode(s);
    const out = new Uint8Array(b.length + 1);
    out.set(b);
    return out;
  };
  const nums = new Map<string, number>();
  const attrnum = (name: string) => {
    let n = nums.get(name);
    if (n === undefined) {
      n = 256 + nums.size;
      nums.set(name, n);
      db.prepare("INSERT INTO attrnames (attrnum, name) VALUES (?, ?)").run(n, name);
    }
    return n;
  };
  const putObj = db.prepare("INSERT INTO objects (dbref, location, parent, flags1) VALUES (?, ?, ?, ?)");
  const putAttr = db.prepare("INSERT OR REPLACE INTO attributes (object, attrnum, value) VALUES (?, ?, ?)");
  for (const o of world.allObjects()) {
    if (!/^\d+$/.test(o.id)) continue;
    const id = Number(o.id);
    const type = o.flags.has("room") ? 0 : o.flags.has("exit") ? 2 : o.flags.has("player") ? 3 : 1;
    const parent = Number((o.state.parent as string | undefined) ?? -1);
    putObj.run(id, Number(o.location ?? -1), Number.isFinite(parent) ? parent : -1, type);
    putAttr.run(id, 43, blob(String(o.state.name ?? o.name ?? "")));
    for (const a of (o.state.attributes as { name: string; value: string }[] | undefined) ?? []) {
      if (a.name.startsWith("$") || a.name.includes("/")) continue;
      putAttr.run(id, attrnum(a.name.toUpperCase()), blob(a.value));
    }
  }
  return db;
}
