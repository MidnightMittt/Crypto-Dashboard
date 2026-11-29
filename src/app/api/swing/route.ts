import { NextResponse } from "next/server";
import { ALL_ASSETS } from "@/lib/exchanges/registry";
import { AssetSymbol } from "@/types/market";
import { fetchOkxDailyCandles, fetchOkx4hCandles } from "@/lib/providers/okxCandles";
import { fetchDeepDailyCandles } from "@/lib/providers/okxDeepHistory";
import { scanAsset, rankOpportunities } from "@/lib/swing/scanner";
import { stepPaperPosition, unrealisedPnl, remainingRisk, openPaperPosition } from "@/lib/swing/paper";
import { describeTransition } from "@/lib/swing/lifecycle";
import { loadState, saveState, noteTransition, updatePosition, storeBackend, persistenceHealthy, addPosition } from "@/lib/swing/store";
import { computePerformance, performanceBreakdowns } from "@/lib/swing/journal";
import { SwingOpportunity } from "@/lib/swing/types";
import { fetchEquityDailyCandles, equitySymbols, equityPanelHealth } from "@/lib/providers/equityBars";
import { checkRiskConstraints } from "@/lib/swing/risk";

export const dynamic = "force-dynamic";
/*
 * A cold scan fetches 7 years of daily history per asset — measured at 201s
 * for 6 assets with nothing cached. The platform default (~10s) would kill it
 * outright. 60 is the ceiling this repo's other heavy routes already use.
 *
 * This is a BACKSTOP, not the plan. With KV configured, swr's L2 is shared
 * across serverless instances so deep history is fetched once and every later
 * request reads it in ~50ms. Without KV every cold start re-fetches and will
 * exceed even 60s — see the warning in store.ts.
 */
export const maxDuration = 60;

/**
 * Assets the swing desk will not trade, whatever the setup looks like.
 *
 * His instruction, 2026-11-28: "We will not be trading bnb."
 *
 * Excluded HERE rather than by editing ALL_ASSETS, because that list is shared
 * with every other view in the app and an asset he will not SWING TRADE is not
 * the same as an asset he does not want to SEE. A scanner-level exclusion
 * keeps the market data intact and removes only the trade suggestion.
 */
const SWING_EXCLUDED = new Set(["BNB"]);

