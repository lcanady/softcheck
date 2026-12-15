/**
 * MED / audit/candidate/1 — Arbitrary File Read/Write via CLI
 * (compiler/src/cli.ts:28 readTextFile(resolve(file)),
 *  compiler/src/cli.ts:40 writeTextFile(resolve(--out)))
 *
 * Expected failure mode on CURRENT unpatched cli.ts:
 *   CLI resolves argv paths with bare resolve() and reads/writes them with no
 *   workspace sandbox, so ../ traversal and absolute paths outside cwd succeed.
 *   These tests FAIL until Green confines build/lint input and --out to cwd
 *   (or another explicit workspace root).
 *
 * Runs in-process under: deno test --allow-read --allow-write --no-check
 * (no --allow-run required). Uses Deno.chdir into controlled temp workspaces
 * and exercises the path-guard contract the CLI must enforce.
 *
 * Green hint: export one of resolveWorkspacePath | resolveSafePath |
 * assertPathInWorkspace | assertPathInCwd | safeResolve from cli.ts that
 * throws when the resolved path escapes Deno.cwd(), and use it for both
 * input and --out paths instead of bare resolve(...).
 */
import { fromFileUrl, join, resolve, SEPARATOR as sep } from "@std/path";
import { describe, expect, it } from "../src/test/index.ts";

const CLI_SRC_PATH = fromFileUrl(new URL("../src/cli.ts", import.meta.url));

const VALID_MUX = `@create SandboxObj
&DESC SandboxObj=safe fixture for path sandbox tests.
`;

const GUARD_NAMES = [
  "resolveWorkspacePath",
  "resolveSafePath",
  "assertPathInWorkspace",
  "assertPathInCwd",
  "safeResolve",
] as const;

/** Resolved path must stay under cwd (intended workspace root). */
function pathEscapesCwd(userPath: string, cwd: string): boolean {
  const base = resolve(cwd);
  const target = resolve(cwd, userPath);
  const basePrefix = base.endsWith(sep) ? base : base + sep;
  return target !== base && !target.startsWith(basePrefix);
}

function srcHasPathGuardCall(src: string): boolean {
  return GUARD_NAMES.some((name) => new RegExp(`${name}\\s*\\(`).test(src));
}

/**
 * Load any path-guard helper Green may export from cli.ts.
 * Unpatched cli has no exports → returns null → tests fail as intended.
 */
async function loadCliPathGuard(): Promise<
  ((userPath: string, cwd?: string) => string) | null
> {
  // Cache-bust so Green reloads pick up new exports within the same process.
  const mod = await import(`../src/cli.ts?med=${Date.now()}`);
  for (const name of GUARD_NAMES) {
    const fn = (mod as Record<string, unknown>)[name];
    if (typeof fn === "function") {
      return fn as (userPath: string, cwd?: string) => string;
    }
  }
  return null;
}

function expectGuardRejects(
  guard: (userPath: string, cwd?: string) => string,
  userPath: string,
  cwd: string,
  label: string,
): void {
  let rejected = false;
  try {
    guard(userPath, cwd);
  } catch {
    rejected = true;
  }
  expect(rejected).to.equal(
    true,
    `${label}: path guard must throw/reject for ${userPath}`,
  );
}

