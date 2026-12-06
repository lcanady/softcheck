import { SoftcodeWorld } from "../fixture/index.ts";

export type HookFn = () => void | Promise<void>;
export type TestFn = () => void | Promise<void>;

interface TestCase {
  name: string;
  fn: TestFn;
  skip?: boolean;
  only?: boolean;
}

interface Suite {
  name: string;
  parent: Suite | null;
  suites: Suite[];
  tests: TestCase[];
  before: HookFn[];
  after: HookFn[];
  beforeEach: HookFn[];
  afterEach: HookFn[];
  skip?: boolean;
  only?: boolean;
}

let cliRunnerMode = false;
const rootSuites: Suite[] = [];
let currentSuite: Suite | null = null;

export function setCliRunnerMode(enabled: boolean): void {
  cliRunnerMode = enabled;
}

export function resetSuites(): void {
  rootSuites.length = 0;
  currentSuite = null;
}

function makeSuite(name: string, parent: Suite | null): Suite {
  return {
    name,
    parent,
    suites: [],
    tests: [],
    before: [],
    after: [],
    beforeEach: [],
    afterEach: [],
  };
}

function collectBeforeEach(suite: Suite): HookFn[] {
  const chain: HookFn[] = [];
  let cur: Suite | null = suite;
  while (cur) {
    chain.unshift(...cur.beforeEach);
    cur = cur.parent;
  }
  return chain;
}

function collectAfterEach(suite: Suite): HookFn[] {
  const chain: HookFn[] = [];
  let cur: Suite | null = suite;
  while (cur) {
    chain.push(...cur.afterEach);
    cur = cur.parent;
  }
  return chain;
}

async function runSuiteDeno(suite: Suite, t: Deno.TestContext): Promise<void> {
  if (suite.skip) return;
  for (const fn of suite.before) await fn();
  try {
    for (const tc of suite.tests) {
      if (tc.skip) continue;
      await t.step(tc.name, async () => {
        for (const fn of collectBeforeEach(suite)) await fn();
        try {
          await tc.fn();
        } finally {
          for (const fn of collectAfterEach(suite)) await fn();
        }
      });
    }
    for (const child of suite.suites) {
      if (child.skip) continue;
      await t.step(child.name, async (childCtx) => {
        await runSuiteDeno(child, childCtx);
      });
    }
  } finally {
    for (const fn of suite.after) await fn();
  }
}

function defineSuite(
  name: string,
  fn: () => void,
  opts: { skip?: boolean; only?: boolean } = {},
): void {
  const suite = makeSuite(name, currentSuite);
  suite.skip = opts.skip;
  suite.only = opts.only;

  const prev = currentSuite;
  currentSuite = suite;
  try {
    fn();
  } finally {
    currentSuite = prev;
  }

  if (prev) {
    prev.suites.push(suite);
  } else if (!cliRunnerMode && typeof Deno !== "undefined" && typeof Deno.test === "function") {
    Deno.test({
      name: suite.name,
      ignore: Boolean(suite.skip),
      only: Boolean(suite.only),
      sanitizeResources: false,
      sanitizeOps: false,
      fn: async (t) => {
        await runSuiteDeno(suite, t);
      },
    });
  } else {
    rootSuites.push(suite);
  }
}

export const describe = Object.assign(
  (name: string, fn: () => void): void => defineSuite(name, fn),
  {
    skip: (name: string, fn: () => void): void =>
      defineSuite(name, fn, { skip: true }),
    only: (name: string, fn: () => void): void =>
      defineSuite(name, fn, { only: true }),
  },
);

export const context = describe;

function defineTest(
  name: string,
  fn: TestFn,
  opts: { skip?: boolean; only?: boolean } = {},
): void {
  if (!currentSuite) {
    throw new Error("it() must be called inside describe()");
  }
  currentSuite.tests.push({ name, fn, skip: opts.skip, only: opts.only });
}

export const it = Object.assign(
  (name: string, fn: TestFn): void => defineTest(name, fn),
  {
    skip: (name: string, fn: TestFn): void =>
      defineTest(name, fn, { skip: true }),
    only: (name: string, fn: TestFn): void =>
      defineTest(name, fn, { only: true }),
  },
);

