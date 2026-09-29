/**
 * UTF-8 decoding across chunk boundaries.
 *
 * A command's output arrives as SSH packets, and a packet boundary falls
 * wherever the transport put it: mid-word, mid-line, mid-UTF-8-sequence.
 * Decoding each chunk on its own (`buffer.toString()`) is fine until a
 * multi-byte character straddles two of them, and then each half decodes as
 * U+FFFD and the character is gone for good. A container name, model name or
 * error message with one non-ASCII character in it is enough to hit the
 * boundary, and the collector reads those names as identity, so the corruption
 * is not cosmetic.
 *
 * A streaming decoder holds the incomplete tail until the bytes that complete
 * it arrive. Invalid bytes still become U+FFFD, which is the right behaviour
 * for command output: the alternative is dropping a line the operator needs to
 * read.
 */
export interface StreamDecoder {
  /** Decode one chunk. Returns whatever is complete, possibly "". */
  push(chunk: Uint8Array): string;
  /** Decode any bytes held back, then stop. */
  end(): string;
}

const UTF8 = "utf-8";

export function streamDecoder(): StreamDecoder {
  const decoder = new TextDecoder(UTF8);
  return {
    push: (chunk) => decoder.decode(chunk, { stream: true }),
    end: () => decoder.decode(),
  };
}
