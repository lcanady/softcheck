// softjs type library: the types for writing TinyMUX softcode in TypeScript.
//
// Reference it at the top of a softjs .ts file:
//   /// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
// then `deno task js thing.ts` (type-checks, then compiles).
//
// MUX values are text. In TypeScript:
//   - an object is a MuxObj (a dbref string like "#20" with typed attributes),
//   - a list is a MuxList (string[]; the compiler stores it space-separated),
//   - numbers are numbers, and MUX functions accept numeric text too.
// Truth follows MUX: 0, "" and #-1 are false.
//
// Declare your game's attributes once so reads and writes are typed:
//   declare global {
//     interface MuxAttrs {
//       _HP: number;
//       "_HP.MAX": number;
//       _STATUS: MuxList;
//     }
//   }
// Attributes you haven't declared read as MuxValue (string | number).

// ── core value types ─────────────────────────────────────────────────────

/** Any MUX value: text or a number. */
type MuxValue = string | number;
/** A MUX list. Written as an array in softjs; stored as space-separated words. */
type MuxList = string[];
/** Anything a list parameter accepts: an array or space-separated text. */
type ListLike = readonly (string | number)[] | string | number;
/** Anything a number parameter accepts: a number or numeric text. */
type NumLike = number | string;
/** Anything that names an object: a MuxObj or a dbref/name string. */
type ObjRef = MuxObj | string;
/** A MUX truth value. MUX returns 0 or 1; in TypeScript it is a boolean, and it prints as 0/1. */
type Bit = boolean;

type UpperLetter =
  | "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K" | "L" | "M"
  | "N" | "O" | "P" | "Q" | "R" | "S" | "T" | "U" | "V" | "W" | "X" | "Y" | "Z";
/** A MUX attribute name: starts with _ or an uppercase letter (e.g. _HP.MAX, DB.FN). */
type AttrName = `_${string}` | `${UpperLetter}${string}`;

/** Your game's attribute types. Augment with `declare global { interface MuxAttrs { ... } }`. */
// deno-lint-ignore no-empty-interface
interface MuxAttrs {}

/** The properties softjs maps to MUX functions. */
interface MuxObjProps {
  /** name(obj) */
  readonly name: string;
  /** loc(obj) */
  readonly loc: MuxObj;
  /** loc(obj) */
  readonly location: MuxObj;
  /** money(obj) */
  readonly money: number;
  /** money(obj) (the game calls money gil) */
  readonly gil: number;
  /** owner(obj) */
  readonly owner: MuxObj;
  /** num(obj): the dbref, e.g. "#20" */
  readonly dbref: MuxObj;
  /** lcon(obj) */
  readonly contents: MuxObj[];
  /** lexits(obj) */
  readonly exits: MuxObj[];
}

/**
 * A MUX object: a dbref string with typed attributes.
 * `obj["_HP"]` reads attribute _HP (get(obj/_HP)); `obj["_HP"] = 3` writes it (set()).
 */
type MuxObj =
  & string
  & MuxObjProps
  & { -readonly [K in keyof MuxAttrs]: MuxAttrs[K] }
  & { [attr: AttrName]: MuxValue };

/** What a command may return: the text shown to the player, or nothing. */
type CommandResult = MuxValue | void | undefined;

/** The wildcard arguments of a $-pattern: "+give * to *" gives [string, string]. */
type Wildcards<P extends string> = P extends `${string}*${infer Rest}` ? [string, ...Wildcards<Rest>] : [];

/** Common TinyMUX object flags (any other flag name is allowed too). */
type MuxFlag =
  | "SAFE" | "INHERIT" | "WIZARD" | "ROYALTY" | "HALT" | "QUIET" | "STICKY" | "DARK" | "OPAQUE"
  | "VISUAL" | "NO_COMMAND" | "PUPPET" | "MONITOR" | "ENTER_OK" | "LINK_OK" | "JUMP_OK"
  | "HAVEN" | "TRACE" | "VERBOSE" | "GOING" | "NOSPOOF" | "FLOATING" | "ABODE"
  // deno-lint-ignore ban-types
  | (string & {});

