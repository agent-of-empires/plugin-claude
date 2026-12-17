#!/usr/bin/env node
// Agent of Empires worker: JSON-RPC 2.0 over newline-delimited JSON on stdio.
//
// The host spawns this process and sends one JSON-RPC request per line on stdin.
// The worker is a declared no-op: the manifest needs a runtime worker, but no
// method is served yet, so every request gets -32601. It exits cleanly on EOF.

import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { MethodNotFoundError, RpcResponse, errorResponse } from "./rpc.js";

export function processLine(line: string): RpcResponse | null {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return null;
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return null; // not a JSON-RPC object: ignore
  }
  const message = request as Record<string, unknown>;
  const id = message.id;
  if (id === undefined || id === null) {
    return null; // a notification: no response
  }
  return errorResponse(id, new MethodNotFoundError(String(message.method ?? "")));
}

export function main(): void {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    const response = processLine(trimmed);
    if (response !== null) {
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
