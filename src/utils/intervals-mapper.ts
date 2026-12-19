/**
 * Pure mapper: intervals.icu activity JSON → running-activity fields.
 * Sync only Run / VirtualRun / TrailRun. Activities imported into intervals.icu
 * from Strava come back as empty stubs (Strava API terms) and are skipped.
 */

import { buildSourceKey } from "./running-app";

const RUN_TYPES = new Set(["Run", "VirtualRun", "TrailRun"]);

const toNonNegativeInt = (value: unknown) => {
  if (value == null || value === "") return null;
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue < 0) return null;
  return Math.round(numberValue);
};

const metersToKm = (meters: unknown) => {
  const value = Number(meters);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round((value / 1000) * 1000) / 1000;
};

const isRunActivity = (activity: Record<string, unknown> | null | undefined) =>
  Boolean(activity) && RUN_TYPES.has(String(activity.type || ""));

/** Strava-sourced stubs have no distance/time data. */
const isStub = (activity: Record<string, unknown>) =>
  String(activity.source || "").toUpperCase() === "STRAVA" ||
  (activity.distance == null && activity.moving_time == null);

const getStartDate = (activity: Record<string, unknown>) =>
  String(activity.start_date || activity.start_date_local || "");

const isActivityAfter = (
  activity: Record<string, unknown>,
  since: string | Date | null | undefined,
) => {
  if (!since) return true;
  const startMs = new Date(getStartDate(activity)).getTime();
  const sinceMs = new Date(since).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(sinceMs)) return false;
  return startMs >= sinceMs;
};

/** Small subset kept in rawPayload (no streams, zones or chart bytes). */
const pickRawPayload = (activity: Record<string, unknown>) => {
  const keys = [
    "id",
    "name",
    "type",
    "source",
    "start_date",
    "start_date_local",
    "timezone",
    "distance",
    "moving_time",
    "elapsed_time",
    "total_elevation_gain",
    "average_heartrate",
    "max_heartrate",
    "average_cadence",
    "icu_average_watts",
    "average_speed",
    "pace",
    "icu_training_load",
    "icu_intensity",
    "trimp",
    "calories",
    "race",
    "trainer",
    "device_name",
    "external_id",
    "strava_id",
  ];

  const subset: Record<string, unknown> = {};
  for (const key of keys) {
    if (activity[key] !== undefined && activity[key] !== null) subset[key] = activity[key];
  }
  return subset;
};

const mapIntervalsActivityToRunning = (activity: Record<string, unknown>) => {
  const externalId = String(activity.id);

  return {
    source: "intervals" as const,
    externalId,
    sourceKey: buildSourceKey("intervals", externalId),
    performedAt: getStartDate(activity),
    type: "trote" as const,
    completed: true,
    distanceKm: metersToKm(activity.distance ?? activity.icu_distance),
    durationSec: toNonNegativeInt(activity.moving_time ?? activity.elapsed_time),
    notes: activity.name ? String(activity.name).slice(0, 500) : null,
    avgHr: toNonNegativeInt(activity.average_heartrate),
    maxHr: toNonNegativeInt(activity.max_heartrate),
    avgCadence: toNonNegativeInt(activity.average_cadence),
    avgWatts: toNonNegativeInt(activity.icu_average_watts),
    trainingLoad: toNonNegativeInt(activity.icu_training_load),
    elevationGain: toNonNegativeInt(activity.total_elevation_gain),
    race: activity.race === true,
    rawPayload: pickRawPayload(activity),
  };
};

export {
  RUN_TYPES,
  metersToKm,
  isRunActivity,
  isStub,
  isActivityAfter,
  pickRawPayload,
  mapIntervalsActivityToRunning,
};
