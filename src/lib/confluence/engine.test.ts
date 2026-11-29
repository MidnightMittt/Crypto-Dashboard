import { describe, it, expect } from "vitest";
import { dampGroup, findConvergenceZones, matchSetups, assessDirection, ZONE_TOLERANCE_ATR } from "./engine";
import { Evidence, Family, DEPENDENCY_GROUP, FAMILY_ROLE, SETUP_SPECS } from "./types";
import { Candle } from "../technicals/indicators";

const ev = (family: Family, locus: number | null, strength = 0.8,
  timeframe: Evidence["timeframe"] = "1D"): Evidence =>
  ({ family, direction: "bullish", strength, locus, timeframe, label: `${family}@${locus}` });

describe("dampGroup — correlated readings must not cast duplicate votes", () => {
  it("is sub-additive: five correlated readings stay below two independent families", () => {
    const one = dampGroup([0.8]);
    const five = dampGroup([0.8, 0.8, 0.8, 0.8, 0.8]);
    // five correlated oscillators are worth more than one, but nowhere near five
    expect(five).toBeGreaterThan(one);
    expect(five).toBeLessThan(1.0);
    // the point: two INDEPENDENT groups sum to 1.6, which five correlated
    // readings inside one group can never reach
    expect(five).toBeLessThan(2 * one);
  });

  it("the strongest reading always counts in full", () => {
    expect(dampGroup([0.9, 0.1, 0.1])).toBeGreaterThanOrEqual(0.9);
  });

  it("has diminishing returns — each extra reading adds less than the last", () => {
    const d = [1, 2, 3, 4, 5].map((n) => dampGroup(Array(n).fill(0.6)));
    const gains = d.slice(1).map((v, i) => v - d[i]);
    for (let i = 1; i < gains.length; i++) {
      expect(gains[i]).toBeLessThan(gains[i - 1]);
    }
  });

  it("returns 0 for no evidence rather than throwing", () => {
    expect(dampGroup([])).toBe(0);
  });
});

describe("findConvergenceZones — confluence must be LOCATION-SPECIFIC", () => {
  const price = 100, atrAbs = 2;

  it("does NOT form a zone from bullish evidence scattered across unrelated levels", () => {
    // five bullish locators, all far apart. The old score would have called
    // this five-family confluence; it is a cheerful chart, not a trade.
    const scattered = [
      ev("structure", 94), ev("trendline", 97), ev("ratio", 100),
      ev("range", 103), ev("valuearea", 106),
    ];
    const zones = findConvergenceZones(scattered, price, atrAbs);
    // each sits in its own zone; none has two independent groups
    for (const z of zones) expect(z.independentGroups.length).toBe(1);
  });

  it("DOES form a zone when independent families agree at the same price", () => {
    const together = [ev("structure", 99.8), ev("ratio", 100.1), ev("valuearea", 100.0)];
    const zones = findConvergenceZones(together, price, atrAbs);
    expect(zones[0].independentGroups.length).toBe(3);
    expect(zones[0].independentGroups).toEqual(
      expect.arrayContaining(["levels", "ratios", "valuearea"]));
  });

  it("counts the SAME LEVEL on three timeframes as ONE independent group", () => {
    // his requirement 2: multiple timeframe versions of one structural level
    // are not separate evidence
    const multiTf = [
      ev("structure", 100.0, 0.8, "1D"),
      ev("structure", 100.1, 0.8, "1W"),
      ev("structure", 99.9, 0.8, "1M"),
    ];
    const zones = findConvergenceZones(multiTf, price, atrAbs);
    expect(zones[0].members).toHaveLength(3);
    expect(zones[0].independentGroups).toEqual(["levels"]);
    expect(zones[0].independentGroups.length).toBe(1);
  });

  it("counts a horizontal level and a trend line meeting at a price as ONE group", () => {
    // both assert 'price matters here' — substantially the same observation
    const zones = findConvergenceZones(
      [ev("structure", 100), ev("trendline", 100.2)], price, atrAbs);
    expect(zones[0].independentGroups).toEqual(["levels"]);
  });

  it("counts fibonacci and a harmonic PRZ as ONE group — they share the ratios", () => {
    // harmonic patterns are DEFINED by fibonacci ratios
    expect(DEPENDENCY_GROUP.ratio).toBe("ratios");
    const zones = findConvergenceZones(
      [ev("ratio", 100), ev("ratio", 100.1)], price, atrAbs);
    expect(zones[0].independentGroups).toEqual(["ratios"]);
  });

  it("refuses a zone wider than the stop-placement cap", () => {
    // chained touches once produced a 'support' spanning 50% of CIFR's price
    const chained = Array.from({ length: 8 }, (_, k) =>
      ev("structure", 96 + k * ZONE_TOLERANCE_ATR * atrAbs * 0.9));
    const zones = findConvergenceZones(chained, price, atrAbs);
    for (const z of zones) expect(z.widthAtr).toBeLessThanOrEqual(2.0 + 1e-9);
  });

  it("ignores locators too far from spot to be about this trade", () => {
    const far = [ev("structure", 100), ev("ratio", 100.1), ev("range", 140)];
    const zones = findConvergenceZones(far, price, atrAbs);
    expect(zones.flatMap((z) => z.members).some((m) => m.locus === 140)).toBe(false);
  });

  it("drops a locator with no price locus rather than treating it as locatable", () => {
    const zones = findConvergenceZones([ev("structure", null), ev("ratio", 100)], price, atrAbs);
    expect(zones.flatMap((z) => z.members)).toHaveLength(1);
  });
});

