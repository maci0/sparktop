/**
 * The wire format shared by every probe, whichever tier wrote it.
 *
 * The shell programs in probe.ts emit this and the parsers in parse.ts read it,
 * so neither can be changed without the other breaking. It lives here, below
 * both, because it is the contract between them and not the business of either
 * one: a parser that imports the shell programs to get its separators is
 * reading a generator in order to understand the text it was handed.
 */

/** ASCII record separator. Delimits sections in probe output. */
export const RS = "\x1e";
/** ASCII unit separator. Delimits fields within a line. */
export const US = "\x1f";

/** An inference server found by the slow tier's discovery pass. */
export interface DiscoveredEndpoint {
  port: number;
  /** How it answered: Prometheus metrics, Ollama's JSON API, or OpenAI-only. */
  kind: "metrics" | "ollama" | "openai";
  /**
   * Model name learned at discovery, for engines whose metrics do not label it.
   * llama.cpp is the case that needs this; vLLM and SGLang carry it on every
   * sample and do not.
   */
  model?: string;
}
