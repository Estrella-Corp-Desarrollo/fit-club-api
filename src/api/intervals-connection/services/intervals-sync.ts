/**
 * intervals.icu API client + polling sync → running-activity.
 *
 * Coach mode: the coach's API key (INTERVALS_API_KEY) reads every athlete that
 * added the coach in intervals.icu. intervals.icu has no webhooks for API keys,
 * so a cron (config/cron-tasks.ts) polls each active connection.
 */

import { connectUser } from "../../../utils/running-app";
import { INTERVALS_API, getIntervalsApiKey } from "../../../utils/intervals-config";
import {
  isActivityAfter,
  isRunActivity,
  isStub,
  mapIntervalsActivityToRunning,
} from "../../../utils/intervals-mapper";

const CONNECTION_UID = "api::intervals-connection.intervals-connection";
const ACTIVITY_UID = "api::running-activity.running-activity";

/** Re-read this many days before lastSyncedAt to pick up edits. */
const RESYNC_OVERLAP_DAYS = 3;
/** Same run already imported from Strava if start times are this close. */
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
/** Pause between athletes so the cron does not burst the API. */
const ATHLETE_DELAY_MS = 300;
const FITNESS_CACHE_TTL_MS = 10 * 60 * 1000;

type StrapiLike = {
  entityService: {
    findMany: (uid: string, params: any) => Promise<any>;
    create: (uid: string, params: any) => Promise<any>;
    update: (uid: string, id: number | string, params: any) => Promise<any>;
  };
  service: (uid: string) => any;
  log: {
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };
};

class IntervalsApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const toDateOnly = (value: Date) => value.toISOString().slice(0, 10);

const addDays = (value: Date, days: number) =>
  new Date(value.getTime() + days * 24 * 60 * 60 * 1000);

