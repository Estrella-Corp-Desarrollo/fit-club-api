/**
 * Runner performance profile: five axes from 0 to 100 plus the runner's own
 * strengths and areas to improve. Pure: no Strapi, no fetch.
 *
 * Speed and threshold are graded against the standard for the runner's age and
 * sex; endurance against a physiological range; efficiency and consistency
 * against the runner's own history. Runners are never compared with each other.
 * An axis without enough data has score null, never 0.
 */

import { MAX_STANDARD_AGE, MIN_STANDARD_AGE, tenKStandardSec } from "./age-standards";
import type { Sex } from "./age-standards";
import { timeForVdot, vo2AtVelocity } from "./intervals-insights";
import { parsePaceSec } from "./run-quality";

const DAY_MS = 86400000;

export type AxisKey = "speed" | "threshold" | "endurance" | "efficiency" | "consistency";
export type Confidence = "high" | "medium" | "low" | "none";

export type AxisResult = {
  key: AxisKey;
  score: number | null;
  confidence: Confidence;
  method: "age_graded" | "physiological" | "own_baseline";
  /** What was measured, for the UI to explain the score. */
  raw: { value: number; unit: string } | null;
  samples: number;
  /** Where the value came from, when an axis has more than one source. */
  source?: string;
  reason?: string;
};

export type Bio = { sex: Sex | null; age: number | null };

/** A run from intervals.icu, already reduced to what the axes need. */
export type HistoryRun = {
  date: string;
  movingSec: number;
  avgHr: number | null;
  /** Gradient adjusted speed, m/s. */
  gapSpeed: number | null;
  load: number;
  race: boolean;
};

/** A long run stored in FitClub with its decoupling already computed. */
export type LongRun = {
  date: string;
  durationSec: number;
  distanceKm: number;
  decouplingPct: number | null;
  elevationGain: number | null;
  qualityKm: number | null;
  race: boolean;
};

type Anchors = [number, number][];

/** Age grade → points. */
const AGE_GRADE_ANCHORS: Anchors = [[0, 0], [0.45, 30], [0.6, 60], [0.75, 85], [0.9, 100]];
/** Median decoupling (%) of the long runs: under 5% is 90 or more. */
const DECOUPLING_ANCHORS: Anchors = [[2, 100], [5, 90], [8, 60], [12, 30], [20, 0]];
/** Change (%) of speed per heartbeat against the previous months. */
const EFFICIENCY_ANCHORS: Anchors = [[-12, 0], [-6, 30], [0, 60], [6, 90], [10, 100]];
/** Current fitness (CTL) over the best of the last year. */
const FITNESS_ANCHORS: Anchors = [[0, 0], [0.3, 30], [0.55, 60], [0.8, 85], [0.95, 100]];
/** Share of the target running days in the last six weeks. */
const REGULARITY_ANCHORS: Anchors = [[0, 0], [0.5, 30], [0.8, 60], [1, 95]];

/**
 * What a regular club runner scores on each axis. Strengths compare the distance
 * to this, not raw points: with "decoupling under 5% = 90" nearly everybody
 * would otherwise have endurance as a strength.
 */
export const EXPECTED_SCORE: Record<AxisKey, number> = {
  speed: 60,
  threshold: 60,
  endurance: 90,
  efficiency: 60,
  consistency: 60,
};

export const PROFILE_WINDOW_DAYS = 84;
export const LONG_RUN_MIN_SEC = 3600;
export const HISTORY_DAYS = 365;

/** Nobody has run 400 m in less: a curve that says so holds bad data. */
const MIN_400M_SEC = 43;

const MAX_DECOUPLING_PCT = 25;
const MIN_LONG_RUNS = 3;
const MAX_LONG_RUNS = 6;
const HILLY_M_PER_KM = 15;
const MAX_QUALITY_SHARE = 0.2;

const RECENT_DAYS = 42;
const BASELINE_DAYS = 182;
const SIMILAR_HR_BPM = 5;
const MIN_SIMILAR_RUNS = 5;
const MIN_RECENT_RUNS = 5;

const CTL_DAYS = 42;
const MIN_FITNESS_HISTORY_DAYS = 84;
const REGULARITY_WEEKS = 6;
const TARGET_DAYS_PER_WEEK = 3;
/** While tapering, consistency is read as it was before the taper. */
const TAPER_DAYS = 14;

const MIN_GAP = 8;
const MAX_PER_SIDE = 2;
const MIN_AXES = 3;

const round = (value: number, decimals = 0) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

const quantile = (values: number[], share: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * share;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
};

const median = (values: number[]) => quantile(values, 0.5);

