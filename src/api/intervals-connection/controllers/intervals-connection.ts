/**
 * intervals-connection controller — link athlete id (coach mode), status,
 * manual sync and live fitness (CTL/ATL/form) for charts.
 */

import { factories } from "@strapi/strapi";
import {
  USER_UID,
  assertClubAthleteAccess,
  formatAthlete,
  getAuthenticatedUserWithClub,
  getPayload,
  isCoach,
  isValidDateOnly,
  respondAccessError,
} from "../../../utils/running-app";
import { normalizeIntervalsAthleteId } from "../../../utils/intervals-config";
import { buildAttention, sundayOfDate } from "../../../utils/coach-attention";
import { fullName, suggestUser } from "../../../utils/intervals-match";
import {
  bestEfforts,
  buildRacePrediction,
  estimateVdot,
  PREDICTION_WEEKS_BACK,
  mapActivityDetail,
  trainingPaces,
  summarizeFitness,
  sundayOf,
  weeklyBuckets,
} from "../../../utils/intervals-insights";
import {
  PROFILE_WINDOW_DAYS,
  ageOn,
  buildPerformanceProfile,
  normalizeSex,
} from "../../../utils/performance-profile";
import {
  CONNECTION_UID,
  credentialsForConnection,
  fetchAthlete,
  fetchCoachAthletes,
  findConnectionByUserId,
  getActivityDetailRaw,
  getEvents,
  getFitness,
  getPaceCurve,
  getRunHistory,
  getLastIntervalsActivityByUser,
  linkConnection,
  resolveCredentials,
  syncConnection,
} from "../services/intervals-sync";

const MAX_BACKFILL_DAYS = 90;
const DEFAULT_SUMMARY_WEEKS = 12;
const MAX_SUMMARY_WEEKS = 52;
const COACH_FITNESS_DAYS = 42;
const MAX_EVENTS_DAYS = 120;
const DAY_MS = 86400000;

const ACTIVITY_UID = "api::running-activity.running-activity";
const PLANNED_RUN_UID = "api::planned-run.planned-run";
const PROFILE_UID = "api::running-profile.running-profile";
/** Runs read for "Atención": last week and this one, plus a day of margin for time zones. */
const ATTENTION_PAST_DAYS = 15;

const dateOnly = (value: Date) => value.toISOString().slice(0, 10);

/** Valid YYYY-MM-DD range from the query, with defaults and a max span. */
const parseRange = (query, { pastDays, futureDays = 0, maxDays }) => {
  const today = new Date();
  const oldest = isValidDateOnly(query?.oldest)
    ? String(query.oldest)
    : dateOnly(new Date(today.getTime() - pastDays * DAY_MS));
  const newest = isValidDateOnly(query?.newest)
    ? String(query.newest)
    : dateOnly(new Date(today.getTime() + futureDays * DAY_MS));
  const span = (new Date(newest).getTime() - new Date(oldest).getTime()) / DAY_MS;
  return span < 0 || span > maxDays ? null : { oldest, newest };
};
const DEFAULT_FITNESS_DAYS = 90;
const DEFAULT_BEST_EFFORT_DAYS = 84;
const MIN_BEST_EFFORT_DAYS = 28;
const MAX_BEST_EFFORT_DAYS = 365;
const MAX_FITNESS_DAYS = 365;

const formatConnection = (connection) =>
  connection
    ? {
        id: connection.id,
        documentId: connection.documentId,
        intervalsAthleteId: connection.intervalsAthleteId,
        authMode: connection.authMode || "coach",
        connectedAt: connection.connectedAt,
        syncFrom: connection.syncFrom,
        lastSyncedAt: connection.lastSyncedAt || null,
        lastSyncError: connection.lastSyncError || null,
        active: connection.active !== false,
        user: formatAthlete(connection.user),
      }
    : null;

const NOT_CONFIGURED =
  "Tu club aún no tiene una cuenta de intervals.icu configurada. Pídele al administrador que la agregue.";

const parseBackfillDays = (value) => {
  const days = Number(value ?? 0);
  return Number.isInteger(days) && days >= 0 && days <= MAX_BACKFILL_DAYS ? days : null;
};

const formatMember = (user) =>
  user
    ? {
        id: user.id,
        documentId: user.documentId,
        name: user.name || null,
        lastname: user.lastname || null,
        fullName: fullName(user),
        email: user.email || null,
      }
    : null;