/**
 * GET /api/swing — the whole dashboard payload in one call.
 *
 * ── WHY ONE ENDPOINT ────────────────────────────────────────────────────
 *
 * Opportunities, positions, watchlist and performance are all derived from
 * ONE scan against ONE set of candles. Splitting them across routes would let
 * the views disagree — the opportunity list built from a 10:00 scan sitting
 * beside positions marked against a 10:05 price. One payload, one timestamp.
 *
 * ── THIS ROUTE MUTATES, DELIBERATELY ────────────────────────────────────
 *
 * It advances open positions against the newest closed bar and records
 * lifecycle transitions. That is the "monitoring" half of the workflow and it
 * has to happen somewhere; doing it on read means the dashboard is the thing
 * that keeps the ledger current, with no background job required.
 *
 * Every mutation is idempotent (see store.ts): stepping the same bar twice
 * cannot double-book a partial exit, and a repeated ENTRY_CONFIRMED cannot
 * mint two positions.
 *
 * NOTHING HERE PLACES A REAL ORDER. There is no brokerage import in this file
 * or anywhere under lib/swing/.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const limit = Math.min(Number(url.searchParams.get("assets") ?? 4), ALL_ASSETS.length);
  const assets = ALL_ASSETS.filter((a) => !SWING_EXCLUDED.has(a)).slice(0, limit) as AssetSymbol[];
  // Both classes by default. `?class=crypto` or `?class=equity` narrows it.
  const cls = url.searchParams.get("class") ?? "both";
  const includeEquities = cls === "both" || cls === "equity";
  const includeCrypto = cls === "both" || cls === "crypto";

  let state = await loadState();
  const opportunities: SwingOpportunity[] = [];
  const marks: Record<string, number> = {};
  const failures: string[] = [];

  for (const asset of includeCrypto ? assets : []) {
    try {
      const [daily, fourH, deep] = await Promise.all([
        fetchOkxDailyCandles(asset),
        fetchOkx4hCandles(asset).catch(() => []),
        fetchDeepDailyCandles(asset).catch(() => []),
      ]);
      if (!daily.length) { failures.push(asset); continue; }
      marks[asset] = daily[daily.length - 1].close;

      // Advance open positions on this asset against the newest CLOSED bar.
      const bar = daily[daily.length - 1];
      for (const p of state.positions) {
        if (p.asset !== asset) continue;
        if (p.state !== "ACTIVE" && p.state !== "PARTIALLY_EXITED") continue;
        const r = stepPaperPosition({ position: p, bar, config: state.config });
        if (r.fills.length) {
          state = updatePosition(state, r.position);
          for (const e of r.events) {
            const res = noteTransition(state, `${p.id}:${e}`, r.position.state, `${asset}: ${e}`);
            state = res.state;
          }
        }
      }

      const found = scanAsset({
        asset, daily, fourH, deepDaily: deep, config: state.config,
        riskState: {
          openPositions: state.positions,
          realisedToday: 0,
          realisedThisWeek: 0,
        },
      });
      for (const o of found) {
        const prev = state.lastStates[o.id] ?? null;
        const msg = describeTransition(prev, o.state, o.asset, o.direction);
        state = noteTransition(state, o.id, o.state, msg).state;

      }
      opportunities.push(...found);
    } catch (err) {
      console.warn(`[api/swing] ${asset} failed:`, err);
      failures.push(asset);
    }
  }

  /*
   * EQUITIES — from the ingested panel, and ONLY when it is fresh.
   *
   * No network: the panel is local JSON, so 125 symbols cost nothing next to
   * one crypto deep-history fetch. The freshness gate is the point. A scanner
   * emitting setups off three-week-old bars is the "stale or fabricated
   * signals" failure, so when the panel is stale equities are omitted
   * entirely and the reason is returned for the UI to show.
   */
  const panel = equityPanelHealth();
  if (includeEquities && panel.fresh) {
    for (const sym of equitySymbols()) {
      try {
        const { candles } = fetchEquityDailyCandles(sym);
        // Below ~6 months there is not enough history to resample a weekly
        // series, and a daily-only read is a different (weaker) product.
        if (candles.length < 120) continue;
        marks[sym] = candles[candles.length - 1].close;
        opportunities.push(
          ...scanAsset({
            asset: sym, assetClass: "equity",
            daily: candles, deepDaily: candles,
            config: state.config,
            riskState: { openPositions: state.positions, realisedToday: 0, realisedThisWeek: 0 },
          })
        );
      } catch {
        failures.push(sym);
      }
    }
  }

  await saveState(state);

  const ranked = rankOpportunities(opportunities);

  /*
   * AUTOMATIC PAPER MODE — off unless explicitly enabled, and acting on the
   * RANKED list rather than per-asset inside the scan loop.
   *
   * The first version opened positions as each asset was scanned. With 9
   * crypto setups that was harmless; the moment 177 equities joined, the
   * position cap would have been filled by whatever happened to be scanned
   * first — effectively alphabetical order. A bot that takes the first five
   * setups it sees is not ranking anything.
   *
   * Every gate the manual path applies still applies: confirmed, no risk
   * refusal, no opposing-direction conflict, duplicate-guarded. PAPER ONLY.
   */
  if (state.config.autoPaper) {
    for (const o of ranked) {
      if (o.state !== "ENTRY_CONFIRMED" || o.riskRefusal || o.conflictsWith || !o.sizing) continue;
      const mark = marks[o.asset];
      if (mark == null) continue;
      // Re-check risk against the CURRENT state — each open changes what the
      // next one is allowed to be, and a stale check would let the cap drift.
      const refusal = checkRiskConstraints({
        asset: o.asset, direction: o.direction, riskReward: o.plan.riskRewardRatio,
        sizing: o.sizing, config: state.config,
        state: { openPositions: state.positions, realisedToday: 0, realisedThisWeek: 0 },
      });
      if (refusal) continue;
      const bar = { t: o.builtAt, open: mark, high: mark, low: mark, close: mark, volumeUsd: 0 };
      const pos = openPaperPosition({ opportunity: o, bar, config: state.config });
      if (!pos) continue;
      const res = addPosition(state, pos);
      if (res.added) {
        state = res.state;
        state = noteTransition(state, `${o.id}:auto`, "ACTIVE",
          `${o.asset}: AUTO-PAPER opened ${o.direction} at ${pos.entryPrice.toFixed(2)}.`).state;
      }
    }
    await saveState(state);
  }
  const live = state.positions.filter((p) => p.state === "ACTIVE" || p.state === "PARTIALLY_EXITED");

  return NextResponse.json({
    generatedAt: Date.now(),
    backend: storeBackend(),
    // False means positions will NOT survive — surfaced, never silent.
    persistenceHealthy: persistenceHealthy(),
    assetsScanned: assets.length,
    failures,
    config: state.config,
    opportunities: ranked,
    watchlist: state.watchlist,
    notifications: state.notifications.slice(0, 40),
    positions: state.positions.map((p) => ({
      ...p,
      markPrice: marks[p.asset] ?? null,
      unrealised: marks[p.asset] != null ? unrealisedPnl(p, marks[p.asset]) : null,
      remainingRisk: remainingRisk(p),
    })),
    openCount: live.length,
    // Evidence classes kept separate by construction — see journal.ts.
    performance: {
      paper: computePerformance(state.positions, "paper"),
      breakdowns: performanceBreakdowns(state.positions),
    },
    equities: {
      available: panel.fresh,
      ageDays: Number(panel.ageDays.toFixed(2)),
      adjusted: panel.adjusted,
      symbols: panel.symbols,
      sessions: panel.sessions,
      reason: panel.reason,
    },
  });
}
