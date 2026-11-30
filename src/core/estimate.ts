// The estimator pipeline. Pure functions over raw data: nothing here touches
// storage or the DOM, and nothing derived is ever persisted. Improving an
// estimator therefore improves the whole history retroactively. See PLAN.md.
import { addDays, daysBetween } from "./dates.js";
import {
  DAYS_PER_WEEK,
  isCountedDay,
  MIFFLIN,
  type Config,
  type Day,
  type DayKey,
} from "./types.js";
import {
  DEFAULT_HYPER,
  filterJoint,
  fitJoint,
  inputsFor,
  scaleVarKg2,
  type JointHyper,
  type JointInputs,
  type JointState,
} from "./joint3.js";

export interface Sample {
  day: DayKey;
  kg: number;
}

/** A filtered trend point: tissue weight, and the implied drift beside it. */
export interface TrendPoint extends Sample {
  /** kg/day. */
  slope: number;
}

export const dayKcal = (d: Day): number => d.items.reduce((n, i) => n + i.kcal, 0);
export const dayProtein = (d: Day): number => d.items.reduce((n, i) => n + i.protein_g, 0);

export function weightSamples(days: Map<DayKey, Day>): Sample[] {
  const out: Sample[] = [];
  for (const [day, d] of days) if (d.weight_kg) out.push({ day, kg: d.weight_kg });
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * The current slope carried forward from the last trend point, one point per
 * day, starting at that point itself.
 *
 * This is the one place the reported rate becomes legible: at a multi-week
 * chart span a short-horizon slope is too steep or too shallow to read by eye
 * off the solid curve alone, so a tangent puts the rate next to the curve it
 * belongs to.
 *
 * It repeats the last trend point rather than starting a day after it, so the
 * caller can draw this as its own line and have it grow out of the solid one
 * instead of floating a day to its right.
 *
 * Straight, not curved: under constant intake the filter's forecast genuinely
 * is a straight line at its current slope, so anything else drawn here would be
 * a claim the estimator is not making.
 */
export function projection(trend: TrendPoint[], days: number): Sample[] {
  const last = trend[trend.length - 1];
  if (last === undefined || days <= 0) return [];
  const out: Sample[] = [{ day: last.day, kg: last.kg }];
  for (let k = 1; k <= days; k++) {
    out.push({ day: addDays(last.day, k), kg: last.kg + last.slope * k });
  }
  return out;
}

export function mifflinBmr(bio: Config["bio"], kg: number, on: DayKey): number {
  // Both are plain ISO dates, so both parse as UTC midnight and the difference
  // between them carries no timezone.
  const age = (Date.parse(on) - Date.parse(bio.birth)) / (365.2425 * 864e5);
  return (
    MIFFLIN.weight * kg +
    MIFFLIN.height * bio.heightCm -
    MIFFLIN.age * age +
    (bio.sex === "m" ? MIFFLIN.maleOffset : MIFFLIN.femaleOffset)
  );
}

// -------------------------------------------------- intake bias correction
//
// Landing consistently on one side of the calorie band leaves the weekly
// average off target even though every single day was "in range". One leaky
// accumulator of how far intake landed from that day's target — integral
// control with forgetting — shifts the whole band to compensate, without
// narrowing it.
//
// Gain, leak and cap are config, not constants — they are the knobs worth
// turning if the correction feels too eager or too sleepy. Setting the gain to
// zero switches the whole thing off and shows the plain goal.

const clamp = (n: number, limit: number) => Math.min(Math.max(n, -limit), limit);

export interface Bias {
  /** E, in kcal. Positive means consistently eating above target. */
  kcal: number;
  /** How many days went into it. */
  days: number;
}

/**
 * Days with no recorded target are skipped outright — not leaked, not counted
 * as zero intake. A gap in logging says nothing about where this person lands
 * relative to their target, so it should move E neither way.
 */
function accumulate(counted: Counted[], e: Config["estimator"]): Bias {
  let kcal = 0;
  let days = 0;
  for (const c of counted) {
    if (c.goal === undefined) continue;
    kcal = clamp(e.biasLeak * kcal + (c.kcal - c.goal), e.biasMaxKcal);
    days++;
  }
  return { kcal, days };
}

/**
 * The goal shifted against the accumulated bias, damped by the gain. How far the
 * shift can reach is set by the gain and biasMaxKcal alone — the band width no
 * longer bounds it, so a long enough run of overshooting can move the target
 * clear of the original band. The floor is basal metabolic rate — a real
 * physiological line rather than a picked number, and no correction has any
 * business pushing a target below it.
 */
export function correctedTarget(goal: number, bias: number, bmr: number, gain: number) {
  return Math.max(goal - gain * bias, bmr);
}

interface Counted {
  day: DayKey;
  kcal: number;
  /** The target displayed that day. Undefined before the feature existed. */
  goal: number | undefined;
}

export interface Estimate {
  samples: Sample[];
  /** Smoothed weight, one point per weigh-in. */
  trendLine: TrendPoint[];
  trendKg: number;
  /** The filter's current slope, or null below the two weigh-ins it takes to
   *  have a rate at all. Null rather than zero so "flat" and "unknown" stay
   *  distinguishable, which is the one thing every caller branches on. */
  kgPerWeek: number | null;
  tdee: number;
  /** Fitted hyperparameters used for this estimate, carried so downstream views
   *  (like calorieSeries) reuse the fit rather than running Nelder-Mead again. */
  hyper: JointHyper;
  /** BMR behind the displayed target: what floors the bias correction. */
  bmr: number;
  countedDays: number;
  /** The band as displayed: the corrected target, half the window either side. */
  kcalLower: number;
  kcalUpper: number;
  /** The uncorrected goal. What the day's deviation is measured against. */
  goalKcal: number;
  /** Midpoint of the displayed band. */
  targetKcal: number;
  bias: Bias;
  proteinTarget: number;
}

/**
 * Intake for a day the user has confirmed is fully logged, else null. Every
 * other day — unmarked, empty, still in progress — says nothing about intake
 * and is skipped rather than counted low. See the note on Day.logging.
 */
function countedKcal(day: Day | undefined): number | null {
  return isCountedDay(day) ? dayKcal(day!) : null;
}

// ------------------------------------------------------------ week summary

/** Today and the six days before it. Rolling rather than calendar, which is
 *  why the heading names its length instead of saying "this week". */
export const WEEK_DAYS = 7;

export interface Week {
  /** Days confirmed fully logged, by the same rule the estimator counts. */
  logged: number;
  weighed: number;
  /**
   * Both figures over the same days: the ones that are counted *and* carry a
   * pinned target. Intake without a target cannot be compared to one, and
   * averaging the two over different day counts would quietly make them not
   * comparable. Null when no day in the week has both.
   */
  intake: { kcal: number; goal: number; days: number } | null;
  /** Days that cleared the protein target, out of `WEEK_DAYS` — not out of
   *  `logged`, which is the one figure here that is not about intake. */
  proteinHit: number;
  sessions: number;
  sets: number;
}

/**
 * What the last seven days actually held. Reported, never prescribed: there is
 * no "remaining this week" here and there must not be, because a weekly
 * allowance is the calorie banking the design rejects — the bias accumulator is
 * already the soft, automatic version of that idea.
 *
 * The target shown is the stored `goal_kcal` rather than the corrected band
 * centre the user saw each day. The two converge: `accumulate` is integral
 * control, so landing on the band drives the difference to zero, and it is only
 * non-zero while intake is persistently missing — where the gap is itself the
 * information.
 */
export function weekSummary(
  days: Map<DayKey, Day>,
  today: DayKey,
  proteinTarget: number | null,
): Week {
  const w: Week = { logged: 0, weighed: 0, intake: null, proteinHit: 0, sessions: 0, sets: 0 };
  let kcal = 0;
  let goal = 0;
  let withGoal = 0;

  for (let i = 0; i < WEEK_DAYS; i++) {
    const d = days.get(addDays(today, -i));
    if (!d) continue;
    if (d.weight_kg) w.weighed++;
    for (const s of d.sessions ?? []) {
      w.sessions++;
      for (const e of s.exercises) w.sets += e.sets.length;
    }

    // Judged on every day in the window, which is why it is counted before the
    // check below rather than after it. Protein is hit by what was eaten, and a
    // day whose logging was never confirmed can clear the target perfectly well.
    // Intake cannot be read that way — an unconfirmed day looks low simply
    // because it is unfinished — and that difference, not an oversight, is why
    // the two lines are counted over different denominators.
    if (proteinTarget !== null && dayProtein(d) >= proteinTarget) w.proteinHit++;

    // Unlike the TDEE fit, today counts here once it has been ticked. The fit
    // excludes it because a day still in progress drags the average down; a day
    // the user has said is complete is complete, and a summary of the last
    // seven days that silently dropped one of them would be lying about which
    // seven.
    const counted = countedKcal(d);
    if (counted === null) continue;
    w.logged++;
    if (d.goal_kcal !== undefined) {
      kcal += counted;
      goal += d.goal_kcal;
      withGoal++;
    }
  }

  if (withGoal) w.intake = { kcal: kcal / withGoal, goal: goal / withGoal, days: withGoal };
  return w;
}

/**
 * The TDEE prior: Mifflin-St Jeor off the first weighed day of the intake
 * era, times the activity factor — the same anchor the old blend faded
 * toward, now stated once as a wide prior instead of a schedule. Before any
 * intake exists nothing is observable, so it falls back to the first weight
 * overall and the filter simply coasts there.
 */
function priorE0(cfg: Config, inputs: JointInputs, today: DayKey): number {
  const { weight, counted, start } = inputs;
  const firstCounted = counted.findIndex((c) => c !== null);
  let wEra: number | null = null;
  let ageDay: DayKey = today;
  if (firstCounted !== -1) {
    ageDay = addDays(start, firstCounted);
    for (let j = firstCounted; j < weight.length; j++) {
      const wj = weight[j] ?? null;
      if (wj !== null) {
        wEra = wj;
        break;
      }
    }
  }
  if (wEra === null) {
    for (const w of weight) {
      if (w !== null) {
        wEra = w;
        break;
      }
    }
  }
  return mifflinBmr(cfg.bio, wEra ?? 80, ageDay) * cfg.estimator.activityFactor;
}

/**
 * Hyperparameters fitted on the data given — the "fit on app start" step,
 * hoisted out so loops and derived views fit once on the enclosing dataset and
 * pass the result down instead of refitting. The fit itself only sets three
 * global smoothness scalars; every level below stays causal, the same split the
 * analysis notebooks use (fit once, filter causally).
 */
export function fitHyperFor(cfg: Config, days: Map<DayKey, Day>, today: DayKey): JointHyper {
  const keys = [...days.keys()].sort();
  if (!keys.length) return { ...DEFAULT_HYPER };
  const inputs = inputsFor(days, keys[keys.length - 1]!, today, cfg.estimator.manualFoodKcalSdPct);
  if (!inputs) return { ...DEFAULT_HYPER };
  const rObs = scaleVarKg2(cfg.estimator.scalePrecisionG);
  const uSd = cfg.estimator.unloggedDayKcalSd;
  return fitJoint(inputs.weight, inputs.counted, inputs.countedSd, priorE0(cfg, inputs, today), rObs, uSd)
    .hyper;
}

/**
 * One causal `filterJoint` pass over `[start, end]`, indexed by calendar day.
 * Because `filterJoint` is a strictly forward filter (never a smoother), one
 * O(n) pass yields every historical day's filtered tissue, slope, and latest
 * weigh-in TDEE without cloning maps or re-running the filter per row.
 */
export interface Timeline {
  start: DayKey;
  states: (JointState | null)[];
  /** Index in `states` of the latest weigh-in on or before day `i`, or -1. */
  lastSample: number[];
  /** Number of weigh-ins on or before day `i`. */
  sampleCount: number[];
  /** True on days `i` that carry a scale reading. */
  weighed: boolean[];
}

export function filterTimeline(
  cfg: Config,
  days: Map<DayKey, Day>,
  end: DayKey,
  today: DayKey,
  hyper: JointHyper,
): Timeline | null {
  const inputs = inputsFor(days, end, today, cfg.estimator.manualFoodKcalSdPct);
  if (!inputs) return null;
  const e0 = priorE0(cfg, inputs, today);
  const rObs = scaleVarKg2(cfg.estimator.scalePrecisionG);
  const uSd = cfg.estimator.unloggedDayKcalSd;
  const { states } = filterJoint(inputs.weight, inputs.counted, inputs.countedSd, e0, hyper, rObs, uSd);

  const lastSample: number[] = new Array(states.length).fill(-1);
  const sampleCount: number[] = new Array(states.length).fill(0);
  const weighed: boolean[] = new Array(states.length).fill(false);
  let last = -1;
  let count = 0;
  for (let i = 0; i < states.length; i++) {
    if (inputs.weight[i] !== null) {
      last = i;
      count++;
      weighed[i] = true;
    }
    lastSample[i] = last;
    sampleCount[i] = count;
  }
  return { start: inputs.start, states, lastSample, sampleCount, weighed };
}

/** Null until at least one weight exists — there is no basis for a target without it. */
export function estimate(
  cfg: Config,
  days: Map<DayKey, Day>,
  today: DayKey,
  hyper?: JointHyper,
): Estimate | null {
  const e = cfg.estimator;
  const samples = weightSamples(days);
  if (!samples.length) return null;
  // Weights are read through the last weigh-in in the map — the morning
  // weigh-in moves today's trend — while intake stops before today, which is
  // still in progress and would drag its own target down. That split is also
  // what gives the bias accumulator its free property: today's target is built
  // from earlier days only, so logging food cannot move it.
  const end = samples[samples.length - 1]!.day;
  const inputs = inputsFor(days, end, today, cfg.estimator.manualFoodKcalSdPct);
  if (!inputs) return null;
  const e0 = priorE0(cfg, inputs, today);
  const rObs = scaleVarKg2(cfg.estimator.scalePrecisionG);
  const uSd = cfg.estimator.unloggedDayKcalSd;
  const h = hyper ?? fitJoint(inputs.weight, inputs.counted, inputs.countedSd, e0, rObs, uSd).hyper;
  const { states } = filterJoint(inputs.weight, inputs.counted, inputs.countedSd, e0, h, rObs, uSd);
  const at = (i: number) => states[i]!;

  // One trend point per weigh-in, as before: tissue is the drawn line and the
  // implied drift beside it is its tangent, so the rate shown is the gradient
  // of the curve drawn.
  const trendLine: TrendPoint[] = [];
  for (const s of samples) {
    const i = daysBetween(inputs.start, s.day);
    const st = at(i);
    trendLine.push({ day: s.day, kg: st.tissue, slope: st.slope });
  }
  const last = trendLine[trendLine.length - 1]!;
  const trendKg = last.kg;

  const bmr = mifflinBmr(cfg.bio, trendKg, today);

  // One pass, oldest first, over every day that counts. Unchanged: the bias
  // fold wants all of it — with a ~17-day half-life a short fold would still
  // be climbing out of its zero start when it reported a number.
  const counted: Counted[] = [];
  for (const d of [...days.keys()].sort()) {
    if (d >= today) continue;
    const kcal = countedKcal(days.get(d));
    if (kcal !== null) counted.push({ day: d, kcal, goal: days.get(d)!.goal_kcal });
  }

  // The band keeps its width; only its centre moves. The goal is the live
  // candidate for pinning a new day's stored target — never the shifted
  // target, which would make the correction cancel itself out the moment it
  // took effect. What a day is judged against is its stored goal through
  // displayBand, so moving the offset never repaints an old day.
  const goal = at(states.length - 1)!.tdee + cfg.goal.kcalOffset;
  const half = cfg.goal.kcalWindow / 2;
  const bias = accumulate(counted, e);
  const targetKcal = correctedTarget(goal, bias.kcal, bmr, e.biasGain);

  return {
    samples,
    trendLine,
    trendKg,
    kgPerWeek: samples.length < 2 ? null : last.slope * DAYS_PER_WEEK,
    tdee: at(states.length - 1)!.tdee,
    hyper: h,
    bmr,
    countedDays: counted.length,
    kcalLower: targetKcal - half,
    kcalUpper: targetKcal + half,
    goalKcal: goal,
    targetKcal,
    bias,
    proteinTarget: trendKg * cfg.goal.proteinGPerKg,
  };
}

/**
 * The band to display for a day: the bias correction applied to that day's
 * stored goal rather than to today's live TDEE-plus-offset. The offset only
 * pins new days' `goal_kcal` (see recordGoal); reading it here as well would
 * repaint every old day whenever the setting moves. The bias itself is already
 * offset-free — it accumulates intake against stored goals — so it is reused
 * as-is. A past day with no stored goal (history from before goals were
 * pinned) has no band: null, never a live-offset fabrication. `preview` is
 * only for days not yet pinnable — today before its first pin, tomorrow —
 * which show the live band until the pin lands.
 */
export function displayBand(
  cfg: Config,
  est: Estimate,
  storedGoal: number | undefined,
  preview = false,
): { targetKcal: number; kcalLower: number; kcalUpper: number } | null {
  if (storedGoal === undefined) {
    if (!preview) return null;
    return { targetKcal: est.targetKcal, kcalLower: est.kcalLower, kcalUpper: est.kcalUpper };
  }
  const targetKcal = correctedTarget(storedGoal, est.bias.kcal, est.bmr, cfg.estimator.biasGain);
  const half = cfg.goal.kcalWindow / 2;
  return { targetKcal, kcalLower: targetKcal - half, kcalUpper: targetKcal + half };
}

// ---------------------------------------------------------- calories chart

/** One day of the calories chart. Null is "not recorded", never zero. */
export interface CaloriePoint {
  day: DayKey;
  /** Day total, set only on days the user confirmed are fully logged. */
  kcal: number | null;
  /** The estimate as it read that evening, from data up to that day only. */
  tdee: number | null;
}

/**
 * `windowDays` back from `today`, leading days with neither value dropped so
 * a short history opens on its data rather than on empty axis. Shares its
 * window with the strength verdict, so the two pictures tell the same stretch
 * of time — clamped here by what exists, not by what was asked for.
 *
 * Uses one causal `filterTimeline` pass (and reuses `hyper` when provided)
 * rather than fitting Nelder-Mead a second time or re-running the filter per day.
 */
export function calorieSeries(
  cfg: Config,
  days: Map<DayKey, Day>,
  today: DayKey,
  windowDays: number,
  hyper?: JointHyper,
): CaloriePoint[] {
  const from = addDays(today, -(Math.max(windowDays, 1) - 1));
  const h = hyper ?? fitHyperFor(cfg, days, addDays(today, 1));
  const tl = filterTimeline(cfg, days, today, addDays(today, 1), h);
  const out: CaloriePoint[] = [];
  for (let d = from; d <= today; d = addDays(d, 1)) {
    let tdee: number | null = null;
    if (tl) {
      const i = Math.min(daysBetween(tl.start, d), tl.states.length - 1);
      const sIdx = i >= 0 ? tl.lastSample[i]! : -1;
      if (sIdx !== -1) tdee = tl.states[sIdx]!.tdee;
    }
    out.push({ day: d, kcal: countedKcal(days.get(d)), tdee });
  }
  // Leading nothing — before the first weigh-in there is no TDEE, and before
  // the first log there is no intake either.
  const first = out.findIndex((p) => p.kcal !== null || p.tdee !== null);
  return first === -1 ? [] : out.slice(first);
}
