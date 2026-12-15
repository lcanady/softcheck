/// <reference types="https://raw.githubusercontent.com/lcanady/softcheck/main/compiler/src/js/softjs.d.ts" />
object("Shout Lib");
export function shout(x: string): string {
  return `${ucstr(x)}!`;
}
