import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileTail } from "../../src/interpreters/file-tail";
import { FakeFiles, settle } from "./fakes";

describe("FileTail lookback", () => {
  let files: FakeFiles;
  let lines: string[];
  const follow = (lookback?: number) => {
    const tail = new FileTail({ files, lookback, resolve: async () => "/f", onLine: (l) => void lines.push(l.toString()) });
    tail.start();
    return tail;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeFiles();
    lines = [];
  });
  afterEach(() => vi.useRealTimers());

  it("skips the partial first line when the window starts mid-line (core: skipping_line)", async () => {
    files.put("/f", "AAAA\nBBBB\nCCCC\n");
    follow(7);
    await settle();
    // The window starts at offset 8, inside "BBBB"; the byte before it is read too.
    expect(files.reads[0].offset).toBe(7);
    expect(lines).toEqual(["CCCC"]);
  });

  it("keeps the first line when the window starts right after a newline", async () => {
    files.put("/f", "AAAA\nBBBB\nCCCC\n");
    follow(5);
    await settle();
    // The window starts at offset 10, the first byte of "CCCC".
    expect(lines).toEqual(["CCCC"]);
  });

  it("reads the first line when the window starts at the second byte of the file", async () => {
    files.put("/f", "AAAA\nBBBB\n");
    follow(9);
    await settle();
    // The byte before offset 1 is the start of the file, so "AAAA" is whole.
    expect(lines).toEqual(["AAAA", "BBBB"]);
  });

  it("reports the lines consumed before a read failed", async () => {
    files.put("/f", "AAAA\nBBBB\n");
    let calls = 0;
    files.read = async (path, offset, length) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("read failed");
      }
      return Buffer.from("AAAA\nBBBB\n").subarray(offset, offset + Math.min(length, 5));
    };
    let scanned = 0;
    new FileTail({ files, resolve: async () => "/f", onLine: (l) => void lines.push(l.toString()), onScanned: () => void (scanned += 1) }).start();
    await settle();
    expect(lines).toEqual(["AAAA"]);
    expect(scanned).toBe(1);
  });

  it("reads everything without a lookback, and a file smaller than the window from its start", async () => {
    files.put("/f", "AAAA\nBBBB\n");
    follow();
    await settle();
    expect(lines).toEqual(["AAAA", "BBBB"]);
    files.put("/f", "AAAA\nBBBB\n");
    lines.length = 0;
    follow(1000);
    await settle();
    expect(lines).toEqual(["AAAA", "BBBB"]);
  });
});
