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
import { bestEfforts, estimateVdot, trainingPaces } from "../../../utils/intervals-insights";
import {
  HISTORY_DAYS,
  LONG_RUN_MIN_SEC,
  PROFILE_WINDOW_DAYS,
  decouplingFromStreams,
} from "../../../utils/performance-profile";
import type { HistoryRun } from "../../../utils/performance-profile";
import { QUALITY_MARGIN_SEC, fastStretches, parsePaceSec } from "../../../utils/run-quality";

const CONNECTION_UID = "api::intervals-connection.intervals-connection";
const ACCOUNT_UID = "api::intervals-account.intervals-account";
const ACTIVITY_UID = "api::running-activity.running-activity";
const PROFILE_UID = "api::running-profile.running-profile";

/** Re-read this many days before lastSyncedAt to pick up edits. */
const RESYNC_OVERLAP_DAYS = 3;
/** Same run already imported from Strava if start times are this close. */
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
/** Pause between athletes so the cron does not burst the API. */
const ATHLETE_DELAY_MS = 300;
const FITNESS_CACHE_TTL_MS = 10 * 60 * 1000;
/** Runs analysed for quality km per athlete and sync; the cron catches up on the rest. */
const QUALITY_BATCH = 25;
/** Only runs this recent get their quality km (the ranking looks at ~2 months). */
const QUALITY_LOOKBACK_DAYS = 63;
/** Best efforts window used to estimate the threshold pace when the profile has none. */
const QUALITY_VDOT_DAYS = 84;
/** Long runs whose decoupling is computed per athlete and sync. */
const DECOUPLING_BATCH = 8;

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
 * the same run twice for athletes connected to both. Returns the Strava copy,
 * which intervals then takes over (Strava is being retired, and the club feed
 * cannot show Strava data to other athletes).
 */
