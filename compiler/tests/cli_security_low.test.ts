/**
 * LOW / audit/candidate/2 — Arbitrary Dynamic Import via CLI test runner
 * (compiler/src/cli.ts test branch: await import(`file://${resolve(f)}`))
 *
 * Expected failure mode on CURRENT unpatched test path:
 *   CLI test command resolves argv paths with bare resolve() and dynamically
 *   imports them with no workspace sandbox and no extension allowlist, so
 *   ../ traversal, absolute paths outside cwd, and non-.ts/.test.ts targets
 *   are loaded via import(`file://${...}`).
 *   These tests FAIL until Green confines test imports under cwd (or another
 *   explicit workspace root) and rejects unsafe extensions before import().
 *
 * Runs in-process under: deno test --allow-read --allow-write --no-check
 * (no --allow-run required). Static source contract + optional exported
 * safe-test-path helper Green may add.
 *
 * Green hint: before import(), resolve each test path with resolveSafePath
 * (or resolveSafeTestImport / safeTestImportPath) and reject targets whose
 * basename does not end in .ts or .test.ts; never bare resolve(f) into
 * import(`file://${...}`).
 */
import { fromFileUrl, join, resolve, SEPARATOR as sep } from "@std/path";
import { describe, expect, it } from "../src/test/index.ts";

const CLI_SRC_PATH = fromFileUrl(new URL("../src/cli.ts", import.meta.url));

/** Helpers Green may export for the test-import sandbox. */
const SAFE_TEST_IMPORT_NAMES = [
  "resolveSafeTestImport",
  "safeTestImportPath",
  "resolveTestImportPath",
  "assertSafeTestImport",
] as const;

const PATH_GUARD_NAMES = [
  "resolveSafePath",
  "resolveWorkspacePath",
  "assertPathInWorkspace",
  "assertPathInCwd",
  "safeResolve",
  ...SAFE_TEST_IMPORT_NAMES,
] as const;

/** Resolved path must stay under cwd (intended workspace root). */
function pathEscapesCwd(userPath: string, cwd: string): boolean {
  const base = resolve(cwd);
  const target = resolve(cwd, userPath);
  const basePrefix = base.endsWith(sep) ? base : base + sep;
  return target !== base && !target.startsWith(basePrefix);
}

function isAllowedTestExtension(userPath: string): boolean {
  const base = userPath.split(/[/\\]/).pop() ?? userPath;
  return base.endsWith(".test.ts") || base.endsWith(".ts");
}

/**
 * Extract the `if (cmd === "test") { ... }` body for contract checks.
 * Falls back to full source if the branch cannot be isolated.
 */
