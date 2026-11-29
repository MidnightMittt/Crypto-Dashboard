/**
 * CONFLUENCE ENGINE — types and taxonomy.
 *
 * ── THE DISTINCTION THIS WHOLE MODULE IS BUILT AROUND ───────────────────
 *
 * The previous confluence code counted how many indicator "families" were
 * bullish and scored `familyCount * 10`. That is not confluence. Five bullish
 * readings scattered across unrelated price levels describe a generally
 * cheerful chart, not a trade.
 *
 * Worse, it was measured that way too: the research models combined
 * cross-sectional z-scores of five indicators and compared agreement against
 * averaging. The flat dose-response that came back (unanimous +0.239% vs
 * 1-of-5 +0.237% on ~78,000 observations) is therefore evidence about
 * DIRECTIONAL agreement. It says nothing about CO-LOCATED convergence, which
 * is a different hypothesis and is what this module implements.
 *
 * ── LOCATORS, CONFIRMERS, CONTEXT ───────────────────────────────────────
 *
 * The key structural idea. Evidence divides by whether it can point at a
 * PRICE:
 *
 *   LOCATOR   places evidence AT a price. A daily support zone, a 0.618
 *             retracement, a harmonic PRZ, a trend line, a range boundary.
 *             Only locators can converge, because convergence is a statement
 *             about distance.
 *
 *   CONFIRMER has no price locus at all. RSI is 31 — at no particular level.
 *             MACD is crossing — not anywhere. These cannot converge; they
 *             can only agree or disagree with a direction. Treating them as
 *             confluence partners is the category error that made the old
 *             score meaningless.
 *
 *   CONTEXT   describes the regime the setup sits in: trending, ranging,
 *             expanding or contracting volatility. Context does not support a
 *             trade, it decides which SETUP TYPE is even applicable.
 *
 * So genuine confluence is: two or more INDEPENDENT locator families agreeing
 * on the same direction within one price area, with confirmers not
 * contradicting, and price action having confirmed.
 *
 * ── WHY SCORES ARE NOT PROBABILITIES ────────────────────────────────────
 *
 * `ConfluenceAssessment` deliberately carries no win-probability field. The
 * measured dose-response was FLAT: more agreement did not mean better
 * outcomes. A number out of 100 invites exactly the reading the data refuses
 * to support. What is exposed instead is a GRADE (an ordering device) plus the
 * full matrix, so the reasoning is inspectable rather than compressed into a
 * figure that looks like a forecast.
 */

/** The evidence families. Each maps to exactly one dependency group. */
export type Family =
  | "structure"      // horizontal S/R zones, swing levels
  | "trendline"      // fitted diagonal support/resistance
  | "ratio"          // Fibonacci retracements and harmonic PRZ
  | "range"          // range boundaries
  | "valuearea"      // VWAP, volume-profile POC
  | "trend"          // moving-average alignment, ADX, supertrend
  | "momentum"       // RSI, stochastic
  | "macd"           // MACD, kept separate from momentum by construction
  | "divergence"     // price/oscillator divergence
  | "participation"  // OBV, accumulation/distribution, volume ratio
  | "volatility"     // ATR regime, Bollinger width
  | "priceaction";   // rejection wicks, reclaims, engulfing, closes

export type EvidenceRole = "locator" | "confirmer" | "context";

export type Direction = "bullish" | "bearish";

/**
 * Which role each family plays. This is the table that prevents an RSI
 * reading from pretending to be a price level.
 */
export const FAMILY_ROLE: Record<Family, EvidenceRole> = {
  structure: "locator",
  trendline: "locator",
  ratio: "locator",
  range: "locator",
  valuearea: "locator",
  trend: "context",
  momentum: "confirmer",
  macd: "confirmer",
  divergence: "confirmer",
  participation: "confirmer",
  volatility: "context",
  priceaction: "confirmer",
};

