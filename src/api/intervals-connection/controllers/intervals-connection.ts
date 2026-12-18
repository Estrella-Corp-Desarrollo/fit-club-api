/**
 * intervals-connection controller — link athlete id (coach mode), status,
 * manual sync and live fitness (CTL/ATL/form) for charts.
 */

import { factories } from "@strapi/strapi";
import {
  assertClubAthleteAccess,
  connectUser,
  formatAthlete,
  getAuthenticatedUserWithClub,
  getPayload,
  isValidDateOnly,
  respondAccessError,
} from "../../../utils/running-app";
import { isIntervalsReady, normalizeIntervalsAthleteId } from "../../../utils/intervals-config";
import {
  CONNECTION_UID,
  fetchAthlete,
  findConnectionByAthleteId,
  findConnectionByUserId,
  getFitness,
  syncConnection,
} from "../services/intervals-sync";

const MAX_BACKFILL_DAYS = 90;
const DEFAULT_FITNESS_DAYS = 90;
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

const coachIdForHints = () => String(process.env.INTERVALS_COACH_ID || "").trim() || null;

export default factories.createCoreController(CONNECTION_UID, ({ strapi }) => ({
  async appStatus(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const connection = await findConnectionByUserId(strapi as any, authUser.id);
    const active =
      connection && connection.active !== false ? formatConnection(connection) : null;

    return ctx.send({
      data: active,
      meta: {
        ready: isIntervalsReady(),
        connected: Boolean(active),
        coachAthleteId: coachIdForHints(),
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

    if (!isIntervalsReady()) {
      return ctx.badRequest("intervals.icu no está configurado en el servidor (INTERVALS_API_KEY).");
    }

    const actor = await getAuthenticatedUserWithClub(strapi, authUser.id);
    if (!actor) return ctx.unauthorized("Authentication required");

    const payload = getPayload(ctx);
    const athleteId = normalizeIntervalsAthleteId(payload.athleteId);
    if (!athleteId) {
      return ctx.badRequest("athleteId debe tener el formato i12345 (Settings de intervals.icu).");
    }

    const backfillDays = Number(payload.backfillDays ?? 0);
    if (!Number.isInteger(backfillDays) || backfillDays < 0 || backfillDays > MAX_BACKFILL_DAYS) {
      return ctx.badRequest(`backfillDays debe ser un entero entre 0 y ${MAX_BACKFILL_DAYS}.`);
    }

    const existingForAthlete = await findConnectionByAthleteId(strapi as any, athleteId);
    if (
      existingForAthlete &&
      existingForAthlete.active !== false &&
      existingForAthlete.user?.id &&
      Number(existingForAthlete.user.id) !== Number(actor.id)
    ) {
      return ctx.badRequest("Esta cuenta de intervals.icu ya está vinculada a otro usuario.");
    }

    try {
      await fetchAthlete(athleteId);
    } catch (error: any) {
      const coachId = coachIdForHints();
      if (error?.status === 403 || error?.status === 401 || error?.status === 404) {
        return ctx.badRequest(
          `No tenemos acceso a ${athleteId}. En intervals.icu agrega al coach del club` +
            `${coachId ? ` (${coachId})` : ""} y permite el acceso a las apps de tus coaches.`,
        );
      }
      strapi.log.error("[intervals] connect check failed", error);
      return ctx.badRequest("No se pudo contactar a intervals.icu. Intenta de nuevo.");
    }

    const now = new Date();
    const data: any = {
      intervalsAthleteId: athleteId,
      authMode: "coach",
      connectedAt: now.toISOString(),
      syncFrom: new Date(now.getTime() - backfillDays * 24 * 60 * 60 * 1000).toISOString(),
      lastSyncedAt: null,
      lastSyncError: null,
      active: true,
      user: connectUser(actor),
    };

    const existingForUser = await findConnectionByUserId(strapi as any, actor.id);
    const target = existingForUser || existingForAthlete;
    const saved = target
      ? await strapi.entityService.update(CONNECTION_UID, target.id, {
          data,
          populate: { user: true },
        } as any)
      : await strapi.entityService.create(CONNECTION_UID, {
          data,
          populate: { user: true },
        } as any);

    const sync = await syncConnection(strapi as any, saved);
    const refreshed = await findConnectionByUserId(strapi as any, actor.id);

    return ctx.send({
      data: formatConnection(refreshed),
      meta: { connected: true, sync },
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
      const data = await getFitness(connection.intervalsAthleteId, oldest, newest);
      return ctx.send({ data, meta: { connected: true, oldest, newest } });
    } catch (error: any) {
      strapi.log.warn(`[intervals] fitness failed: ${error?.message || error}`);
      return ctx.badRequest("No se pudo leer el estado de forma desde intervals.icu.");
    }
  },
}));