const intervalsFetch = async (path: string, query: Record<string, string> = {}) => {
  const apiKey = getIntervalsApiKey();
  if (!apiKey) throw new IntervalsApiError(500, "INTERVALS_API_KEY no está configurada");

  const url = new URL(`${INTERVALS_API}${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);

  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`API_KEY:${apiKey}`).toString("base64")}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new IntervalsApiError(
      response.status,
      `intervals.icu ${path}: HTTP ${response.status}${text ? ` ${text.slice(0, 200)}` : ""}`,
    );
  }

  return response.json();
};

const fetchAthlete = (athleteId: string) =>
  intervalsFetch(`/athlete/${athleteId}`) as Promise<Record<string, unknown>>;

const fetchActivities = (athleteId: string, oldest: string, newest: string) =>
  intervalsFetch(`/athlete/${athleteId}/activities`, { oldest, newest }) as Promise<
    Record<string, unknown>[]
  >;

const fetchWellness = (athleteId: string, oldest: string, newest: string) =>
  intervalsFetch(`/athlete/${athleteId}/wellness`, { oldest, newest }) as Promise<
    Record<string, unknown>[]
  >;

const findConnectionByUserId = async (strapi: StrapiLike, userId: number) => {
  const rows = (await strapi.entityService.findMany(CONNECTION_UID, {
    filters: { user: { id: { $eq: userId } } },
    limit: 1,
    populate: { user: true },
  } as any)) as any[];

  return rows[0] || null;
};

const findConnectionByAthleteId = async (strapi: StrapiLike, athleteId: string) => {
  const rows = (await strapi.entityService.findMany(CONNECTION_UID, {
    filters: { intervalsAthleteId: { $eq: athleteId } },
    limit: 1,
    populate: { user: true },
  } as any)) as any[];

  return rows[0] || null;
};

/**
 * Garmin → Strava → FitClub and Garmin → intervals.icu → FitClub would count
 * the same run twice for athletes connected to both.
 */
const hasStravaDuplicate = async (
  strapi: StrapiLike,
  userId: number,
  performedAt: string,
) => {
  const startMs = new Date(performedAt).getTime();
  const rows = (await strapi.entityService.findMany(ACTIVITY_UID, {
    filters: {
      user: { id: { $eq: userId } },
      source: { $eq: "strava" },
      performedAt: {
        $gte: new Date(startMs - DUPLICATE_WINDOW_MS).toISOString(),
        $lte: new Date(startMs + DUPLICATE_WINDOW_MS).toISOString(),
      },
    },
    limit: 1,
  } as any)) as any[];

  return Boolean(rows[0]);
};

const upsertRunningFromIntervals = async (
  strapi: StrapiLike,
  connection: any,
  activity: Record<string, unknown>,
) => {
  if (!isRunActivity(activity)) return { skipped: true, reason: "not_run" };
  if (isStub(activity)) return { skipped: true, reason: "strava_stub" };
  if (!isActivityAfter(activity, connection.syncFrom)) {
    return { skipped: true, reason: "before_syncFrom" };
  }

  const user = connection.user;
  if (!user?.id) return { skipped: true, reason: "missing_user" };

  const mapped = mapIntervalsActivityToRunning(activity);
  if (!mapped.performedAt || Number.isNaN(new Date(mapped.performedAt).getTime())) {
    return { skipped: true, reason: "invalid_date" };
  }

  const existing = (await strapi.entityService.findMany(ACTIVITY_UID, {
    filters: { sourceKey: { $eq: mapped.sourceKey } },
    limit: 1,
  } as any)) as any[];

  const isCreate = !existing[0];

  if (isCreate && (await hasStravaDuplicate(strapi, user.id, mapped.performedAt))) {
    return { skipped: true, reason: "strava_duplicate" };
  }

  // Keep a coach's manual corrections of type / planned_run on updates.
  const { type, ...updatable } = mapped;
  const data: any = isCreate
    ? { ...mapped, user: connectUser(user) }
    : { ...updatable };

  const saved = isCreate
    ? await strapi.entityService.create(ACTIVITY_UID, { data } as any)
    : await strapi.entityService.update(ACTIVITY_UID, existing[0].id, { data } as any);

  if (isCreate) {
    const kmLabel = mapped.distanceKm ? `${mapped.distanceKm} km` : "";
    const body = [mapped.notes || "Carrera", kmLabel].filter(Boolean).join(" · ");

    strapi
      .service("api::notification.notification")
      .notifyUser({
        userId: user.id,
        title: "Nuevo entrenamiento sincronizado",
        body,
        type: "intervals_activity",
        link: "/running/activities",
      })
      .catch((error) => {
        strapi.log.warn(`[intervals] Failed to notify activity sync: ${error?.message || error}`);
      });
  }

  return {
    skipped: false,
    upserted: isCreate ? "created" : "updated",
    activityId: saved.id,
    sourceKey: mapped.sourceKey,
  };
};

const syncConnection = async (strapi: StrapiLike, connection: any) => {
  const now = new Date();
  const syncFrom = new Date(connection.syncFrom || connection.connectedAt);
  const fromLastSync = connection.lastSyncedAt
    ? addDays(new Date(connection.lastSyncedAt), -RESYNC_OVERLAP_DAYS)
    : syncFrom;
  const oldest = fromLastSync > syncFrom ? fromLastSync : syncFrom;

  const summary = { created: 0, updated: 0, skipped: 0, skippedReasons: {} as Record<string, number> };

  try {
    const activities = await fetchActivities(
      connection.intervalsAthleteId,
      toDateOnly(oldest),
      toDateOnly(addDays(now, 1)),
    );

    for (const activity of activities || []) {
      const result: any = await upsertRunningFromIntervals(strapi, connection, activity);
      if (result.skipped) {
        summary.skipped += 1;
        summary.skippedReasons[result.reason] = (summary.skippedReasons[result.reason] || 0) + 1;
      } else if (result.upserted === "created") {
        summary.created += 1;
      } else {
        summary.updated += 1;
      }
    }

    await strapi.entityService.update(CONNECTION_UID, connection.id, {
      data: { lastSyncedAt: now.toISOString(), lastSyncError: null },
    } as any);

    return { ok: true, ...summary };
  } catch (error: any) {
    const message = error?.message || String(error);
    await strapi.entityService.update(CONNECTION_UID, connection.id, {
      data: { lastSyncError: message.slice(0, 1000) },
    } as any);
    strapi.log.warn(`[intervals] sync failed for ${connection.intervalsAthleteId}: ${message}`);
    return { ok: false, error: message, status: error?.status || null, ...summary };
  }
};

let syncAllRunning = false;

const syncAllConnections = async (strapi: StrapiLike) => {
  if (syncAllRunning) {
    strapi.log.info("[intervals] previous sync still running; skipping this tick");
    return null;
  }

  syncAllRunning = true;
  try {
    const connections = (await strapi.entityService.findMany(CONNECTION_UID, {
      filters: { active: { $eq: true } },
      populate: { user: true },
      limit: -1,
    } as any)) as any[];

    const totals = { athletes: connections.length, failed: 0, created: 0, updated: 0 };
    for (const connection of connections) {
      const result = await syncConnection(strapi, connection);
      if (!result.ok) totals.failed += 1;
      totals.created += result.created;
      totals.updated += result.updated;
      await sleep(ATHLETE_DELAY_MS);
    }

    strapi.log.info(`[intervals] sync done: ${JSON.stringify(totals)}`);
    return totals;
  } finally {
    syncAllRunning = false;
  }
};

const fitnessCache = new Map<string, { expires: number; value: any[] }>();

/** Daily CTL (fitness), ATL (fatigue), form and wellness; read live, not stored. */
const getFitness = async (athleteId: string, oldest: string, newest: string) => {
  const key = `${athleteId}|${oldest}|${newest}`;
  const cached = fitnessCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const rows = await fetchWellness(athleteId, oldest, newest);
  const round1 = (n: unknown) => (n == null ? null : Math.round(Number(n) * 10) / 10);
  const value = (rows || []).map((row: any) => {
    const ctl = row.ctl ?? null;
    const atl = row.atl ?? null;
    return {
      date: row.id,
      ctl: round1(ctl),
      atl: round1(atl),
      form: ctl != null && atl != null ? round1(ctl - atl) : null,
      rampRate: round1(row.rampRate),
      restingHr: row.restingHR ?? null,
      hrv: row.hrv ?? null,
      sleepSecs: row.sleepSecs ?? null,
      weight: row.weight ?? null,
    };
  });

  fitnessCache.set(key, { expires: Date.now() + FITNESS_CACHE_TTL_MS, value });
  return value;
};

export {
  CONNECTION_UID,
  IntervalsApiError,
  fetchAthlete,
  findConnectionByUserId,
  findConnectionByAthleteId,
  upsertRunningFromIntervals,
  syncConnection,
  syncAllConnections,
  getFitness,
};
