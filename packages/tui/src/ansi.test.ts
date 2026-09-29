/**
 * Terminal drawing primitives.
 *
 * The braille chart packs a 2x4 dot matrix per character using Unicode's own
 * dot numbering, which is not raster order — an easy thing to get subtly wrong
 * in a way that still looks plausible, so the geometry is asserted directly.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { C, TONE, bold, chart, columns, coreBars, coreGrid, gauge, panel, scrubControl, truncate, visibleLength } from "./ansi.ts";

/**
 * Evaluate an expression against ansi.ts in a process whose colour switch is
 * pinned by the environment.
 *
 * `COLOR_ENABLED` is read once at import, so a test process inherits whatever
 * the terminal or CI happens to provide. The colour and no-colour renderings
 * are different code paths, and branching on the ambient value would leave one
 * of them unchecked in any given run.
 *
 * Each caller carries a raised timeout: the child is a full bun start-up, which
 * on a loaded machine runs past the 5s default.
 */
async function drawIn<T>(childEnv: Record<string, string>, expr: string): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "sparktop-ansi-"));
  const script = join(dir, "draw.ts");
  writeFileSync(
    script,
    `import * as ansi from ${JSON.stringify(join(import.meta.dir, "ansi.ts"))};\n` +
      `process.stdout.write(JSON.stringify(${expr}));\n`
  );
  // Unset rather than set-to-undefined: an inherited NO_COLOR would otherwise
  // beat the FORCE_COLOR this test is asking for. TERM is pinned too, since a
  // `dumb` TERM disables colour outright and CI runners set it.
  const env: Record<string, string | undefined> = {
    ...process.env,
    TERM: "xterm-256color",
    ...childEnv,
  };
  if (childEnv.NO_COLOR === undefined) delete env.NO_COLOR;
  if (childEnv.FORCE_COLOR === undefined) delete env.FORCE_COLOR;
  const proc = Bun.spawn(["bun", "run", script], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  await proc.exited;
  if (proc.exitCode !== 0) throw new Error(`ansi child exited ${proc.exitCode}: ${err}`);
  return JSON.parse(out) as T;
}

const COLOURED = { FORCE_COLOR: "1" };
const UNCOLOURED = { NO_COLOR: "1", FORCE_COLOR: "1" };

/** One gauge row, drawn with colour pinned to the given mode. */
const gaugeIn = (mode: Record<string, string>, pct: number, width: number): Promise<string> =>
  drawIn<string[]>(mode, `ansi.gauge(${pct}, ${width}, 1, ansi.TONE.series1)`).then((rows) => rows[0]!);

/** The escape byte, named so assertions never embed a raw control character. */
const ESC = String.fromCharCode(27);

/** One SGR sequence, for counting colour runs. */
const escapeRun = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

/** Strip SGR so assertions see only glyphs. */
const plain = (s: string) => s.replace(escapeRun, "");

