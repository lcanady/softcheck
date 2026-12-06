import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import type { CommandFixtureStub } from "../fixture/index.ts";

function isStub(val: unknown): val is CommandFixtureStub {
  return (
    typeof val === "object" &&
    val !== null &&
    "calls" in val &&
    "called" in val &&
    "callCount" in val
  );
}

class Assertion {
  constructor(private readonly actual: unknown, private readonly negated = false) {}

  get to(): Assertion {
    return this;
  }

  get be(): Assertion {
    return this;
  }

  get have(): Assertion {
    return this;
  }

  get not(): Assertion {
    return new Assertion(this.actual, !this.negated);
  }

  equal(expected: unknown, msg?: string): void {
    if (this.negated) {
      if (Object.is(this.actual, expected)) {
        throw new Error(
          msg ?? `Expected ${JSON.stringify(this.actual)} not to equal ${JSON.stringify(expected)}`,
        );
      }
      return;
    }
    assertEquals(this.actual, expected, msg);
  }

  eql(expected: unknown, msg?: string): void {
    this.equal(expected, msg);
  }

  include(substr: string, msg?: string): void {
    const str = String(this.actual);
    if (this.negated) {
      if (str.includes(substr)) {
        throw new Error(msg ?? `Expected ${JSON.stringify(str)} not to include ${JSON.stringify(substr)}`);
      }
      return;
    }
    assertStringIncludes(str, substr, msg);
  }

  contain(substr: string, msg?: string): void {
    this.include(substr, msg);
  }

  match(re: RegExp, msg?: string): void {
    const str = String(this.actual);
    if (this.negated) {
      if (re.test(str)) {
        throw new Error(msg ?? `Expected ${JSON.stringify(str)} not to match ${re}`);
      }
      return;
    }
    assertMatch(str, re, msg);
  }

  length(expected: number, msg?: string): void {
    const actualLen = (this.actual as { length?: number })?.length;
    if (this.negated) {
      if (actualLen === expected) {
        throw new Error(msg ?? `Expected length not to be ${expected}`);
      }
      return;
    }
    assertEquals(actualLen, expected, msg);
  }

  get ok(): Assertion {
    const truthy = Boolean(this.actual);
    if (this.negated ? truthy : !truthy) {
      throw new Error(
        `Expected ${JSON.stringify(this.actual)} to be ${this.negated ? "falsy" : "truthy"}`,
      );
    }
    return this;
  }

  get true(): Assertion {
    this.equal(true);
    return this;
  }

  get false(): Assertion {
    this.equal(false);
    return this;
  }

  get empty(): Assertion {
    const len = Array.isArray(this.actual) || typeof this.actual === "string"
      ? this.actual.length
      : this.actual && typeof this.actual === "object"
      ? Object.keys(this.actual).length
      : -1;
    if (this.negated ? len === 0 : len !== 0) {
      throw new Error(
        `Expected ${JSON.stringify(this.actual)} ${this.negated ? "not " : ""}to be empty`,
      );
    }
    return this;
  }

  get called(): Assertion {
    if (!isStub(this.actual)) {
      throw new Error("expect(x).to.be.called requires a CommandFixtureStub");
    }
    if (this.negated ? this.actual.called : !this.actual.called) {
      throw new Error(
        `Expected command fixture "${this.actual.name}" ${this.negated ? "not " : ""}to have been called`,
      );
    }
    return this;
  }

  callCount(n: number): void {
    if (!isStub(this.actual)) {
      throw new Error("expect(x).to.have.callCount requires a CommandFixtureStub");
    }
    if (this.negated ? this.actual.callCount === n : this.actual.callCount !== n) {
      throw new Error(
        `Expected command fixture "${this.actual.name}" callCount ${this.negated ? "not " : ""}to be ${n}, got ${this.actual.callCount}`,
      );
    }
  }
}

export function expect(actual: unknown): Assertion {
  return new Assertion(actual);
}
