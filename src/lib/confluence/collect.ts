import { Candle, atr, rsi, rsiSeries, macd, stochastic, obvTrend, volumeRatio,
  adx, directionalBias, ema, closes, bollingerBands, rollingVwap } from "../technicals/indicators";
import { buildSupportResistanceZones, buildVolumeProfile, SupportResistanceZone } from "../technicals/marketStructure";
import { fibFromLastLeg } from "../technicals/fibonacci";
import { findCompleted } from "../technicals/harmonics";
import { trendLineContext, valueAt } from "../technicals/trendlines";
import { classifyDivergence } from "../technicals/divergence";
import { classifyRegime } from "../technicals/regimes";
import { Evidence, Direction } from "./types";

/**
 * EVIDENCE COLLECTION.
 *
 * Each collector returns zero or more `Evidence`, every one carrying its own
 * direction, strength, and — if it is a locator — the PRICE it points at.
 * Nothing here decides whether a setup exists; that is the engine's job.
 * These functions only report what each family observes.
 *
 * ── THE RULE EVERY COLLECTOR FOLLOWS ────────────────────────────────────
 *
 * A locator MUST set `locus`. A confirmer MUST leave it null. The engine
 * drops locators with a null locus rather than silently treating them as
 * un-locatable, because a level without a price is the exact defect this
 * module exists to remove.
 */

const nearest = (zones: SupportResistanceZone[], price: number, kind: "support" | "resistance") =>
  zones.filter((z) => z.kind === kind)
    .sort((a, b) => Math.abs((a.priceLow + a.priceHigh) / 2 - price) - Math.abs((b.priceLow + b.priceHigh) / 2 - price))[0];

export interface CollectedEvidence {
  evidence: Evidence[];
  regime: { trend: string; volatility: string; rangeBound: boolean } | null;
  price: number;
  atrAbs: number;
}

