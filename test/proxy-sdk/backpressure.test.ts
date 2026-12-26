import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createProxy } from "../../src/proxy-sdk/index";
import { ADAPTER, isolatingSigterm, tempDir, until } from "./harness";

const TOTAL = 16 * 1024 * 1024;

describe("backpressure", () => {
  it("pauses the adapter while the worker sink is stalled and resumes on drain", async () => {
    const progress = join(tempDir(), "progress");
    const held: (() => void)[] = [];
    let open = false;
    let received = 0;
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        if (open) {
          cb();
        } else {
          held.push(() => cb());
        }
      },
    });
    const input = new PassThrough();
    const proxy = createProxy({
      pluginId: "p",
      command: process.execPath,
      args: [ADAPTER, "flood", String(TOTAL), progress],
      input,
      output: sink,
    });
    const done = proxy.run();
    // Adapter startup time varies, and a read during its rewrite of the file sees "" (0),
    // so wait for the stall itself: progress above 0 that holds for 200 ms.
    let stalled = 0;
    let previous = -1;
    for (let i = 0; i < 100 && (stalled === 0 || stalled !== previous); i += 1) {
      previous = stalled;
      await new Promise((r) => setTimeout(r, 200));
      stalled = existsSync(progress) ? Number(readFileSync(progress, "utf8")) : 0;
    }
    expect(stalled).toBeGreaterThan(0);
    expect(stalled).toBe(previous);
    expect(stalled).toBeLessThan(TOTAL / 2);

    open = true;
    held.splice(0).forEach((cb) => cb());
    input.end();
    expect(await done).toBe(0);
    expect(Number(readFileSync(progress, "utf8"))).toBeGreaterThanOrEqual(TOTAL);
    expect(received).toBeGreaterThanOrEqual(TOTAL);
  }, 30000);

  it("pauses the worker input while the adapter does not read", async () => {
    await isolatingSigterm(async () => {
      const input = new PassThrough();
      const output = new PassThrough();
      let ready = false;
      output.on("data", () => (ready = true));
      const proxy = createProxy({
        pluginId: "p",
        command: process.execPath,
        args: [ADAPTER, "ignore-term"],
        input,
        output,
        killGraceMs: 100,
      });
      const done = proxy.run();
      await until(() => ready);
      const chunk = Buffer.from(JSON.stringify({ pad: "a".repeat(60000) }) + "\n");
      for (let i = 0; i < 100; i += 1) {
        input.write(chunk);
        await new Promise((r) => setImmediate(r));
      }
      await until(() => input.isPaused());
      process.emit("SIGTERM");
      expect(await done).toBe(137);
    });
  }, 30000);

  describe("an output that never drains", () => {
    const stuckProxy = (extra: { interpreters?: (() => never)[] }) => {
      const file = join(tempDir(), "out.ndjson");
      writeFileSync(file, '{"jsonrpc":"2.0","method":"x"}\n{"jsonrpc":"2.0","method":"y"}\n');
      const input = new PassThrough();
      const proxy = createProxy({
        pluginId: "p",
        command: process.execPath,
        args: [ADAPTER, "emit", file, "0"],
        tracePath: join(tempDir(), "trace"),
        killGraceMs: 150,
        input,
        output: new Writable({ write: () => undefined }),
        ...extra,
      });
      input.end();
      return proxy;
    };
    const openFds = () => readdirSync("/dev/fd").length;

    it("makes run() reject as abandoned within the grace period when the adapter exits", async () => {
      const before = openFds();
      const started = Date.now();
      await expect(stuckProxy({}).run()).rejects.toThrow(/output abandoned after killGraceMs/);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(openFds()).toBe(before);
    }, 10000);

    it("still lets run() reject within the grace period", async () => {
      const before = openFds();
      const started = Date.now();
      const boom = () => {
        throw new Error("boom");
      };
      await expect(stuckProxy({ interpreters: [boom] }).run()).rejects.toThrow(/boom/);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(openFds()).toBe(before);
    }, 10000);

    it("drops queued output after the grace period, even when the sink unblocks later", async () => {
      const file = join(tempDir(), "out.ndjson");
      writeFileSync(file, Array.from({ length: 5 }, () => '{"jsonrpc":"2.0","method":"x"}\n').join(""));
      const input = new PassThrough();
      const chunks: Buffer[] = [];
      const held: (() => void)[] = [];
      const proxy = createProxy({
        pluginId: "p",
        command: process.execPath,
        args: [ADAPTER, "emit", file, "0"],
        killGraceMs: 100,
        input,
        output: new Writable({
          write(chunk: Buffer, _enc, cb) {
            chunks.push(chunk);
            held.push(() => cb());
          },
        }),
      });
      input.end();
      await expect(proxy.run()).rejects.toThrow(/output abandoned/);
      expect(chunks).toHaveLength(1);
      held.splice(0).forEach((cb) => cb());
      await new Promise((r) => setTimeout(r, 100));
      expect(chunks).toHaveLength(1);
    }, 10000);

    it("ignores an emit during the drain window and still resolves with the exit code", async () => {
      const input = new PassThrough();
      const held: (() => void)[] = [];
      const proxy = createProxy({
        pluginId: "p",
        command: process.execPath,
        args: [ADAPTER, "eof"],
        killGraceMs: 3000,
        input,
        output: new Writable({
          write(_chunk: Buffer, _enc, cb) {
            held.push(() => cb());
          },
        }),
      });
      const done = proxy.run();
      input.end();
      await until(() => held.length > 0);
      // The adapter has exited by now; the close drain waits on the held write.
      await new Promise((r) => setTimeout(r, 400));
      proxy.emit({ sessionId: "s", update: { sessionUpdate: "agent_message_chunk" }, aoe: { ephemeral: true } });
      held.splice(0).forEach((cb) => cb());
      expect(await done).toBe(3);
    }, 10000);

    it("spends one grace period on shutdown, not two", async () => {
      const input = new PassThrough();
      let firstWrite = 0;
      const proxy = createProxy({
        pluginId: "p",
        command: process.execPath,
        args: [ADAPTER, "eof"],
        killGraceMs: 500,
        input,
        output: new Writable({
          write() {
            firstWrite ||= Date.now();
          },
        }),
      });
      const done = proxy.run();
      input.end();
      await done.catch(() => undefined);
      // The adapter exits right after its only line; two grace periods would take 1000 ms.
      expect(Date.now() - firstWrite).toBeLessThan(800);
    }, 10000);

    it("settles within the grace when the adapter exits with its output unread behind a paused relay", async () => {
      const progress = join(tempDir(), "progress");
      const trace = join(tempDir(), "trace");
      const input = new PassThrough();
      const warm = createProxy({ pluginId: "p", command: process.execPath, args: [ADAPTER, "eof"], input: new PassThrough(), output: new PassThrough() });
      const warmDone = warm.run();
      (warm as unknown as { input: PassThrough }).input.end();
      await warmDone;
      const before = openFds();
      const proxy = createProxy({
        pluginId: "p",
        command: process.execPath,
        // 18 lines of ~65 KB: more than the 1 MiB pause threshold, few enough for the adapter to finish writing.
        args: [ADAPTER, "flood", String(18 * 65001), progress],
        tracePath: trace,
        killGraceMs: 300,
        input,
        output: new Writable({ write: () => undefined }),
      });
      const done = proxy.run();
      input.end();
      const started = Date.now();
      await expect(done).rejects.toThrow(/output abandoned after killGraceMs/);
      expect(Date.now() - started).toBeLessThan(2000);
      await new Promise((r) => setTimeout(r, 100));
      expect(openFds()).toBe(before);
    }, 15000);
  });
});
