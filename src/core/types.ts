// Universal constants only. Anything personal or tunable lives in config.json
// in the private data repo. See PLAN.md "Constants policy".

/** Approximation. Fine because TDEE is continuously re-derived from fresh data. */
export const KCAL_PER_KG_FAT = 7700;
export const DAYS_PER_WEEK = 7;

/** Mifflin-St Jeor published coefficients. */
export const MIFFLIN = { weight: 10, height: 6.25, age: 5, maleOffset: 5, femaleOffset: -161 };

/**
 * Wathen (1994) published coefficients:
 *   e1RM = 100 × weight / (48.8 + 53.8 × e^(-0.075 × reps))
 *
 * Replaces Epley: the exponential curve tracks rep-max falloff better across
 * rep ranges and flattens out instead of climbing linearly on high-rep sets.
 */
export const WATHEN = { base: 48.8, scale: 53.8, decay: 0.075 };

/** Local calendar date, "YYYY-MM-DD". Never a UTC timestamp. */
export type DayKey = string;
/** "YYYY-MM" */
export type MonthKey = string;

export interface FoodItem {
  id: string;
  /**
   * When it was entered: an ISO 8601 instant in UTC, and the key the day's
   * items are ordered by. Older files carry "19:40", local — see `atKey`.
   */
  at: string;
  /** The description as typed. Doubles as the text the estimate was made from. */
  name: string;
  kcal: number;
  protein_g: number;
  /**
   * The model's 1-sigma on kcal, converted from its 90% interval at parse time.
   * Stored only on model estimates; hand-entered items derive theirs from
   * `manualFoodKcalSdPct` at read time, so the rule stays retroactive.
   */
  kcal_sd?: number;
  /**
   * Which model produced the numbers, absent when they were typed by hand —
   * which is the whole of the provenance. There was a separate "llm" | "manual"
   * field alongside this saying the same thing, and nothing read it.
   *
   * Older files carry that field, plus grams and sourceText from a version that
   * logged several items per description. None are declared here because none
   * are read; they survive on disk regardless, since merges copy whole items.
   */
  model?: string;
}

/** One performed set. Weight in kg, matching `Day.weight_kg` — the app has no
 *  unit setting and is not getting one. */
export interface LiftSet {
  weight_kg: number;
  reps: number;
}

/**
 * The sets of one movement within a session. Identified by its name and nothing
 * else: the session is the unit merges resolve at, so an id here would have no
 * reader. Names are matched with `exerciseKey` at read time rather than being
 * given a stored key, so nothing derived lands on disk.
 */
export interface Exercise {
  name: string;
  sets: LiftSet[];
}

/**
 * A training session. Deliberately the same shape as a `FoodItem` — an
 * id-bearing record in a flat array hanging off a day — so it merges the same
 * way: two devices adding different sessions to one day both keep theirs, and
 * two editing the same session resolve last-writer-wins at the session level.
 *
 * `name` doubles as the template name. There is no separate template store:
 * selecting "Push" finds the most recent session called "Push" and prefills
 * from it, so a template is always the last session actually done rather than a
 * curated list that drifts out of date.
 */
export interface Session {
  id: string;
  /** When the session was started, stamped and ordered like `FoodItem.at`. */
  at: string;
  /** Absent on a one-off that was never named, which is also never a template. */
  name?: string;
  /**
   * Elapsed wall time from `at` to save, in seconds. Absent on sessions saved
   * before duration tracking existed, and on any session whose length is
   * unknown — readers must treat a missing value as unknown, never zero.
   */
  duration_s?: number;
  exercises: Exercise[];
}

export interface Day {
  weight_kg?: number;
  /**
   * The calorie target the app actually displayed on this day, written once and
   * never revised. The bias accumulator measures how far intake landed from what
   * the user was told, so it has to read the number they saw — not one re-derived
   * later from more data. Absent on days that predate the feature, or that were
   * logged without opening the app that day.
   */
  goal_kcal?: number;
  items: FoodItem[];
  /** Absent rather than empty on the overwhelming majority of days, so no file
   *  grows a key for a feature it never used. */
  sessions?: Session[];
  /**
   * Set only when the user says so. Absent means the day is not fully logged
   * and nothing derived reads it.
   *
   * There is deliberately no auto-classifier. A forgotten dinner still clears
   * any intake threshold you could pick, so guessing admits exactly the days
   * that are worst to admit: ones that look complete and land low. Each of
   * those drags TDEE and every following day's target down with it.
   *
   * Files written before this was explicit may carry "incomplete", which reads
   * the same as absent.
   */
  logging?: "complete";
}