const shiftDate = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Straight line between anchors (ascending by value), flat outside them. */
export const scoreFromAnchors = (value: number, anchors: Anchors) => {
  if (value <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i += 1) {
    const [x1, y1] = anchors[i];
    if (value > x1) continue;
    const [x0, y0] = anchors[i - 1];
    return round(y0 + ((y1 - y0) * (value - x0)) / (x1 - x0));
  }
  return anchors[anchors.length - 1][1];
};

export const normalizeSex = (value: unknown): Sex | null => {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "m" || text === "male") return "M";
  if (text === "f" || text === "female") return "F";
  return null;
};

/** Full years on `today`; null for a missing, invalid or impossible date. */
export const ageOn = (birthdate: unknown, today: string) => {
  const text = String(birthdate ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const years = Number(today.slice(0, 4)) - Number(text.slice(0, 4));
  const age = today.slice(5) < text.slice(5) ? years - 1 : years;
  return age > 0 && age < 120 ? age : null;
};

const empty = (
  key: AxisKey,
  method: AxisResult["method"],
  reason: string,
  extra: Partial<AxisResult> = {},
): AxisResult => ({
  key,
  score: null,
  confidence: "none",
  method,
  raw: null,
  samples: 0,
  reason,
  ...extra,
});

const bioProblem = (bio: Bio) => {
  if (!bio.sex || bio.age === null) return "missing_age_sex";
  return bio.age < MIN_STANDARD_AGE || bio.age > MAX_STANDARD_AGE ? "age_out_of_range" : null;
};

/**
 * Aerobic decoupling (%): how much speed per heartbeat falls from the first
 * half to the second. Positive = the pulse drifted up. Skips the first 10
 * minutes, stops and GPS jumps. Null without 40 clean minutes, or when the
 * result is too extreme to be anything but bad data.
 */
export const decouplingFromStreams = (
  time: number[] = [],
  distance: number[] = [],
  heartrate: (number | null)[] = [],
) => {
  const n = Math.min(time.length, distance.length, heartrate.length);
  if (n < 2) return null;
  const warmupEnd = Number(time[0]) + 600;
  const steps: [number, number, number][] = [];
  let total = 0;
  for (let i = 1; i < n; i += 1) {
    const seconds = Number(time[i]) - Number(time[i - 1]);
    const meters = Number(distance[i]) - Number(distance[i - 1]);
    const hr = Number(heartrate[i]);
    if (Number(time[i]) < warmupEnd || !(seconds > 0) || seconds > 10) continue;
    const speed = meters / seconds;
    if (!(hr >= 60 && hr <= 230) || !(speed >= 1 && speed <= 8)) continue;
    steps.push([seconds, meters, hr * seconds]);
    total += seconds;
  }
  if (total < 2400) return null;

  const halves = [{ meters: 0, beats: 0 }, { meters: 0, beats: 0 }];
  let elapsed = 0;
  for (const [seconds, meters, beats] of steps) {
    const half = halves[elapsed < total / 2 ? 0 : 1];
    half.meters += meters;
    half.beats += beats;
    elapsed += seconds;
  }
  const [first, second] = halves.map((half) => half.meters / half.beats);
  const pct = (1 - second / first) * 100;
  return Number.isFinite(pct) && Math.abs(pct) <= MAX_DECOUPLING_PCT ? round(pct, 1) : null;
};

/** Seconds of the best effort at a distance in an intervals.icu pace curve. */
const curveSeconds = (curve: any, meters: number) => {
  const distances: number[] = Array.isArray(curve?.distance) ? curve.distance : [];
  const index = distances.findIndex((value) => value >= meters - 0.5);
  const seconds = index < 0 ? 0 : Number(curve?.values?.[index]);
  return seconds > 0 ? (seconds * meters) / distances[index] : null;
};

/**
 * Best 400 m of the window, age graded. standardSec is the 400 m standard for
 * the runner's age and sex: null while FitClub has no table for it. 200 m and
 * shorter are left out: a GPS jump is enough to fake a sprint.
 */
export const scoreSpeed = (curve: any, bio: Bio, standardSec: number | null): AxisResult => {
  const seconds = curveSeconds(curve, 400);
  const kmSeconds = curveSeconds(curve, 1000);
  if (!seconds || !kmSeconds) return empty("speed", "age_graded", "no_short_efforts");
  const speedUp = kmSeconds / 1000 / (seconds / 400);
  // Nobody runs 400 m 35% faster than their best km either: it is a GPS jump.
  if (seconds < MIN_400M_SEC || speedUp > 1.35) return empty("speed", "age_graded", "unreliable_gps");

  const measured = { raw: { value: round(seconds), unit: "sec_400m" }, samples: 1 };
  const problem = bioProblem(bio);
  if (problem) return empty("speed", "age_graded", problem, measured);
  if (!standardSec) return empty("speed", "age_graded", "no_reference_table", measured);
  return {
    key: "speed",
    score: scoreFromAnchors(standardSec / seconds, AGE_GRADE_ANCHORS),
    // Barely faster than the best km: they probably never ran 400 m all out.
    confidence: speedUp >= 1.05 ? "medium" : "low",
    method: "age_graded",
    ...measured,
  };
};

/**
 * Threshold pace (the coach's, else from the best efforts' VDOT) turned into
 * its equivalent 10K time and graded for age and sex.
 */
export const scoreThreshold = (
  { coachPace, vdot }: { coachPace?: string | null; vdot?: number | null },
  bio: Bio,
): AxisResult => {
  const coachSec = parsePaceSec(coachPace);
  // Daniels: threshold is run at 88% of VDOT.
  const value = coachSec ? vo2AtVelocity(60000 / coachSec) / 0.88 : vdot || null;
  const seconds = value ? timeForVdot(value, 10000) : null;
  if (!seconds) return empty("threshold", "age_graded", "no_threshold");

  const measured = {
    raw: { value: seconds, unit: "sec_10k_equivalent" },
    samples: 1,
    source: coachSec ? "coach" : "best_efforts",
  };
  const problem = bioProblem(bio);
  if (problem) return empty("threshold", "age_graded", problem, measured);
  const grade = tenKStandardSec(bio.sex, bio.age) / seconds;
  // Better than the world standard: a bad recording (or a bike ride saved as a run).
  if (grade > 1) return empty("threshold", "age_graded", "unreliable_gps", measured);
  return {
    key: "threshold",
    score: scoreFromAnchors(grade, AGE_GRADE_ANCHORS),
    confidence: coachSec ? "high" : "medium",
    method: "age_graded",
    ...measured,
  };
};

/** Median decoupling of the latest steady, fairly flat runs of an hour or more. */
export const scoreEndurance = (runs: LongRun[], today: string): AxisResult => {
  const from = shiftDate(today, -PROFILE_WINDOW_DAYS);
  const values = runs
    .filter(
      (run) =>
        run.decouplingPct !== null &&
        !run.race &&
        run.date >= from &&
        run.date <= today &&
        run.durationSec >= LONG_RUN_MIN_SEC &&
        run.distanceKm > 0 &&
        (run.elevationGain || 0) / run.distanceKm <= HILLY_M_PER_KM &&
        (run.qualityKm || 0) / run.distanceKm <= MAX_QUALITY_SHARE,
    )
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, MAX_LONG_RUNS)
    .map((run) => run.decouplingPct);
  if (values.length < MIN_LONG_RUNS) {
    return empty("endurance", "physiological", "no_long_runs", { samples: values.length });
  }
  const value = median(values);
  return {
    key: "endurance",
    score: scoreFromAnchors(value, DECOUPLING_ANCHORS),
    confidence: values.length >= 5 ? "high" : "medium",
    method: "physiological",
    raw: { value: round(value, 1), unit: "decoupling_pct" },
    samples: values.length,
  };
};

