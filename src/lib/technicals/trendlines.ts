import { Candle } from "./indicators";

/**
 * TREND LINES — fitted to confirmed swing pivots.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────
 *
 * Trend lines were requested repeatedly and reported ABSENT by every study in
 * this project rather than approximated, because approximating them would have
 * meant measuring something else and calling it trend lines. This is the real
 * implementation.
 *
 * ── THE LOOK-AHEAD TRAP, WHICH IS THE WHOLE DIFFICULTY ──────────────────
 *
 * A swing high at bar j is not knowable at bar j. It is only knowable once
 * bars j+1..j+W have printed lower highs. Any trend-line implementation that
 * collects pivots from the full series and then "walks forward" through it is
 * drawing lines through points the market had not yet revealed, and will
 * produce beautiful backtests that cannot be traded.
 *
 * So `findPivots` returns a pivot ONLY if the confirming window has already
 * closed, and every pivot carries `confirmedAt` — the first index at which a
 * trader could have known about it. `findTrendLines(bars, asOf)` then refuses
 * to use any pivot whose `confirmedAt` exceeds `asOf`. The discipline is
 * enforced in the type, not left to the caller's memory.
 *
 * ── WHAT MAKES A LINE REAL ──────────────────────────────────────────────
 *
 * Two points define a line; they do not make it meaningful. Any two pivots can
 * be connected, and with 30 pivots there are 435 such lines, most of them
 * noise. A line earns its place by what happened AFTER it was drawn: how often
 * price returned to it and respected it (touches), and how often price closed
 * decisively through it (breaks). A line with four touches and no breaks is
 * structure; a line with two anchors and nothing since is a coincidence.
 */

export interface Pivot {
  /** Bar index of the extreme itself. */
  index: number;
  price: number;
  kind: "high" | "low";
  /** First index at which this pivot was knowable. Never use it before this. */
  confirmedAt: number;
}

export interface TrendLine {
  kind: "support" | "resistance";
  /** Price change per bar. Positive = rising. */
  slope: number;
  /** Price the line implies at bar 0, so `valueAt` is a plain affine read. */
  intercept: number;
  /** Indices of the two anchoring pivots, oldest first. */
  anchors: [number, number];
  /** Returns to the line that held, after the second anchor. */
  touches: number;
  /** Closes decisively through the line, after the second anchor. */
  breaks: number;
  /** Bars spanned from first anchor to `asOf`. */
  age: number;
  /** touches weighted against breaks and length. Higher is stronger. */
  strength: number;
}

export function valueAt(line: TrendLine, index: number): number {
  return line.intercept + line.slope * index;
}

/**
 * Confirmed swing pivots, oldest first.
 *
 * `window` bars on EACH side must be strictly less extreme. A pivot is
 * therefore reported with `confirmedAt = index + window`, and callers
 * evaluating bar `i` must ignore anything with `confirmedAt > i`.
 */
export function findPivots(bars: Candle[], window = 5): Pivot[] {
  const out: Pivot[] = [];
  if (bars.length < window * 2 + 1) return out;
  for (let i = window; i < bars.length - window; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - window; j <= i + window; j++) {
      if (j === i) continue;
      if (bars[j].high >= bars[i].high) isHigh = false;
      if (bars[j].low <= bars[i].low) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) out.push({ index: i, price: bars[i].high, kind: "high", confirmedAt: i + window });
    if (isLow) out.push({ index: i, price: bars[i].low, kind: "low", confirmedAt: i + window });
  }
  return out;
}

/** Lines are scored only on what happened after their second anchor. */
function scoreLine(
  bars: Candle[],
  kind: "support" | "resistance",
  slope: number,
  intercept: number,
  from: number,
  asOf: number,
  tol: number,
): { touches: number; breaks: number } {
  let touches = 0, breaks = 0;
  let inTouch = false;
  for (let i = from + 1; i <= asOf; i++) {
    const line = intercept + slope * i;
    if (!(line > 0)) continue;
    const probe = kind === "support" ? bars[i].low : bars[i].high;
    const close = bars[i].close;
    const through = kind === "support" ? close < line - tol : close > line + tol;
    if (through) { breaks++; inTouch = false; continue; }
    const near = Math.abs(probe - line) <= tol;
    // A run of adjacent bars at the line is ONE touch, not five. Without this
    // a quiet consolidation along a line scores like repeated respect.
    if (near && !inTouch) { touches++; inTouch = true; }
    else if (!near) inTouch = false;
  }
  return { touches, breaks };
}

export interface TrendLineOptions {
  /** Pivot confirmation window. */
  pivotWindow?: number;
  /** Touch/break tolerance, in absolute price. Usually a fraction of ATR. */
  tolerance: number;
  /** Ignore pivots older than this many bars before `asOf`. */
  lookback?: number;
  /** A line must have at least this many touches to be returned at all. */
  minTouches?: number;
}