describe("braille chart", () => {
  test("returns exactly the requested number of rows", () => {
    expect(chart([1, 2, 3], 20, 4)).toHaveLength(4);
    expect(chart([1, 2, 3], 20, 1)).toHaveLength(1);
  });

  test("puts a high value at the top row and a low one at the bottom", () => {
    const high = chart(Array(40).fill(100), 20, 4, { max: 100 }).map(plain);
    expect(high[0]!.trim()).not.toBe("");
    expect(high[3]!.trim()).toBe("");

    const low = chart(Array(40).fill(0), 20, 4, { max: 100 }).map(plain);
    expect(low[0]!.trim()).toBe("");
    expect(low[3]!.trim()).not.toBe("");
  });

  test("draws only braille glyphs or spaces", () => {
    const rows = chart([0, 25, 50, 75, 100, 60, 30], 20, 4, { max: 100 }).map(plain);
    for (const ch of rows.join("")) {
      const ok = ch === " " || (ch.charCodeAt(0) >= 0x2800 && ch.charCodeAt(0) <= 0x28ff);
      expect(ok).toBe(true);
    }
  });

  test("connects consecutive samples instead of leaving isolated dots", () => {
    // A jump from bottom to top must paint the rows in between, or the line
    // reads as two unrelated specks.
    const rows = chart([0, 100], 20, 4, { max: 100 }).map(plain);
    const painted = rows.filter((r) => r.trim() !== "").length;
    expect(painted).toBe(4);
  });

  test("anchors the newest sample at the right edge", () => {
    // Two samples in a 20-wide chart should sit at the right, not the left.
    const rows = chart([100, 100], 20, 2, { max: 100 }).map(plain);
    const top = rows[0]!;
    expect(top.trimEnd().length).toBe(top.length);
    expect(top.startsWith(" ")).toBe(true);
  });

  test("sizes the axis gutter to the label, so wide units do not shift the plot", () => {
    const narrow = chart([1], 30, 2, { format: (v) => `${v.toFixed(0)}%` }).map(plain);
    const wide = chart([1], 30, 2, { format: (v) => `${v.toFixed(0)} Mbps` }).map(plain);
    // Same overall width either way; only the split between gutter and plot moves.
    expect(narrow[0]!.length).toBe(wide[0]!.length);
    expect(wide[0]!).toContain("Mbps");
  });

  test("survives an empty series and a flat zero series", () => {
    expect(() => chart([], 20, 4)).not.toThrow();
    expect(chart([], 20, 4)).toHaveLength(4);
    // A flat zero line must not divide by a zero range.
    const flat = chart([0, 0, 0], 20, 3).map(plain);
    expect(flat.join("")).not.toContain("NaN");
  });

  test("degrades to nothing rather than garbage when there is no room", () => {
    expect(chart([1, 2], 3, 4)).toEqual([]);
    expect(chart([1, 2], 20, 0)).toEqual([]);
  });
});

describe("panel", () => {
  test("every line is exactly the requested width, colour or not", () => {
    const rows = panel("Title", ["plain", C.series1("coloured"), bold("bold")], 40).map(plain);
    for (const r of rows) expect(r.length).toBe(40);
  });

  test("truncates over-long content rather than letting it wrap and break the box", () => {
    const rows = panel("T", ["x".repeat(200)], 30).map(plain);
    expect(rows.every((r) => r.length === 30)).toBe(true);
    expect(rows[1]).toContain("…");
  });

  test("keeps the title in the top border", () => {
    const rows = panel("Nodes", ["a"], 30).map(plain);
    expect(rows[0]).toContain("Nodes");
    expect(rows[0]!.startsWith("╭")).toBe(true);
    expect(rows[rows.length - 1]!.startsWith("╰")).toBe(true);
  });

  test("gives up on a box too narrow to hold one, returning the content", () => {
    // A border would consume more columns than the content has.
    expect(panel("T", ["abc"], 6)).toEqual(["abc"]);
  });

  test("keeps the box intact when the coloured content is truncated", async () => {
    /*
     * Truncation has to cut on the reset that closes a style, or the leftover
     * escape colours the border and the box falls apart. Uncovered without this
     * child, since the panel here draws with colour off.
     */
    const rows = await drawIn<string[]>(
      COLOURED,
      `ansi.panel("T", [ansi.C.series1("x".repeat(200))], 30)`
    );
    expect(rows.map(plain).every((r) => r.length === 30)).toBe(true);
    expect(rows.map(plain)[1]).toContain("…");
  }, 20_000);
});

