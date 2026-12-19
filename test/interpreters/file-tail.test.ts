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
    // Offset 8 is inside "BBBB".
    expect(files.reads[0].offset).toBe(8);
    expect(lines).toEqual(["CCCC"]);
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
