/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
// A tiny softjs object: deno task js examples/greeter.ts

declare global {
  interface MuxAttrs {
    _SEEN: 0 | 1;
    GREETING: string;
  }
}

object("Greeter", { flags: ["SAFE"] });
attr("GREETING", "Welcome");

function greet(p: MuxObj): string {
  if (p["_SEEN"]) return `Welcome back, ${p.name}.`;
  p["_SEEN"] = 1;
  return `${me["GREETING"]}, ${p.name}!`;
}

command("+hello", (p) => greet(p));

command("+wave *", async (p, who) => {
  emitRoom(here, `${p.name} waves at ${who}.`);
  await sleep(2);
  emit(p, "Your arm is tired now.");
});

export {};