/**
 * The strongest support and resistance lines knowable at `asOf`.
 *
 * Returns at most one of each kind — the highest-scoring. Callers wanting the
 * full candidate set should use `allTrendLines`.
 */
export function findTrendLines(
  bars: Candle[],
  asOf: number,
  opts: TrendLineOptions,
): { support: TrendLine | null; resistance: TrendLine | null } {
  const all = allTrendLines(bars, asOf, opts);
  const best = (k: "support" | "resistance") =>
    all.filter((l) => l.kind === k).sort((a, b) => b.strength - a.strength)[0] ?? null;
  return { support: best("support"), resistance: best("resistance") };
}

export function allTrendLines(bars: Candle[], asOf: number, opts: TrendLineOptions): TrendLine[] {
  const window = opts.pivotWindow ?? 5;
  const lookback = opts.lookback ?? 250;
  const minTouches = opts.minTouches ?? 1;
  const tol = opts.tolerance;
  if (!(tol > 0) || asOf >= bars.length) return [];

  const floor = Math.max(0, asOf - lookback);
  // *** The look-ahead guard. A pivot is invisible until its window closes. ***
  const pivots = findPivots(bars.slice(0, asOf + 1), window)
    .filter((p) => p.confirmedAt <= asOf && p.index >= floor);

  const out: TrendLine[] = [];
  for (const kind of ["support", "resistance"] as const) {
    const pts = pivots.filter((p) => p.kind === (kind === "support" ? "low" : "high"));
    for (let a = 0; a < pts.length; a++) {
      for (let b = a + 1; b < pts.length; b++) {
        const p1 = pts[a], p2 = pts[b];
        const run = p2.index - p1.index;
        if (run < window * 2) continue;          // adjacent pivots fit noise
        const slope = (p2.price - p1.price) / run;
        const intercept = p1.price - slope * p1.index;

        /*
         * A support line must not cut through the lows that sit BETWEEN its
         * anchors, and a resistance line must not cut through the highs.
         * Without this a line can be anchored on two arbitrary points with the
         * entire intervening range on the wrong side of it, which is not a
         * trend line in any sense a trader would recognise.
         */
        let valid = true;
        for (let i = p1.index; i <= p2.index; i++) {
          const line = intercept + slope * i;
          if (kind === "support" ? bars[i].low < line - tol : bars[i].high > line + tol) {
            valid = false; break;
          }
        }
        if (!valid) continue;

        const { touches, breaks } = scoreLine(
          bars, kind, slope, intercept, p2.confirmedAt, asOf, tol,
        );
        if (touches < minTouches) continue;
        const age = asOf - p1.index;
        /*
         * Touches are the evidence; breaks are counter-evidence and weigh
         * double, because a line price has closed through is not providing
         * support whatever its history. Length is a mild bonus — a line that
         * has survived 200 bars says more than one that has survived 30 — and
         * enters as a log so it cannot dominate the touch count.
         */
        const strength = touches - 2 * breaks + Math.log1p(age) / 3;
        out.push({ kind, slope, intercept, anchors: [p1.index, p2.index], touches, breaks, age, strength });
      }
    }
  }
  return out;
}

export interface TrendLineContext {
  support: TrendLine | null;
  resistance: TrendLine | null;
  /** Signed distance to support in ATR. Positive = price above the line. */
  supportDistanceAtr: number | null;
  /** Signed distance to resistance in ATR. Negative = price below the line. */
  resistanceDistanceAtr: number | null;
  /** Slope of the dominant line, normalised to ATR per bar. */
  slopeAtr: number | null;
  /** "up" if both lines rise, "down" if both fall, else "mixed"/"none". */
  channel: "up" | "down" | "mixed" | "none";
}

/** The trend-line read at `asOf`, in ATR units so it is comparable across names. */
export function trendLineContext(
  bars: Candle[],
  asOf: number,
  atrAbs: number,
  opts?: Partial<TrendLineOptions>,
): TrendLineContext {
  const { support, resistance } = findTrendLines(bars, asOf, {
    tolerance: atrAbs * 0.5, ...opts,
  });
  const price = bars[asOf].close;
  const sD = support ? (price - valueAt(support, asOf)) / atrAbs : null;
  const rD = resistance ? (price - valueAt(resistance, asOf)) / atrAbs : null;
  const dominant = !support ? resistance
    : !resistance ? support
      : support.strength >= resistance.strength ? support : resistance;
  const channel: TrendLineContext["channel"] =
    support && resistance
      ? (support.slope > 0 && resistance.slope > 0 ? "up"
        : support.slope < 0 && resistance.slope < 0 ? "down" : "mixed")
      : support || resistance ? "mixed" : "none";
  return {
    support, resistance,
    supportDistanceAtr: sD, resistanceDistanceAtr: rD,
    slopeAtr: dominant ? dominant.slope / atrAbs : null,
    channel,
  };
}