describe("text width", () => {
  test("counts an emoji as the two cells it occupies, not its two code units", () => {
    // One code point, two UTF-16 code units, two cells: the last two agree by
    // accident, which is why the wide case below is the one that separates them.
    expect([..."🧪"].length).toBe(1);
    expect("🧪".length).toBe(2);
    expect(visibleLength("🧪a")).toBe(3);
  });

  test("counts a CJK ideograph as two cells and ASCII as one", () => {
    expect(visibleLength("北京")).toBe(4);
    expect(visibleLength("ab")).toBe(2);
  });

  test("counts a combining accent as no cell of its own", () => {
    // "é" written as e + combining acute.
    expect(visibleLength("é")).toBe(1);
  });

  test("ignores escape sequences in the width", () => {
    expect(visibleLength("\x1b[38;2;1;2;3mok\x1b[0m")).toBe(2);
  });

  test("truncation never splits a surrogate pair", async () => {
    // Cutting between the halves leaves a lone surrogate, which a terminal
    // prints as U+FFFD in place of the emoji.
    const out = await drawIn<string>(UNCOLOURED, `ansi.truncate("a🧪bcd", 4)`);
    expect([...out]).toContain("🧪");
    expect(out).toBe("a🧪…");
  });

  test("truncation of wide characters stops at the requested cells", () => {
    // "北京" is four cells; three leaves room for one ideograph and the ellipsis.
    expect(visibleLength(truncate("北京", 3))).toBe(3);
  });

  test("truncation keeps the escape that closes a style", async () => {
    const out = await drawIn<string>(COLOURED, `ansi.truncate(ansi.C.series1("北京北京"), 5)`);
    expect(out.endsWith("\x1b[0m")).toBe(true);
  });
});

describe("coreBars", () => {
  const tone = () => (s: string) => s;

  test("draws one glyph per core", () => {
    expect(plain(coreBars([0, 50, 100], tone)).length).toBe(3);
  });

  test("distinguishes an idle core from a lightly loaded one", () => {
    // Both would round to the same level without a floor, and "some load" is
    // exactly what a per-core view exists to show.
    const [idle, light] = plain(coreBars([0, 3], tone));
    expect(idle).not.toBe(light);
  });

  test("clamps out-of-range values instead of indexing past the ramp", () => {
    expect(() => coreBars([-20, 250], tone)).not.toThrow();
    expect(plain(coreBars([-20, 250], tone)).length).toBe(2);
  });

  test("is empty for a machine that reported no cores", () => {
    expect(coreBars([], tone)).toBe("");
  });
});

describe("gauge", () => {
  test("every row is exactly the requested width", () => {
    for (const pct of [0, 1, 37, 99, 100]) {
      for (const row of gauge(pct, 30, 3, TONE.series1).map(plain)) expect(row.length).toBe(30);
    }
  });

  test("fills in proportion to the value", () => {
    const full = plain(gauge(100, 20, 1, TONE.series1)[0]!);
    const empty = plain(gauge(0, 20, 1, TONE.series1)[0]!);
    expect(full).not.toContain("░");
    // 0% still shows its label, so only the fill glyph is absent.
    expect(empty).not.toContain("█");
  });

  test("labels inside the filled block once it is wide enough", () => {
    const row = plain(gauge(80, 40, 1, TONE.series1)[0]!);
    const at = row.indexOf("80%");
    // 80% of 40 is 32 columns; the label belongs inside that, not past it.
    expect(at).toBeGreaterThan(0);
    expect(at + 3).toBeLessThanOrEqual(32);
  });

  test("still labels a value too small to hold the text", () => {
    expect(plain(gauge(2, 30, 1, TONE.series1)[0]!)).toContain("2%");
  });

  test("clamps rather than overflowing on out-of-range input", () => {
    expect(plain(gauge(-5, 20, 1, TONE.series1)[0]!).length).toBe(20);
    expect(plain(gauge(400, 20, 1, TONE.series1)[0]!).length).toBe(20);
  });

  test("declines to draw when there is no room", () => {
    expect(gauge(50, 3, 1, TONE.series1)).toEqual([]);
    expect(gauge(50, 20, 0, TONE.series1)).toEqual([]);
  });

  test("emits runs, not one escape pair per cell", async () => {
    /*
     * Colouring each cell individually is what drew a visible box around the
     * number: the terminal treats every cell as its own styled span. A 40-wide
     * gauge has at most a handful of distinct runs. Counted with colour forced
     * on, since a no-colour run emits no escapes at all and the count would be
     * zero for the wrong reason.
     */
    const row = await gaugeIn(COLOURED, 60, 40);
    const escapes = row.match(escapeRun) ?? [];
    expect(escapes.length).toBeGreaterThan(0);
    expect(escapes.length).toBeLessThanOrEqual(12);
  }, 20_000);

  test("fills with a background when colour is on", async () => {
    /*
     * Block glyphs leave hairline seams between cells, so a coloured gauge is
     * painted as a background rather than as a run of block characters.
     */
    const row = await gaugeIn(COLOURED, 60, 40);
    expect(plain(row)).not.toContain("█");
    expect(row).toContain("48;2;");
    expect(plain(row)).toHaveLength(40);
  }, 20_000);

  test("fills with glyphs when NO_COLOR wins over FORCE_COLOR", async () => {
    /*
     * Without colour the background would be blank space saying nothing, so the
     * glyphs come back — which is what a NO_COLOR run or a plain-text capture
     * gets. NO_COLOR has to beat FORCE_COLOR, or a user who asked for no colour
     * still gets escapes.
     */
    const row = await gaugeIn(UNCOLOURED, 60, 40);
    expect(plain(row)).toContain("█");
    expect(plain(row)).toContain("░");
    expect(row).not.toContain(ESC);
    expect(plain(row)).toHaveLength(40);
  }, 20_000);
});

