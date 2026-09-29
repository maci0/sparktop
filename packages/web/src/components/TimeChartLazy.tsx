/**
 * uPlot, fetched when the first chart is actually drawn.
 *
 * The chart library is a quarter of the dashboard's JavaScript and every
 * caller already has a "not enough data yet" state that renders before it:
 * a chart is only mounted once history has two samples, which is a second or
 * two after the shell has painted. Holding the library in the entry bundle
 * spends those bytes on a frame that has already happened.
 *
 * The placeholder is the chart's own host box at the same size, so the plot
 * appears in the space it was always going to occupy.
 */

import { lazyView } from "./lazy";
import type { TimeChartProps } from "./TimeChart";

const loadTimeChart = async () => ({ default: (await import("./TimeChart")).TimeChart });

function ChartBox({ height = 120, grow = false, minHeight = 140 }: TimeChartProps) {
  return (
    <div
      style={
        grow
          ? { height: "100%", minHeight, width: "100%", minWidth: 0, overflow: "hidden" }
          : { height, width: "100%", minWidth: 0, overflow: "hidden" }
      }
    />
  );
}

export const TimeChart = lazyView<TimeChartProps>(loadTimeChart, "chart", ChartBox);
