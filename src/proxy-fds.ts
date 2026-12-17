// The sandbox hands its env file to the adapter as fd 9 (`--env-file /dev/fd/9`).
// Match the argv entries exactly so `/dev/fd/90` or `/tmp/dev/fd/9` do not count.
export function sandboxFds(args: string[]): number[] {
  const hit = args.some(
    (a, i) =>
      a === "--env-file=/dev/fd/9" ||
      (a === "/dev/fd/9" && args[i - 1] === "--env-file"),
  );
  return hit ? [9] : [];
}
