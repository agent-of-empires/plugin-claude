import { describe, expect, it } from "vitest";
import { sandboxFds } from "../src/proxy-fds.js";

describe("sandboxFds", () => {
  it("passes no fd for a host argv", () => {
    expect(sandboxFds(["--print", "hello"])).toEqual([]);
  });
  it("passes fd 9 for the split --env-file form", () => {
    expect(sandboxFds(["--env-file", "/dev/fd/9", "run"])).toEqual([9]);
  });
  it("passes fd 9 for the --env-file= form", () => {
    expect(sandboxFds(["--env-file=/dev/fd/9", "run"])).toEqual([9]);
  });
  it("ignores a bare /dev/fd/9 not preceded by --env-file", () => {
    expect(sandboxFds(["/dev/fd/9"])).toEqual([]);
    expect(sandboxFds(["--print", "/dev/fd/9"])).toEqual([]);
  });
  it("does not match /dev/fd/90", () => {
    expect(sandboxFds(["--env-file", "/dev/fd/90"])).toEqual([]);
  });
  it("does not match a longer or embedded path", () => {
    expect(sandboxFds(["/dev/fd/9x"])).toEqual([]);
    expect(sandboxFds(["/tmp/dev/fd/9"])).toEqual([]);
  });
  it("passes no fd for empty args", () => {
    expect(sandboxFds([])).toEqual([]);
  });
});
