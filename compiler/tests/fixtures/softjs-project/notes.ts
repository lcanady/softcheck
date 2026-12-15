/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
import { header, plural } from "https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/std.ts";
import { shout } from "./lib/shout.ts";
import { MAX_NOTES } from "./lib/limits.ts";

const Notes = object("Notes", { flags: ["SAFE"], location: "master" });
const Db = object("Notes DB", { flags: ["SAFE"] });
const Note = Db.table("NOTE", { text: "text", author: "dbref", at: "time", pinned: "bool" }, { view: "notes", index: ["author"] });

command("+note *", (p, text) => {
  if (Note.where({ author: p }).length >= MAX_NOTES) return "Too many notes.";
  const id = Note.insert({ text, author: p, at: secs(), pinned: false });
  return `${header("Notes", 20)} Saved note ${id}. ${plural(Note.count(), "note", "notes")}. ${shout(text)}`;
});

Notes.command("+notes", (p) => {
  const mine = Note.where({ author: p });
  if (mine.length === 0) return "No notes.";
  return mine.map((id) => `${id}:${Note.get(id).text}${Note.get(id).pinned ? "*" : ""}`).join(" | ");
});

command("+pin *", (p, n) => {
  const id = Note.find({ author: p, text: n });
  if (id === "") return "No such note.";
  Note.update(id, { pinned: true });
  return `Pinned ${id}.`;
});

command("+unnote *", (p, n) => {
  const id = Note.find({ author: p, text: n });
  if (id === "") return "No such note.";
  Note.delete(id);
  Db["LAST.DELETED"] = id;
  return `Deleted ${id}.`;
});
