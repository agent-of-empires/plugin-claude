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

/** Ids that open a test title in test/e2e, read from the source so no test has to run. */
function titledIds(): Set<string> {
  const ids = new Set<string>();
  for (const file of fs.readdirSync(here).filter((name) => name.endsWith(".test.ts"))) {
    for (const match of fs.readFileSync(path.join(here, file), "utf8").matchAll(/\b(?:it|test)\(\s*["'`](T\d+)\b/g)) {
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

  it("has no test for a pending or unknown case", () => {
    const active = new Set(cases.filter((c) => c.status === "active").map((c) => c.id));
    const stray = [...titledIds()].filter((id) => !active.has(id));
    expect(stray, "tests titled with an id that is not active in cases.toml").toEqual([]);
  });
});
