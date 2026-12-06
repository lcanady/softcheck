import { resolve } from "@std/path";
import { buildSoftcode } from "./builder/index.ts";
import { runSuites, setCliRunnerMode } from "./test/index.ts";

function printHelp(): void {
  console.log(`softcode-compiler CLI

Usage:
  deno task cli build <file.mux> [--out <bundle.mux>]
  deno task cli lint  <file.mux>
  deno task cli test  <file.test.ts...>
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = Deno.args;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "build" || cmd === "lint") {
    const file = rest[0];
    if (!file) {
      console.error("Missing input .mux file");
      Deno.exit(1);
    }
    const source = await Deno.readTextFile(resolve(file));
    const res = buildSoftcode(source);
    for (const d of res.diagnostics) {
      const loc = d.line ? `:${d.line}` : "";
      const attr = d.attr ? ` (${d.attr})` : "";
      console.error(`[${d.severity.toUpperCase()}] ${file}${loc}${attr}: ${d.message}`);
    }
    if (!res.ok) Deno.exit(1);

    if (cmd === "build") {
      const outIdx = rest.indexOf("--out");
      if (outIdx !== -1 && rest[outIdx + 1]) {
        await Deno.writeTextFile(resolve(rest[outIdx + 1]), res.bundle + "\n");
        console.log(`Built ${rest[outIdx + 1]} (${res.directives.length} directives)`);
      } else {
        console.log(res.bundle);
      }
    } else {
      console.log(`OK: ${res.directives.length} directives, ${res.diagnostics.length} diagnostics`);
    }
    return;
  }

  if (cmd === "test") {
    if (rest.length === 0) {
      console.error("Provide one or more test files");
      Deno.exit(1);
    }
    setCliRunnerMode(true);
    for (const f of rest) {
      await import(`file://${resolve(f)}`);
    }
    const report = await runSuites();
    if (report.failed > 0) Deno.exit(1);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  Deno.exit(1);
}

if (import.meta.main) {
  await main();
}
