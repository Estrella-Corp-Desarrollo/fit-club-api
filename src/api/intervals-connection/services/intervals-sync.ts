/**
 * intervals.icu API client + polling sync → running-activity.
 *
 * Coach mode: the club's intervals.icu account (intervals-account content
 * type, or INTERVALS_* env as fallback) reads every athlete that
 * added that account as coach. intervals.icu has no webhooks for API keys, so a
 * cron (config/cron-tasks.ts) polls each active connection.
 */

import { connectUser } from "../../../utils/running-app";
import { INTERVALS_API, getEnvApiKey, getEnvCoachId } from "../../../utils/intervals-config";
import {
  isActivityAfter,
  isRunActivity,
  isStub,
  mapIntervalsActivityToRunning,
} from "../../../utils/intervals-mapper";

const CONNECTION_UID = "api::intervals-connection.intervals-connection";
const ACCOUNT_UID = "api::intervals-account.intervals-account";
const ACTIVITY_UID = "api::running-activity.running-activity";

/** Re-read this many days before lastSyncedAt to pick up edits. */
const RESYNC_OVERLAP_DAYS = 3;
/** Same run already imported from Strava if start times are this close. */
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
/** Pause between athletes so the cron does not burst the API. */
const ATHLETE_DELAY_MS = 300;
const FITNESS_CACHE_TTL_MS = 10 * 60 * 1000;

