import { Candle } from "../technicals/indicators";
import panel from "@/data/barsPanel.json";

/**
 * EQUITY DAILY BARS from the ingested panel.
 *
 * ── WHY A PANEL AND NOT A LIVE PROVIDER ─────────────────────────────────
 *
 * There is no live equity OHLC provider in this codebase — no Polygon, no
 * Tradier, no Alpaca. What exists is `src/data/barsPanel.json`, produced by
 * the Yahoo ingest under scripts/ingest/ and committed as a snapshot.
 *
 * For DAILY swing structure that is adequate and honest: a daily bar changes
 * once a day, so a panel refreshed daily is not stale in any way that matters
 * to a weekly-horizon setup. It would be wholly inadequate for intraday, and
 * nothing here pretends otherwise.
 *
 * What makes it usable rather than a workaround is `adjusted:
 * "splits-and-dividends"`. Unadjusted equity history manufactures a fake gap
 * at every split, and a zone engine would faithfully cluster swing touches
 * around prices that never traded. That single field is the difference
 * between real levels and fiction.
 *
 * ── STALENESS IS REPORTED, NEVER ASSUMED AWAY ───────────────────────────
 *
 * The panel carries `generatedAt`. If the ingest stops running the data goes
 * quietly out of date, and a scanner happily emitting setups off three-week-
 * old bars is exactly the "stale or fabricated signals" failure to avoid. So
 * freshness is a value callers must read, not a property they may assume.
 */

interface PanelShape {
  version: number;
  generatedAt: number;
  /** ISO dates, oldest first — the session axis shared by every symbol. */
  sessions: string[];
  fields: string[];
  adjusted: string;
  symbols: Record<string, { bars: number[][]; interpolated: number[] }>;
}

const P = panel as unknown as PanelShape;

/** Beyond this many days without a refresh, the panel is not safe to trade from. */
export const MAX_PANEL_AGE_DAYS = 4;

export interface PanelHealth {
  generatedAt: number;
  ageDays: number;
  fresh: boolean;
  adjusted: string;
  sessions: number;
  symbols: number;
  /** Why it is not fresh, when it is not. */
  reason: string | null;
}

export function equityPanelHealth(now = Date.now()): PanelHealth {
  const ageDays = (now - P.generatedAt) / 86_400_000;
  const adjusted = P.adjusted === "splits-and-dividends";
  const fresh = ageDays <= MAX_PANEL_AGE_DAYS && adjusted;
  return {
    generatedAt: P.generatedAt,
    ageDays,
    fresh,
    adjusted: P.adjusted,
    sessions: P.sessions.length,
    symbols: Object.keys(P.symbols).length,
    reason: !adjusted
      ? `Panel is "${P.adjusted}", not split/dividend adjusted — levels would sit at prices that never traded.`
      : ageDays > MAX_PANEL_AGE_DAYS
        ? `Panel is ${ageDays.toFixed(1)} days old (max ${MAX_PANEL_AGE_DAYS}). Re-run the ingest.`
        : null,
  };
}

export function equitySymbols(): string[] {
  return Object.keys(P.symbols).sort();
}

export interface EquityBarsResult {
  candles: Candle[];
  /** Count of bars the ingest filled in rather than observed. */
  interpolated: number;
  /** Trading-day gaps longer than a long weekend — holidays, halts, or missing data. */
  gaps: number;
}

/**
 * Daily candles for `symbol`, oldest first.
 *
 * Returns an empty result for an unknown symbol rather than throwing: a
 * caller scanning a universe should skip what it cannot read, not abort the
 * whole scan.
 */
export function fetchEquityDailyCandles(symbol: string): EquityBarsResult {
  const entry = P.symbols[symbol.toUpperCase()];
  if (!entry) return { candles: [], interpolated: 0, gaps: 0 };

  const interp = new Set(entry.interpolated ?? []);
  const candles: Candle[] = [];
  for (let i = 0; i < entry.bars.length; i++) {
    const row = entry.bars[i];
    const iso = P.sessions[i];
    if (!row || !iso || row.length < 5) continue;
    const [open, high, low, close, volume] = row;
    if (!(close > 0) || !(high > 0) || !(low > 0)) continue;
    candles.push({
      t: Date.parse(`${iso}T00:00:00Z`),
      open, high, low, close,
      /*
       * The panel stores SHARE volume; Candle.volumeUsd is quote currency.
       * close * shares is the standard conversion and is what makes the
       * volume profile comparable — without it a $700 share and a $7 share
       * would weight their buckets by share count rather than money, which
       * is the same class of error as using contract counts for crypto.
       */
      volumeUsd: close * (volume ?? 0),
    });
  }

  // Gaps longer than a long weekend. Equities do not trade every day, so a
  // 1-3 day step is normal; anything larger is a holiday run or missing data
  // and is worth surfacing rather than silently spanning.
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].t - candles[i - 1].t > 4 * 86_400_000) gaps++;
  }

  return { candles, interpolated: interp.size, gaps };
}
