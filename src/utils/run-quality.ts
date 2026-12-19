/**
 * "Quality" running (track, intervals, tempo) detected from the pace stream,
 * and the week's runs split into the plan's sessions (track / long run / easy).
 *
 * The watch's track mode names activities "…Entrenamiento en pista" / "Track
 * Run", but athletes often forget it: then the reps are found by pace, as the
 * stretches run faster than the athlete's threshold pace plus a margin.
 * Keep the split rules in step with FitClubWeb src/utils/weekPlan.js.
 */

/** Seconds per km added to the threshold pace: anything at least this fast is quality. */
export const QUALITY_MARGIN_SEC = 15;
/** Below this, fast running in a day is strides or a fast finish, not a session. */
export const MIN_QUALITY_KM = 1.5;
/** A long run is the longest day reaching this share of the planned long run. */
const LONG_RUN_SHARE = 0.7;

const TRACK_NAME = /pista|track/i;

const roundOne = (value: number) => Math.round(value * 10) / 10;

/** "3:50", "3:50/km" or "3:50 min/km" → 230; null when not a pace. */
export const parsePaceSec = (value: unknown) => {
  const match = String(value ?? "").match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const seconds = Number(match[1]) * 60 + Number(match[2]);
  return seconds >= 120 && seconds <= 600 ? seconds : null;
};

/**
 * Km run at cutoffSecPerKm or faster, from the time (s) and distance (m)
 * streams. Speed is averaged over a short window so GPS noise does not count;
 * dips of a few seconds inside a rep are bridged, and only stretches of at
 * least minMeters count (strides and sprints to a light do not).
 */
export const fastKm = (
  time: number[],
  distance: number[],
  cutoffSecPerKm: number,
  options: { window?: number; gap?: number; minMeters?: number } = {},
) => fastStretches(time, distance, cutoffSecPerKm, options).km;

/**
 * Same as fastKm, plus the seconds spent in those stretches: seconds / km is
 * the athlete's pace on the reps, to compare with the pace the coach asked for.
 */
export const fastStretches = (
  time: number[],
  distance: number[],
  cutoffSecPerKm: number,
  { window = 10, gap = 8, minMeters = 150 } = {},
) => {
  const n = Math.min(time?.length || 0, distance?.length || 0);
  if (n < 2 || !(cutoffSecPerKm > 0)) return { km: 0, seconds: 0 };

  const cutoffSpeed = 1000 / cutoffSecPerKm;
  const half = Math.floor(window / 2);
  const fast: boolean[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const a = Math.max(0, i - half);
    const b = Math.min(n - 1, i + half);
    const seconds = Number(time[b]) - Number(time[a]);
    const meters = Number(distance[b]) - Number(distance[a]);
    fast[i] = seconds > 0 && meters / seconds >= cutoffSpeed;
  }

  let total = 0;
  let seconds = 0;
  let start = -1;
  let last = -1;
  const close = () => {
    if (start < 0) return;
    const meters = Number(distance[last]) - Number(distance[start]);
    if (meters >= minMeters) {
      total += meters;
      seconds += Number(time[last]) - Number(time[start]);
    }
  };
  for (let i = 0; i < n; i += 1) {
    if (!fast[i]) continue;
    if (start >= 0 && Number(time[i]) - Number(time[last]) <= gap) {
      last = i;
      continue;
    }
    close();
    start = i;
    last = i;
  }
  close();

  return { km: Math.round(total / 10) / 100, seconds: Math.round(seconds) };
};

export type SplitActivity = {
  date: string;
  km: number;
  type?: string | null;
  notes?: string | null;
  qualityKm?: number | null;
  race?: boolean;
  completed?: boolean;
};

export type SplitDay = {
  date: string;
  trackKm: number;
  easyKm: number;
  longKm: number;
};

const isTrackActivity = (activity: SplitActivity) =>
  activity.type === "pista" || TRACK_NAME.test(String(activity.notes || ""));

/**
 * One week's runs → one row per day with its km split into track, long run and
 * easy running. Priority, per day:
 * 1. track by name/type: those pieces are track, plus fast km of the day's
 *    other activities (reps recorded without track mode); the rest is easy;
 * 2. the long run (typed "tirada_larga", else the longest day reaching 70% of
 *    the planned long run) stays whole, fast finish included;
 * 3. fast km found by pace (≥ MIN_QUALITY_KM, races excluded) are track, the
 *    rest of the day easy.
 */
export const splitWeek = (activities: SplitActivity[], plannedLongKm = 0): SplitDay[] => {
  const days = new Map<
    string,
    { date: string; namedTrackKm: number; otherKm: number; qualityKm: number; longTyped: boolean }
  >();

  for (const activity of activities) {
    if (activity.completed === false || !activity.date) continue;
    const km = Number(activity.km) || 0;
    if (km <= 0) continue;
    const day = days.get(activity.date) || {
      date: activity.date,
      namedTrackKm: 0,
      otherKm: 0,
      qualityKm: 0,
      longTyped: false,
    };
    if (isTrackActivity(activity)) {
      day.namedTrackKm += km;
    } else {
      day.otherKm += km;
      if (!activity.race) day.qualityKm += Math.min(Number(activity.qualityKm) || 0, km);
    }
    if (activity.type === "tirada_larga") day.longTyped = true;
    days.set(activity.date, day);
  }

  const all = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  const candidates = all.filter((day) => day.namedTrackKm === 0);
  let longDay = candidates.find((day) => day.longTyped) || null;
  if (!longDay && plannedLongKm > 0) {
    const longest = candidates.reduce<(typeof all)[number] | null>(
      (top, day) => (!top || day.otherKm > top.otherKm ? day : top),
      null,
    );
    if (longest && longest.otherKm >= plannedLongKm * LONG_RUN_SHARE) longDay = longest;
  }

  return all.map((day) => {
    if (day.namedTrackKm > 0) {
      return {
        date: day.date,
        trackKm: roundOne(day.namedTrackKm + day.qualityKm),
        easyKm: roundOne(day.otherKm - day.qualityKm),
        longKm: 0,
      };
    }
    if (day === longDay) {
      return { date: day.date, trackKm: 0, easyKm: 0, longKm: roundOne(day.otherKm) };
    }
    const trackKm = day.qualityKm >= MIN_QUALITY_KM ? day.qualityKm : 0;
    return {
      date: day.date,
      trackKm: roundOne(trackKm),
      easyKm: roundOne(day.otherKm - trackKm),
      longKm: 0,
    };
  });
};

/**
 * One week's score (0–100): km done vs planned (60%), long run done (20%) and
 * track sessions done (20%). A part not planned that week is left out and the
 * rest re-weighted. Running more than planned does not add.
 */
export const weekScore = ({
  kmPercent,
  longPlanned,
  longDone,
  trackPlanned,
  trackDone,
}: {
  kmPercent: number;
  longPlanned: boolean;
  longDone: boolean;
  trackPlanned: number;
  trackDone: number;
}) => {
  const parts: Array<[number, number]> = [[0.6, Math.min(100, Math.max(0, kmPercent))]];
  if (longPlanned) parts.push([0.2, longDone ? 100 : 0]);
  if (trackPlanned > 0) parts.push([0.2, Math.min(1, trackDone / trackPlanned) * 100]);
  const weight = parts.reduce((sum, [w]) => sum + w, 0);
  return Math.round(parts.reduce((sum, [w, value]) => sum + w * value, 0) / weight);
};