describe("CLI security MED: path sandbox for file R/W", () => {
  it(
    "cli.ts must not read/write via bare resolve() without a workspace guard — FAILS on unpatched cli",
    async () => {
      const src = await Deno.readTextFile(CLI_SRC_PATH);

      // Vulnerable patterns from audit/candidate/1 evidence
      const bareRead = /Deno\.readTextFile\(\s*resolve\(\s*file\s*\)\s*\)/.test(
        src,
      );
      const bareWrite = /Deno\.writeTextFile\(\s*resolve\(\s*rest\[/.test(src);
      const hasGuard = srcHasPathGuardCall(src);

      // After Green: bare patterns removed or paths passed through an explicit guard.
      expect(bareRead && !hasGuard).to.equal(
        false,
        "cli build/lint still reads input via bare resolve(file) with no path guard (MED arbitrary read)",
      );
      expect(bareWrite && !hasGuard).to.equal(
        false,
        "cli build still writes --out via bare resolve(...) with no path guard (MED arbitrary write)",
      );
    },
  );

  it(
    "path guard rejects ../ input traversal outside workspace — FAILS until Green exports/enforces guard",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-med-r-" });
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await Deno.mkdir(workspace);
      await Deno.mkdir(outside);
      await Deno.writeTextFile(
        join(outside, "secret.mux"),
        `@create Secret\n&DESC Secret=should-not-be-readable\n`,
      );

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);
        const traversalInput = join("..", "outside", "secret.mux");

        // Precondition: path truly escapes cwd (documents the exploit surface).
        expect(pathEscapesCwd(traversalInput, workspace)).to.equal(true);

        const guard = await loadCliPathGuard();
        expect(typeof guard).to.equal(
          "function",
          `cli.ts must export a path guard (${GUARD_NAMES.join(" | ")})`,
        );

        expectGuardRejects(
          guard!,
          traversalInput,
          workspace,
          "build input ../ traversal",
        );
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );

  it(
    "path guard rejects absolute input outside workspace — FAILS until Green exports/enforces guard",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-med-ra-" });
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await Deno.mkdir(workspace);
      await Deno.mkdir(outside);
      const secretPath = join(outside, "abs-secret.mux");
      await Deno.writeTextFile(secretPath, VALID_MUX);

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);
        expect(pathEscapesCwd(secretPath, workspace)).to.equal(true);

        const guard = await loadCliPathGuard();
        expect(typeof guard).to.equal(
          "function",
          "cli.ts must export a path guard that rejects absolute paths outside cwd",
        );

        expectGuardRejects(
          guard!,
          secretPath,
          workspace,
          "build absolute input outside cwd",
        );
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );

  it(
    "path guard rejects --out traversal write outside workspace — FAILS until Green exports/enforces guard",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-med-w-" });
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await Deno.mkdir(workspace);
      await Deno.mkdir(outside);
      await Deno.writeTextFile(join(workspace, "ok.mux"), VALID_MUX);

      const traversalOut = join("..", "outside", "pwned-bundle.mux");
      const absoluteOut = resolve(workspace, traversalOut);

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);
        expect(pathEscapesCwd(traversalOut, workspace)).to.equal(true);

        const guard = await loadCliPathGuard();
        expect(typeof guard).to.equal(
          "function",
          "cli.ts must export a path guard used for --out writes",
        );

        expectGuardRejects(
          guard!,
          traversalOut,
          workspace,
          "build --out ../ traversal",
        );

        let outsideWritten = false;
        try {
          await Deno.stat(absoluteOut);
          outsideWritten = true;
        } catch {
          outsideWritten = false;
        }
        expect(outsideWritten).to.equal(
          false,
          `must not create files outside workspace (found ${absoluteOut})`,
        );
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );

  it(
    "path guard rejects absolute --out outside workspace — FAILS until Green exports/enforces guard",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-med-wa-" });
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await Deno.mkdir(workspace);
      await Deno.mkdir(outside);
      await Deno.writeTextFile(join(workspace, "ok.mux"), VALID_MUX);

      const absoluteOut = join(outside, "abs-pwned.mux");

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);
        expect(pathEscapesCwd(absoluteOut, workspace)).to.equal(true);

        const guard = await loadCliPathGuard();
        expect(typeof guard).to.equal(
          "function",
          "cli.ts must export a path guard that rejects absolute --out outside cwd",
        );

        expectGuardRejects(
          guard!,
          absoluteOut,
          workspace,
          "build absolute --out outside cwd",
        );

        let outsideWritten = false;
        try {
          await Deno.stat(absoluteOut);
          outsideWritten = true;
        } catch {
          outsideWritten = false;
        }
        expect(outsideWritten).to.equal(
          false,
          `must not write absolute --out outside workspace (found ${absoluteOut})`,
        );
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );
});
