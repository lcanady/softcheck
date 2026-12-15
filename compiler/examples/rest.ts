/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
/// <reference path="./ff1.d.ts" />
// FF1 Rest: KO, wipes and rest. A softjs port of src/rest.mux.
//   ko         a character hits 0 HP (the one writer of KO)
//   revive     Phoenix Down, later revive spells and temples
//   do_fall    one character wakes at home: 1 HP, KO/Petrify cleared
//   do_restore a night's rest: full HP and charges, Blind cleared
// Commands: +retreat, +retreat/yes, +inn, +inn/stay.
// Must be WIZARD (writes _ attributes, takes gil, teleports). Master Room.

object("FF1 Rest", { flags: ["SAFE", "INHERIT"] });

attr("HOME.ROOM"); // set by the installer to FF1 Chargen's START.ROOM
attr("WIPE.HP", 1);

const NOT_READY = "You haven't finished character creation yet. Type +cg to continue.";

// ── commands ──────────────────────────────────────────────────────────────

command("+retreat", (p) => {
  const err = retreatError(p);
  if (err) return err;
  return `Retreating costs half the gil you carry: ${div(p.money, 2)} gil. You wake at ${home(p).name} with 1 HP. Type +retreat/yes.`;
});

command("+retreat/yes", (p) => {
  const err = retreatError(p);
  if (err) return err;
  takeGil(p, div(p.money, 2));
  do_fall(p);
  return `You give up and drag yourself home. You wake at ${p.loc.name} with ${p["_HP"]} HP.`;
});

command("+inn", (p) => {
  const err = innError(p, false);
  if (err) return err;
  return `A night here costs ${innPrice(p)} gil. Type +inn/stay.`;
});

command("+inn/stay", (p) => {
  const err = innError(p, true);
  if (err) return err;
  takeGil(p, innCost(p));
  return do_restore(p);
});

// ── lookups ───────────────────────────────────────────────────────────────

function ready(p: MuxObj): boolean {
  return p["_CG.STATE"] === "approved";
}

function isKO(p: MuxObj): boolean {
  return words(setinter(p["_STATUS"], "KO PETRIFY")) > 0;
}

function inBattle(p: MuxObj): boolean {
  return p["_IN.BATTLE"] !== "";
}

/** Where a fallen character wakes. */
function home(p: MuxObj): MuxObj {
  const h = me["HOME.ROOM"];
  return isdbref(h) ? h : p.loc.dbref;
}

function innPrice(p: MuxObj): number {
  return Math.max(0, Number(p.loc["_INN.PRICE"]));
}

function rested(p: MuxObj): boolean {
  return p["_HP"] >= p["_HP.MAX"] && p["_CHARGES.NOW"] === p["_CHARGES.MAX"] && !member(p["_STATUS"], "BLIND");
}

/** What a stay costs: nothing when already rested. */
function innCost(p: MuxObj): number {
  return rested(p) ? 0 : innPrice(p);
}

function retreatError(p: MuxObj): string {
  if (!ready(p)) return NOT_READY;
  if (inBattle(p)) return "You can't retreat in the middle of a battle.";
  if (!isKO(p)) return "You aren't knocked out. Walk home or rest at an inn.";
  return "";
}

/** staying: actually staying, so check the price too. */
function innError(p: MuxObj, staying: boolean): string {
  if (!ready(p)) return NOT_READY;
  if (!has(p.loc, "_INN.PRICE")) return "There's no inn here.";
  if (inBattle(p)) return "Not in the middle of a battle.";
  if (isKO(p)) return "The innkeeper won't take someone who's knocked out. Find a Phoenix Down.";
  if (staying && p.money < innCost(p)) return `A night here costs ${innPrice(p)} gil and you only have ${p.money}.`;
  return "";
}

// ── writers ───────────────────────────────────────────────────────────────

/**
 * Gil leaves through a negative give from this WIZARD object (no balance
 * check, so callers never ask for more than the player carries).
 */
function takeGil(p: MuxObj, amount: number): void {
  if (amount > 0) run(`give/quiet ${p}=-${amount}`);
}

/** HP to 0, KO on, the time noted. */
function ko(p: MuxObj, cause: string): void {
  p["_HP"] = 0;
  p["_STATUS"] = setunion(p["_STATUS"], "KO");
  p["_KO.AT"] = `${secs()} ${cause}`;
}

/** Returns the line to show. */
function revive(p: MuxObj, hp: number, _by: MuxObj): string {
  const h = Math.max(1, Math.min(hp, p["_HP.MAX"]));
  if (member(p["_STATUS"], "KO")) {
    p["_STATUS"] = remove(p["_STATUS"], "KO");
    p["_HP"] = h;
    p["_KO.AT"] = "";
  }
  return `${p.name} is revived with ${h} HP.`;
}

/** Wakes them at home: WIPE.HP, KO and Petrify cleared, out of any battle. The caller takes the gil first. */
function do_fall(p: MuxObj): void {
  const h = home(p);
  p["_STATUS"] = setdiff(p["_STATUS"], "KO PETRIFY");
  p["_HP"] = Math.max(1, Math.min(me["WIPE.HP"], p["_HP.MAX"]));
  p["_KO.AT"] = "";
  p["_IN.BATTLE"] = "";
  tel(p, h);
}

/** A night's rest. Returns the line to show. */
function do_restore(p: MuxObj): string {
  const cost = innCost(p);
  p["_HP"] = p["_HP.MAX"];
  p["_CHARGES.NOW"] = p["_CHARGES.MAX"];
  p["_STATUS"] = remove(p["_STATUS"], "BLIND");
  const paid = cost ? `You pay ${cost} gil and sleep soundly.` : "You're already rested. The innkeeper lets you nap for free.";
  return `${paid} HP and spell charges are restored.`;
}

// Called from other objects (combat, functions) by attribute name.
export { do_fall, do_restore, ko, revive };