export interface MonthFile {
  version: 1;
  days: Record<DayKey, Day>;
}

// ------------------------------------------------------- the session in progress
//
// Local only. A draft lives in localStorage and never enters the outbox, so an
// unfinished session is not a session — it is not in the repo, not merged, and
// invisible to every other device and to everything derived. What localStorage
// buys is the hour between the first set and the last: the phone locks, the tab
// is evicted, and the session is still there. In memory alone it would not be.

/** A set that may not have happened yet. Prefilled rows arrive with `done`
 *  absent — they are last session's numbers offered as a question, and are
 *  dropped on save unless confirmed. */
export interface DraftSet extends LiftSet {
  done?: boolean;
}

export interface DraftExercise {
  name: string;
  sets: DraftSet[];
}

/**
 * The session being edited, new or existing. `day` and `id` are what saving
 * writes against: an id already on that day replaces it, anything else is
 * appended. Editing a saved session therefore goes through exactly the same
 * screen and the same save path as creating one.
 */
export interface Draft {
  day: DayKey;
  id: string;
  /** Carried through to `Session.at` on save, so it dates the start of the
   *  session rather than the moment it was finished. */
  at: string;
  name: string;
  /**
   * Carried through to `Session.duration_s` on save. Set when an existing
   * session with a known duration is opened for editing; absent on a session
   * in progress, whose length is not known until it is saved.
   */
  duration_s?: number;
  exercises: DraftExercise[];
}

/**
 * What to aim for. The sign of the offset is the phase — there is no separate
 * cut/maintain/bulk field, because it would only ever restate it. When a phase
 * started and when to review it are answered by the data repo's own history:
 * every change to this file is a commit with a date on it.
 */
export interface Goal {
  /** Added to TDEE to give the day's calorie goal. Negative cuts, positive bulks. */
  kcalOffset: number;
  /** Full width of the band around the goal; half of it lands on each side. */
  kcalWindow: number;
  proteinGPerKg: number;
}

export interface Config {
  version: 1;
  bio: {
    heightCm: number;
    /** "YYYY-MM-DD". Only the age it implies is ever used. */
    birth: string;
    sex: "m" | "f";
  };
  goal: Goal;
  estimator: {
    /** How far back to load. Warms up the smoother and sets the chart span. */
    historyDays: number;
    /** How far past the last weigh-in the chart carries the current slope. 0 hides it. */
    projectionDays: number;
    activityFactor: number;
    /** Scale display step in grams. Readings are rounded to it, so the error is
     *  uniform over half a step either way; the filter treats it as Gaussian
     *  noise with the same variance. 0 is a perfect scale. */
    scalePrecisionG: number;
    /** Uncertainty on hand-entered food, as a percent of its kcal. Applies to
     *  any item without a stored `kcal_sd`. */
    manualFoodKcalSdPct: number;
    /** Uncertainty on a day with no complete log, in kcal: how far true intake
     *  can sit from its recent average. High on purpose — nothing was recorded. */
    unloggedDayKcalSd: number;
    /** Fraction of the accumulated bias handed back per day. 0 disables the correction. */
    biasGain: number;
    /** Leak applied to the bias per counted day. 0.96 is a ~17-day half-life. */
    biasLeak: number;
    /** Anti-windup cap on the accumulated bias, kcal. */
    biasMaxKcal: number;
  };
  strength: {
    /** How far back the strength verdict and its decomposition are fitted. */
    windowDays: number;
    /** Transitions after baseline before a new exercise reaches 50% weight in `si`. <= 0 disables ramp-up. */
    rampHalfLife: number;
  };
  llm: { provider: Provider; model: string };
  notifications: Notifications;
}

/** A daily nudge, or not. "HH:MM" local — there is no timezone here beyond
 *  whatever the device thinks the time is. */
export interface Reminder {
  enabled: boolean;
  time: string;
}

export interface Notifications {
  /** Weigh-in. Stays quiet once the day has a weight. */
  weight: Reminder;
  /** Confirming the day is fully logged. Stays quiet once it is ticked. */
  nutrition: Reminder;
}

export type Provider = "anthropic" | "openai";

/** Confirmed fully logged and non-empty — the single rule for whether a day's
 *  intake counts toward TDEE, bias, averages, or exports. */
export const isCountedDay = (d: Day | undefined): boolean =>
  d?.logging === "complete" && d.items.length > 0;

export function emptyDay(): Day {
  return { items: [] };
}

export function emptyMonth(): MonthFile {
  return { version: 1, days: {} };
}
