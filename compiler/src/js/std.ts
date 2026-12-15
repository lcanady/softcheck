/// <reference path="./softjs.d.ts" />
// softjs standard library. A library file (no object()), so the functions you
// import are copied onto your file's first object as F.<NAME> attributes:
//
//   import { header, row, pageOf } from "softjs/std";            // softjs build
//   import { header } from "https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/std.ts"; // same thing, URL form
//
// Everything here is plain softjs and compiles like your own code.

// ── layout ────────────────────────────────────────────────────────────────

/** "===== Title =====" across width columns. */
export function header(title: string, width: number): string {
  return center(` ${title} `, width, "=");
}

/** A full-width line of =. */
export function footer(width: number): string {
  return repeat("=", width);
}

/** A full-width line of -. */
export function rule(width: number): string {
  return repeat("-", width);
}

/**
 * One table row. cells is |-separated text ("Name|Level|Job"); widths is a list
 * of column widths ("20 6 10"). Each cell is cut to fit with one space to spare.
 */
export function row(cells: string, widths: MuxList): string {
  let out = "";
  for (let i = 0; i < words(widths); i++) {
    const w = Number(widths[i]);
    out += ljust(left(extract(cells, i + 1, 1, "|"), w - 1), w);
  }
  return out;
}

// ── paging ────────────────────────────────────────────────────────────────

/** Items on page n (1-based) when each page holds per items. */
export function pageOf(list: MuxList, n: number, per: number): MuxList {
  return extract(list, (n - 1) * per + 1, per);
}

/** How many pages list fills (at least 1). */
export function pageCount(list: MuxList, per: number): number {
  return max(1, ceil(words(list) / per));
}

/** "Page 2 of 5. Type +cmd 3 for more." */
export function pageFooter(n: number, pages: number, cmd: string): string {
  if (n >= pages) return `Page ${n} of ${pages}.`;
  return `Page ${n} of ${pages}. Type ${cmd} ${n + 1} for more.`;
}

// ── menus ─────────────────────────────────────────────────────────────────

/** A numbered menu from |-separated options: " 1. Fight" lines. */
export function menu(options: string): string {
  let out = "";
  for (let i = 1; i <= words(options, "|"); i++) {
    out += `${rjust(i, 3)}. ${extract(options, i, 1, "|")}\n`;
  }
  return trim(out);
}

/** The option a player picked, by number or by the start of its text; "" if none. */
export function choose(options: string, input: string): string {
  if (input === "") return "";
  if (isint(input)) return extract(options, input, 1, "|");
  return grab(options, `${input}*`, "|");
}

// ── locks ─────────────────────────────────────────────────────────────────

/** WIZARD or ROYALTY. */
export function isStaff(p: MuxObj): boolean {
  return hasflag(p, "WIZARD") || hasflag(p, "ROYALTY");
}

/**
 * A simple lock written as text, so staff can change it in game:
 *   "all" or ""        everyone
 *   "staff"            WIZARD or ROYALTY
 *   "none"             nobody (staff still pass)
 *   "flag:NAME"        has flag NAME
 *   "attr:NAME=value"  attribute NAME equals value
 * Staff pass every lock.
 */
export function passes(p: MuxObj, lock: string): boolean {
  const kind = lcstr(before(lock, ":"));
  const arg = after(lock, ":");
  if (lock === "" || lcstr(lock) === "all") return true;
  if (isStaff(p)) return true;
  if (kind === "flag") return hasflag(p, arg);
  if (kind === "attr") return get(p, before(arg, "=")) === after(arg, "=");
  return false;
}

// ── time ──────────────────────────────────────────────────────────────────

/** mm/dd/yy for a secs() time. */
export function date(t: NumLike): string {
  return timefmt("$m/$d/$y", t);
}

/** "just now", "5m ago", "3h ago", "2d ago". */
export function ago(t: NumLike): string {
  const d = secs() - Number(t);
  if (d < 60) return "just now";
  if (d < 3600) return `${floor(d / 60)}m ago`;
  if (d < 86400) return `${floor(d / 3600)}h ago`;
  return `${floor(d / 86400)}d ago`;
}

/** Seconds left on p's cooldown key (0 = ready). Start one with startCooldown(). */
export function cooldownLeft(p: MuxObj, key: string, seconds: number): number {
  const at = get(p, `_CD.${key}`);
  if (at === "") return 0;
  return max(0, Number(at) + seconds - secs());
}

/** Starts (or restarts) p's cooldown key now. */
export function startCooldown(p: MuxObj, key: string): void {
  set(p, `_CD.${key}`, secs());
}

// ── text ──────────────────────────────────────────────────────────────────

/** "1 post" / "3 posts". */
export function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}