// ── file structure ───────────────────────────────────────────────────────

/** Options for object(). */
interface ObjectOptions {
  flags?: string | MuxFlag[];
  /** @parent: another object handle (or an object name). */
  parent?: MuxObject | string;
  /** Where the install script puts it: "master" (the Master Room) or a dbref like "#2". */
  location?: "master" | `#${number}`;
  /** Other objects find this one in their DB.<key> attribute. Default: the name, letters and digits only, uppercased. */
  key?: string;
}

/**
 * An object this project builds. Use it as a MuxObj (Db["GROUPS"], Db.name) and to
 * add commands, attributes, tables and a startup to that object:
 *
 *   const Bbs = object("FF1 BBS", { flags: ["WIZARD"], location: "master" });
 *   const Db = object("FF1 BBS DB");
 *   const Post = Db.table("POST", { title: "text", author: "dbref" });
 *   Bbs.command("+bbread", (p) => ...);
 *
 * Functions declared in the file live on the file's first object. Other objects
 * (and other files, through import) call them with ulocal(<that object>/F.NAME).
 */
type MuxObject = MuxObj & {
  command<P extends string>(
    pattern: P,
    fn: (player: MuxObj, ...args: Wildcards<P>) => CommandResult | Promise<CommandResult>,
  ): void;
  attr(name: AttrName, value?: string | number | readonly (string | number)[]): void;
  startup(fn: () => void | Promise<void>): void;
  table<S extends TableSchema>(name: string, columns: S, opts?: TableOptions<S>): Table<S>;
};

/** Declares an object (@create and @set). The file's first object holds its functions. */
declare function object(name: string, opts?: ObjectOptions): MuxObject;

/** A stored data attribute on the file's first object (&NAME obj=value). Read it with me["NAME"]. */
declare function attr(name: AttrName, value?: string | number | readonly (string | number)[]): void;

/**
 * A $-command on the file's first object. `player` is who typed it (%#); the
 * other parameters are the pattern's * wildcards, in order (%0, %1, ...). What it
 * returns is shown to the player. Make it async to use `await sleep(n)`.
 *
 *   command("+give * to *", (p, item, who) => `You give ${item} to ${who}.`);
 */
declare function command<P extends string>(
  pattern: P,
  fn: (player: MuxObj, ...args: Wildcards<P>) => CommandResult | Promise<CommandResult>,
): void;

/** Runs when the server starts (the STARTUP attribute). */
declare function startup(fn: () => void | Promise<void>): void;

// ── tables: records the website can read through SQL ─────────────────────

/** Column types. int/time/bool are integers in SQL, num is real, dbref is the number (plus <col>_name), time adds <col>_at. */
type ColumnType = "int" | "num" | "text" | "dbref" | "time" | "list" | "bool";
type TableSchema = Record<string, ColumnType>;
type ColumnValue<C extends ColumnType> = C extends "int" | "num" | "time" ? number
  : C extends "dbref" ? MuxObj
  : C extends "list" ? MuxList
  : C extends "bool" ? boolean
  : string;
type Row<S extends TableSchema> = { [K in keyof S]: ColumnValue<S[K]> };
/** What insert/update/where accept: numbers may come as numeric text, objects as dbref text. */
type RowInput<S extends TableSchema> = {
  [K in keyof S]?: S[K] extends "int" | "num" | "time" ? NumLike
    : S[K] extends "dbref" ? ObjRef
    : S[K] extends "list" ? ListLike
    : S[K] extends "bool" ? boolean | number
    : MuxValue;
};

/**
 * Records stored as attributes <NAME>.<id>.<COLUMN> on an object, with ids in
 * <NAME>.IDS and the last id in <NAME>.NEXT. `softjs build` writes SQLite views
 * (one row per record) so a website can read them from netmux.sqlite.
 *
 *   const Post = Db.table("POST", { title: "text", author: "dbref", time: "time" }, { view: "bbs_posts" });
 *   const id = Post.insert({ title: "Hi", author: p, time: secs() });
 *   Post.get(id).title;  Post.update(id, { title: "Hello" });  Post.delete(id);
 *   Post.where({ author: p });  Post.find({ title: "Hi" });  Post.ids();  Post.count();
 */
