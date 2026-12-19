/**
 * "Atención hoy" for the coach: per athlete, what needs a look this week.
 * Built from FitClub's runs, plan and running profile, plus (when given) the
 * form / fatigue / HRV alerts of intervals.icu (summarizeFitness).
 *
 * Alerts (level high > medium > low):
 * - inactive: days without running while having a plan;
 * - over_plan: this week (so far) or last week above 110% of the planned km;
 * - missed_track / missed_long: a planned track day or long run of the last 7
 *   days with no track / long run within a day of it;
 * - easy_too_fast: easy days run faster than the athlete's easy pace;
 * - series_slow / series_fast: reps (pace of the fast stretches) away from the
 *   planned targetPace.
 * Highlights are the good news (week met, reps on target), to give kudos.
 */

import {
  MIN_QUALITY_KM,
  QUALITY_MARGIN_SEC,
  parsePaceSec,
  splitWeek,
} from "./run-quality";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
/** Daniels: easy running starts at 70% of vVO2max, threshold is 88%. */
const EASY_FROM_THRESHOLD = 0.88 / 0.7;
/** Leeway before an easy day or a rep counts as off pace (s/km). */
const EASY_LEEWAY_SEC = 5;
const SERIES_SLOW_SEC = 5;
const SERIES_FAST_SEC = 8;
/** Shorter easy days (a shake-out, a warm-up alone) are not judged. */
const MIN_EASY_KM = 4;
/** Without a planned long run to compare to, a day this long is a long run, not a jog. */
const LONG_RUN_KM = 18;
const OVER_PLAN = 1.1;
const OVER_PLAN_HIGH = 1.3;
const MET_PLAN = 0.9;

export type AttentionLevel = "high" | "medium" | "low";

export type AttentionActivity = {
  userId: number;
  date: string;
  km: number;
  durationSec?: number | null;
  type?: string | null;
  notes?: string | null;
  qualityKm?: number | null;
  qualityTimeSec?: number | null;
  qualityPaceSec?: number | null;
  race?: boolean;
  completed?: boolean;
};

export type AttentionPlannedRun = {
  userId: number;
  date: string;
  type?: string | null;
  km?: number | null;
  targetPace?: string | null;
};

export type AttentionMember = {
  id: number;
  name: string;
  avatarUrl?: string | null;
  /** Threshold pace from the running profile, e.g. "3:50". */
  thresholdPace?: string | null;
};

/** intervals' fitness alert codes → how urgent they are for the coach. */
const FITNESS_LEVEL: Record<string, AttentionLevel> = {
  high_fatigue: "high",
  ramp_rate: "medium",
  hrv_low: "medium",
  resting_hr_high: "medium",
};

export type AttentionFitness = {
  band?: string | null;
  form?: number | null;
  alerts?: Array<{ code: string; message: string }>;
};

const roundOne = (value: number) => Math.round(value * 10) / 10;

const addDaysTo = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

const daysBetween = (from: string, to: string) =>
  Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS,
  );

export const sundayOfDate = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`);
  return addDaysTo(date, -day.getUTCDay());
};

/** "2026-12-16" → "mié 16". */
export const shortDay = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`);
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()}`;
};

/** 230 → "3:50". */
export const paceLabel = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds) % 60).padStart(2, "0")}`;

/** "3:45-3:55" → [225, 235]; "3:50" → [250 - 0, 250]; null when no pace. */
export const parsePaceRange = (value: unknown): [number, number] | null => {
  const parts = String(value ?? "")
    .split(/[-–]/)
    .map((part) => parsePaceSec(part))
    .filter((part): part is number => part != null);
  if (!parts.length) return null;
  return [Math.min(...parts), Math.max(...parts)];
};

/** The coach's threshold pace, else the one the pace analysis used (cutoff − margin). */
const thresholdFor = (member: AttentionMember, runs: AttentionActivity[]) => {
  const fromProfile = parsePaceSec(member.thresholdPace);
  if (fromProfile) return fromProfile;
  const analysed = [...runs]
    .filter((run) => Number(run.qualityPaceSec) > QUALITY_MARGIN_SEC)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  return analysed ? Number(analysed.qualityPaceSec) - QUALITY_MARGIN_SEC : null;
};

