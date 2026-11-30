// Memoized derived views over the store, keyed by store.revision() and view
// date. Any write to the store bumps the revision automatically, so cached
// estimates stay valid across tab switches without manual invalidation.
import { addDays } from "../core/dates.js";
import {
  calorieSeries,
  estimate,
  WEEK_DAYS,
  weekSummary,
  type CaloriePoint,
  type Estimate,
  type Week,
} from "../core/estimate.js";
import { sessionsOf, type DatedSession } from "../core/lifts.js";
import { cachedConfig, cachedRange, revision } from "./store.js";
import type { Config, Day, DayKey } from "../core/types.js";

export interface HistorySnapshot {
  rev: number;
  day: DayKey;
  cfg: Config;
  past: Map<DayKey, Day>;
  est: Estimate | null;
}

export interface TrendSnapshot extends HistorySnapshot {
  today: DayKey;
  sessions: DatedSession[];
  calories: CaloriePoint[];
  week: Week;
}

let cachedHistory: HistorySnapshot | null = null;
let cachedTrend: TrendSnapshot | null = null;

/**
 * Returns the loaded history window and fitted estimate for `viewDay`,
 * recomputing only when the store revision or target day changed.
 * Null when no config exists yet.
 */
export function historyFor(viewDay: DayKey): HistorySnapshot | null {
  const rev = revision();
  if (cachedHistory && cachedHistory.rev === rev && cachedHistory.day === viewDay) {
    return cachedHistory;
  }

  const cfg = cachedConfig();
  if (!cfg) {
    cachedHistory = null;
    return null;
  }

  const past = cachedRange(addDays(viewDay, -cfg.estimator.historyDays), viewDay);
  const est = estimate(cfg, past, viewDay);
  cachedHistory = { rev, day: viewDay, cfg, past, est };
  return cachedHistory;
}

/**
 * Returns Trend's derived inputs (`sessions`, `calories`, `week` on top of
 * `historyFor(viewDay)`), reusing the fitted hyperparameters from `historyFor`
 * so opening Trend never runs a second Nelder-Mead search.
 */
export function trendFor(viewDay: DayKey, today: DayKey): TrendSnapshot | null {
  const rev = revision();
  if (
    cachedTrend &&
    cachedTrend.rev === rev &&
    cachedTrend.day === viewDay &&
    cachedTrend.today === today
  ) {
    return cachedTrend;
  }

  const hist = historyFor(viewDay);
  if (!hist) {
    cachedTrend = null;
    return null;
  }

  const weekDays = cachedRange(addDays(today, -(WEEK_DAYS - 1)), today);
  cachedTrend = {
    ...hist,
    today,
    sessions: sessionsOf(hist.past),
    calories: calorieSeries(
      hist.cfg,
      hist.past,
      viewDay,
      hist.cfg.strength.windowDays,
      hist.est?.hyper,
    ),
    week: weekSummary(weekDays, today, hist.est?.proteinTarget ?? null),
  };
  return cachedTrend;
}
