/**
 * Club activity feed: the club's runs of a date range, one entry per athlete
 * and local day (a track session arrives as warm-up + reps + cool-down and
 * shows as one training), newest first.
 *
 * Privacy: no heart rate, no map. Runs that came from Strava are left out
 * (Strava's API terms do not allow showing a user's data to other users).
 */

import { MIN_QUALITY_KM } from "./run-quality";

const TRACK_NAME = /pista|track/i;
/** Without a plan to compare to, a run this long counts as a long run. */
const LONG_RUN_KM = 18;

export type FeedKind = "carrera" | "pista" | "larga" | "trote" | "meta";

type FeedActivity = {
  id: number;
  performedAt: string;
  type?: string | null;
  source?: string | null;
  distanceKm?: number | string | null;
  durationSec?: number | null;
  elevationGain?: number | null;
  avgCadence?: number | null;
  trainingLoad?: number | null;
  notes?: string | null;
  race?: boolean | null;
  completed?: boolean | null;
  qualityKm?: number | string | null;
  rawPayload?: any;
  user?: {
    id: number;
    name?: string | null;
    lastname?: string | null;
    username?: string | null;
    avatar?: { url?: string | null; formats?: any } | null;
  } | null;
};

const roundOne = (value: number) => Math.round(value * 10) / 10;

/** "2026-11-18T19:20:00" from intervals' local start, else the UTC timestamp. */
const localStart = (activity: FeedActivity) => {
  const local = String(activity.rawPayload?.start_date_local || "");
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(local)
    ? local.slice(0, 19)
    : String(activity.performedAt || "").slice(0, 19);
};

const displayName = (user: FeedActivity["user"]) =>
  [user?.name, user?.lastname].filter(Boolean).join(" ").trim() ||
  user?.username ||
  "Atleta";

const avatarUrl = (user: FeedActivity["user"]) =>
  user?.avatar?.formats?.thumbnail?.url || user?.avatar?.url || null;

/** Garmin names runs "<City> <Activity>": "Tijuana Carrera" → "Tijuana". */
export const placeFromName = (name: unknown) => {
  const match = String(name || "").match(
    /^(.+?)\s+(Carrera|Entrenamiento en pista|Track Run|Running|Run|Trail)\b/i,
  );
  return match ? match[1].trim() : null;
};

/** Sunday (YYYY-MM-DD) of the week a local date falls in. */
export const weekStartOf = (date: string) => {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - day.getUTCDay());
  return day.toISOString().slice(0, 10);
};

const isTrackPiece = (activity: FeedActivity) =>
  activity.type === "pista" || TRACK_NAME.test(String(activity.notes || ""));

/** Mean of a per-activity value, weighted by moving time; null when no activity has it. */
const timeWeighted = (
  activities: FeedActivity[],
  pick: (a: FeedActivity) => number,
) => {
  let total = 0;
  let weight = 0;
  for (const activity of activities) {
    const value = pick(activity);
    const seconds = Number(activity.durationSec) || 0;
    if (!(value > 0) || seconds <= 0) continue;
    total += value * seconds;
    weight += seconds;
  }
  return weight ? total / weight : null;
};

/**
 * One row per recorded piece of a multi-activity day. Around a track piece the
 * others are warm-up / cool-down; without one they are just numbered parts.
 */
const segmentsOf = (sorted: FeedActivity[]) => {
  if (sorted.length < 2) return [];
  const trackIndexes = sorted
    .map((item, index) => (isTrackPiece(item) ? index : -1))
    .filter((i) => i >= 0);
  const first = trackIndexes[0];
  const last = trackIndexes[trackIndexes.length - 1];
  return sorted.map((item, index) => {
    const km = Number(item.distanceKm) || 0;
    const seconds = Number(item.durationSec) || 0;
    let label = `Parte ${index + 1}`;
    if (trackIndexes.length) {
      if (isTrackPiece(item)) label = "Pista";
      else if (index < first) label = "Calentamiento";
      else if (index > last) label = "Enfriamiento";
      else label = "Entre series";
    }
    const fast = Math.min(Number(item.qualityKm) || 0, km);
    return {
      label,
      distanceKm: roundOne(km),
      durationSec: seconds || null,
      paceSecPerKm: km > 0 && seconds > 0 ? Math.round(seconds / km) : null,
      fastKm: fast > 0 ? roundOne(fast) : null,
    };
  });
};

const kindOf = (activities: FeedActivity[], km: number): FeedKind => {
  if (activities.some((activity) => activity.race)) return "carrera";
  const namedTrack = activities.some(
    (activity) =>
      activity.type === "pista" ||
      TRACK_NAME.test(String(activity.notes || "")),
  );
  const qualityKm = activities.reduce(
    (sum, activity) =>
      sum +
      Math.min(
        Number(activity.qualityKm) || 0,
        Number(activity.distanceKm) || 0,
      ),
    0,
  );
  const typedLong = activities.some(
    (activity) => activity.type === "tirada_larga",
  );
  if (typedLong) return "larga";
  if (namedTrack) return "pista";
  if (km >= LONG_RUN_KM) return "larga";
  if (qualityKm >= MIN_QUALITY_KM) return "pista";
  return "trote";
};