describe("coreGrid", () => {
  const tone = () => (s: string) => s;

  test("tiles cores into rows without exceeding the width", () => {
    const rows = coreGrid(Array.from({ length: 20 }, () => 50), 120, tone, 4).map(plain);
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(r.length).toBeLessThanOrEqual(120);
  });

  test("numbers every core exactly once", () => {
    const cells = coreGrid(Array.from({ length: 20 }, () => 0), 120, tone, 4)
      .map(plain)
      .join(" ")
      .split("[")
      .slice(1);
    expect(cells).toHaveLength(20);
    // The index precedes each cell's opening bracket; collect and compare as a set.
    const text = coreGrid(Array.from({ length: 20 }, () => 0), 120, tone, 4).map(plain).join("\n");
    const seen = [...text.matchAll(/(\d+) \[/g)].map((m) => Number(m[1]));
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  test("gives up when a cell would be too narrow to read", () => {
    // Better to fall back to the one-glyph-per-core row than print noise.
    expect(coreGrid([1, 2, 3, 4], 20, tone, 4)).toEqual([]);
  });

  test("is empty for a machine that reported no cores", () => {
    expect(coreGrid([], 120, tone)).toEqual([]);
  });
});

describe("columns", () => {
  test("pads a short block so its neighbour stays aligned", () => {
    const rows = columns([{ lines: ["a"], width: 10 }, { lines: ["b", "c"], width: 10 }]).map(plain);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.length).toBe(22);
  });

  test("passes a single block through untouched", () => {
    expect(columns([{ lines: ["only"], width: 10 }])).toEqual(["only"]);
  });

  test("ignores empty blocks rather than leaving a gap", () => {
    expect(columns([{ lines: [], width: 10 }, { lines: ["x"], width: 4 }])).toEqual(["x"]);
  });
});

describe("scrubControl", () => {
  // Erase-display and set-window-title, as a remote model id might carry them.
  const CSI_2J = "\x1b[2J";
  const OSC_TITLE = "\x1b]0;retitled\x07";

  test("keeps this app's colour and drops a name that carries an escape", () => {
    const hostile = `● ${CSI_2J}spark-01 gpt-x${OSC_TITLE}`;
    expect(scrubControl(hostile)).toBe("● spark-01 gpt-x");
    expect(scrubControl(`\x1b[31mred\x1b[0m ok`)).toBe(`\x1b[31mred\x1b[0m ok`);
  });

  test("drops the control characters that would break a frame line", () => {
    expect(scrubControl("a\nb\rc\td\x7fe")).toBe("abcde");
  });

  test("leaves ordinary text and wide characters alone", () => {
    expect(scrubControl("deepseek-v4-flash-0731 · 母さん")).toBe("deepseek-v4-flash-0731 · 母さん");
  });
});