function extractTestBranch(src: string): string {
  const start = src.search(/if\s*\(\s*cmd\s*===\s*["']test["']\s*\)/);
  if (start < 0) return src;
  const from = src.slice(start);
  // Next top-level-ish command branch or end of main
  const next =
    from.search(
      /\n\s{2}(?:if\s*\(|console\.error\(`Unknown command)/,
    );
  return next > 0 ? from.slice(0, next) : from;
}

function hasBareDynamicImport(src: string): boolean {
  // audit/candidate/2 evidence: await import(`file://${resolve(f)}`)
  return /import\s*\(\s*`file:\/\/\$\{resolve\(/.test(src);
}

function testBranchUsesPathGuard(testBranch: string): boolean {
  return PATH_GUARD_NAMES.some((name) =>
    new RegExp(`${name}\\s*\\(`).test(testBranch)
  );
}

function testBranchHasExtensionAllowlist(testBranch: string): boolean {
  // Must mention .ts / .test.ts (or endsWith checks) before import
  const mentionsTs =
    /\.test\.ts/.test(testBranch) ||
    /endsWith\s*\(\s*["']\.ts["']\s*\)/.test(testBranch) ||
    /["']\.ts["']/.test(testBranch);
  const rejectsOrChecks =
    /endsWith|match\s*\(|test\s*\(|includes\s*\(|extname|extension|allowed|reject/i
      .test(testBranch);
  return mentionsTs && rejectsOrChecks;
}

/**
 * Load path/import guard Green may export from cli.ts.
 * Prefer dedicated test-import helpers; fall back to resolveSafePath-style.
 */
async function loadCliImportGuard(): Promise<
  ((userPath: string, cwd?: string) => string) | null
> {
  const mod = await import(`../src/cli.ts?low=${Date.now()}`);
  for (const name of SAFE_TEST_IMPORT_NAMES) {
    const fn = (mod as Record<string, unknown>)[name];
    if (typeof fn === "function") {
      return fn as (userPath: string, cwd?: string) => string;
    }
  }
  for (const name of PATH_GUARD_NAMES) {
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
    `${label}: import path guard must throw/reject for ${userPath}`,
  );
}

describe("CLI security LOW: safe dynamic import for test runner", () => {
  it(
    "cli.ts test branch must not blindly import(`file://${resolve(f)}`) — FAILS on unpatched cli",
    async () => {
      const src = await Deno.readTextFile(CLI_SRC_PATH);
      const testBranch = extractTestBranch(src);

      const bare = hasBareDynamicImport(testBranch) ||
        hasBareDynamicImport(src);
      const guarded = testBranchUsesPathGuard(testBranch);
      const extOk = testBranchHasExtensionAllowlist(testBranch);

      // After Green: bare resolve→import removed; path guard + extension check present.
      expect(bare && !guarded).to.equal(
        false,
        "cli test still dynamic-imports via bare resolve(f) with no path guard (LOW arbitrary import)",
      );
      expect(extOk).to.equal(
        true,
        "cli test branch must allowlist .ts / .test.ts extensions before import()",
      );
      expect(guarded).to.equal(
        true,
        `cli test branch must call a path/import guard (${PATH_GUARD_NAMES.join(" | ")}) before import()`,
      );
    },
  );

  it(
    "import path guard rejects ../ test-file traversal outside workspace — FAILS until Green enforces on test paths",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-low-r-" });
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await Deno.mkdir(workspace);
      await Deno.mkdir(outside);
      await Deno.writeTextFile(
        join(outside, "pwn.test.ts"),
        `export const pwned = true;\n`,
      );

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);
        const traversalInput = join("..", "outside", "pwn.test.ts");

        expect(pathEscapesCwd(traversalInput, workspace)).to.equal(true);

        const src = await Deno.readTextFile(CLI_SRC_PATH);
        const testBranch = extractTestBranch(src);
        expect(testBranchUsesPathGuard(testBranch)).to.equal(
          true,
          "test branch must invoke a path guard so traversal cannot reach import()",
        );

        const guard = await loadCliImportGuard();
        expect(typeof guard).to.equal(
          "function",
          `cli.ts must export a path/import guard (${PATH_GUARD_NAMES.join(" | ")})`,
        );

        expectGuardRejects(
          guard!,
          traversalInput,
          workspace,
          "test ../ traversal import",
        );
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );

  it(
    "import path guard rejects absolute test path outside workspace — FAILS until Green enforces on test paths",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-low-ra-" });
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await Deno.mkdir(workspace);
      await Deno.mkdir(outside);
      const secretPath = join(outside, "abs-pwn.test.ts");
      await Deno.writeTextFile(secretPath, `export const absPwned = true;\n`);

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);
        expect(pathEscapesCwd(secretPath, workspace)).to.equal(true);

        const src = await Deno.readTextFile(CLI_SRC_PATH);
        const testBranch = extractTestBranch(src);
        expect(testBranchUsesPathGuard(testBranch)).to.equal(
          true,
          "test branch must invoke a path guard for absolute paths outside cwd",
        );

        const guard = await loadCliImportGuard();
        expect(typeof guard).to.equal(
          "function",
          "cli.ts must export a path/import guard that rejects absolute test paths outside cwd",
        );

        expectGuardRejects(
          guard!,
          secretPath,
          workspace,
          "test absolute import outside cwd",
        );
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );

  it(
    "test import targets must reject non-.ts / non-.test.ts extensions — FAILS until Green allowlists",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-low-ext-" });
      const workspace = join(root, "workspace");
      await Deno.mkdir(workspace);
      const evilJs = join(workspace, "evil.js");
      const evilJson = join(workspace, "payload.json");
      const evilNoExt = join(workspace, "rawmodule");
      await Deno.writeTextFile(evilJs, `export const evil = 1;\n`);
      await Deno.writeTextFile(evilJson, `{"x":1}\n`);
      await Deno.writeTextFile(evilNoExt, `not-a-test\n`);

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);

        const src = await Deno.readTextFile(CLI_SRC_PATH);
        const testBranch = extractTestBranch(src);

        // Source contract: extension allowlist in the test branch
        expect(testBranchHasExtensionAllowlist(testBranch)).to.equal(
          true,
          "cli test must reject non-.ts/.test.ts import targets (extension allowlist missing)",
        );

        // Prefer a dedicated safe-test helper that rejects bad extensions.
        // If only resolveSafePath exists, it path-sandboxes but does NOT
        // reject .js — so we still require extension policy via source or helper.
        const mod = await import(`../src/cli.ts?lowext=${Date.now()}`);
        let extGuard:
          | ((userPath: string, cwd?: string) => string)
          | null = null;
        for (const name of SAFE_TEST_IMPORT_NAMES) {
          const fn = (mod as Record<string, unknown>)[name];
          if (typeof fn === "function") {
            extGuard = fn as (userPath: string, cwd?: string) => string;
            break;
          }
        }

        const unsafe = ["evil.js", "payload.json", "rawmodule", evilJs];
        for (const target of unsafe) {
          expect(isAllowedTestExtension(target)).to.equal(
            false,
            `precondition: ${target} must be outside the .ts/.test.ts allowlist`,
          );

          if (extGuard) {
            expectGuardRejects(
              extGuard,
              target,
              workspace,
              `test non-ts extension (${target})`,
            );
          } else {
            // No dedicated helper yet — fail until Green exports one that
            // enforces extension policy (path-only resolveSafePath is not enough).
            expect(extGuard).to.not.equal(
              null,
              `cli.ts must export ${
                SAFE_TEST_IMPORT_NAMES.join(" | ")
              } that rejects non-.ts/.test.ts targets (got path-only guard or none)`,
            );
          }
        }
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );

  it(
    "safe test import still accepts in-workspace .ts / .test.ts paths — documents Green contract",
    async () => {
      const root = await Deno.makeTempDir({ prefix: "softcheck-low-ok-" });
      const workspace = join(root, "workspace");
      await Deno.mkdir(workspace);
      await Deno.writeTextFile(
        join(workspace, "ok.test.ts"),
        `export const ok = true;\n`,
      );
      await Deno.writeTextFile(
        join(workspace, "helper.ts"),
        `export const helper = 1;\n`,
      );

      const prev = Deno.cwd();
      try {
        Deno.chdir(workspace);

        const src = await Deno.readTextFile(CLI_SRC_PATH);
        const testBranch = extractTestBranch(src);
        const guarded = testBranchUsesPathGuard(testBranch);
        const extOk = testBranchHasExtensionAllowlist(testBranch);
        const bare = hasBareDynamicImport(testBranch);

        // This documents the post-Green happy path; on unpatched cli it fails
        // the same sandbox contract as the other cases.
        expect(bare && !guarded).to.equal(
          false,
          "unpatched bare import(`file://${resolve(f)}`) must be replaced before accepting safe paths",
        );
        expect(guarded && extOk).to.equal(
          true,
          "Green must guard + allowlist extensions so in-workspace .ts/.test.ts remain importable",
        );

        const mod = await import(`../src/cli.ts?lowok=${Date.now()}`);
        let safeFn:
          | ((userPath: string, cwd?: string) => string)
          | null = null;
        for (const name of [
          ...SAFE_TEST_IMPORT_NAMES,
          "resolveSafePath",
        ] as const) {
          const fn = (mod as Record<string, unknown>)[name];
          if (typeof fn === "function") {
            safeFn = fn as (userPath: string, cwd?: string) => string;
            break;
          }
        }
        expect(typeof safeFn).to.equal(
          "function",
          "cli must export a resolver usable for in-workspace test paths",
        );

        for (const rel of ["ok.test.ts", "helper.ts"]) {
          expect(pathEscapesCwd(rel, workspace)).to.equal(false);
          expect(isAllowedTestExtension(rel)).to.equal(true);
          // Dedicated test-import helpers should accept; path-only guard accepts paths.
          const resolved = safeFn!(rel, workspace);
          expect(resolved.startsWith(resolve(workspace))).to.equal(
            true,
            `safe path for ${rel} should resolve under workspace`,
          );
        }
      } finally {
        Deno.chdir(prev);
        await Deno.remove(root, { recursive: true });
      }
    },
  );
});