export const buildClubFeed = (
  activities: FeedActivity[],
  {
    from,
    to,
    plannedKm,
  }: {
    from: string;
    to: string;
    /** Planned km per "userId|weekStart" (Sunday), for the week progress line. */
    plannedKm?: Map<string, number>;
  },
) => {
  const groups = new Map<string, FeedActivity[]>();
  for (const activity of activities) {
    if (!activity?.user?.id || activity.completed === false) continue;
    if (activity.source === "strava") continue;
    if (!(Number(activity.distanceKm) > 0)) continue;
    const date = localStart(activity).slice(0, 10);
    if (date < from || date > to) continue;
    const key = `${activity.user.id}|${date}`;
    groups.set(key, [...(groups.get(key) || []), activity]);
  }

  const entries = [...groups.entries()].map(([key, items]) => {
    const sorted = [...items].sort((a, b) =>
      localStart(a).localeCompare(localStart(b)),
    );
    const km = sorted.reduce(
      (sum, item) => sum + (Number(item.distanceKm) || 0),
      0,
    );
    const durationSec = sorted.reduce(
      (sum, item) => sum + (Number(item.durationSec) || 0),
      0,
    );
    const longest = sorted.reduce((top, item) =>
      (Number(item.distanceKm) || 0) > (Number(top.distanceKm) || 0)
        ? item
        : top,
    );
    // A track day is titled by its track piece, not by the (longer) warm-up.
    const named =
      sorted.find((item) => TRACK_NAME.test(String(item.notes || ""))) ||
      longest;
    const user = sorted[0].user!;
    const qualityKm = sorted.reduce(
      (sum, item) =>
        sum +
        Math.min(Number(item.qualityKm) || 0, Number(item.distanceKm) || 0),
      0,
    );

    return {
      id: key,
      targetType: "training" as const,
      targetKey: key,
      date: localStart(sorted[0]).slice(0, 10),
      startTime: localStart(sorted[0]).slice(11, 16) || null,
      athlete: {
        id: user.id,
        name: displayName(user),
        avatarUrl: avatarUrl(user),
      },
      kind: kindOf(sorted, km),
      title: named.notes || "Carrera",
      place: placeFromName(named.notes),
      distanceKm: roundOne(km),
      durationSec: durationSec || null,
      paceSecPerKm:
        km > 0 && durationSec > 0 ? Math.round(durationSec / km) : null,
      fastKm: qualityKm > 0 ? roundOne(qualityKm) : null,
      elevationGain:
        sorted.reduce(
          (sum, item) => sum + (Number(item.elevationGain) || 0),
          0,
        ) || null,
      activities: sorted.length,
      segments: segmentsOf(sorted),
      // Garmin reports cadence per leg; show steps per minute.
      cadence: (() => {
        const value = timeWeighted(
          sorted,
          (item) => Number(item.avgCadence) || 0,
        );
        if (!value) return null;
        return Math.round(value < 120 ? value * 2 : value);
      })(),
      trainingLoad:
        sorted.reduce(
          (sum, item) => sum + (Number(item.trainingLoad) || 0),
          0,
        ) || null,
      intensity: (() => {
        const value = timeWeighted(
          sorted,
          (item) => Number(item.rawPayload?.icu_intensity) || 0,
        );
        return value ? Math.round(value) : null;
      })(),
      treadmill: sorted.every((item) => item.rawPayload?.trainer === true),
      device:
        sorted.map((item) => item.rawPayload?.device_name).find(Boolean) ||
        null,
      week: null as null | {
        km: number;
        trainings: number;
        plannedKm: number | null;
      },
    };
  });

  // How the athlete's week stood after this training (Sunday to this day).
  const byAthleteWeek = new Map<string, typeof entries>();
  for (const entry of entries) {
    const key = `${entry.athlete.id}|${weekStartOf(entry.date)}`;
    byAthleteWeek.set(key, [...(byAthleteWeek.get(key) || []), entry]);
  }
  for (const [key, list] of byAthleteWeek) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    let km = 0;
    list.forEach((entry, index) => {
      km += entry.distanceKm;
      const planned = plannedKm?.get(key);
      entry.week = {
        km: roundOne(km),
        trainings: index + 1,
        plannedKm: planned ? roundOne(planned) : null,
      };
    });
  }

  entries.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      String(b.startTime).localeCompare(String(a.startTime)),
  );

  const athletes = new Set(entries.map((entry) => entry.athlete.id));
  return {
    entries,
    summary: {
      athletes: athletes.size,
      trainings: entries.length,
      distanceKm: roundOne(
        entries.reduce((sum, entry) => sum + entry.distanceKm, 0),
      ),
    },
  };
};

type FeedGoal = {
  id: number;
  name?: string | null;
  validated?: boolean | null;
  validatedAt?: string | null;
  user?: FeedActivity["user"];
};

/**
 * Goals the coach approved between from and to (by approval day), as feed
 * entries. Only the goal's name is shown, never its description.
 */
export const buildGoalEntries = (
  goals: FeedGoal[],
  { from, to }: { from: string; to: string },
) =>
  goals
    .filter((goal) => goal?.validated && goal.validatedAt && goal.user?.id)
    .map((goal) => {
      const date = String(goal.validatedAt).slice(0, 10);
      return {
        id: `goal|${goal.id}`,
        targetType: "goal" as const,
        targetKey: String(goal.id),
        date,
        startTime: String(goal.validatedAt).slice(11, 16) || null,
        athlete: {
          id: goal.user!.id,
          name: displayName(goal.user),
          avatarUrl: avatarUrl(goal.user),
        },
        kind: "meta" as FeedKind,
        title: goal.name || "Meta",
      };
    })
    .filter((entry) => entry.date >= from && entry.date <= to);
