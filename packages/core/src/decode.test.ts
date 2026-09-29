/**
 * Decoder tests. The point of every case is a character that a chunk boundary
 * would otherwise cut in half.
 */

import { describe, expect, test } from "bun:test";
import { streamDecoder } from "./decode.ts";

describe("streamDecoder", () => {
  test("reassembles a multi-byte character split across chunks", () => {
    // "北京" — three bytes per character, cut in the middle of the first one.
    const bytes = Buffer.from("北京", "utf8");
    const d = streamDecoder();
    expect(d.push(bytes.subarray(0, 2))).toBe("");
    expect(d.push(bytes.subarray(2))).toBe("北京");
    expect(d.end()).toBe("");
  });

  test("holds an astral character split between its surrogate halves", () => {
    // U+1F9EA, "🧪": four bytes, and two UTF-16 code units in the output.
    const bytes = Buffer.from("🧪", "utf8");
    const d = streamDecoder();
    expect(d.push(bytes.subarray(0, 3))).toBe("");
    expect(d.push(bytes.subarray(3)) + d.end()).toBe("🧪");
  });

  test("decodes a whole body delivered one byte at a time", () => {
    const text = "model: café-日本語/模型 v1.5 ✅";
    const d = streamDecoder();
    let out = "";
    for (const b of Buffer.from(text, "utf8")) out += d.push(Buffer.from([b]));
    expect(out + d.end()).toBe(text);
  });

  test("a character that never completes is replaced, not dropped silently", () => {
    const d = streamDecoder();
    expect(d.push(Buffer.from("ok", "utf8"))).toBe("ok");
    expect(d.push(Buffer.from([0xe6, 0xb8]))).toBe("");
    expect(d.end()).toBe("\uFFFD");
  });

  test("invalid bytes inside a body become a replacement character", () => {
    // A latin-1 "é" (0xe9) is not valid UTF-8 on its own.
    const d = streamDecoder();
    expect(d.push(Buffer.from([0x61, 0xe9, 0x62]))).toBe("a\uFFFDb");
  });
});