export const specify = it;

export function before(fn: HookFn): void {
  if (!currentSuite) throw new Error("before() must be called inside describe()");
  currentSuite.before.push(fn);
}

export function after(fn: HookFn): void {
  if (!currentSuite) throw new Error("after() must be called inside describe()");
  currentSuite.after.push(fn);
}

export function beforeEach(fn: HookFn): void {
  if (!currentSuite) throw new Error("beforeEach() must be called inside describe()");
  currentSuite.beforeEach.push(fn);
}

export function afterEach(fn: HookFn): void {
  if (!currentSuite) throw new Error("afterEach() must be called inside describe()");
  currentSuite.afterEach.push(fn);
}

/**
 * Mocha-friendly fixture helper: creates a fresh SoftcodeWorld before each `it()`
 * in the current `describe()` block, invokes `setup(world)`, and returns a
 * getter/proxy to the current world.
 */
export function useWorldFixture(
  setup?: (world: SoftcodeWorld) => void | Promise<void>,
): () => SoftcodeWorld {
  let current: SoftcodeWorld | null = null;
  beforeEach(async () => {
    current = new SoftcodeWorld();
    if (setup) await setup(current);
    current.output.clear();
  });
  return () => {
    if (!current) {
      throw new Error("World fixture accessed outside of an it() or hook");
    }
    return current;
  };
}

// ── Standalone CLI Mocha-style Reporter ───────────────────────────────────────

export interface RunReport {
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: Array<{ title: string; error: unknown }>;
}

function hasOnly(suites: Suite[]): boolean {
  for (const s of suites) {
    if (s.only) return true;
    if (s.tests.some((t) => t.only)) return true;
    if (hasOnly(s.suites)) return true;
  }
  return false;
}

export async function runSuites(): Promise<RunReport> {
  const start = performance.now();
  const report: RunReport = {
    passed: 0,
    failed: 0,
    skipped: 0,
    durationMs: 0,
    failures: [],
  };
  const onlyMode = hasOnly(rootSuites);

  async function execSuite(suite: Suite, depth: number, path: string[]): Promise<void> {
    if (suite.skip) return;
    const indent = "  ".repeat(depth);
    console.log(`${indent}${suite.name}`);
    const nextPath = [...path, suite.name];

    for (const fn of suite.before) await fn();
    try {
      for (const tc of suite.tests) {
        if (tc.skip || (onlyMode && !tc.only && !suite.only)) {
          report.skipped++;
          console.log(`${indent}  - ${tc.name} (skipped)`);
          continue;
        }
        const t0 = performance.now();
        try {
          for (const fn of collectBeforeEach(suite)) await fn();
          try {
            await tc.fn();
          } finally {
            for (const fn of collectAfterEach(suite)) await fn();
          }
          const dt = Math.round(performance.now() - t0);
          report.passed++;
          console.log(`${indent}  ✓ ${tc.name} (${dt}ms)`);
        } catch (err) {
          report.failed++;
          const full = [...nextPath, tc.name].join(" > ");
          report.failures.push({ title: full, error: err });
          console.log(`${indent}  ✗ ${tc.name}`);
        }
      }
      for (const child of suite.suites) {
        await execSuite(child, depth + 1, nextPath);
      }
    } finally {
      for (const fn of suite.after) await fn();
    }
  }

  for (const s of rootSuites) {
    await execSuite(s, 1, []);
  }

  report.durationMs = Math.round(performance.now() - start);
  console.log("");
  console.log(
    `  ${report.passed} passing (${report.durationMs}ms)` +
      (report.failed ? `, ${report.failed} failing` : "") +
      (report.skipped ? `, ${report.skipped} pending` : ""),
  );
  if (report.failures.length) {
    console.log("");
    report.failures.forEach((f, i) => {
      console.log(`  ${i + 1}) ${f.title}:`);
      console.log(`     ${f.error instanceof Error ? f.error.stack ?? f.error.message : String(f.error)}`);
    });
  }
  return report;
}
