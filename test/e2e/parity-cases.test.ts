// Guard for tests/parity/cases.toml: a case is `active` exactly when a test is titled with
// its id (`T2 ...`). A pending row must not be asserted, and a title must not name an id
// the list does not know, so the list and the suite cannot drift apart.
import fs from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";

const here = import.meta.dirname;
const cases = (parse(fs.readFileSync(path.join(here, "../../tests/parity/cases.toml"), "utf8")) as unknown as {
  case: { id: string; status: string }[];
}).case;

// A string literal is matched first and kept whole, so `//` or `/*` inside one is not a comment.
const STRING_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm;

/** Source of every test file in test/e2e with comments removed, so a commented-out test does not count. */
function sources(): string[] {
  return fs
    .readdirSync(here)
    .filter((name) => name.endsWith(".test.ts"))
    .map((file) => fs.readFileSync(path.join(here, file), "utf8").replace(STRING_OR_COMMENT, (m, str) => str ?? ""));
}

/** Ids that open a test title in test/e2e, read from the source so no test has to run. */
function titledIds(): Set<string> {
  const ids = new Set<string>();
  for (const source of sources()) {
    for (const match of source.matchAll(/\b(?:it|test)\(\s*["'`](T\d+)\b/g)) {
      ids.add(match[1]);
    }
  }
  return ids;
}

describe("parity case list", () => {
  it("gives every case a pending or active status", () => {
    const bad = cases.filter((c) => c.status !== "pending" && c.status !== "active").map((c) => `${c.id}: ${c.status}`);
    expect(bad).toEqual([]);
  });

  it("has a test for every active case", () => {
    const titled = titledIds();
    const missing = cases.filter((c) => c.status === "active" && !titled.has(c.id)).map((c) => c.id);
    expect(missing, "active cases with no test titled with their id").toEqual([]);
  });

  it("skips no test", () => {
    // A skipped or conditional test still carries its id, so ban the modifiers outright.
    const modifier = /\b(?:it|test|describe)(?:\.\w+)*\.(?:skip|todo|only|skipIf|runIf)\b|\b(?:xit|xtest|xdescribe)\(/;
    expect(sources().filter((source) => modifier.test(source))).toEqual([]);
  });

  it("has no test for a pending or unknown case", () => {
    const active = new Set(cases.filter((c) => c.status === "active").map((c) => c.id));
    const stray = [...titledIds()].filter((id) => !active.has(id));
    expect(stray, "tests titled with an id that is not active in cases.toml").toEqual([]);
  });
});
