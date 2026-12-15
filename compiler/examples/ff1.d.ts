// FF1 MUX attribute types for softjs. Reference this after softjs.d.ts.
// Character data lives in _-prefixed attributes (wizard-only, mortal-dark).

type FF1Job = "FIGHTER" | "THIEF" | "BLACKBELT" | "REDMAGE" | "WHITEMAGE" | "BLACKMAGE";
type FF1Status = "KO" | "PETRIFY" | "BLIND" | "POISON" | "SLEEP" | "SILENCE" | "PARALYZE";

interface MuxAttrs {
  _JOB: FF1Job;
  _LEVEL: number;
  _XP: number;
  _HP: number;
  "_HP.MAX": number;
  "_CHARGES.NOW": string;
  "_CHARGES.MAX": string;
  /** Status words, e.g. "KO BLIND". */
  _STATUS: MuxList;
  /** The battle object while fighting, else empty. */
  "_IN.BATTLE": MuxObj | "";
  /** "<secs> <cause>" when knocked out. */
  "_KO.AT": string;
  "_CG.STATE": "" | "job" | "stats" | "submitted" | "approved";
  /** Gil a night at an inn costs (set on inn rooms). */
  "_INN.PRICE": number;
  /** FF1 Rest: where fallen characters wake. */
  "HOME.ROOM": MuxObj | "";
  "WIPE.HP": number;
}
