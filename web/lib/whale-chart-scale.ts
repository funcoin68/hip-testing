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
