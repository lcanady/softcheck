/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
// A complete softjs object: a town inn. Everything it uses is either
// defined in this file, a softjs built-in (softjs.d.ts) or a MUX function.
//
//   deno task js examples/inn.ts --out inn.mux

// 1. The attributes this object reads and writes, with their types.
declare global {
  interface MuxAttrs {
    _HP: number; // on players
    "_HP.MAX": number; // on players
    _STATUS: MuxList; // on players, e.g. ["KO", "BLIND"]
    PRICE: number; // on this object
  }
}

// 2. The object itself, and its stored data.
object("Town Inn", { flags: ["SAFE", "INHERIT"] });
attr("PRICE", 10);

// 3. Constants are inlined wherever they are used.
const KO_MESSAGE = "The innkeeper won't take someone who's knocked out.";

// 4. Your functions. Each one becomes an F.<NAME> attribute on the object.
//    Call them anywhere in this file, before or after their definition.

/** Knocked out? (a built-in MUX function, member(), does the work) */
function isKO(p: MuxObj): boolean {
  return member(p["_STATUS"], "KO") > 0;
}

/** Full HP already? */
function rested(p: MuxObj): boolean {
  return p["_HP"] >= p["_HP.MAX"];
}

/** What a night costs this player: free when already rested. */
function cost(p: MuxObj): number {
  return rested(p) ? 0 : me["PRICE"];
}

/** Why this player can't stay, or "" when they can. */
function whyNot(p: MuxObj): string {
  if (isKO(p)) return KO_MESSAGE;
  if (p.money < cost(p)) return `A night costs ${cost(p)} gil and you have ${p.money}.`;
  return "";
}

/** Take gil from a player. give is a MUX command, so it goes through run(). */
function takeGil(p: MuxObj, amount: number): void {
  if (amount > 0) run(`give/quiet ${p}=-${amount}`);
}

// 5. Commands. The first parameter is the player who typed it; the rest are
//    the pattern's * wildcards. What a command returns is shown to the player.

command("+inn", (p) => {
  const why = whyNot(p);
  if (why) return why;
  return `A night here costs ${cost(p)} gil. Type +inn/stay.`;
});

command("+inn/stay", async (p) => {
  const why = whyNot(p);
  if (why) return why;
  const price = cost(p);
  takeGil(p, price);
  emitOthers(p, `${p.name} heads upstairs to sleep.`);
  emit(p, price ? `You pay ${price} gil and go to bed.` : "You nap for free.");
  await sleep(3);
  p["_HP"] = p["_HP.MAX"];
  p["_STATUS"] = remove(p["_STATUS"], "BLIND");
  emit(p, "You wake up rested. HP restored.");
});

export {};