interface Table<S extends TableSchema> {
  /** Adds a row and returns its new id (1, 2, 3...; ids are never reused). */
  insert(row: RowInput<S>): number;
  /** Changes the given columns of a row. */
  update(id: NumLike, patch: RowInput<S>): void;
  /** Removes a row (all its attributes). */
  delete(id: NumLike): void;
  /** One row, read column by column: Post.get(id).title */
  get(id: NumLike): Row<S>;
  /** Every id, oldest first. */
  ids(): MuxList;
  has(id: NumLike): boolean;
  count(): number;
  /** Ids of the rows whose columns equal these values, oldest first. */
  where(match: RowInput<S>): MuxList;
  /** The first id that matches, or "". */
  find(match: RowInput<S>): string;
}

/** A table on the file's first object. */
declare function table<S extends TableSchema>(name: string, columns: S, opts?: TableOptions<S>): Table<S>;

interface TableOptions<S extends TableSchema> {
  /** SQL view name (default <objectkey>_<table>). */
  view?: string;
  /**
   * int, dbref or bool columns to index. where()/find() on an indexed column read
   * one id list (<NAME>.BY.<COLUMN>.<value>) instead of every row, which keeps big
   * tables inside the server's function-call budget.
   */
  index?: { [K in keyof S]: S[K] extends "int" | "dbref" | "bool" ? K : never }[keyof S][];
}

/**
 * An extra read-only SQL view in the generated .sql file, for data that isn't a
 * table (per-player attributes, joins). softjs_attr(dbref, attr, value) and
 * softjs_names(dbref, name) are available, plus every table view.
 *
 *   sqlView("bbs_reads", `SELECT dbref AS player, attr, value FROM softjs_attr WHERE attr GLOB '_BB.READ.*'`);
 */
declare function sqlView(name: string, query: string): void;

// ── built-ins the compiler maps ──────────────────────────────────────────

/** This object (%!). */
declare const me: MuxObj;
/** The location of the player who ran the command (%l). */
declare const here: MuxObj;
/** The player who ran the command (%#). */
declare const enactor: MuxObj;

/** Send a message to an object, or to a list of dbrefs: pemit(). */
declare function emit(who: ObjRef | ListLike, message: MuxValue): void;
/** Send a message to everyone in a room: remit(). */
declare function emitRoom(room: ObjRef, message: MuxValue): void;
/** Send a message to everyone in who's location except who: oemit(). */
declare function emitOthers(who: ObjRef, message: MuxValue): void;

/** get(obj/ATTR). Prefer obj["ATTR"]. */
declare function get<K extends keyof MuxAttrs>(obj: ObjRef, attr: K): MuxAttrs[K];
declare function get(obj: ObjRef, attr: string): MuxValue;
/** set(obj, ATTR:value), wrapped in null(). Prefer obj["ATTR"] = value. */
declare function set<K extends keyof MuxAttrs>(obj: ObjRef, attr: K, value: MuxAttrs[K] | ""): void;
declare function set(obj: ObjRef, attr: string, value: MuxValue | ListLike): void;
/** hasattr(obj, ATTR) */
declare function has(obj: ObjRef, attr: string): boolean;
/** trigger(obj/ATTR, args...): queue an attribute as an action list. */
declare function trigger(obj: ObjRef, attr: string, ...args: MuxValue[]): void;
/** tel(who, where) */
declare function tel(who: ObjRef, where: ObjRef): void;
/**
 * Queue any MUX command; it runs right after the current command, in order.
 * Each ${value} is passed safely as an argument.
 *
 *   run(`give/quiet ${p}=-${cost}`);
 */
declare function run(command: string): void;
/** Only as `await sleep(n);` directly in an async command body. Compiles to @wait. */
declare function sleep(seconds: NumLike): Promise<void>;
/**
 * Treat a value as a list (for .map/.filter/for...of on an attribute you
 * didn't declare as MuxList). Compiles to the value itself.
 */