/** Coach with an active club that is part of their membership. */
const requireCoachClub = async (strapi, ctx) => {
  const authUser = ctx.state.user;
  if (!authUser) return { denied: true, response: ctx.unauthorized("Authentication required") };

  const actor = await getAuthenticatedUserWithClub(strapi, authUser.id);
  if (!actor) return { denied: true, response: ctx.unauthorized("Authentication required") };
  if (!isCoach(actor)) {
    return { denied: true, response: ctx.forbidden("Solo el entrenador puede hacer esto.") };
  }

  const clubId = actor?.club?.id;
  if (!clubId) return { denied: true, response: ctx.badRequest("Selecciona un club activo.") };

  return { denied: false, actor, clubId };
};

export default factories.createCoreController(CONNECTION_UID, ({ strapi }) => ({
  async appStatus(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const actor = await getAuthenticatedUserWithClub(strapi, authUser.id);
    const credentials = await resolveCredentials(strapi as any, actor?.club?.id);
    const connection = await findConnectionByUserId(strapi as any, authUser.id);
    const active =
      connection && connection.active !== false ? formatConnection(connection) : null;

    return ctx.send({
      data: active,
      meta: {
        ready: Boolean(credentials),
        connected: Boolean(active),
        coachAthleteId: credentials?.coachId || null,
      },
    });
  },

  /**
   * Body: { athleteId: "i12345", backfillDays?: 0..90 }
   * The athlete must have added the club coach in intervals.icu first.
   */
  async appConnect(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const actor = await getAuthenticatedUserWithClub(strapi, authUser.id);
    if (!actor) return ctx.unauthorized("Authentication required");

    const credentials = await resolveCredentials(strapi as any, actor?.club?.id);
    if (!credentials) return ctx.badRequest(NOT_CONFIGURED);

    const payload = getPayload(ctx);
    const athleteId = normalizeIntervalsAthleteId(payload.athleteId);
    if (!athleteId) {
      return ctx.badRequest("athleteId debe tener el formato i12345 (Settings de intervals.icu).");
    }

    const backfillDays = parseBackfillDays(payload.backfillDays);
    if (backfillDays === null) {
      return ctx.badRequest(`backfillDays debe ser un entero entre 0 y ${MAX_BACKFILL_DAYS}.`);
    }

    try {
      await fetchAthlete(credentials, athleteId);
    } catch (error: any) {
      const coachId = credentials.coachId;
      if (error?.status === 403 || error?.status === 401 || error?.status === 404) {
        return ctx.badRequest(
          `No tenemos acceso a ${athleteId}. En intervals.icu agrega al coach del club` +
            `${coachId ? ` (${coachId})` : ""} y permite el acceso a las apps de tus coaches.`,
        );
      }
      strapi.log.error("[intervals] connect check failed", error);
      return ctx.badRequest("No se pudo contactar a intervals.icu. Intenta de nuevo.");
    }

    const result = await linkConnection(
      strapi as any,
      actor,
      athleteId,
      backfillDays,
      credentials.clubId,
    );
    if ("error" in result) return ctx.badRequest(result.error);

    return ctx.send({
      data: formatConnection(result.connection),
      meta: { connected: true, sync: result.sync },
    });
  },

  async appDisconnect(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const connection = await findConnectionByUserId(strapi as any, authUser.id);
    if (!connection || connection.active === false) {
      return ctx.send({ data: null, meta: { disconnected: false, note: "No hay conexión activa" } });
    }

    const updated = await strapi.entityService.update(CONNECTION_UID, connection.id, {
      data: { active: false },
      populate: { user: true },
    } as any);

    return ctx.send({ data: formatConnection(updated), meta: { disconnected: true } });
  },

  /** Sync now for the current user (the cron covers everyone else). */
  async appSync(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const connection = await findConnectionByUserId(strapi as any, authUser.id);
    if (!connection || connection.active === false) {
      return ctx.badRequest("No hay conexión activa con intervals.icu.");
    }

    const sync = await syncConnection(strapi as any, connection);
    const refreshed = await findConnectionByUserId(strapi as any, authUser.id);
    return ctx.send({ data: formatConnection(refreshed), meta: { sync } });
  },

  /**
   * GET /app/intervals/fitness?userId=&oldest=YYYY-MM-DD&newest=YYYY-MM-DD
   * Self, or a coach for an athlete in the active club. Not stored.
   */
  async appFitness(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const access = await assertClubAthleteAccess(
      strapi,
      authUser,
      ctx.query?.userId || authUser.id,
    );
    if (access.error) return respondAccessError(ctx, access);

    const connection = await findConnectionByUserId(strapi as any, access.target.id);
    if (!connection || connection.active === false) {
      return ctx.send({ data: [], meta: { connected: false } });
    }

    const today = new Date();
    const newest = isValidDateOnly(ctx.query?.newest)
      ? String(ctx.query.newest)
      : today.toISOString().slice(0, 10);
    const oldest = isValidDateOnly(ctx.query?.oldest)
      ? String(ctx.query.oldest)
      : new Date(today.getTime() - DEFAULT_FITNESS_DAYS * 86400000).toISOString().slice(0, 10);

    const spanDays = (new Date(newest).getTime() - new Date(oldest).getTime()) / 86400000;
    if (spanDays < 0 || spanDays > MAX_FITNESS_DAYS) {
      return ctx.badRequest(`El rango debe ser de 0 a ${MAX_FITNESS_DAYS} días.`);
    }

    try {
      const credentials = await credentialsForConnection(strapi as any, connection);
      const data = await getFitness(credentials, connection.intervalsAthleteId, oldest, newest);
      return ctx.send({ data, meta: { connected: true, oldest, newest } });
    } catch (error: any) {
      strapi.log.warn(`[intervals] fitness failed: ${error?.message || error}`);
      return ctx.send({ data: [], meta: { connected: true, unavailable: true, oldest, newest } });
    }
  },

  /**
   * Coach: intervals.icu athletes who added the coach, matched against the
   * members of the active club (suggestion by name; email is not exposed).
   */
  async appCoachAthletes(ctx) {
    const guard = await requireCoachClub(strapi, ctx);
    if (guard.denied) return guard.response;

    const credentials = await resolveCredentials(strapi as any, guard.clubId);
    if (!credentials?.coachId) {
      return ctx.send({ data: [], meta: { configured: false, message: NOT_CONFIGURED } });
    }

    let athletes;
    try {
      athletes = await fetchCoachAthletes(credentials);
    } catch (error: any) {
      strapi.log.warn(`[intervals] coach athletes failed: ${error?.message || error}`);
      return ctx.badRequest("No se pudo leer tu lista de atletas en intervals.icu.");
    }

    const members = (await strapi.db.query(USER_UID).findMany({
      where: { club: { id: guard.clubId } },
      select: ["id", "documentId", "name", "lastname", "username", "email"],
      orderBy: { name: "asc" },
    })) as any[];
    const memberIds = members.map((member) => member.id);

    const connections = (await strapi.entityService.findMany(CONNECTION_UID, {
      filters: { active: { $eq: true } },
      populate: { user: true },
      limit: -1,
    } as any)) as any[];
    const byAthleteId = new Map(connections.map((c) => [c.intervalsAthleteId, c]));
    const linkedUserIds = new Set(
      connections.map((c) => c.user?.id).filter((id) => id && memberIds.includes(id)),
    );

    const lastActivity = await getLastIntervalsActivityByUser(
      strapi as any,
      [...linkedUserIds] as number[],
    );
    const unlinkedMembers = members.filter((member) => !linkedUserIds.has(member.id));

    const data = athletes.map((athlete) => {
      const connection = byAthleteId.get(athlete.athleteId);
      const linkedUser = connection?.user || null;
      const suggestion = linkedUser ? null : suggestUser(athlete.name, unlinkedMembers);

      return {
        ...athlete,
        linkedUser: formatMember(linkedUser),
        linkedToOtherClub: Boolean(linkedUser && !memberIds.includes(linkedUser.id)),
        suggestedUser: suggestion ? formatMember(suggestion.user) : null,
        suggestionScore: suggestion?.score ?? null,
        lastSyncedAt: connection?.lastSyncedAt || null,
        lastSyncError: connection?.lastSyncError || null,
        lastActivityAt: linkedUser ? lastActivity.get(linkedUser.id) || null : null,
      };
    });

    return ctx.send({
      data,
      meta: {
        configured: true,
        accountSource: credentials.source,
        coachAthleteId: credentials.coachId,
        members: members.map(formatMember),
        unlinkedMembers: unlinkedMembers.map(formatMember),
      },
    });
  },

  /** Coach: body { userId, athleteId, backfillDays? }. */
  async appCoachLink(ctx) {
    const guard = await requireCoachClub(strapi, ctx);
    if (guard.denied) return guard.response;

    const payload = getPayload(ctx);
    const athleteId = normalizeIntervalsAthleteId(payload.athleteId);
    if (!athleteId) return ctx.badRequest("athleteId debe tener el formato i12345.");

    const backfillDays = parseBackfillDays(payload.backfillDays);
    if (backfillDays === null) {
      return ctx.badRequest(`backfillDays debe ser un entero entre 0 y ${MAX_BACKFILL_DAYS}.`);
    }

    const access = await assertClubAthleteAccess(strapi, ctx.state.user, payload.userId);
    if (access.error) return respondAccessError(ctx, access);

    const credentials = await resolveCredentials(strapi as any, guard.clubId);
    if (!credentials?.coachId) return ctx.badRequest(NOT_CONFIGURED);

    try {
      const athletes = await fetchCoachAthletes(credentials);
      if (!athletes.some((athlete) => athlete.athleteId === athleteId)) {
        return ctx.badRequest(
          `${athleteId} no tiene como coach a la cuenta del club (${credentials.coachId}) en intervals.icu.`,
        );
      }
    } catch (error: any) {
      strapi.log.warn(`[intervals] coach link check failed: ${error?.message || error}`);
      return ctx.badRequest("No se pudo contactar a intervals.icu. Intenta de nuevo.");
    }

    const result = await linkConnection(
      strapi as any,
      access.target,
      athleteId,
      backfillDays,
      credentials.clubId,
    );
    if ("error" in result) return ctx.badRequest(result.error);

    return ctx.send({
      data: formatConnection(result.connection),
      meta: { linked: true, sync: result.sync },
    });
  },

  /** Coach: body { userId }. Imported km are kept. */
  async appCoachUnlink(ctx) {
    const guard = await requireCoachClub(strapi, ctx);
    if (guard.denied) return guard.response;

    const payload = getPayload(ctx);
    const access = await assertClubAthleteAccess(strapi, ctx.state.user, payload.userId);
    if (access.error) return respondAccessError(ctx, access);

    const connection = await findConnectionByUserId(strapi as any, access.target.id);
    if (!connection || connection.active === false) {
      return ctx.send({ data: null, meta: { unlinked: false, note: "No hay conexión activa" } });
    }

    const updated = await strapi.entityService.update(CONNECTION_UID, connection.id, {
      data: { active: false },
      populate: { user: true },
    } as any);

    return ctx.send({ data: formatConnection(updated), meta: { unlinked: true } });
  },

  /**
   * GET /app/intervals/summary?userId=&weeks=12
   * Weekly km / time / load / runs (Sunday–Saturday) from FitClub's own
   * running-activity rows (every source). Never calls intervals.icu.
   */
  async appSummary(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const access = await assertClubAthleteAccess(strapi, authUser, ctx.query?.userId || authUser.id);
    if (access.error) return respondAccessError(ctx, access);

    const weeks = Math.min(
      Math.max(Number.parseInt(String(ctx.query?.weeks || DEFAULT_SUMMARY_WEEKS), 10) || DEFAULT_SUMMARY_WEEKS, 1),
      MAX_SUMMARY_WEEKS,
    );
    const firstSunday = new Date(`${sundayOf(new Date().toISOString())}T00:00:00.000Z`);
    firstSunday.setUTCDate(firstSunday.getUTCDate() - (weeks - 1) * 7);

    const activities = (await strapi.entityService.findMany(ACTIVITY_UID, {
      filters: {
        user: { id: { $eq: access.target.id } },
        performedAt: { $gte: firstSunday.toISOString() },
      },
      fields: ["performedAt", "distanceKm", "durationSec", "trainingLoad", "completed"],
      limit: -1,
    } as any)) as any[];

    const connection = await findConnectionByUserId(strapi as any, access.target.id);
    return ctx.send({
      data: weeklyBuckets(activities, weeks),
      meta: { weeks, connected: Boolean(connection && connection.active !== false) },
    });
  },

  /**
   * Coach: current form / fatigue / alerts for every linked athlete of the
   * active club. Athletes without intervals.icu are listed as not connected.
   */
  async appCoachFitness(ctx) {
    const guard = await requireCoachClub(strapi, ctx);
    if (guard.denied) return guard.response;

    const members = (await strapi.db.query(USER_UID).findMany({
      where: { club: { id: guard.clubId } },
      select: ["id", "documentId", "name", "lastname", "username", "email"],
      orderBy: { name: "asc" },
    })) as any[];

    const today = new Date();
    const oldest = dateOnly(new Date(today.getTime() - COACH_FITNESS_DAYS * DAY_MS));
    const newest = dateOnly(today);

    const data = [];
    for (const member of members) {
      const connection = await findConnectionByUserId(strapi as any, member.id);
      if (!connection || connection.active === false) {
        data.push({ user: formatMember(member), connected: false, latest: null, band: null, alerts: [] });
        continue;
      }

      try {
        const credentials = await credentialsForConnection(strapi as any, connection);
        const rows = await getFitness(credentials, connection.intervalsAthleteId, oldest, newest);
        data.push({
          user: formatMember(member),
          connected: true,
          athleteId: connection.intervalsAthleteId,
          ...summarizeFitness(rows),
        });
      } catch (error: any) {
        strapi.log.warn(`[intervals] coach fitness ${connection.intervalsAthleteId}: ${error?.message || error}`);
        data.push({
          user: formatMember(member),
          connected: true,
          unavailable: true,
          athleteId: connection.intervalsAthleteId,
          latest: null,
          band: null,
          alerts: [],
        });
      }
    }

    return ctx.send({ data, meta: { oldest, newest } });
  },

  /**
   * GET /app/coach/attention?date=YYYY-MM-DD&refresh=1 — coach: per athlete,
   * what needs a look (inactivity, volume vs plan, missed key sessions, easy
   * days too fast, reps vs target pace, intervals.icu form / HRV alerts).
   * date is the coach's local today; refresh=1 first syncs the club's
   * intervals.icu athletes, so the coach gets the latest with one button.
   */
  async appCoachAttention(ctx) {
    const guard = await requireCoachClub(strapi, ctx);
    if (guard.denied) return guard.response;

    const today = isValidDateOnly(ctx.query?.date)
      ? String(ctx.query.date)
      : dateOnly(new Date());
    const refresh = ["1", "true"].includes(
      String(ctx.query?.refresh || "").toLowerCase(),
    );

    const members = (await strapi.db.query(USER_UID).findMany({
      where: { club: { id: guard.clubId } },
      select: ["id", "name", "lastname", "username"],
      populate: { avatar: { select: ["url", "formats"] } },
      orderBy: { name: "asc" },
    })) as any[];
    const memberIds = members.map((member) => member.id);
    if (!memberIds.length) {
      return ctx.send({
        data: [],
        meta: { today, athletes: 0, withAlerts: 0, high: 0, medium: 0 },
      });
    }

    const connections = new Map<number, any>();
    for (const member of members) {
      const connection = await findConnectionByUserId(strapi as any, member.id);
      if (connection && connection.active !== false)
        connections.set(member.id, connection);
    }

    const sync = refresh ? { athletes: 0, failed: 0, created: 0 } : null;
    if (sync) {
      for (const connection of connections.values()) {
        const result: any = await syncConnection(strapi as any, connection);
        sync.athletes += 1;
        if (!result?.ok) sync.failed += 1;
        sync.created += result?.created || 0;
      }
    }

    const fromMs =
      Date.parse(`${today}T00:00:00Z`) - ATTENTION_PAST_DAYS * DAY_MS;
    const weekEnd = dateOnly(
      new Date(Date.parse(`${sundayOfDate(today)}T00:00:00Z`) + 6 * DAY_MS),
    );
    const [activities, plannedRuns, profiles] = await Promise.all([
      strapi.db.query(ACTIVITY_UID).findMany({
        where: {
          user: { id: { $in: memberIds } },
          performedAt: {
            $gte: new Date(fromMs).toISOString(),
            $lte: new Date(
              Date.parse(`${today}T23:59:59Z`) + DAY_MS,
            ).toISOString(),
          },
        },
        select: [
          "performedAt",
          "distanceKm",
          "durationSec",
          "type",
          "notes",
          "qualityKm",
          "qualityTimeSec",
          "qualityPaceSec",
          "race",
          "completed",
          "rawPayload",
        ],
        populate: { user: { select: ["id"] } },
        limit: 5000,
      }),
      strapi.db.query(PLANNED_RUN_UID).findMany({
        where: {
          user: { id: { $in: memberIds } },
          scheduledDate: { $gte: dateOnly(new Date(fromMs)), $lte: weekEnd },
        },
        select: ["scheduledDate", "type", "distanceKm", "targetPace"],
        populate: { user: { select: ["id"] } },
        limit: 5000,
      }),
      strapi.db.query(PROFILE_UID).findMany({
        where: { user: { id: { $in: memberIds } } },
        select: ["thresholdPace"],
        populate: { user: { select: ["id"] } },
      }),
    ]);

    // Form / HRV / resting HR from intervals.icu, live (connected athletes only).
    const fitnessByUser = new Map<number, any>();
    const oldest = dateOnly(
      new Date(Date.parse(`${today}T00:00:00Z`) - COACH_FITNESS_DAYS * DAY_MS),
    );
    for (const [userId, connection] of connections) {
      try {
        const credentials = await credentialsForConnection(
          strapi as any,
          connection,
        );
        const summary: any = summarizeFitness(
          await getFitness(
            credentials,
            connection.intervalsAthleteId,
            oldest,
            today,
          ),
        );
        fitnessByUser.set(userId, {
          band: summary.band,
          form: summary.latest?.form ?? null,
          alerts: summary.alerts,
        });
      } catch (error: any) {
        strapi.log.warn(
          `[intervals] attention fitness ${connection.intervalsAthleteId}: ${error?.message || error}`,
        );
      }
    }

    const thresholdByUser = new Map<number, string | null>(
      (profiles as any[]).map((profile) => [
        profile.user?.id,
        profile.thresholdPace || null,
      ]),
    );
    const localDate = (activity: any) => {
      const local = String(activity.rawPayload?.start_date_local || "");
      return /^\d{4}-\d{2}-\d{2}/.test(local)
        ? local.slice(0, 10)
        : new Date(activity.performedAt).toISOString().slice(0, 10);
    };

    const result = buildAttention({
      today,
      members: members.map((member) => ({
        id: member.id,
        name: fullName(member) || member.username || "Atleta",
        avatarUrl:
          member.avatar?.formats?.thumbnail?.url || member.avatar?.url || null,
        thresholdPace: thresholdByUser.get(member.id) || null,
      })),
      activities: (activities as any[])
        .filter((activity) => activity.user?.id)
        .map((activity) => ({
          userId: activity.user.id,
          date: localDate(activity),
          km: Number(activity.distanceKm) || 0,
          durationSec: activity.durationSec,
          type: activity.type,
          notes: activity.notes,
          qualityKm:
            activity.qualityKm != null ? Number(activity.qualityKm) : null,
          qualityTimeSec: activity.qualityTimeSec,
          qualityPaceSec: activity.qualityPaceSec,
          race: Boolean(activity.race),
          completed: activity.completed !== false,
        })),
      plannedRuns: (plannedRuns as any[])
        .filter((run) => run.user?.id && run.scheduledDate)
        .map((run) => ({
          userId: run.user.id,
          date: String(run.scheduledDate).slice(0, 10),
          type: run.type,
          km: Number(run.distanceKm) || 0,
          targetPace: run.targetPace,
        })),
      fitnessByUser,
    });

    return ctx.send({
      data: result.athletes.map((athlete) => ({
        ...athlete,
        intervalsConnected: connections.has(athlete.user.id),
      })),
      meta: { ...result.summary, sync },
    });
  },

  /**
   * GET /app/intervals/activities/:id/detail — :id is the FitClub
   * running-activity id or documentId. Live HR/pace zones and laps.
   */
  async appActivityDetail(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const raw = String(ctx.params?.id || "").trim();
    const numericId = Number(raw);
    const [activity] = (await strapi.entityService.findMany(ACTIVITY_UID, {
      filters:
        Number.isInteger(numericId) && numericId > 0
          ? { id: { $eq: numericId } }
          : { documentId: { $eq: raw } },
      populate: { user: true },
      limit: 1,
    } as any)) as any[];
    if (!activity) return ctx.notFound("Activity not found");

    const access = await assertClubAthleteAccess(strapi, authUser, activity.user?.id);
    if (access.error) return respondAccessError(ctx, access);

    if (activity.source !== "intervals" || !activity.externalId) {
      return ctx.send({ data: null, meta: { available: false, reason: "not_intervals" } });
    }

    try {
      const connection = await findConnectionByUserId(strapi as any, activity.user.id);
      const credentials = connection
        ? await credentialsForConnection(strapi as any, connection)
        : await resolveCredentials(strapi as any, access.target?.club?.id);
      const detail = await getActivityDetailRaw(credentials, activity.externalId);
      return ctx.send({ data: mapActivityDetail(detail), meta: { available: true } });
    } catch (error: any) {
      strapi.log.warn(`[intervals] activity detail ${activity.externalId}: ${error?.message || error}`);
      return ctx.send({ data: null, meta: { available: false, reason: "unavailable" } });
    }
  },

  /**
   * GET /app/intervals/events?userId=&oldest=&newest= — read-only calendar
   * (planned workouts, races, notes). Default: last 7 days to next 28.
   */
  async appEvents(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const access = await assertClubAthleteAccess(strapi, authUser, ctx.query?.userId || authUser.id);
    if (access.error) return respondAccessError(ctx, access);

    const range = parseRange(ctx.query, { pastDays: 7, futureDays: 28, maxDays: MAX_EVENTS_DAYS });
    if (!range) return ctx.badRequest(`El rango debe ser de 0 a ${MAX_EVENTS_DAYS} días.`);

    const connection = await findConnectionByUserId(strapi as any, access.target.id);
    if (!connection || connection.active === false) {
      return ctx.send({ data: [], meta: { connected: false, ...range } });
    }

    try {
      const credentials = await credentialsForConnection(strapi as any, connection);
      const data = await getEvents(
        credentials,
        connection.intervalsAthleteId,
        range.oldest,
        range.newest,
      );
      return ctx.send({ data, meta: { connected: true, ...range } });
    } catch (error: any) {
      strapi.log.warn(`[intervals] events ${connection.intervalsAthleteId}: ${error?.message || error}`);
      return ctx.send({ data: [], meta: { connected: true, unavailable: true, ...range } });
    }
  },
  /**
   * GET /app/intervals/best-efforts?userId=&days=84 — best running time per
   * distance (1K … marathon) in the last N days, the VDOT the longer ones
   * imply, and heart-rate settings. Information only: nothing is saved.
   */
  async appBestEfforts(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const access = await assertClubAthleteAccess(strapi, authUser, ctx.query?.userId || authUser.id);
    if (access.error) return respondAccessError(ctx, access);

    const requested = Number.parseInt(String(ctx.query?.days ?? ""), 10);
    const days = Number.isFinite(requested)
      ? Math.min(Math.max(requested, MIN_BEST_EFFORT_DAYS), MAX_BEST_EFFORT_DAYS)
      : DEFAULT_BEST_EFFORT_DAYS;
    const today = new Date();
    const newest = dateOnly(today);
    const oldest = dateOnly(new Date(today.getTime() - (days - 1) * DAY_MS));

    const connection = await findConnectionByUserId(strapi as any, access.target.id);
    if (!connection || connection.active === false) {
      return ctx.send({ data: null, meta: { connected: false, days, oldest, newest } });
    }

    try {
      const credentials = await credentialsForConnection(strapi as any, connection);
      // Race prediction: the last 8 weeks against the 8 before, so no effort counts in both.
      const span = PREDICTION_WEEKS_BACK * 7 * DAY_MS;
      const end = Date.parse(`${newest}T00:00:00Z`);
      const eightWeekCurve = (blocksBack: number) =>
        getPaceCurve(
          credentials,
          connection.intervalsAthleteId,
          dateOnly(new Date(end - span * (blocksBack + 1) + DAY_MS)),
          dateOnly(new Date(end - span * blocksBack)),
        ).catch(() => null);
      const [paceData, athlete, paceRecent, paceBefore, profile] = await Promise.all([
        getPaceCurve(credentials, connection.intervalsAthleteId, oldest, newest),
        fetchAthlete(credentials, connection.intervalsAthleteId).catch(() => null),
        eightWeekCurve(0),
        eightWeekCurve(1),
        strapi.db
          .query(PROFILE_UID)
          .findOne({ where: { user: { id: access.target.id } }, select: ["event", "eventDate", "goal"] })
          .catch(() => null),
      ]);
      const efforts = bestEfforts(paceData.curve, paceData.activities);
      const vdot = estimateVdot(efforts);
      const vdotOf = (pace: any) => (pace ? estimateVdot(bestEfforts(pace.curve, pace.activities)) : null);
      const runSettings = Array.isArray((athlete as any)?.sportSettings)
        ? (athlete as any).sportSettings.find((setting) => setting?.types?.includes("Run"))
        : null;

      return ctx.send({
        data: {
          efforts,
          vdot,
          paces: vdot ? trainingPaces(vdot.value) : null,
          prediction: buildRacePrediction({
            vdotNow: vdotOf(paceRecent),
            vdotBefore: vdotOf(paceBefore),
            event: (profile as any)?.event,
            eventDate: (profile as any)?.eventDate,
            goal: (profile as any)?.goal,
            today: newest,
          }),
          heartRate: {
            max: runSettings?.max_hr ?? null,
            threshold: runSettings?.lthr ?? null,
            resting: (athlete as any)?.icu_resting_hr ?? null,
          },
        },
        meta: { connected: true, days, oldest, newest },
      });
    } catch (error: any) {
      strapi.log.warn(`[intervals] best efforts ${connection.intervalsAthleteId}: ${error?.message || error}`);
      return ctx.send({ data: null, meta: { connected: true, unavailable: true, days, oldest, newest } });
    }
  },

  /**
   * GET /app/intervals/performance-profile?userId= — five 0–100 axes and the
   * runner's own strengths / areas to improve. Self, or the coach of the active
   * club. Axes without data come with score null and a reason.
   */
  async appPerformanceProfile(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const access = await assertClubAthleteAccess(strapi, authUser, ctx.query?.userId || authUser.id);
    if (access.error) return respondAccessError(ctx, access);

    const connection = await findConnectionByUserId(strapi as any, access.target.id);
    if (!connection || connection.active === false) {
      return ctx.send({ data: null, meta: { connected: false } });
    }

    const today = dateOnly(new Date());
    const from = dateOnly(new Date(Date.now() - PROFILE_WINDOW_DAYS * DAY_MS));
    try {
      const credentials = await credentialsForConnection(strapi as any, connection);
      const athleteId = connection.intervalsAthleteId;
      const [paceData, history, athlete, profile, stored] = await Promise.all([
        getPaceCurve(credentials, athleteId, from, today),
        getRunHistory(credentials, athleteId, today),
        fetchAthlete(credentials, athleteId).catch(() => null) as Promise<any>,
        strapi.db.query(PROFILE_UID).findOne({
          where: { user: { id: access.target.id } },
          select: ["thresholdPace", "phase"],
        }) as Promise<any>,
        strapi.db.query(ACTIVITY_UID).findMany({
          where: {
            user: { id: access.target.id },
            decouplingPct: { $notNull: true },
            performedAt: { $gte: `${from}T00:00:00.000Z` },
          },
          select: [
            "id",
            "performedAt",
            "durationSec",
            "distanceKm",
            "decouplingPct",
            "elevationGain",
            "qualityKm",
            "race",
          ],
        }) as Promise<any[]>,
      ]);

      // FitClub's data wins (the coach can fix it); intervals.icu fills the gaps.
      const ownSex = normalizeSex(access.target.gender);
      const icuSex = normalizeSex(athlete?.sex);
      const sex = ownSex || icuSex;
      const age = ageOn(access.target.birthdate, today) ?? ageOn(athlete?.icu_date_of_birth, today);

      return ctx.send({
        data: buildPerformanceProfile({
          today,
          bio: { sex, age },
          coachPace: profile?.thresholdPace,
          vdot: estimateVdot(bestEfforts(paceData.curve, paceData.activities))?.value,
          phase: profile?.phase,
          curve: paceData.curve,
          history,
          longRuns: stored.map((run) => ({
            date: new Date(run.performedAt).toISOString().slice(0, 10),
            durationSec: Number(run.durationSec) || 0,
            distanceKm: Number(run.distanceKm) || 0,
            decouplingPct: Number(run.decouplingPct),
            elevationGain: run.elevationGain,
            qualityKm: run.qualityKm != null ? Number(run.qualityKm) : null,
            race: Boolean(run.race),
          })),
        }),
        meta: {
          connected: true,
          windowDays: PROFILE_WINDOW_DAYS,
          missing: [age === null ? "birthdate" : null, sex ? null : "gender"].filter(Boolean),
          // Sign-up preselects "M", so a disagreement is worth a look.
          sexMismatch: Boolean(ownSex && icuSex && ownSex !== icuSex),
        },
      });
    } catch (error: any) {
      strapi.log.warn(
        `[intervals] performance profile ${connection.intervalsAthleteId}: ${error?.message || error}`,
      );
      return ctx.send({ data: null, meta: { connected: true, unavailable: true } });
    }
  },
}));