/**
 * Speed per heartbeat: each run of the last 6 weeks against the runs of the 6
 * months before at a similar pulse, so that a harder or easier block does not
 * look like a change. It tells progress, not level: 60 = same as usual.
 */
export const scoreEfficiency = (runs: HistoryRun[], today: string): AxisResult => {
  const recentFrom = shiftDate(today, -RECENT_DAYS);
  const baselineFrom = shiftDate(recentFrom, -BASELINE_DAYS);
  const usable = runs.filter(
    (run) =>
      !run.race &&
      run.movingSec >= 1500 &&
      run.avgHr > 90 &&
      run.gapSpeed > 0 &&
      run.date > baselineFrom &&
      run.date <= today,
  );
  if (!usable.length) return empty("efficiency", "own_baseline", "no_hr");

  const perBeat = (run: HistoryRun) => (run.gapSpeed * 60) / run.avgHr;
  const baseline = usable.filter((run) => run.date <= recentFrom);
  const changes: number[] = [];
  for (const run of usable) {
    if (run.date <= recentFrom) continue;
    const similar = baseline.filter((other) => Math.abs(other.avgHr - run.avgHr) <= SIMILAR_HR_BPM);
    if (similar.length < MIN_SIMILAR_RUNS) continue;
    changes.push((perBeat(run) / median(similar.map(perBeat)) - 1) * 100);
  }
  if (changes.length < MIN_RECENT_RUNS) {
    return empty("efficiency", "own_baseline", "short_history", { samples: changes.length });
  }
  const change = median(changes);
  return {
    key: "efficiency",
    score: scoreFromAnchors(change, EFFICIENCY_ANCHORS),
    confidence: changes.length >= 8 ? "high" : "medium",
    method: "own_baseline",
    raw: { value: round(change, 1), unit: "change_pct" },
    samples: changes.length,
  };
};

