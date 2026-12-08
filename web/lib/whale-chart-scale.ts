// HIP-97: time scale for the expanded whale chart. Once the event has
// passed its scheduled start (live or final), the chart becomes a piecewise
// time scale pinned at the midpoint: [d0, scheduledStart] -> left 50%,
// [scheduledStart, d1] -> right 50%, so pre-game trades stay visible
// (compressed) and the scheduled-start marker lands at the horizontal
// center. Before the start (or with an invalid start) the scale is the
// pre-HIP-97 linear full-width map. invert() is the matching piecewise
// inverse, used by chart hover snapping.

export interface TimeScaleOptions {
  d0: number; // domain start (epoch ms)
  d1: number; // domain end (epoch ms)
  scheduledStart: number; // scheduled start (epoch ms); must lie inside [d0, d1] when split
  split: boolean; // 50/50 midpoint split on/off
  xLeft: number; // pixel x of the plot's left edge
  xRight: number; // pixel x of the plot's right edge
}

export interface TimeScale {
  X: (t: number) => number;
  invert: (x: number) => number;
}

export function makeTimeScale({ d0, d1, scheduledStart, split, xLeft, xRight }: TimeScaleOptions): TimeScale {
  if (!split) {
    return {
      X: (t) => xLeft + ((t - d0) / (d1 - d0)) * (xRight - xLeft),
      invert: (x) => d0 + ((x - xLeft) / (xRight - xLeft)) * (d1 - d0),
    };
  }
  const xMid = (xLeft + xRight) / 2;
  return {
    X: (t) =>
      t <= scheduledStart
        ? xLeft + ((t - d0) / (scheduledStart - d0)) * (xMid - xLeft)
        : xMid + ((t - scheduledStart) / (d1 - scheduledStart)) * (xRight - xMid),
    invert: (x) =>
      x <= xMid
        ? d0 + ((x - xLeft) / (xMid - xLeft)) * (scheduledStart - d0)
        : scheduledStart + ((x - xMid) / (xRight - xMid)) * (d1 - scheduledStart),
  };
}

// HIP-107: x-domain for the whale chart. Upcoming events keep the pre-HIP-107
// formula exactly (scheduledStart included, pad = max(5min, 4% of span),
// linear scale). Once the event has started, the domain hugs the trade times
// so no dead half-chart appears when the tape sits on one side of the start:
// - trades on both sides of the start: per-side 5% pads with split=true, so
//   the scheduled start stays pinned at the midpoint and first/last points
//   land ~4.8% into their half of the plot.
// - trades on only one side: linear trade-only domain with a 5%-of-span pad
//   on each end, split=false.
// Degenerate spans (single trade) fall back to a fixed 60s pad so d0 < d1.
export interface ChartDomainOptions {
  tradeTimes: number[]; // epoch ms of every trade
  scheduledStart: number; // epoch ms (may be NaN for invalid starts)
  started: boolean; // event is past its scheduled start (live or final)
}

export interface ChartDomain {
  d0: number; // domain start (epoch ms)
  d1: number; // domain end (epoch ms)
  split: boolean; // 50/50 midpoint split on/off
}

const DEGENERATE_PAD = 60e3;

export function computeChartDomain({ tradeTimes, scheduledStart, started }: ChartDomainOptions): ChartDomain {
  if (!started) {
    const times = tradeTimes.concat([scheduledStart]);
    const tMin = Math.min(...times);
    const tMax = Math.max(...times);
    const pad = Math.max(5 * 60e3, (tMax - tMin) * 0.04);
    return { d0: tMin - pad, d1: tMax + pad, split: false };
  }
  const tMin = Math.min(...tradeTimes);
  const tMax = Math.max(...tradeTimes);
  if (tMin < scheduledStart && tMax > scheduledStart) {
    const leftSpan = scheduledStart - tMin;
    const rightSpan = tMax - scheduledStart;
    return { d0: tMin - leftSpan * 0.05, d1: tMax + rightSpan * 0.05, split: true };
  }
  const span = tMax - tMin;
  const pad = span > 0 ? span * 0.05 : DEGENERATE_PAD;
  return { d0: tMin - pad, d1: tMax + pad, split: false };
}
