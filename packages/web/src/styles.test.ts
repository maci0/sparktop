/**
 * Theme token contract.
 *
 * styles.css is the single source of the palette, and two ways it silently
 * rots were both live before this test existed: a component asking for a token
 * that was never declared (so `var(--x)` resolves to nothing and the property
 * it was on falls back to its initial value), and the two hand-written dark
 * blocks drifting apart from each other. Neither shows up in a build.
 */

import { describe, expect, test } from "bun:test";

const SRC = import.meta.dir;
const css = await Bun.file(`${SRC}/styles.css`).text();

/** Custom properties declared in one `{ ... }` block. */
function declaredIn(block: string): Set<string> {
  const start = block.indexOf("{");
  const body = block.slice(start + 1, block.indexOf("}", start));
  return new Set([...body.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
}

const LIGHT = declaredIn(css.slice(css.indexOf(":root {")));
const MEDIA_DARK = declaredIn(css.slice(css.indexOf("@media (prefers-color-scheme: dark)")));
const STAMP_DARK = declaredIn(css.slice(css.indexOf(':root[data-theme="dark"]')));

/** Every source file, minus the tests themselves. */
async function sources(): Promise<{ path: string; text: string }[]> {
  const glob = new Bun.Glob("**/*.{ts,tsx,css}");
  const out: { path: string; text: string }[] = [];
  for await (const rel of glob.scan({ cwd: SRC })) {
    if (rel.endsWith(".test.ts")) continue;
    out.push({ path: rel, text: await Bun.file(`${SRC}/${rel}`).text() });
  }
  return out;
}

describe("theme tokens", () => {
  test("the two dark blocks declare the same tokens", () => {
    // Dark is written out twice on purpose, so the explicit toggle wins in both
    // directions. Duplication is the cost; drift between the two copies is the
    // thing that must not survive, because it means the toggle only works
    // against the OS preference and not against itself.
    //
    // The status colours are absent from both dark blocks on purpose: the
    // series set is re-stepped for the dark surface, status is not, so a dark
    // block declaring it would be a second, divergent copy of the same value.
    expect([...MEDIA_DARK].sort()).toEqual([...STAMP_DARK].sort());
  });

  test("no dark-mode token is missing in light", () => {
    const orphans = [...MEDIA_DARK].filter((t) => !LIGHT.has(t));
    expect(orphans).toEqual([]);
  });

  test("every literal var(--token) in the web sources is declared somewhere", async () => {
    // Declared anywhere, not only in :root: a component may own a local custom
    // property such as the halo peak. Only names that are never written down
    // are a fault, since those resolve to nothing at paint time.
    //
    // The terminator is a comma or a closing paren, so an interpolated name
    // (`var(--series-${i + 1})`) is skipped while a fallback
    // (`var(--surface-3, var(--axis))`) is still checked -- the fallback is what
    // hid an undeclared token in the first place. The series scale is fixed and
    // declared for slots 1 to 8.
    const declared = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
    const missing: string[] = [];
    for (const { path, text } of await sources()) {
      for (const m of text.matchAll(/var\((--[a-z0-9-]+)[,)]/g)) {
        if (!declared.has(m[1]!)) missing.push(`${path}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("text drawn on a filled accent uses the on-accent token, not white", async () => {
    // White on the accent is 3.9:1 in light and 2.4:1 in dark, below AA at the
    // 11-12px these chips render, so a bare text-white here is a regression
    // even when it looks fine in review.
    const bad: string[] = [];
    for (const { path, text } of await sources()) {
      for (const m of text.matchAll(/bg-(?:accent|\[color:var\(--accent\)\])[^"']*text-white/g)) {
        bad.push(`${path}: ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
