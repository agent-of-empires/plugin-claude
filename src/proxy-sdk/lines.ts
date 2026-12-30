// Byte-preserving NDJSON splitter. Lines keep their delimiter (\n or \r\n).

const LF = 0x0a;

export class LineSplitter {
  // The pieces of the unfinished line, joined once when it ends, so a long line
  // is not copied or scanned again for every chunk.
  private pending: Buffer[] = [];

  /** Returns every complete line in the data so far, each with its delimiter. */
  push(chunk: Buffer): Buffer[] {
    const lines: Buffer[] = [];
    let start = 0;
    for (let i = chunk.indexOf(LF); i !== -1; i = chunk.indexOf(LF, start)) {
      const tail = chunk.subarray(start, i + 1);
      lines.push(this.pending.length === 0 ? tail : Buffer.concat([...this.pending, tail]));
      this.pending = [];
      start = i + 1;
    }
    if (start < chunk.length) {
      this.pending.push(Buffer.from(chunk.subarray(start)));
    }
    return lines;
  }

  /** The final unterminated chunk, if any. */
  end(): Buffer | null {
    if (this.pending.length === 0) {
      return null;
    }
    const rest = Buffer.concat(this.pending);
    this.pending = [];
    return rest;
  }
}

/** Splits a line into its content and delimiter. */
export function splitDelimiter(line: Buffer): { body: Buffer; delimiter: Buffer } {
  if (line.length === 0 || line[line.length - 1] !== LF) {
    return { body: line, delimiter: Buffer.alloc(0) };
  }
  const cut = line.length >= 2 && line[line.length - 2] === 0x0d ? 2 : 1;
  return { body: line.subarray(0, line.length - cut), delimiter: line.subarray(line.length - cut) };
}