/**
 * Half current running fitness (CTL, running load only) over the best of the
 * year; half regularity: running days per week in the last six, 3 being full.
 */
export const scoreConsistency = (
  runs: HistoryRun[],
  today: string,
  phase?: string | null,
): AxisResult => {
  const asOf = phase === "tapering" ? shiftDate(today, -TAPER_DAYS) : today;
  const past = runs.filter((run) => run.date <= asOf);
  if (!past.length) return empty("consistency", "own_baseline", "short_history");

  const loads = new Map<string, number>();
  for (const run of past) loads.set(run.date, (loads.get(run.date) || 0) + run.load);
  const first = [...loads.keys()].sort()[0];
  const days = Math.round((Date.parse(asOf) - Date.parse(first)) / DAY_MS);

  let ctl = 0;
  let best = 0;
  for (let i = 0; i <= days; i += 1) {
    ctl += ((loads.get(shiftDate(first, i)) || 0) - ctl) / CTL_DAYS;
    // The average starts at zero: its first weeks say nothing.
    if (i >= CTL_DAYS) best = Math.max(best, ctl);
  }

  let filled = 0;
  for (let week = 0; week < REGULARITY_WEEKS; week += 1) {
    const end = shiftDate(asOf, -7 * week);
    const start = shiftDate(end, -7);
    const active = [...loads.keys()].filter((date) => date > start && date <= end).length;
    filled += Math.min(1, active / TARGET_DAYS_PER_WEEK);
  }
  const regularity = scoreFromAnchors(filled / REGULARITY_WEEKS, REGULARITY_ANCHORS);
  const longEnough = days >= MIN_FITNESS_HISTORY_DAYS && best > 0;
  const fitness = longEnough ? scoreFromAnchors(ctl / best, FITNESS_ANCHORS) : null;

  return {
    key: "consistency",
    score: fitness === null ? regularity : round((fitness + regularity) / 2),
    confidence: fitness === null ? "low" : "high",
    method: "own_baseline",
    raw: { value: round((filled / REGULARITY_WEEKS) * 100), unit: "regularity_pct" },
    samples: past.length,
  };
};

/**
 * The runner's own peaks and valleys: axes at least MIN_GAP points away from
 * their average, each measured from what is expected on that axis.
 */
export const detectBalance = (axes: AxisResult[]) => {
  const reliable = axes.filter(
    (axis) => axis.score !== null && (axis.confidence === "high" || axis.confidence === "medium"),
  );
  if (reliable.length < MIN_AXES) {
    return { enoughData: false, balanced: false, strengths: [], improvements: [] };
  }
  const offsets = reliable.map((axis) => axis.score - EXPECTED_SCORE[axis.key]);
  const mean = offsets.reduce((sum, value) => sum + value, 0) / offsets.length;
  const gaps = reliable.map((axis, index) => ({ key: axis.key, gap: round(offsets[index] - mean) }));
  const strengths = gaps
    .filter((item) => item.gap >= MIN_GAP)
    .sort((a, b) => b.gap - a.gap)
    .slice(0, MAX_PER_SIDE);
  const improvements = gaps
    .filter((item) => item.gap <= -MIN_GAP)
    .sort((a, b) => a.gap - b.gap)
    .slice(0, MAX_PER_SIDE);
  return {
    enoughData: true,
    balanced: !strengths.length && !improvements.length,
    strengths,
    improvements,
  };
};

export const buildPerformanceProfile = ({
  today,
  bio,
  coachPace,
  vdot,
  phase,
  curve,
  longRuns,
  history,
}: {
  today: string;
  bio: Bio;
  coachPace?: string | null;
  vdot?: number | null;
  phase?: string | null;
  curve: any;
  longRuns: LongRun[];
  history: HistoryRun[];
}) => {
  const axes = [
    // No CC0 table covers 400 m yet: the axis reports no_reference_table.
    scoreSpeed(curve, bio, null),
    scoreThreshold({ coachPace, vdot }, bio),
    scoreEndurance(longRuns, today),
    scoreEfficiency(history, today),
    scoreConsistency(history, today, phase),
  ];
  return { axes, ...detectBalance(axes) };
};
