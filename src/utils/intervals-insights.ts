/**
 * Pure helpers on top of intervals.icu data: form band, coach alerts, weekly
 * buckets and activity detail mapping. No Strapi, no fetch.
 */

import { weekInfoFromDate } from "./running-ranking";

type FitnessRow = {
  date: string;
  ctl: number | null;
  atl: number | null;
  form: number | null;
  rampRate: number | null;
  restingHr: number | null;
  hrv: number | null;
  sleepSecs: number | null;
};

/**
 * Form (CTL − ATL) bands as intervals.icu draws them:
 * > 25 transition · 5..25 fresh · -10..5 grey · -30..-10 optimal · < -30 high risk.
 */
const formBand = (form: number | null | undefined) => {
  if (form == null || Number.isNaN(Number(form))) return null;
  if (form > 25) return "transition";
  if (form > 5) return "fresh";
  if (form >= -10) return "grey";
  if (form >= -30) return "optimal";
  return "high_risk";
};

const RAMP_RATE_ALERT = 8;
const RESTING_HR_DELTA = 5;
const HRV_DROP_RATIO = 0.8;
const BASELINE_DAYS = 28;
const BASELINE_MIN_SAMPLES = 7;

const average = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** Latest day with CTL plus alerts against the athlete's own 28-day baseline. */
const summarizeFitness = (rows: FitnessRow[]) => {
  const sorted = [...(rows || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const latest = [...sorted].reverse().find((row) => row.ctl != null) || null;
  if (!latest) return { latest: null, band: null, alerts: [] as any[] };

  const latestWellness = [...sorted].reverse().find((row) => row.restingHr != null || row.hrv != null);
  const baselineRows = sorted
    .filter((row) => latestWellness && row.date < latestWellness.date)
    .slice(-BASELINE_DAYS);

  const restingValues = baselineRows.map((r) => r.restingHr).filter((v) => v != null) as number[];
  const hrvValues = baselineRows.map((r) => r.hrv).filter((v) => v != null) as number[];
  const restingBaseline = restingValues.length >= BASELINE_MIN_SAMPLES ? average(restingValues) : null;
  const hrvBaseline = hrvValues.length >= BASELINE_MIN_SAMPLES ? average(hrvValues) : null;

  const alerts = [];
  if (latest.rampRate != null && latest.rampRate > RAMP_RATE_ALERT) {
    alerts.push({ code: "ramp_rate", message: "La carga está subiendo muy rápido." });
  }
  if (latest.form != null && latest.form < -30) {
    alerts.push({ code: "high_fatigue", message: "Fatiga muy alta: riesgo de sobrecarga." });
  }
  if (
    latestWellness?.restingHr != null &&
    restingBaseline != null &&
    latestWellness.restingHr >= restingBaseline + RESTING_HR_DELTA
  ) {
    alerts.push({ code: "resting_hr_high", message: "FC en reposo más alta de lo normal." });
  }
  if (latestWellness?.hrv != null && hrvBaseline != null && latestWellness.hrv <= hrvBaseline * HRV_DROP_RATIO) {
    alerts.push({ code: "hrv_low", message: "HRV más baja de lo normal." });
  }

  return {
    latest: {
      date: latest.date,
      ctl: latest.ctl,
      atl: latest.atl,
      form: latest.form,
      rampRate: latest.rampRate,
      restingHr: latestWellness?.restingHr ?? null,
      hrv: latestWellness?.hrv ?? null,
      sleepSecs: latestWellness?.sleepSecs ?? null,
      wellnessDate: latestWellness?.date ?? null,
    },
    band: formBand(latest.form),
    alerts,
  };
};

/** Sunday (YYYY-MM-DD) of the week, using the date part as the ranking does. */
const sundayOf = (dateInput: string) => {
  const d = new Date(`${String(dateInput).slice(0, 10)}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
};

/** Weekly totals (Sunday–Saturday), oldest first, including empty weeks. */
const weeklyBuckets = (
  activities: { performedAt: string; distanceKm?: any; durationSec?: any; trainingLoad?: any; completed?: any }[],
  weeks: number,
  today = new Date(),
) => {
  const currentSunday = sundayOf(today.toISOString());
  const buckets = new Map<string, any>();

  for (let index = weeks - 1; index >= 0; index -= 1) {
    const start = new Date(`${currentSunday}T12:00:00.000Z`);
    start.setUTCDate(start.getUTCDate() - index * 7);
    const weekStart = start.toISOString().slice(0, 10);
    const info = weekInfoFromDate(weekStart);
    buckets.set(weekStart, {
      weekStart,
      week: info?.week ?? null,
      year: info?.year ?? null,
      km: 0,
      durationSec: 0,
      trainingLoad: 0,
      runs: 0,
    });
  }

  for (const activity of activities || []) {
    if (activity.completed === false) continue;
    const bucket = buckets.get(sundayOf(activity.performedAt));
    if (!bucket) continue;
    bucket.km += Number(activity.distanceKm) || 0;
    bucket.durationSec += Number(activity.durationSec) || 0;
    bucket.trainingLoad += Number(activity.trainingLoad) || 0;
    bucket.runs += 1;
  }

  return [...buckets.values()].map((bucket) => ({
    ...bucket,
    km: Math.round(bucket.km * 10) / 10,
  }));
};

/** intervals.icu activity detail → zones + laps/series for the UI. */
const mapActivityDetail = (activity: any) => {
  const zones = (limits: any, times: any, unit: string) => {
    if (!Array.isArray(times) || !times.length) return [];
    return times.map((seconds: number, index: number) => ({
      zone: index + 1,
      min: index === 0 ? null : Array.isArray(limits) ? limits[index - 1] ?? null : null,
      max: Array.isArray(limits) ? limits[index] ?? null : null,
      unit,
      seconds: Number(seconds) || 0,
    }));
  };

  const laps = (activity?.icu_intervals || []).map((interval: any) => {
    const distanceKm = interval.distance != null ? Math.round((interval.distance / 1000) * 1000) / 1000 : null;
    const durationSec = interval.moving_time ?? interval.elapsed_time ?? null;
    return {
      label: interval.label || null,
      type: interval.type || null,
      distanceKm,
      durationSec,
      paceSecPerKm: distanceKm && durationSec ? Math.round(durationSec / distanceKm) : null,
      avgHr: interval.average_heartrate != null ? Math.round(interval.average_heartrate) : null,
      maxHr: interval.max_heartrate != null ? Math.round(interval.max_heartrate) : null,
    };
  });

  return {
    hrZones: zones(activity?.icu_hr_zones, activity?.icu_hr_zone_times, "bpm"),
    paceZones: zones(activity?.pace_zones, activity?.pace_zone_times, "%threshold"),
    laps,
    efficiencyFactor: activity?.icu_efficiency_factor ?? null,
    decoupling: activity?.decoupling ?? null,
  };
};

/* ---------- Best efforts and VDOT (Jack Daniels' formulas) ---------- */

const EFFORT_DISTANCES = [
  { key: "1k", label: "1 km", meters: 1000 },
  { key: "5k", label: "5K", meters: 5000 },
  { key: "10k", label: "10K", meters: 10000 },
  { key: "half", label: "Medio maratón", meters: 21097.5 },
  { key: "marathon", label: "Maratón", meters: 42195 },
];

/** Shorter efforts are too sensitive to GPS spikes to estimate VDOT from. */
const VDOT_MIN_METERS = 5000;

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Oxygen cost (ml/kg/min) of running at v metres per minute. */
const vo2AtVelocity = (v: number) => -4.6 + 0.182258 * v + 0.000104 * v * v;

/** Inverse of vo2AtVelocity: metres per minute for a given oxygen cost. */
const velocityForVo2 = (vo2: number) =>
  (-0.182258 + Math.sqrt(0.182258 ** 2 + 4 * 0.000104 * (vo2 + 4.6))) / (2 * 0.000104);

/** Daniels' VDOT for a race-like effort: oxygen cost over the share of VO2max sustainable that long. */
const vdotFromEffort = (meters: number, seconds: number) => {
  if (!meters || !seconds) return null;
  const minutes = seconds / 60;
  const share =
    0.8 + 0.1894393 * Math.exp(-0.012778 * minutes) + 0.2989558 * Math.exp(-0.1932605 * minutes);
  return vo2AtVelocity(meters / minutes) / share;
};

/** Seconds per km at a share of VDOT. */
const paceAtShare = (vdot: number, share: number) => Math.round(60000 / velocityForVo2(vdot * share));

/**
 * Reference training paces (s/km) for a VDOT, matching the profile fields:
 * easy 62–70%, threshold 88%, interval 97.5%, series (repetition) 105%.
 */
const trainingPaces = (vdot: number) => ({
  easy: { fast: paceAtShare(vdot, 0.7), slow: paceAtShare(vdot, 0.62) },
  threshold: paceAtShare(vdot, 0.88),
  interval: paceAtShare(vdot, 0.975),
  series: paceAtShare(vdot, 1.05),
});

/**
 * Best time per standard distance from an intervals.icu pace curve
 * (parallel arrays distance / values / activity_id) plus the activity it came from.
 */
const bestEfforts = (curve: any, activities: Record<string, any> = {}) => {
  const distances: number[] = Array.isArray(curve?.distance) ? curve.distance : [];
  const values: number[] = Array.isArray(curve?.values) ? curve.values : [];
  const activityIds: string[] = Array.isArray(curve?.activity_id) ? curve.activity_id : [];

  return EFFORT_DISTANCES.map((target) => {
    const index = distances.findIndex((distance) => distance >= target.meters - 0.5);
    if (index < 0 || !values[index]) return null;
    const seconds = Math.round((values[index] * target.meters) / distances[index]);
    const activity = activities?.[activityIds[index]];
    const vdot = target.meters >= VDOT_MIN_METERS ? vdotFromEffort(target.meters, seconds) : null;
    return {
      key: target.key,
      label: target.label,
      meters: target.meters,
      seconds,
      paceSecPerKm: Math.round(seconds / (target.meters / 1000)),
      vdot: vdot ? round1(vdot) : null,
      activity: activity
        ? {
            id: activity.id,
            name: activity.name || null,
            date: activity.start_date_local ? String(activity.start_date_local).slice(0, 10) : null,
            race: Boolean(activity.race),
          }
        : null,
    };
  }).filter(Boolean);
};

/** Highest VDOT among the efforts long enough to trust, with the effort it came from. */
const estimateVdot = (efforts: any[]) => {
  const best = (efforts || [])
    .filter((effort) => effort?.vdot)
    .reduce((top, effort) => (!top || effort.vdot > top.vdot ? effort : top), null);
  return best ? { value: best.vdot, fromKey: best.key, fromLabel: best.label } : null;
};

export {
  formBand,
  summarizeFitness,
  sundayOf,
  weeklyBuckets,
  mapActivityDetail,
  bestEfforts,
  estimateVdot,
  trainingPaces,
  vdotFromEffort,
};