/** The week's runs split by day (track / long / easy), with the plan's long run as reference. */
const splitByDay = (runs: AttentionActivity[], plan: AttentionPlannedRun[]) => {
  const plannedLongKm = Math.max(
    0,
    ...plan
      .filter((run) => run.type === "tirada_larga")
      .map((run) => Number(run.km) || 0),
  );
  return splitWeek(
    runs.map((run) => ({
      date: run.date,
      km: Number(run.km) || 0,
      type: run.type,
      notes: run.notes,
      qualityKm: run.qualityKm != null ? Number(run.qualityKm) : null,
      race: Boolean(run.race),
      completed: run.completed,
    })),
    plannedLongKm,
  );
};

const sumKm = (items: Array<{ km?: number | null }>) =>
  roundOne(items.reduce((sum, item) => sum + (Number(item.km) || 0), 0));

const percentOf = (done: number, planned: number) =>
  planned > 0 ? Math.round((done / planned) * 100) : null;

export const buildAttention = ({
  today,
  members,
  activities,
  plannedRuns,
  fitnessByUser,
}: {
  today: string;
  members: AttentionMember[];
  activities: AttentionActivity[];
  plannedRuns: AttentionPlannedRun[];
  /** Live from intervals.icu; athletes without it simply get no fitness alerts. */
  fitnessByUser?: Map<number, AttentionFitness>;
}) => {
  const weekStart = sundayOfDate(today);
  const lastWeekStart = addDaysTo(weekStart, -7);
  const weekEnd = addDaysTo(weekStart, 6);
  const sevenDaysAgo = addDaysTo(today, -7);

  const athletes = members.map((member) => {
    const runs = activities.filter(
      (run) =>
        run.userId === member.id &&
        run.completed !== false &&
        Number(run.km) > 0,
    );
    const plan = plannedRuns.filter(
      (run) => run.userId === member.id && Number(run.km) > 0,
    );
    const inRange = <T extends { date: string }>(
      items: T[],
      from: string,
      to: string,
    ) => items.filter((item) => item.date >= from && item.date <= to);

    const weekRuns = inRange(runs, weekStart, today);
    const weekPlan = inRange(plan, weekStart, weekEnd);
    const lastWeekRuns = inRange(runs, lastWeekStart, addDaysTo(weekStart, -1));
    const lastWeekPlan = inRange(plan, lastWeekStart, addDaysTo(weekStart, -1));

    const days = new Map(
      [
        ...splitByDay(lastWeekRuns, lastWeekPlan),
        ...splitByDay(weekRuns, weekPlan),
      ].map((day) => [day.date, day]),
    );
    const near = (
      date: string,
      test: (day: { trackKm: number; longKm: number }) => boolean,
    ) =>
      [-1, 0, 1].some((offset) => {
        const day = days.get(addDaysTo(date, offset));
        return Boolean(day && test(day));
      });

    const alerts: Array<{
      code: string;
      level: AttentionLevel;
      message: string;
      date?: string;
    }> = [];
    const highlights: Array<{ code: string; message: string; date?: string }> =
      [];

    // Inactivity
    const lastRunDate =
      runs
        .map((run) => run.date)
        .filter((date) => date <= today)
        .sort()
        .pop() || null;
    const daysSinceRun = lastRunDate ? daysBetween(lastRunDate, today) : null;
    const hasPlan = weekPlan.length > 0 || lastWeekPlan.length > 0;
    if (hasPlan && (daysSinceRun == null || daysSinceRun >= 7)) {
      alerts.push({
        code: "inactive",
        level: "high",
        message: lastRunDate
          ? `Sin entrenar desde hace ${daysSinceRun} días (último: ${shortDay(lastRunDate)}).`
          : "Sin entrenamientos registrados en las últimas semanas.",
      });
    } else if (hasPlan && daysSinceRun != null && daysSinceRun >= 4) {
      alerts.push({
        code: "inactive",
        level: "medium",
        message: `${daysSinceRun} días sin entrenar (último: ${shortDay(lastRunDate!)}).`,
      });
    }

    // Volume against the plan
    const week = {
      plannedKm: sumKm(weekPlan),
      doneKm: sumKm(weekRuns),
      percent: null as number | null,
    };
    week.percent = percentOf(week.doneKm, week.plannedKm);
    const lastWeek = {
      plannedKm: sumKm(lastWeekPlan),
      doneKm: sumKm(lastWeekRuns),
      percent: null as number | null,
    };
    lastWeek.percent = percentOf(lastWeek.doneKm, lastWeek.plannedKm);

    if (week.plannedKm > 0 && week.doneKm > week.plannedKm * OVER_PLAN) {
      alerts.push({
        code: "over_plan",
        level:
          week.doneKm > week.plannedKm * OVER_PLAN_HIGH ? "high" : "medium",
        message: `Esta semana lleva ${week.doneKm} de ${week.plannedKm} km planeados (${week.percent}%).`,
      });
    }
    if (
      lastWeek.plannedKm > 0 &&
      lastWeek.doneKm > lastWeek.plannedKm * OVER_PLAN
    ) {
      alerts.push({
        code: "over_plan",
        level:
          lastWeek.doneKm > lastWeek.plannedKm * OVER_PLAN_HIGH
            ? "high"
            : "medium",
        message: `La semana pasada corrió ${lastWeek.doneKm} de ${lastWeek.plannedKm} km (${lastWeek.percent}%).`,
      });
    } else if (lastWeek.percent != null && lastWeek.percent >= MET_PLAN * 100) {
      highlights.push({
        code: "week_met",
        message: `Cumplió la semana pasada: ${lastWeek.doneKm} de ${lastWeek.plannedKm} km.`,
      });
    }

    // Key sessions of the last 7 days (today's are still to come)
    const recentPlan = inRange(plan, sevenDaysAgo, addDaysTo(today, -1));
    const trackDates = [
      ...new Set(
        recentPlan.filter((run) => run.type === "pista").map((run) => run.date),
      ),
    ];
    for (const date of trackDates) {
      if (!near(date, (day) => day.trackKm > 0)) {
        alerts.push({
          code: "missed_track",
          level: "medium",
          date,
          message: `No hizo la pista del ${shortDay(date)}.`,
        });
      }
    }
    for (const run of recentPlan.filter(
      (item) => item.type === "tirada_larga",
    )) {
      if (!near(run.date, (day) => day.longKm > 0)) {
        alerts.push({
          code: "missed_long",
          level: "medium",
          date: run.date,
          message: `No hizo la tirada larga del ${shortDay(run.date)} (${roundOne(Number(run.km))} km).`,
        });
      }
    }

    // Easy days too fast
    const thresholdSec = thresholdFor(member, runs);
    const easyPaceSec = thresholdSec
      ? Math.round(thresholdSec * EASY_FROM_THRESHOLD)
      : null;
    if (easyPaceSec) {
      const fastEasy = [...days.values()]
        .filter((day) => day.date >= sevenDaysAgo && day.date <= today)
        .filter(
          (day) =>
            day.trackKm === 0 &&
            day.longKm === 0 &&
            day.easyKm >= MIN_EASY_KM &&
            day.easyKm < LONG_RUN_KM,
        )
        .map((day) => {
          const dayRuns = runs.filter(
            (run) => run.date === day.date && !run.race,
          );
          const km = dayRuns.reduce(
            (sum, run) => sum + (Number(run.km) || 0),
            0,
          );
          const seconds = dayRuns.reduce(
            (sum, run) => sum + (Number(run.durationSec) || 0),
            0,
          );
          const raced = runs.some((run) => run.date === day.date && run.race);
          return {
            date: day.date,
            pace: km > 0 && seconds > 0 && !raced ? seconds / km : null,
          };
        })
        .filter(
          (day) => day.pace != null && day.pace < easyPaceSec - EASY_LEEWAY_SEC,
        );
      if (fastEasy.length) {
        const paces = fastEasy.map(
          (day) => `${paceLabel(day.pace!)} el ${shortDay(day.date)}`,
        );
        alerts.push({
          code: "easy_too_fast",
          level: fastEasy.length >= 2 ? "medium" : "low",
          message: `${fastEasy.length === 1 ? "Un trote" : `${fastEasy.length} trotes`} más rápido${
            fastEasy.length === 1 ? "" : "s"
          } que su ritmo suave (${paces.join(", ")}; suave desde ${paceLabel(easyPaceSec)}).`,
        });
      }
    }

    // Reps against the pace the coach asked for
    for (const run of recentPlan.filter((item) => item.type === "pista")) {
      const target = parsePaceRange(run.targetPace);
      if (!target) continue;
      const repRuns = [-1, 0, 1]
        .map((offset) => addDaysTo(run.date, offset))
        .filter((date) => (days.get(date)?.trackKm || 0) > 0)
        .flatMap((date) => runs.filter((item) => item.date === date));
      const km = repRuns.reduce(
        (sum, item) => sum + (Number(item.qualityKm) || 0),
        0,
      );
      const seconds = repRuns.reduce(
        (sum, item) => sum + (Number(item.qualityTimeSec) || 0),
        0,
      );
      if (km < MIN_QUALITY_KM / 2 || seconds <= 0) continue;
      const pace = seconds / km;
      const asked =
        target[0] === target[1]
          ? paceLabel(target[0])
          : `${paceLabel(target[0])}-${paceLabel(target[1])}`;
      if (pace > target[1] + SERIES_SLOW_SEC) {
        alerts.push({
          code: "series_slow",
          level: "medium",
          date: run.date,
          message: `Pista del ${shortDay(run.date)}: series a ${paceLabel(pace)}, se pidió ${asked}.`,
        });
      } else if (pace < target[0] - SERIES_FAST_SEC) {
        alerts.push({
          code: "series_fast",
          level: "low",
          date: run.date,
          message: `Pista del ${shortDay(run.date)}: series a ${paceLabel(pace)}, más rápido que ${asked}.`,
        });
      } else {
        highlights.push({
          code: "series_on_target",
          date: run.date,
          message: `Pista del ${shortDay(run.date)} en ritmo: ${paceLabel(pace)} (se pidió ${asked}).`,
        });
      }
    }

    const fitness = fitnessByUser?.get(member.id) || null;
    for (const alert of fitness?.alerts || []) {
      alerts.push({
        code: alert.code,
        level: FITNESS_LEVEL[alert.code] || "medium",
        message: alert.message,
      });
    }

    const rank = { high: 0, medium: 1, low: 2 };
    alerts.sort((a, b) => rank[a.level] - rank[b.level]);

    return {
      user: {
        id: member.id,
        name: member.name,
        avatarUrl: member.avatarUrl || null,
      },
      lastRunDate,
      daysSinceRun,
      thresholdPaceSec: thresholdSec,
      easyPaceSec,
      form: fitness
        ? { band: fitness.band ?? null, value: fitness.form ?? null }
        : null,
      week,
      lastWeek,
      alerts,
      highlights,
    };
  });

  const count = (athlete: (typeof athletes)[number], level: AttentionLevel) =>
    athlete.alerts.filter((alert) => alert.level === level).length;
  athletes.sort(
    (a, b) =>
      count(b, "high") - count(a, "high") ||
      count(b, "medium") - count(a, "medium") ||
      count(b, "low") - count(a, "low") ||
      a.user.name.localeCompare(b.user.name),
  );

  return {
    athletes,
    summary: {
      today,
      weekStart,
      athletes: athletes.length,
      withAlerts: athletes.filter((athlete) => athlete.alerts.length).length,
      high: athletes.reduce((sum, athlete) => sum + count(athlete, "high"), 0),
      medium: athletes.reduce(
        (sum, athlete) => sum + count(athlete, "medium"),
        0,
      ),
    },
  };
};