export function collectEvidence(
  daily: Candle[],
  opts: { weekly?: Candle[]; monthly?: Candle[] } = {},
): CollectedEvidence | null {
  if (daily.length < 60) return null;
  const a = atr(daily);
  if (!a || a <= 0) return null;
  const i = daily.length - 1;
  const price = daily[i].close;
  const ev: Evidence[] = [];

  // ── LOCATORS ──────────────────────────────────────────────────────────

  // structure: horizontal S/R, per timeframe. Note the timeframe is carried
  // so the engine can refuse to count one level twice for appearing on two
  // charts.
  for (const [tf, bars] of [["1D", daily], ["1W", opts.weekly], ["1M", opts.monthly]] as const) {
    if (!bars || bars.length < 60) continue;
    const prof = buildVolumeProfile(bars);
    let zones: SupportResistanceZone[] = [];
    try { zones = buildSupportResistanceZones(bars, prof, tf); } catch { continue; }
    for (const kind of ["support", "resistance"] as const) {
      const z = nearest(zones, price, kind);
      if (!z) continue;
      const mid = (z.priceLow + z.priceHigh) / 2;
      // A level further than 4 ATR away is not evidence about this trade.
      if (Math.abs(price - mid) > 4 * a) continue;
      /*
       * A zone with no swing touches is a volume-POC artifact, not a level a
       * trader could have drawn. GE produced "1D support 315.00-319.57 (0
       * touches)" which contributed 0.00 strength yet still earned the
       * `levels` group its place in the convergence count. Skip it: evidence
       * worth nothing must not satisfy the independence gate.
       */
      if (z.reactionCount === 0 && z.source === "volume-poc" && z.strength < 20) continue;
      ev.push({
        family: "structure",
        direction: kind === "support" ? "bullish" : "bearish",
        strength: Math.max(0, Math.min(1, z.strength / 100)),
        locus: mid,
        band: { low: z.priceLow, high: z.priceHigh },
        timeframe: tf,
        label: `${tf} ${kind} ${z.priceLow.toFixed(2)}-${z.priceHigh.toFixed(2)}` +
               ` (${z.reactionCount} touches, ${z.status})`,
        touches: z.reactionCount,
        volumeBacked: z.source === "volume-poc" || z.confluence.includes("volume-poc"),
      });
    }
  }

  // trendline: fitted diagonal support/resistance
  const tl = trendLineContext(daily, i, a);
  for (const [line, dir] of [[tl.support, "bullish"], [tl.resistance, "bearish"]] as const) {
    if (!line) continue;
    const lv = valueAt(line, i);
    if (!(lv > 0) || Math.abs(price - lv) > 4 * a) continue;
    ev.push({
      family: "trendline", direction: dir,
      // touches are the evidence; a line with one touch is barely a line
      strength: Math.max(0, Math.min(1, (line.touches - 2 * line.breaks) / 5)),
      locus: lv, timeframe: "1D",
      label: `trendline ${line.kind} @ ${lv.toFixed(2)} (${line.touches} touches, ${line.breaks} breaks)`,
    });
  }

  // ratio: Fibonacci AND harmonic PRZ share a dependency group on purpose —
  // harmonic patterns are DEFINED by Fibonacci ratios, so a 0.786 retracement
  // and a Gartley completing at 0.786 are one fact stated twice.
  const fib = fibFromLastLeg(daily);
  /*
   * ONLY THE LEVEL PRICE IS ACTUALLY AT.
   *
   * The first version emitted every retracement within 1.5 ATR. A five-level
   * ladder spanning a leg will always have SOME level near spot, so "fib
   * confluence" came back true almost every time and dragged the convergence
   * zone wide enough to swallow a support and a resistance at once. On RIOT
   * it emitted all five levels (17.16 through 19.00) as one in-zone cluster.
   *
   * This is the same defect class as the harmonic candidate flag that was
   * true 94% of the time. `atLevel` is the one the library already computes
   * as "price is sitting here", which is the only fib fact that locates a
   * trade.
   */
  if (fib?.atLevel && fib.atLevel.kind === "retracement") {
    const lv = fib.atLevel;
    const w = lv.ratio >= 0.5 && lv.ratio <= 0.786 ? 0.8 : 0.45;
    ev.push({
      family: "ratio",
      direction: fib.direction === "up" ? "bullish" : "bearish",
      strength: w, locus: lv.price, timeframe: "1D",
      label: `fib ${(lv.ratio * 100).toFixed(1)}% @ ${lv.price.toFixed(2)} of ${fib.direction} leg`,
    });
  }
  let completed: ReturnType<typeof findCompleted> = [];
  try { completed = findCompleted(daily, a); } catch { completed = []; }
  for (const h of completed) {
    const age = i - h.d.index;
    if (age > 20) continue;                       // a stale completion is history
    ev.push({
      family: "ratio",
      direction: h.candidate.direction === "bullish" ? "bullish" : "bearish",
      strength: Math.max(0, Math.min(1, h.quality)) * (1 - age / 20),
      locus: h.candidate.prz.mid,
      band: { low: h.candidate.prz.low, high: h.candidate.prz.high },
      timeframe: "1D",
      label: `${h.candidate.pattern} completed ${age}b ago, PRZ ` +
             `${h.candidate.prz.low.toFixed(2)}-${h.candidate.prz.high.toFixed(2)}`,
    });
  }

  // range boundaries — only meaningful when the regime is actually ranging
  const reg = classifyRegime(daily, i);
  if (reg?.rangeBound) {
    const look = daily.slice(-60);
    const hi = Math.max(...look.map((c) => c.high));
    const lo = Math.min(...look.map((c) => c.low));
    if (hi > lo) {
      if (Math.abs(price - lo) <= 2 * a)
        ev.push({ family: "range", direction: "bullish", strength: 0.7, locus: lo,
          timeframe: "1D", label: `range low ${lo.toFixed(2)}` });
      if (Math.abs(price - hi) <= 2 * a)
        ev.push({ family: "range", direction: "bearish", strength: 0.7, locus: hi,
          timeframe: "1D", label: `range high ${hi.toFixed(2)}` });
    }
  }

  /*
   * value area: VWAP as a locator — but only when price is genuinely AT it.
   *
   * At the original 2 ATR tolerance a 20-day VWAP sits near spot almost by
   * construction, so `valuearea` was available as a "second independent
   * group" on nearly every name and was quietly satisfying the convergence
   * gate on its own. Same defect as the fib ladder and the harmonic
   * candidate flag: a condition true almost always distinguishes nothing.
   * 0.5 ATR is what "price is at VWAP" can honestly mean.
   */
  const vwap = rollingVwap(daily, 20);
  if (vwap && Math.abs(price - vwap) <= 0.5 * a) {
    ev.push({ family: "valuearea", direction: price < vwap ? "bearish" : "bullish",
      strength: 0.5, locus: vwap, timeframe: "1D",
      label: `20d VWAP ${vwap.toFixed(2)}` });
  }

  // ── CONTEXT ───────────────────────────────────────────────────────────

  const cl = closes(daily);
  const e20 = ema(cl, 20), e50 = ema(cl, 50), e200 = ema(cl, 200);
  const adxVal = adx(daily);
  const bias = directionalBias(daily);
  if (e50 && e200 && adxVal !== null) {
    const up = price > e50 && e50 > e200;
    const down = price < e50 && e50 < e200;
    if (up || down) {
      ev.push({ family: "trend", direction: up ? "bullish" : "bearish",
        // ADX gates the strength: an aligned stack in a dead tape is weak
        strength: Math.max(0, Math.min(1, adxVal / 40)) * (bias === (up ? "up" : "down") ? 1 : 0.6),
        locus: null, timeframe: "1D",
        label: `EMA50/200 ${up ? "bullish" : "bearish"} stack, ADX ${adxVal.toFixed(0)}` +
               (e20 ? `, EMA20 ${price > e20 ? "above" : "below"}` : ""),
      });
    }
  }
  const bb = bollingerBands(cl);
  if (bb && reg) {
    const width = (bb.upper - bb.lower) / price;
    ev.push({ family: "volatility",
      direction: reg.volatility === "high" ? "bearish" : "bullish",
      strength: 0.3, locus: null, timeframe: "1D",
      label: `vol ${reg.volatility}, BB width ${(100 * width).toFixed(1)}%` });
  }

  // ── CONFIRMERS ────────────────────────────────────────────────────────

  const r = rsi(cl);
  const st = stochastic(daily);
  if (r !== null) {
    // oversold/overbought is a confirmer FOR a reversal thesis
    const dir: Direction | null = r < 40 ? "bullish" : r > 60 ? "bearish" : null;
    if (dir) ev.push({ family: "momentum", direction: dir,
      strength: Math.max(0, Math.min(1, Math.abs(r - 50) / 30)),
      locus: null, timeframe: "1D", label: `RSI ${r.toFixed(0)}` });
  }
  if (st) {
    const dir: Direction | null = st.k < 30 ? "bullish" : st.k > 70 ? "bearish" : null;
    if (dir) ev.push({ family: "momentum", direction: dir,
      strength: Math.max(0, Math.min(1, Math.abs(st.k - 50) / 35)),
      locus: null, timeframe: "1D", label: `Stoch %K ${st.k.toFixed(0)}` });
  }
  const m = macd(cl);
  if (m) {
    ev.push({ family: "macd", direction: m.histogram > 0 ? "bullish" : "bearish",
      strength: Math.max(0, Math.min(1, Math.abs(m.histogram) / (0.5 * a))),
      locus: null, timeframe: "1D",
      label: `MACD hist ${m.histogram >= 0 ? "+" : ""}${m.histogram.toFixed(3)}` });
  }
  const div = classifyDivergence(cl, rsiSeries(cl));
  if (div) {
    ev.push({ family: "divergence",
      direction: div.kind.includes("bullish") ? "bullish" : "bearish",
      strength: 0.7, locus: null, timeframe: "1D", label: div.kind });
  }
  const ob = obvTrend(daily), vr = volumeRatio(daily);
  if (ob) ev.push({ family: "participation", direction: ob === "up" ? "bullish" : "bearish",
    strength: 0.5, locus: null, timeframe: "1D", label: `OBV ${ob}` });
  if (vr !== null && vr > 1.2) {
    // volume is NOT directional on its own: it confirms the direction of the
    // bar it arrived on, so the last bar's sign carries it.
    const up = daily[i].close >= daily[i].open;
    ev.push({ family: "participation", direction: up ? "bullish" : "bearish",
      strength: Math.max(0, Math.min(1, (vr - 1) / 1.5)),
      locus: null, timeframe: "1D", label: `volume ${vr.toFixed(2)}x avg on a ${up ? "up" : "down"} bar` });
  }

  // price action
  for (const pa of priceActionEvidence(daily, a)) ev.push(pa);

  return {
    evidence: ev,
    regime: reg ? { trend: reg.trend, volatility: reg.volatility, rangeBound: reg.rangeBound } : null,
    price, atrAbs: a,
  };
}

