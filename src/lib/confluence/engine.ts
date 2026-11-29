import { Candle } from "../technicals/indicators";
import { collectEvidence } from "./collect";
import {
  Evidence, Family, Direction, SetupType, SETUP_SPECS, FAMILY_ROLE, DEPENDENCY_GROUP,
  CORRELATION_DAMPING, ConvergenceZone, FamilyRow, ConfluenceAssessment,
} from "./types";

/** Locators within this many ATR of each other describe the same price area. */
export const ZONE_TOLERANCE_ATR = 1.0;
/** A convergence zone wider than this is not a zone — you cannot place a stop. */
export const MAX_ZONE_WIDTH_ATR = 2.0;
/** Locators further than this from spot are not evidence about this trade. */
export const MAX_DISTANCE_ATR = 3.0;

/**
 * SUB-ADDITIVE COMBINATION within a dependency group — his requirement 2.
 *
 * The strongest reading counts fully. Every correlated reading after it adds
 * only `CORRELATION_DAMPING` of the headroom that remains. So:
 *
 *   one reading at 0.8                       -> 0.80
 *   two readings at 0.8                      -> 0.86
 *   five readings at 0.8                     -> 0.89
 *
 * Information is preserved — a second confirming oscillator is worth
 * something — but five correlated oscillators cannot impersonate five
 * independent facts. This is the mechanism that replaces `familyCount * 10`.
 */
export function dampGroup(strengths: number[]): number {
  if (!strengths.length) return 0;
  const sorted = [...strengths].sort((a, b) => b - a);
  let acc = sorted[0];
  for (let k = 1; k < sorted.length; k++) {
    acc += (1 - acc) * CORRELATION_DAMPING * sorted[k];
  }
  return Math.min(1, acc);
}

/**
 * Cluster same-direction locators into price areas.
 *
 * Single-linkage chaining is the known failure here — it put a "support"
 * spanning 50% of CIFR's share price into production once. So the cluster is
 * capped at MAX_ZONE_WIDTH_ATR end to end, not merely per step.
 */
export function findConvergenceZones(
  locators: Evidence[], price: number, atrAbs: number,
): ConvergenceZone[] {
  const usable = locators
    .filter((e) => e.locus !== null && Number.isFinite(e.locus))
    .filter((e) => Math.abs((e.locus as number) - price) <= MAX_DISTANCE_ATR * atrAbs)
    .sort((a, b) => (a.locus as number) - (b.locus as number));
  if (!usable.length) return [];

  const clusters: Evidence[][] = [];
  let cur: Evidence[] = [usable[0]];
  for (let k = 1; k < usable.length; k++) {
    const prev = cur[cur.length - 1].locus as number;
    const here = usable[k].locus as number;
    const spanIfAdded = here - (cur[0].locus as number);
    if (here - prev <= ZONE_TOLERANCE_ATR * atrAbs && spanIfAdded <= MAX_ZONE_WIDTH_ATR * atrAbs) {
      cur.push(usable[k]);
    } else {
      clusters.push(cur);
      cur = [usable[k]];
    }
  }
  clusters.push(cur);

  return clusters.map((members) => {
    const lows = members.map((m) => m.band ? m.band.low : (m.locus as number));
    const highs = members.map((m) => m.band ? m.band.high : (m.locus as number));
    const low = Math.min(...lows), high = Math.max(...highs);
    // Only members carrying real weight earn their group a place in the
    // independence count; see the zero-touch zone note in collect.ts.
    const groups = [...new Set(members.filter((m) => m.strength > 0.05)
      .map((m) => DEPENDENCY_GROUP[m.family]))];
    return {
      low, high, mid: (low + high) / 2,
      widthAtr: (high - low) / atrAbs,
      independentGroups: groups,
      members,
    };
  }).sort((a, b) => b.independentGroups.length - a.independentGroups.length
    || Math.abs(a.mid - price) - Math.abs(b.mid - price));
}

