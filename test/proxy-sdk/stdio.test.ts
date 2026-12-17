import { describe, expect, it } from "vitest";
import { stdioFor } from "../../src/proxy-sdk/proxy";

describe("stdioFor", () => {
  it("maps no passed fd to the three base slots", () => {
    expect(stdioFor([])).toEqual(["pipe", "pipe", "inherit"]);
  });
  it("pads with ignore up to fd 9", () => {
    const stdio = stdioFor([9]);
    expect(stdio).toHaveLength(10);
    expect(stdio.slice(0, 3)).toEqual(["pipe", "pipe", "inherit"]);
    expect(stdio.slice(3, 9)).toEqual(Array(6).fill("ignore"));
    expect(stdio[9]).toBe(9);
  });
  it("appends fd 3 directly", () => {
    expect(stdioFor([3])).toEqual(["pipe", "pipe", "inherit", 3]);
  });
  it("keeps each unsorted fd at its own index", () => {
    const stdio = stdioFor([9, 4]);
    expect(stdio).toHaveLength(10);
    expect(stdio[4]).toBe(4);
    expect(stdio[9]).toBe(9);
    expect(stdio[3]).toBe("ignore");
    expect(stdio.slice(5, 9)).toEqual(Array(4).fill("ignore"));
  });
  it("rejects fds below 3 and non-integers", () => {
    expect(() => stdioFor([2])).toThrow();
    expect(() => stdioFor([2.5])).toThrow();
  });
});
