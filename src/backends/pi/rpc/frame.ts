/**
 * Line framing for PI's RPC mode: `pi --mode rpc` writes one JSON record per
 * LF-terminated line on stdout, and reads one command per line on stdin.
 *
 * Two rules this module exists to hold:
 *
 * 1. Decode UTF-8 first, split on LF second. Node's `readline` (and any
 *    `toString()` per chunk) treats U+2028/U+2029 as line breaks and would cut
 *    a JSON string in half; PI's own text can contain them.
 * 2. A multi-byte character may be split across two chunks; the streaming
 *    decoder keeps the partial sequence until the rest arrives.
 */
export class LineFramer {
  readonly #decoder = new TextDecoder('utf-8')
  #buffer = ''

  /** Feed one chunk; return the complete lines it completed (no trailing CR). */
  push(chunk: Uint8Array): string[] {
    this.#buffer += this.#decoder.decode(chunk, { stream: true })
    return this.#take(false)
  }

  /** Flush what is left: a peer that closed without a final LF. */
  flush(): string[] {
    this.#buffer += this.#decoder.decode()
    return this.#take(true)
  }

  #take(all: boolean): string[] {
    const lines: string[] = []
    // Cut only the finished lines out: splitting the whole buffer on every
    // chunk copies the unterminated tail again and again, which turns one long
    // record (a tool result carrying a file's text) into quadratic work.
    let start = 0
    for (;;) {
      const end = this.#buffer.indexOf('\n', start)
      if (end < 0) break
      const line = this.#buffer.slice(start, end)
      start = end + 1
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
      if (trimmed !== '') lines.push(trimmed)
    }
    this.#buffer = all ? '' : this.#buffer.slice(start)
    return lines
  }
}