/** Which setups are possible given the families present and the regime. */
export function matchSetups(
  present: Set<Family>, regime: { trend: string; volatility: string; rangeBound: boolean } | null,
): SetupType[] {
  const regimeName = !regime ? "trending"
    : regime.rangeBound ? "ranging"
      : regime.volatility === "high" ? "volatile"
        : regime.volatility === "low" ? "quiet" : "trending";
  return (Object.keys(SETUP_SPECS) as SetupType[]).filter((t) => {
    const spec = SETUP_SPECS[t];
    if (!spec.required.every((f) => present.has(f))) return false;
    return spec.regimes.includes(regimeName as "trending" | "ranging" | "volatile" | "quiet");
  });
}

/**
 * Assess one directional thesis.
 *
 * Returns an assessment whatever the outcome, including grade NONE with the
 * limiting reasons filled in — a rejected setup is more useful to read than a
 * missing one.
 */
export function assessDirection(
  asset: string, daily: Candle[], direction: Direction,
  opts: { weekly?: Candle[]; monthly?: Candle[] } = {},
  /**
   * Pre-collected evidence, so `assess` can gather once and judge both
   * directions against it. Collection is the expensive half — three
   * timeframes of zone clustering plus trend lines, harmonics and fib — and
   * at walk-forward scale doing it twice per bar doubles a study that
   * already runs for an hour.
   */
  pre?: ReturnType<typeof collectEvidence>,
): ConfluenceAssessment | null {
  const collected = pre ?? collectEvidence(daily, opts);
  if (!collected) return null;
  const { evidence, regime, price, atrAbs } = collected;

  const aligned = evidence.filter((e) => e.direction === direction);
  const against = evidence.filter((e) => e.direction !== direction);

  // ── location-specific convergence: LOCATORS ONLY ────────────────────
  const locators = aligned.filter((e) => FAMILY_ROLE[e.family] === "locator");
  const zones = findConvergenceZones(locators, price, atrAbs);
  const zone = zones[0] ?? null;

  // ── the matrix, one row per family ──────────────────────────────────
  const families = Object.keys(FAMILY_ROLE) as Family[];
  const groupCounts = new Map<string, number>();
  for (const f of families) {
    if (evidence.some((e) => e.family === f))
      groupCounts.set(DEPENDENCY_GROUP[f], (groupCounts.get(DEPENDENCY_GROUP[f]) ?? 0) + 1);
  }

  const matrix: FamilyRow[] = families.map((f) => {
    const sup = aligned.filter((e) => e.family === f);
    const con = against.filter((e) => e.family === f);
    const role = FAMILY_ROLE[f];
    const inZone = role === "locator" && zone
      ? sup.some((e) => e.locus !== null && (e.locus as number) >= zone.low - 1e-9
          && (e.locus as number) <= zone.high + 1e-9)
      : null;
    return {
      family: f, role, group: DEPENDENCY_GROUP[f],
      supporting: sup, conflicting: con,
      missing: sup.length === 0 && con.length === 0,
      correlated: (groupCounts.get(DEPENDENCY_GROUP[f]) ?? 0) > 1,
      // a locator only earns its strength if it is actually IN the zone
      dampedStrength: dampGroup(
        (role === "locator" && zone
          ? sup.filter((e) => e.locus !== null && (e.locus as number) >= zone.low - 1e-9
              && (e.locus as number) <= zone.high + 1e-9)
          : sup).map((e) => e.strength)),
      coLocated: inZone,
    };
  });

  // ── confirmers, damped per group, then combined across groups ───────
  const confirmerGroups = new Map<string, number[]>();
  const contraGroups = new Map<string, number[]>();
  for (const row of matrix) {
    if (row.role !== "confirmer") continue;
    if (!confirmerGroups.has(row.group)) confirmerGroups.set(row.group, []);
    if (!contraGroups.has(row.group)) contraGroups.set(row.group, []);
    confirmerGroups.get(row.group)!.push(...row.supporting.map((e) => e.strength));
    contraGroups.get(row.group)!.push(...row.conflicting.map((e) => e.strength));
  }
  const confirmationScore = [...confirmerGroups.values()].reduce((s, g) => s + dampGroup(g), 0);
  const contradictionScore = [...contraGroups.values()].reduce((s, g) => s + dampGroup(g), 0);

  const priceConfirmed = aligned.some((e) => e.family === "priceaction");

  // ── setup type ──────────────────────────────────────────────────────
  const present = new Set(aligned.map((e) => e.family));
  // price action is required by every reversal setup, so a thesis with no
  // price-action evidence will simply match nothing — which is correct.
  const candidates = matchSetups(present, regime);
  /*
   * PREFER THE MOST SPECIFIC MATCH.
   *
   * The first scan classified 313 of 328 graded setups as SR_REVERSAL,
   * because it requires only structure + price action and is coherent in
   * every regime, so it matched nearly everything and the setup-conditional
   * weighting did no work at all. Ordering by how many families a spec
   * DEMANDS puts the discriminating setups first: a completed harmonic or a
   * volume-confirmed breakout is a more specific claim than "price is at a
   * level and reacted", and when both fit, the specific one is the setup.
   */
  const ordered = [...candidates].sort((x, y) =>
    SETUP_SPECS[y].required.length - SETUP_SPECS[x].required.length
    || SETUP_SPECS[x].regimes.length - SETUP_SPECS[y].regimes.length);
  const setup: SetupType = ordered[0] ?? "SR_REVERSAL";
  const spec = SETUP_SPECS[setup];
  const regimeName = !regime ? "unknown"
    : regime.rangeBound ? "ranging"
      : regime.volatility === "high" ? "volatile"
        : regime.volatility === "low" ? "quiet" : "trending";
  const regimeCompatible = candidates.length > 0;

  // ── GRADE. Deliberately not a score, and deliberately not monotone in
  //    the number of agreeing families. See types.ts. ──────────────────
  const independentLocatorGroups = zone ? zone.independentGroups.length : 0;
  // His thesis's own criterion, recorded but NOT gated on. See
  // PREREG_touch_history.md: the engine gates on family convergence, and
  // whether it should gate on reversal history instead is the open question.
  const inZoneStructure = zone
    ? zone.members.filter((m) => m.family === "structure" && m.direction === direction)
    : [];
  const zoneTouches = inZoneStructure.length
    ? Math.max(...inZoneStructure.map((m) => m.touches ?? 0)) : 0;
  const zoneVolumeBacked = inZoneStructure.some((m) => m.volumeBacked === true);
  // Groups agreeing on DIRECTION regardless of where their levels sit.
  const independentLocatorGroupsTotal = new Set(
    locators.filter((e) => e.strength > 0.05).map((e) => DEPENDENCY_GROUP[e.family])).size;
  const limiting: string[] = [];
  if (!zone) limiting.push("no price area where independent evidence converges");
  else if (independentLocatorGroups < 2)
    limiting.push(`only ${independentLocatorGroups} independent locator family at this level`);
  if (zone && zone.widthAtr > MAX_ZONE_WIDTH_ATR)
    limiting.push(`zone spans ${zone.widthAtr.toFixed(1)} ATR — too wide to place a stop`);
  if (!priceConfirmed) limiting.push("price has not confirmed (no rejection, reclaim or engulf)");
  if (!regimeCompatible) limiting.push(`no setup type is coherent in a ${regimeName} regime`);
  if (contradictionScore > confirmationScore)
    limiting.push(`contradicting evidence (${contradictionScore.toFixed(2)}) exceeds confirming (${confirmationScore.toFixed(2)})`);
  const missingRequired = spec.required.filter((f) => !present.has(f));
  if (missingRequired.length)
    limiting.push(`${setup} requires ${missingRequired.join(", ")}`);

  /*
   * THE GATE, NOT A LADDER.
   *
   * Two independent locator groups converging is the threshold. Three, four
   * or five do NOT grade higher, because the measured dose-response was flat:
   * unanimous agreement returned +0.239% against +0.237% for a single family
   * on ~78,000 observations. Rewarding the count would be scoring a quantity
   * the data says carries no extra information.
   *
   * What separates A from B is therefore NOT more evidence. It is price
   * confirmation, regime coherence, and the absence of contradiction.
   */
  let grade: ConfluenceAssessment["grade"] = "NONE";
  const converged = !!zone && independentLocatorGroups >= 2 && zone.widthAtr <= MAX_ZONE_WIDTH_ATR;
  if (converged && !missingRequired.length && regimeCompatible
      && priceConfirmed && contradictionScore <= confirmationScore) {
    grade = "A";
  } else if (converged && !missingRequired.length
      && (priceConfirmed || contradictionScore <= confirmationScore)) {
    grade = "B";
  } else if (zone && independentLocatorGroups >= 1) {
    grade = "C";
  }

  return {
    asset, direction, setup, zone, independentLocatorGroups,
    independentLocatorGroupsTotal, atrAbs, zoneTouches, zoneVolumeBacked,
    confirmationScore, contradictionScore, priceConfirmed,
    regime: regimeName, regimeCompatible, grade, matrix, limiting,
  };
}