/**
 * PRICE ACTION — the confirmation family.
 *
 * Deliberately narrow: a long lower wick that closed strong, a reclaim of a
 * prior breakdown, an engulfing bar. These are the readings that answer "has
 * the market acted" rather than "does the chart look nice", which is the
 * distinction his requirement 6 draws.
 */
export function priceActionEvidence(daily: Candle[], a: number): Evidence[] {
  const out: Evidence[] = [];
  const i = daily.length - 1;
  if (i < 3) return out;
  const c = daily[i], p = daily[i - 1];
  const range = c.high - c.low;
  if (!(range > 0)) return out;

  const body = Math.abs(c.close - c.open);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const upperWick = c.high - Math.max(c.open, c.close);

  // rejection: a wick at least twice the body, closing back in the upper/
  // lower third of its own range.
  if (lowerWick > 2 * body && c.close > c.low + 0.6 * range)
    out.push({ family: "priceaction", direction: "bullish",
      strength: Math.max(0, Math.min(1, lowerWick / a)), locus: null, timeframe: "1D",
      label: `rejection wick, close in upper ${(100 * (c.close - c.low) / range).toFixed(0)}% of range` });
  if (upperWick > 2 * body && c.close < c.low + 0.4 * range)
    out.push({ family: "priceaction", direction: "bearish",
      strength: Math.max(0, Math.min(1, upperWick / a)), locus: null, timeframe: "1D",
      label: `rejection wick, close in lower ${(100 * (c.close - c.low) / range).toFixed(0)}% of range` });

  // engulfing
  if (c.close > p.open && c.open < p.close && p.close < p.open)
    out.push({ family: "priceaction", direction: "bullish", strength: 0.6, locus: null,
      timeframe: "1D", label: "bullish engulfing" });
  if (c.close < p.open && c.open > p.close && p.close > p.open)
    out.push({ family: "priceaction", direction: "bearish", strength: 0.6, locus: null,
      timeframe: "1D", label: "bearish engulfing" });

  // reclaim: closed back above a level it had closed below within 5 bars
  const look = daily.slice(Math.max(0, i - 5), i);
  const lowest = Math.min(...look.map((x) => x.close));
  const highest = Math.max(...look.map((x) => x.close));
  if (c.close > highest && c.close - lowest > a)
    out.push({ family: "priceaction", direction: "bullish", strength: 0.55, locus: null,
      timeframe: "1D", label: `reclaimed 5-bar high ${highest.toFixed(2)}` });
  if (c.close < lowest && highest - c.close > a)
    out.push({ family: "priceaction", direction: "bearish", strength: 0.55, locus: null,
      timeframe: "1D", label: `lost 5-bar low ${lowest.toFixed(2)}` });

  return out;
}
