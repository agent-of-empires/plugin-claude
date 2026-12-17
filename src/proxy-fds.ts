// The sandbox hands its env file to the adapter as fd 9 (`--env-file /dev/fd/9`).
// Match the argv entry exactly so `/dev/fd/90` or `/tmp/dev/fd/9` do not count.
export function sandboxFds(args: string[]): number[] {
  return args.some((a) => a === "/dev/fd/9" || a === "--env-file=/dev/fd/9") ? [9] : [];
}