declare function asList(value: ListLike | MuxValue): MuxList;
/** Treat a value as a list of objects (dbrefs). Compiles to the value itself. */
declare function asObjs(value: ListLike | MuxValue): MuxObj[];
/** Raw softcode, passed through untouched: mux`[u(#12/F.X,%0)]`. */
// deno-lint-ignore no-explicit-any
declare function mux(strings: TemplateStringsArray): any;

// ── TinyMUX functions (any other MUX function name also passes through) ──

// math
declare function add(...n: NumLike[]): number;
declare function sub(a: NumLike, b: NumLike): number;
declare function mul(...n: NumLike[]): number;
declare function div(a: NumLike, b: NumLike): number;
declare function fdiv(a: NumLike, b: NumLike): number;
declare function mod(a: NumLike, b: NumLike): number;
declare function remainder(a: NumLike, b: NumLike): number;
declare function abs(n: NumLike): number;
declare function max(...n: NumLike[]): number;
declare function min(...n: NumLike[]): number;
declare function floor(n: NumLike): number;
declare function ceil(n: NumLike): number;
declare function round(n: NumLike, places: NumLike): number;
declare function trunc(n: NumLike): number;
declare function power(a: NumLike, b: NumLike): number;
declare function sqrt(n: NumLike): number;
declare function sign(n: NumLike): -1 | 0 | 1;
declare function bound(n: NumLike, lo: NumLike, hi: NumLike): number;
declare function inc(n: NumLike): number;
declare function dec(n: NumLike): number;
/** A random integer from 0 to n-1. */
declare function rand(n: NumLike): number;
declare function die(count: NumLike, sides: NumLike): number;
declare function lmax(list: ListLike): number;
declare function lmin(list: ListLike): number;
declare function ladd(list: ListLike): number;

// comparison and logic (0/1 in MUX, boolean here)
declare function eq(a: NumLike, b: NumLike): Bit;
declare function neq(a: NumLike, b: NumLike): Bit;
declare function gt(a: NumLike, b: NumLike): Bit;
declare function gte(a: NumLike, b: NumLike): Bit;
declare function lt(a: NumLike, b: NumLike): Bit;
declare function lte(a: NumLike, b: NumLike): Bit;
declare function comp(a: MuxValue, b: MuxValue): -1 | 0 | 1;
declare function t(x: unknown): Bit;
declare function not(x: unknown): Bit;
declare function isnum(x: unknown): Bit;
declare function isint(x: unknown): Bit;
declare function isword(x: unknown): Bit;
declare function isdbref(x: unknown): x is MuxObj;
declare function strmatch(text: MuxValue, pattern: string): Bit;
declare function regmatch(text: MuxValue, regex: string): Bit;

// text
declare function strlen(text: MuxValue): number;
declare function strcat(...parts: MuxValue[]): string;
declare function ucstr(text: MuxValue): string;
declare function lcstr(text: MuxValue): string;
declare function capstr(text: MuxValue): string;
declare function trim(text: MuxValue, side?: "b" | "l" | "r", char?: string): string;
declare function squish(text: MuxValue): string;
declare function mid(text: MuxValue, start: NumLike, length: NumLike): string;
declare function left(text: MuxValue, length: NumLike): string;
declare function right(text: MuxValue, length: NumLike): string;
declare function pos(needle: MuxValue, haystack: MuxValue): number;
declare function edit(text: MuxValue, from: string, to: MuxValue): string;
declare function space(n: NumLike): string;
declare function repeat(text: MuxValue, n: NumLike): string;
declare function ljust(text: MuxValue, width: NumLike, fill?: string): string;
declare function rjust(text: MuxValue, width: NumLike, fill?: string): string;
declare function center(text: MuxValue, width: NumLike, fill?: string): string;
declare function ansi(codes: string, text: MuxValue): string;
declare function stripansi(text: MuxValue): string;
declare function chr(code: NumLike): string;
declare function ord(char: string): number;
declare function before(text: MuxValue, sep: string): string;
declare function after(text: MuxValue, sep: string): string;
declare function wrap(text: MuxValue, width: NumLike): string;
declare function secure(text: MuxValue): string;
declare function itemize(list: ListLike, delim?: string, conj?: string, punc?: string): string;