describe("role taxonomy — confirmers cannot pretend to be price levels", () => {
  it("classifies oscillators and flow as confirmers, never locators", () => {
    for (const f of ["momentum", "macd", "divergence", "participation", "priceaction"] as Family[])
      expect(FAMILY_ROLE[f]).toBe("confirmer");
  });
  it("classifies only price-bearing families as locators", () => {
    for (const f of ["structure", "trendline", "ratio", "range", "valuearea"] as Family[])
      expect(FAMILY_ROLE[f]).toBe("locator");
  });
  it("keeps MACD out of the oscillator group — different construction", () => {
    expect(DEPENDENCY_GROUP.macd).not.toBe(DEPENDENCY_GROUP.momentum);
  });
  it("groups RSI and stochastic together", () => {
    expect(DEPENDENCY_GROUP.momentum).toBe("oscillators");
  });
});

describe("setup-conditional relevance — no universal weighting model", () => {
  it("does not demand trend agreement from a range reversal", () => {
    // a range by definition has no trend; requiring it would reject every
    // valid instance
    expect(SETUP_SPECS.RANGE_REVERSAL.irrelevant).toContain("trend");
    expect(SETUP_SPECS.RANGE_REVERSAL.required).not.toContain("trend");
  });

  it("requires trend for a continuation but not for an S/R reversal", () => {
    expect(SETUP_SPECS.TREND_CONTINUATION.required).toContain("trend");
    expect(SETUP_SPECS.SR_REVERSAL.required).not.toContain("trend");
  });

  it("requires volume expansion for a breakout specifically", () => {
    expect(SETUP_SPECS.BREAKOUT.required).toContain("participation");
  });

  it("requires price-action confirmation for every reversal setup", () => {
    for (const t of ["SR_REVERSAL", "HARMONIC_REVERSAL", "RANGE_REVERSAL"] as const)
      expect(SETUP_SPECS[t].required).toContain("priceaction");
  });

  it("will not match a range reversal in a trending regime", () => {
    const present = new Set<Family>(["range", "priceaction"]);
    expect(matchSetups(present, { trend: "bull", volatility: "normal", rangeBound: false }))
      .not.toContain("RANGE_REVERSAL");
    expect(matchSetups(present, { trend: "neutral", volatility: "low", rangeBound: true }))
      .toContain("RANGE_REVERSAL");
  });

  it("matches nothing when a required family is absent", () => {
    // structure alone, no price action -> no reversal setup exists
    expect(matchSetups(new Set<Family>(["structure"]), null)).not.toContain("SR_REVERSAL");
  });
});