/** Both directions, best first. An asset can legitimately offer neither. */
export function assess(
  asset: string, daily: Candle[],
  opts: { weekly?: Candle[]; monthly?: Candle[] } = {},
): ConfluenceAssessment[] {
  const rank = { A: 3, B: 2, C: 1, NONE: 0 };
  const pre = collectEvidence(daily, opts);
  if (!pre) return [];
  return (["bullish", "bearish"] as Direction[])
    .map((d) => assessDirection(asset, daily, d, opts, pre))
    .filter((x): x is ConfluenceAssessment => x !== null)
    .sort((a, b) => rank[b.grade] - rank[a.grade]
      || b.independentLocatorGroups - a.independentLocatorGroups);
}

/** Plain-text matrix for the terminal. No methodology prose — rows only. */
export function renderMatrix(a: ConfluenceAssessment): string {
  const L: string[] = [];
  L.push(`${a.asset}  ${a.direction.toUpperCase()}  ${a.setup}  grade ${a.grade}`);
  L.push(`  regime ${a.regime}${a.regimeCompatible ? "" : " (INCOMPATIBLE)"}` +
         `   confirm ${a.confirmationScore.toFixed(2)} / contra ${a.contradictionScore.toFixed(2)}` +
         `   price ${a.priceConfirmed ? "CONFIRMED" : "unconfirmed"}`);
  if (a.zone) {
    L.push(`  zone ${a.zone.low.toFixed(2)}-${a.zone.high.toFixed(2)} ` +
           `(${a.zone.widthAtr.toFixed(2)} ATR)  independent groups: ` +
           `${a.zone.independentGroups.join(", ")}`);
  } else L.push("  zone none");
  const spec = SETUP_SPECS[a.setup];
  for (const row of a.matrix) {
    if (spec.irrelevant.includes(row.family)) continue;
    const tag = row.missing ? "--"
      : row.supporting.length && row.conflicting.length ? "+-"
        : row.supporting.length ? " +" : " -";
    const flags = [
      row.role === "locator" ? (row.coLocated ? "in-zone" : "off-zone") : row.role,
      row.correlated ? "correlated" : "independent",
    ].join("/");
    /*
     * Supporting and conflicting were concatenated in the first version, so
     * RIOT's row read as three pieces of bullish structure when one of them
     * was a resistance arguing the other way. The whole purpose of the matrix
     * is that the two are distinguishable at a glance.
     */
    const items = [
      ...row.supporting.map((e) => "+" + e.label),
      ...row.conflicting.map((e) => "AGAINST: " + e.label),
    ].join(" | ") || "none";
    L.push(`   ${tag} ${row.family.padEnd(14)} ${row.dampedStrength.toFixed(2)}  [${flags}]  ${items}`);
  }
  if (a.limiting.length) for (const r of a.limiting) L.push(`   ! ${r}`);
  return L.join("\n");
}