// lists
declare function words(list: ListLike, sep?: string): number;
declare function member(list: ListLike, word: MuxValue): number;
declare function first(list: ListLike): string;
declare function rest(list: ListLike): MuxList;
declare function last(list: ListLike): string;
declare function extract(list: ListLike, first: NumLike, count: NumLike): MuxList;
/** With a delimiter the items are text ("a|b"), so the result is text. */
declare function extract(list: ListLike, first: NumLike, count: NumLike, sep: string): string;
declare function elements(list: ListLike, positions: ListLike): MuxList;
declare function remove(list: ListLike, word: MuxValue): MuxList;
declare function ldelete(list: ListLike, position: NumLike): MuxList;
declare function insert(list: ListLike, position: NumLike, word: MuxValue): MuxList;
declare function replace(list: ListLike, position: NumLike, word: MuxValue): MuxList;
declare function setunion(a: ListLike, b: ListLike): MuxList;
declare function setinter(a: ListLike, b: ListLike): MuxList;
declare function setdiff(a: ListLike, b: ListLike): MuxList;
declare function sort(list: ListLike, type?: "a" | "d" | "n" | "f" | "i"): MuxList;
declare function revwords(list: ListLike): MuxList;
declare function shuffle(list: ListLike): MuxList;
declare function pickrand(list: ListLike): string;
declare function lnum(n: NumLike): MuxList;
declare function lnum(from: NumLike, to: NumLike): MuxList;
declare function grab(list: ListLike, pattern: string, sep?: string): string;
declare function graball(list: ListLike, pattern: string): MuxList;
declare function wordpos(list: ListLike, charpos: NumLike): number;

// objects and the database
declare function name(obj: ObjRef): string;
declare function num(obj: ObjRef): MuxObj;
declare function loc(obj: ObjRef): MuxObj;
declare function home(obj: ObjRef): MuxObj;
declare function owner(obj: ObjRef): MuxObj;
declare function parent(obj: ObjRef): MuxObj;
declare function zone(obj: ObjRef): MuxObj;
declare function money(obj: ObjRef): number;
declare function type(obj: ObjRef): "PLAYER" | "THING" | "ROOM" | "EXIT" | "GARBAGE";
declare function flags(obj: ObjRef): string;
declare function hasflag(obj: ObjRef, flag: MuxFlag): Bit;
declare function hasattr(obj: ObjRef, attr: string): Bit;
declare function hasattrp(obj: ObjRef, attr: string): Bit;
declare function lattr(pattern: string): MuxList;
declare function lcon(obj: ObjRef): MuxObj[];
declare function lexits(obj: ObjRef): MuxObj[];
declare function lwho(): MuxObj[];
declare function con(obj: ObjRef): MuxObj;
declare function next(obj: ObjRef): MuxObj;
declare function where(obj: ObjRef): MuxObj;
declare function pmatch(name: string): MuxObj;
declare function locate(looker: ObjRef, name: string, flags: string): MuxObj;
declare function controls(who: ObjRef, what: ObjRef): Bit;
declare function visible(who: ObjRef, what: ObjRef): Bit;
declare function nearby(a: ObjRef, b: ObjRef): Bit;
declare function elock(obj: ObjRef, victim: ObjRef): Bit;
declare function conn(player: ObjRef): number;
declare function idle(player: ObjRef): number;
declare function v(attr: string): MuxValue;
declare function xget(obj: ObjRef, attr: string): MuxValue;
// deno-lint-ignore no-explicit-any
declare function u(objAttr: string, ...args: MuxValue[]): any;
// deno-lint-ignore no-explicit-any
declare function ulocal(objAttr: string, ...args: MuxValue[]): any;
declare function create(name: string, cost?: NumLike): MuxObj;

// time and server
declare function secs(): number;
declare function time(): string;
declare function convsecs(secs: NumLike): string;
declare function timefmt(format: string, secs?: NumLike): string;
declare function mudname(): string;

// the fork's GMCP (wizard only)
declare function gmcp(player: ObjRef, pkg: string, json: string): void;