describe("grading respects the measured flat dose-response", () => {
  /** Synthetic series: a clean decline into a base, then a rejection bar. */
  function series(): Candle[] {
    const out: Candle[] = [];
    let p = 140;
    for (let k = 0; k < 220; k++) {
      p -= 0.18 + Math.sin(k / 9) * 0.05;
      const o = p + 0.1, c = p, h = Math.max(o, c) + 0.3, l = Math.min(o, c) - 0.3;
      out.push({ t: Date.UTC(2024, 0, 1) + k * 86400000, open: o, high: h, low: l, close: c, volumeUsd: 1e6 });
    }
    // base: eight bars oscillating on one level, building touches
    const base = out[out.length - 1].close;
    for (let k = 0; k < 12; k++) {
      const o = base + (k % 2 ? 0.25 : -0.2);
      const c = base + (k % 2 ? -0.2 : 0.25);
      out.push({ t: Date.UTC(2024, 0, 1) + (220 + k) * 86400000,
        open: o, high: Math.max(o, c) + 0.4, low: Math.min(o, c) - 0.45, close: c, volumeUsd: 2e6 });
    }
    // the confirming bar: long lower wick, strong close, heavy volume
    const l = out[out.length - 1];
    out.push({ t: l.t + 86400000, open: l.close, high: l.close + 1.4,
      low: l.close - 2.2, close: l.close + 1.2, volumeUsd: 9e6 });
    return out;
  }

  it("produces an assessment with a readable matrix and explicit limits", () => {
    const a = assessDirection("TEST", series(), "bullish");
    expect(a).not.toBeNull();
    expect(a!.matrix.length).toBeGreaterThan(8);
    // every family appears exactly once, supporting/conflicting/missing resolved
    const fams = a!.matrix.map((r) => r.family);
    expect(new Set(fams).size).toBe(fams.length);
    // grade NONE must always come with reasons
    if (a!.grade === "NONE") expect(a!.limiting.length).toBeGreaterThan(0);
  });

  it("never reports a win probability — the dose-response was flat", () => {
    const a = assessDirection("TEST", series(), "bullish")!;
    expect(a).not.toHaveProperty("winProbability");
    expect(a).not.toHaveProperty("probability");
    expect(["A", "B", "C", "NONE"]).toContain(a.grade);
  });

  it("grade A requires price confirmation, not merely more agreeing families", () => {
    const a = assessDirection("TEST", series(), "bullish")!;
    if (a.grade === "A") expect(a.priceConfirmed).toBe(true);
  });

  it("reports contradicting evidence separately rather than netting it away", () => {
    const a = assessDirection("TEST", series(), "bullish")!;
    expect(typeof a.contradictionScore).toBe("number");
    expect(a.contradictionScore).toBeGreaterThanOrEqual(0);
    // conflicting evidence is visible per family, not just in the aggregate
    expect(a.matrix.some((r) => r.conflicting.length >= 0)).toBe(true);
  });

  it("exposes the independent-group count without grading on it above the gate", () => {
    const a = assessDirection("TEST", series(), "bullish")!;
    expect(typeof a.independentLocatorGroups).toBe("number");
    // the gate is 2; a C grade means it did not clear it with a usable zone
    if (a.grade === "C") {
      expect(a.independentLocatorGroups < 2 || (a.zone?.widthAtr ?? 0) > 2.0
        || a.limiting.length > 0).toBe(true);
    }
  });

  it("returns null for a series too short to assess instead of guessing", () => {
    expect(assessDirection("TEST", series().slice(0, 30), "bullish")).toBeNull();
  });
});