const findStravaDuplicate = async (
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

  return rows[0] || null;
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

  // Keep a coach's manual corrections of type / planned_run on updates.
  const { type, ...updatable } = mapped;

  if (!existing[0]) {
    const stravaCopy = await findStravaDuplicate(strapi, user.id, mapped.performedAt);
    if (stravaCopy) {
      // Same run already came from Strava: it becomes the intervals run (no new notification).
      const saved = await strapi.entityService.update(ACTIVITY_UID, stravaCopy.id, {
        data: { ...updatable },
      } as any);
      return {
        skipped: false,
        upserted: "replaced_strava",
        activityId: saved.id,
        sourceKey: mapped.sourceKey,
      };
    }
  }

  const isCreate = !existing[0];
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

/**
 * Threshold pace (s/km) the quality cutoff starts from: the coach's threshold
 * pace on the running profile, else Daniels' T pace from the athlete's best
 * efforts of the last 84 days. Null when neither exists.
 */
const resolveThresholdSec = async (
  strapi: StrapiLike,
  credentials: Credentials | null,
  connection: any,
) => {
  if (strapi.db) {
    const profile = await strapi.db.query(PROFILE_UID).findOne({
      where: { user: { id: connection.user.id } },
      select: ["id", "thresholdPace"],
    });
    const fromProfile = parsePaceSec(profile?.thresholdPace);
    if (fromProfile) return fromProfile;
  }

  const today = new Date();
  const paceData = await getPaceCurve(
    credentials,
    connection.intervalsAthleteId,
    toDateOnly(addDays(today, -(QUALITY_VDOT_DAYS - 1))),
    toDateOnly(today),
  );
  const vdot = estimateVdot(bestEfforts(paceData.curve, paceData.activities));
  return vdot ? Math.round(trainingPaces(vdot.value).threshold) : null;
};

const fetchStreams = async (
  credentials: Credentials | null,
  intervalsActivityId: string,
  types: string,
): Promise<Record<string, any[]>> => {
  const streams = (await intervalsFetch(credentials, `/activity/${intervalsActivityId}/streams`, {
    types,
  })) as any[];
  return Object.fromEntries(
    (Array.isArray(streams) ? streams : []).map((stream) => [stream?.type, stream?.data || []]),
  );
};

/**
 * Stores, on the athlete's recent intervals runs not analysed yet, the km run
 * faster than threshold + QUALITY_MARGIN_SEC (qualityKm) and the cutoff used
 * (qualityPaceSec). At most QUALITY_BATCH runs per call, newest first.
 * Never fails the sync: errors are logged and the runs retried next time.
 */
const analyzeQuality = async (strapi: StrapiLike, credentials: Credentials | null, connection: any) => {
  const result = { analyzed: 0, pending: 0, skipped: null as string | null };
  try {
    const pending = (await strapi.entityService.findMany(ACTIVITY_UID, {
      filters: {
        user: { id: { $eq: connection.user.id } },
        source: { $eq: "intervals" },
        // Not analysed yet, or analysed before the reps' time was kept.
        $or: [
          { qualityPaceSec: { $null: true } },
          { qualityKm: { $gt: 0 }, qualityTimeSec: { $null: true } },
        ],
        performedAt: { $gte: addDays(new Date(), -QUALITY_LOOKBACK_DAYS).toISOString() },
      },
      sort: { performedAt: "desc" },
      fields: ["id", "externalId"],
      limit: QUALITY_BATCH,
    } as any)) as any[];
    result.pending = pending.length;
    if (!pending.length) return result;

    const thresholdSec = await resolveThresholdSec(strapi, credentials, connection);
    if (!thresholdSec) {
      result.skipped = "no_threshold";
      return result;
    }
    const cutoff = thresholdSec + QUALITY_MARGIN_SEC;

    for (const activity of pending) {
      if (!activity.externalId) continue;
      let qualityKm = 0;
      let qualityTimeSec = 0;
      try {
        const { time, distance } = await fetchStreams(
          credentials,
          String(activity.externalId),
          "time,distance",
        );
        const fast = fastStretches(time, distance, cutoff);
        qualityKm = fast.km;
        qualityTimeSec = fast.seconds;
      } catch (error: any) {
        // Gone or without streams: store 0 so it is not asked for again.
        if (error?.status !== 404 && error?.status !== 422) throw error;
      }
      await strapi.entityService.update(ACTIVITY_UID, activity.id, {
        data: { qualityKm, qualityPaceSec: cutoff, qualityTimeSec },
      } as any);
      result.analyzed += 1;
    }
  } catch (error: any) {
    result.skipped = "error";
    strapi.log.warn(
      `[intervals] quality analysis failed for ${connection.intervalsAthleteId}: ${error?.message || error}`,
    );
  }
  return result;
};

/**
 * Stores the aerobic decoupling of the athlete's recent long runs:
 * intervals.icu leaves its own field empty for our runners. decouplingChecked
 * marks the ones already read, including those without a usable value.
 * Never fails the sync.
 */
const analyzeDecoupling = async (
  strapi: StrapiLike,
  credentials: Credentials | null,
  connection: any,
) => {
  const result = { analyzed: 0, pending: 0, failed: false };
  try {
    const pending = (await strapi.entityService.findMany(ACTIVITY_UID, {
      filters: {
        user: { id: { $eq: connection.user.id } },
        source: { $eq: "intervals" },
        externalId: { $notNull: true },
        durationSec: { $gte: LONG_RUN_MIN_SEC },
        performedAt: { $gte: addDays(new Date(), -PROFILE_WINDOW_DAYS).toISOString() },
        $or: [{ decouplingChecked: { $null: true } }, { decouplingChecked: { $eq: false } }],
      },
      sort: { performedAt: "desc" },
      fields: ["id", "externalId"],
      limit: DECOUPLING_BATCH,
    } as any)) as any[];
    result.pending = pending.length;

    for (const activity of pending) {
      let decouplingPct: number | null = null;
      try {
        const { time, distance, heartrate } = await fetchStreams(
          credentials,
          String(activity.externalId),
          "time,distance,heartrate",
        );
        decouplingPct = decouplingFromStreams(time, distance, heartrate);
      } catch (error: any) {
        // Gone or without streams: mark it so it is not asked for again.
        if (error?.status !== 404 && error?.status !== 422) throw error;
      }
      await strapi.entityService.update(ACTIVITY_UID, activity.id, {
        data: { decouplingPct, decouplingChecked: true },
      } as any);
      result.analyzed += 1;
    }
  } catch (error: any) {
    result.failed = true;
    strapi.log.warn(
      `[intervals] decoupling failed for ${connection.intervalsAthleteId}: ${error?.message || error}`,
    );
  }
  return result;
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

    const quality = await analyzeQuality(strapi, credentials, connection);
    const decoupling = await analyzeDecoupling(strapi, credentials, connection);
    return { ok: true, ...summary, quality, decoupling };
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

const runHistoryCache = new Map<string, { expires: number; value: HistoryRun[] }>();

/**
 * The athlete's runs of the last year, read live: FitClub only stores the ones
 * since the account was linked, too few for a baseline.
 */
const getRunHistory = async (
  credentials: Credentials | null,
  athleteId: string,
  today: string,
): Promise<HistoryRun[]> => {
  const key = `${athleteId}:${today}`;
  const cached = runHistoryCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const rows = (await intervalsFetch(credentials, `/athlete/${athleteId}/activities`, {
    oldest: toDateOnly(addDays(new Date(`${today}T00:00:00Z`), -HISTORY_DAYS)),
    newest: today,
    fields: [
      "id",
      "type",
      "source",
      "race",
      "start_date_local",
      "moving_time",
      "distance",
      "average_heartrate",
      "gap",
      "icu_training_load",
    ].join(","),
  })) as Record<string, any>[];

  const value = (rows || [])
    .filter((row) => isRunActivity(row) && !isStub(row) && row.start_date_local)
    .map((row) => ({
      date: String(row.start_date_local).slice(0, 10),
      movingSec: Number(row.moving_time) || 0,
      avgHr: Number(row.average_heartrate) || null,
      gapSpeed: Number(row.gap) || null,
      load: Number(row.icu_training_load) || 0,
      race: row.race === true,
    }));
  runHistoryCache.set(key, { expires: Date.now() + DETAIL_CACHE_TTL_MS, value });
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
  getRunHistory,
  analyzeQuality,
  analyzeDecoupling,
  getLastIntervalsActivityByUser,
  findConnectionByUserId,
  findConnectionByAthleteId,
  upsertRunningFromIntervals,
  syncConnection,
  syncAllConnections,
  getFitness,
};