type StrapiLike = {
  db?: { query: (uid: string) => { findOne: (params: any) => Promise<any> } };
  entityService: {
    findMany: (uid: string, params: any) => Promise<any>;
    create: (uid: string, params: any) => Promise<any>;
    update: (uid: string, id: number | string, params: any) => Promise<any>;
    delete: (uid: string, id: number | string) => Promise<any>;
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

/** Which intervals.icu account to call with. */
type Credentials = {
  apiKey: string;
  coachId: string | null;
  clubId: number | null;
  source: "club" | "env";
};

const CREDENTIALS_CACHE_TTL_MS = 5 * 60 * 1000;
const credentialsCache = new Map<string, { expires: number; value: Credentials | null }>();

const envCredentials = (): Credentials | null => {
  const apiKey = getEnvApiKey();
  return apiKey ? { apiKey, coachId: getEnvCoachId() || null, clubId: null, source: "env" } : null;
};

/**
 * The club's own intervals.icu account when both fields are set; otherwise the
 * INTERVALS_* env account; null when neither exists.
 */
const resolveCredentials = async (
  strapi: StrapiLike,
  clubId: number | null | undefined,
): Promise<Credentials | null> => {
  const key = String(clubId || "env");
  const cached = credentialsCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  let value: Credentials | null = null;
  if (clubId && strapi.db) {
    const account = await strapi.db.query(ACCOUNT_UID).findOne({
      where: { club: { id: clubId } },
      select: ["id", "coachAthleteId", "apiKey"],
    });
    const apiKey = String(account?.apiKey || "").trim();
    const coachId = String(account?.coachAthleteId || "").trim().toLowerCase();
    if (apiKey && coachId) value = { apiKey, coachId, clubId: Number(clubId), source: "club" };
  }
  value = value || envCredentials();

  credentialsCache.set(key, { expires: Date.now() + CREDENTIALS_CACHE_TTL_MS, value });
  return value;
};

/** Credentials for an existing connection: the club it was linked with, else the user's club. */
const credentialsForConnection = (strapi: StrapiLike, connection: any) =>
  resolveCredentials(strapi, connection?.club?.id || connection?.user?.club?.id || null);

const intervalsFetch = async (
  credentials: Credentials | null,
  path: string,
  query: Record<string, string> = {},
) => {
  const apiKey = credentials?.apiKey;
  if (!apiKey) {
    throw new IntervalsApiError(500, "El club no tiene una cuenta de intervals.icu configurada");
  }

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

const fetchAthlete = (credentials: Credentials | null, athleteId: string) =>
  intervalsFetch(credentials, `/athlete/${athleteId}`) as Promise<Record<string, unknown>>;

const fetchActivities = (
  credentials: Credentials | null,
  athleteId: string,
  oldest: string,
  newest: string,
) =>
  intervalsFetch(credentials, `/athlete/${athleteId}/activities`, { oldest, newest }) as Promise<
    Record<string, unknown>[]
  >;

const fetchWellness = (
  credentials: Credentials | null,
  athleteId: string,
  oldest: string,
  newest: string,
) =>
  intervalsFetch(credentials, `/athlete/${athleteId}/wellness`, { oldest, newest }) as Promise<
    Record<string, unknown>[]
  >;

/**
 * Athletes who added the club's intervals.icu account as coach.
 * icu_permission is READ or WRITE (WRITE also allows editing their calendar).
 */
const fetchCoachAthletes = async (credentials: Credentials | null) => {
  const coachId = credentials?.coachId;
  if (!coachId) {
    throw new IntervalsApiError(500, "Falta el athlete id de la cuenta de intervals.icu del club");
  }

  const rows = (await intervalsFetch(credentials, `/athlete/${coachId}/followers`)) as any[];
  return (rows || [])
    .filter((row) => row?.id && row.id !== coachId)
    .map((row) => ({
      athleteId: String(row.id),
      name: row.name || "",
      avatarUrl: row.profile_medium || null,
      city: row.city || null,
      permission: row.icu_permission || null,
    }));
};

const CONNECTION_POPULATE = { user: { populate: { club: true } }, club: true };

const findConnectionByUserId = async (strapi: StrapiLike, userId: number) => {
  const rows = (await strapi.entityService.findMany(CONNECTION_UID, {
    filters: { user: { id: { $eq: userId } } },
    limit: 1,
    populate: CONNECTION_POPULATE,
  } as any)) as any[];

  return rows[0] || null;
};

const findConnectionByAthleteId = async (strapi: StrapiLike, athleteId: string) => {
  const rows = (await strapi.entityService.findMany(CONNECTION_UID, {
    filters: { intervalsAthleteId: { $eq: athleteId } },
    limit: 1,
    populate: CONNECTION_POPULATE,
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
    const credentials = await credentialsForConnection(strapi, connection);
    const activities = await fetchActivities(
      credentials,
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
      populate: CONNECTION_POPULATE,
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
const getFitness = async (
  credentials: Credentials | null,
  athleteId: string,
  oldest: string,
  newest: string,
) => {
  const key = `${athleteId}|${oldest}|${newest}`;
  const cached = fitnessCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const rows = await fetchWellness(credentials, athleteId, oldest, newest);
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

/**
 * Link (or re-link) a FitClub user to an intervals.icu athlete and run a first
 * sync. Shared by the athlete's own connect and the coach's link screen.
 */
const linkConnection = async (
  strapi: StrapiLike,
  user: { id: number },
  athleteId: string,
  backfillDays = 0,
  clubId: number | null = null,
) => {
  const existingForAthlete = await findConnectionByAthleteId(strapi, athleteId);
  if (
    existingForAthlete &&
    existingForAthlete.active !== false &&
    existingForAthlete.user?.id &&
    Number(existingForAthlete.user.id) !== Number(user.id)
  ) {
    return { error: "Esta cuenta de intervals.icu ya está vinculada a otro usuario." };
  }

  const existingForUser = await findConnectionByUserId(strapi, user.id);

  // intervalsAthleteId is unique: keep the row that already holds it and drop
  // the user's previous row when they switch to another intervals.icu account.
  if (existingForUser && existingForAthlete && existingForUser.id !== existingForAthlete.id) {
    await strapi.entityService.delete(CONNECTION_UID, existingForUser.id);
  }
  const target = existingForAthlete || existingForUser;

  const now = new Date();
  const data: any = {
    intervalsAthleteId: athleteId,
    authMode: "coach",
    connectedAt: now.toISOString(),
    syncFrom: new Date(now.getTime() - backfillDays * 24 * 60 * 60 * 1000).toISOString(),
    lastSyncedAt: null,
    lastSyncError: null,
    active: true,
    user: connectUser(user),
    club: clubId ? { connect: [{ id: clubId }] } : { set: [] },
  };

  const saved = target
    ? await strapi.entityService.update(CONNECTION_UID, target.id, {
        data,
        populate: CONNECTION_POPULATE,
      } as any)
    : await strapi.entityService.create(CONNECTION_UID, {
        data,
        populate: CONNECTION_POPULATE,
      } as any);

  const sync = await syncConnection(strapi, saved);
  const connection = await findConnectionByUserId(strapi, user.id);
  return { connection, sync };
};

const detailCache = new Map<string, { expires: number; value: any }>();
const DETAIL_CACHE_TTL_MS = 30 * 60 * 1000;

/** Raw activity detail with laps/series (intervals=true); cached 30 min. */
const getActivityDetailRaw = async (
  credentials: Credentials | null,
  intervalsActivityId: string,
) => {
  const cached = detailCache.get(intervalsActivityId);
  if (cached && cached.expires > Date.now()) return cached.value;

  const value = await intervalsFetch(credentials, `/activity/${intervalsActivityId}`, {
    intervals: "true",
  });
  detailCache.set(intervalsActivityId, { expires: Date.now() + DETAIL_CACHE_TTL_MS, value });
  return value;
};

const paceCurveCache = new Map<string, { expires: number; value: any }>();

/** Best running pace per distance between two dates, plus the activities the points came from. */
const getPaceCurve = async (
  credentials: Credentials | null,
  athleteId: string,
  oldest: string,
  newest: string,
) => {
  const key = `${athleteId}:${oldest}:${newest}`;
  const cached = paceCurveCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const response = (await intervalsFetch(credentials, `/athlete/${athleteId}/pace-curves`, {
    type: "Run",
    curves: `r.${oldest}.${newest}`,
  })) as any;
  const value = {
    curve: Array.isArray(response?.list) ? response.list[0] || null : null,
    activities: response?.activities || {},
  };
  paceCurveCache.set(key, { expires: Date.now() + DETAIL_CACHE_TTL_MS, value });
  return value;
};

/** Calendar events (planned workouts, races, notes) — read only. */
const getEvents = async (
  credentials: Credentials | null,
  athleteId: string,
  oldest: string,
  newest: string,
) => {
  const rows = (await intervalsFetch(credentials, `/athlete/${athleteId}/events`, {
    oldest,
    newest,
  })) as any[];
  return (rows || []).map((event) => ({
    id: event.id,
    date: event.start_date_local || null,
    category: event.category || null,
    type: event.type || null,
    name: event.name || null,
    description: event.description || null,
    distanceKm:
      event.distance != null ? Math.round((Number(event.distance) / 1000) * 100) / 100 : null,
    durationSec: event.moving_time ?? null,
    trainingLoad: event.icu_training_load ?? null,
    pairedActivityId: event.paired_activity_id ?? null,
  }));
};

/** Latest intervals-sourced activity date per user id. */
const getLastIntervalsActivityByUser = async (strapi: StrapiLike, userIds: number[]) => {
  const result = new Map<number, string>();
  for (const userId of userIds) {
    const rows = (await strapi.entityService.findMany(ACTIVITY_UID, {
      filters: { user: { id: { $eq: userId } }, source: { $eq: "intervals" } },
      sort: { performedAt: "desc" },
      fields: ["performedAt"],
      limit: 1,
    } as any)) as any[];
    if (rows[0]?.performedAt) result.set(userId, rows[0].performedAt);
  }
  return result;
};

export type { Credentials };
export {
  CONNECTION_UID,
  resolveCredentials,
  credentialsForConnection,
  IntervalsApiError,
  fetchAthlete,
  fetchCoachAthletes,
  linkConnection,
  getActivityDetailRaw,
  getEvents,
  getPaceCurve,
  getLastIntervalsActivityByUser,
  findConnectionByUserId,
  findConnectionByAthleteId,
  upsertRunningFromIntervals,
  syncConnection,
  syncAllConnections,
  getFitness,
};