/**
 * DEPENDENCY GROUPS — his requirement 2.
 *
 * Families sharing a group are treated as correlated: they contribute
 * sub-additively so they cannot cast duplicate votes, but they are NOT
 * discarded, because a second correlated reading is weak evidence rather than
 * no evidence.
 *
 * Specific groupings and why:
 *  - `levels`: structure, trendline and range all assert "price matters
 *    here". A horizontal daily support and a rising trend line meeting at the
 *    same point are substantially the same observation.
 *  - `ratios`: Fibonacci and harmonic PRZ are mathematically entangled —
 *    harmonic patterns are DEFINED by Fibonacci ratios, so a 0.786
 *    retracement and a Gartley completion at 0.786 are one fact twice.
 *  - `oscillators`: RSI and stochastic are both normalised rate-of-change
 *    oscillators and move together. MACD is left OUT of this group: it is
 *    built from moving-average differences, not from a bounded range, and
 *    behaves differently in trends.
 *  - `flow`: OBV, A/D and volume ratio all read participation off the same
 *    volume series.
 */
export const DEPENDENCY_GROUP: Record<Family, string> = {
  structure: "levels",
  trendline: "levels",
  range: "levels",
  ratio: "ratios",
  valuearea: "valuearea",
  trend: "trend",
  momentum: "oscillators",
  macd: "macd",
  divergence: "divergence",
  participation: "flow",
  volatility: "volatility",
  priceaction: "priceaction",
};

/**
 * Damping applied to every correlated reading after the strongest one in a
 * group. 0.30 means a second same-group signal adds at most 30% of the
 * headroom left, a third 30% of what remains after that. Chosen to be
 * clearly sub-additive rather than fitted — fitting it would need the
 * out-of-sample budget this engine has not yet earned.
 */
export const CORRELATION_DAMPING = 0.30;

export interface Evidence {
  family: Family;
  direction: Direction;
  /** 0-1. What this single reading is worth before any damping. */
  strength: number;
  /**
   * The price this evidence points at, or null for confirmers and context.
   * A locator with a null locus is a bug, and `assembleMatrix` drops it.
   */
  locus: number | null;
  /** Price band the locus occupies, when the evidence is a zone not a line. */
  band?: { low: number; high: number };
  /** Which timeframe produced it. Used to avoid double-counting one level. */
  timeframe: "4H" | "1D" | "1W" | "1M";
  /** Human-readable, shown in the matrix. No methodology prose. */
  label: string;
  /**
   * For structure evidence: independent swing touches that clustered into the
   * zone. His thesis names "levels that have historical volume and reversal
   * areas", and this is the reversal count. PREREG_touch_history.md.
   */
  touches?: number;
  /** For structure evidence: the zone carries a volume-profile POC tag. */
  volumeBacked?: boolean;
}

export type SetupType =
  | "TREND_CONTINUATION"
  | "SR_REVERSAL"
  | "BREAKOUT"
  | "HARMONIC_REVERSAL"
  | "RANGE_REVERSAL";

/**
 * SETUP-CONDITIONAL RELEVANCE — his requirement 5.
 *
 * Each setup names the families that must be present for it to exist at all,
 * the families that strengthen it, and the families that are simply not
 * applicable. A universal weighting model would, for instance, demand trend
 * agreement from a range reversal, where trend agreement is precisely what a
 * range does not have.
 */
export interface SetupSpec {
  type: SetupType;
  /** Absent any of these, this is not this setup. Not a penalty — a gate. */
  required: Family[];
  /** Strengthen the case when present and aligned. */
  supporting: Family[];
  /** Not applicable; absence is NOT a missing-evidence mark. */
  irrelevant: Family[];
  /** Regimes in which this setup is coherent at all. */
  regimes: Array<"trending" | "ranging" | "volatile" | "quiet">;
}

