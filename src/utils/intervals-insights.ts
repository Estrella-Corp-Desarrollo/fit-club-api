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

export { formBand, summarizeFitness, sundayOf, weeklyBuckets, mapActivityDetail };