export const SETUP_SPECS: Record<SetupType, SetupSpec> = {
  TREND_CONTINUATION: {
    type: "TREND_CONTINUATION",
    required: ["trend", "structure"],
    supporting: ["trendline", "ratio", "participation", "momentum", "macd", "priceaction"],
    irrelevant: ["range"],
    regimes: ["trending"],
  },
  SR_REVERSAL: {
    type: "SR_REVERSAL",
    required: ["structure", "priceaction"],
    supporting: ["ratio", "divergence", "participation", "momentum", "trendline", "valuearea"],
    // A reversal AGAINST the trend is the normal case, so trend is not
    // required and its disagreement is not counted as a conflict.
    irrelevant: ["range"],
    regimes: ["trending", "ranging", "volatile", "quiet"],
  },
  BREAKOUT: {
    type: "BREAKOUT",
    required: ["structure", "participation", "priceaction"],
    supporting: ["volatility", "trend", "macd", "valuearea"],
    irrelevant: ["ratio", "range"],
    regimes: ["trending", "volatile", "quiet"],
  },
  HARMONIC_REVERSAL: {
    type: "HARMONIC_REVERSAL",
    required: ["ratio", "priceaction"],
    supporting: ["structure", "divergence", "momentum", "participation", "trendline"],
    irrelevant: ["range"],
    regimes: ["trending", "ranging", "volatile", "quiet"],
  },
  RANGE_REVERSAL: {
    type: "RANGE_REVERSAL",
    required: ["range", "priceaction"],
    supporting: ["momentum", "divergence", "participation", "volatility", "valuearea"],
    // A range by definition has no trend; demanding trend agreement here
    // would reject every valid instance.
    irrelevant: ["trend", "ratio"],
    regimes: ["ranging", "quiet"],
  },
};

export interface FamilyRow {
  family: Family;
  role: EvidenceRole;
  group: string;
  /** Evidence supporting the thesis direction. */
  supporting: Evidence[];
  /** Evidence opposing it. */
  conflicting: Evidence[];
  /** True when this family had nothing to say. */
  missing: boolean;
  /** True when another family shares this one's dependency group. */
  correlated: boolean;
  /** Contribution after same-group damping. */
  dampedStrength: number;
  /** For locators: does its evidence sit inside the convergence zone? */
  coLocated: boolean | null;
}

export interface ConvergenceZone {
  low: number;
  high: number;
  mid: number;
  /** Zone width in ATR. A "zone" wider than a couple of ATR is not a zone. */
  widthAtr: number;
  /** Distinct INDEPENDENT locator groups placing evidence here. */
  independentGroups: string[];
  members: Evidence[];
}

export interface ConfluenceAssessment {
  asset: string;
  direction: Direction;
  setup: SetupType;
  /** The price area the evidence converges on. Null = no convergence found. */
  zone: ConvergenceZone | null;
  /** How many INDEPENDENT locator groups converge AT ONE PRICE. The gate. */
  independentLocatorGroups: number;
  /**
   * How many independent locator groups agree on the DIRECTION, wherever
   * their levels sit. Exists so H3 of PREREG_confluence_engine.md can
   * separate the engine's actual claim (co-located convergence) from the
   * directional agreement a previous study already measured as flat. When
   * this exceeds `independentLocatorGroups`, the evidence agrees but does
   * NOT converge — the control case.
   */
  independentLocatorGroupsTotal: number;
  /** ATR at the assessment bar, so a study can size a stop without recomputing. */
  atrAbs: number;
  /** Max swing touches among structure evidence INSIDE the zone. 0 if none. */
  zoneTouches: number;
  /** Any in-zone structure evidence carries a volume-profile POC tag. */
  zoneVolumeBacked: boolean;
  /** Confirmers aligned with the thesis, after damping. */
  confirmationScore: number;
  /** Confirmers against it. Reported, never netted silently. */
  contradictionScore: number;
  /** Has price itself confirmed — rejection, reclaim, break-and-hold. */
  priceConfirmed: boolean;
  /** Regime, and whether this setup is coherent in it. */
  regime: string;
  regimeCompatible: boolean;
  /**
   * ORDERING DEVICE, NOT A PROBABILITY. See the header. A grade, because the
   * measured dose-response was flat and a 0-100 number would imply a
   * calibration that does not exist.
   */
  grade: "A" | "B" | "C" | "NONE";
  /** Every family's position, for display. His requirement 4. */
  matrix: FamilyRow[];
  /** Why this grade and not a better one. */
  limiting: string[];
}
