/**
 * kudo controller: give or take back kudos on a club feed entry.
 */

import { factories } from "@strapi/strapi";
import { getAuthenticatedUserWithClub, getPayload } from "../../../utils/running-app";
import {
  KUDO_TARGETS,
  KUDO_UID,
  KudoTarget,
  emptyKudos,
  kudoUniqueKey,
  loadKudos,
  parseTrainingKey,
} from "../../../utils/kudos";

const USER_UID = "plugin::users-permissions.user";
const ACTIVITY_UID = "api::running-activity.running-activity";
const GOAL_UID = "api::goal.goal";
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

const shortDate = (dateOnly: string) => {
  const [, month, day] = dateOnly.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]}`;
};

const personName = (user: any) =>
  [user?.name, user?.lastname].filter(Boolean).join(" ").trim() || user?.username || "Alguien";

export default factories.createCoreController(KUDO_UID as any, ({ strapi }) => ({
  /**
   * POST /app/kudos/toggle { targetType: "training" | "goal", targetKey }
   * training: targetKey = feed entry id "<userId>|YYYY-MM-DD" (that athlete ran
   * that day); goal: targetKey = goal id, only goals the coach approved.
   * Same club only, never your own. Gives kudos, or takes them back if given.
   * → { data: { count, mine, names } }
   */
  async appToggle(ctx) {
    const authUser = ctx.state.user;
    if (!authUser) return ctx.unauthorized("Authentication required");

    const actor = await getAuthenticatedUserWithClub(strapi, authUser.id);
    const clubId = actor?.club?.id;
    if (!clubId) return ctx.badRequest("Club is required to give kudos");

    const payload = getPayload(ctx);
    const targetType = String(payload.targetType || "") as KudoTarget;
    const targetKey = String(payload.targetKey || "").trim();
    if (!KUDO_TARGETS.includes(targetType) || !targetKey) {
      return ctx.badRequest("targetType must be training or goal, with a targetKey");
    }

    // Who receives them, checked against the club; plus the words for the notification.
    let receiverId: number | null = null;
    let notificationBody = "";
    let link = "/";

    if (targetType === "training") {
      const parsed = parseTrainingKey(targetKey);
      if (!parsed) return ctx.badRequest("targetKey must be <userId>|YYYY-MM-DD");
      const receiver = await strapi.db.query(USER_UID).findOne({
        where: { id: parsed.userId },
        populate: { club: true },
      });
      if (!receiver || receiver.club?.id !== clubId) return ctx.notFound("Training not found");
      const runs = await strapi.db.query(ACTIVITY_UID).count({
        where: {
          user: { id: parsed.userId },
          performedAt: {
            $gte: new Date(Date.parse(`${parsed.date}T00:00:00Z`) - DAY_MS).toISOString(),
            $lte: new Date(Date.parse(`${parsed.date}T23:59:59Z`) + DAY_MS).toISOString(),
          },
        },
      });
      if (!runs) return ctx.notFound("Training not found");
      receiverId = receiver.id;
      notificationBody = `por tu entrenamiento del ${shortDate(parsed.date)}`;
    } else {
      const goal = await strapi.db.query(GOAL_UID).findOne({
        where: { id: Number(targetKey) || 0 },
        populate: { user: { populate: { club: true } } },
      });
      if (!goal || goal.user?.club?.id !== clubId) return ctx.notFound("Goal not found");
      if (!goal.validated) return ctx.badRequest("Only goals approved by the coach take kudos");
      receiverId = goal.user.id;
      notificationBody = `por tu meta "${goal.name}"`;
      link = "/goals";
    }

    if (Number(receiverId) === Number(actor.id)) {
      return ctx.badRequest("No puedes darte kudos a ti mismo");
    }

    const uniqueKey = kudoUniqueKey(actor.id, targetType, targetKey);
    const existing = await strapi.db.query(KUDO_UID as any).findOne({ where: { uniqueKey } });

    if (existing) {
      await strapi.db.query(KUDO_UID as any).delete({ where: { id: existing.id } });
    } else {
      await strapi.db.query(KUDO_UID as any).create({
        data: {
          giver: actor.id,
          receiver: receiverId,
          club: clubId,
          targetType,
          targetKey,
          uniqueKey,
        },
      });
      strapi
        .service("api::notification.notification")
        .notifyUser({
          userId: receiverId,
          title: "👏 Kudos",
          body: `${personName(actor)} te dio kudos ${notificationBody}`,
          type: "kudos",
          link,
        })
        .catch((error) => {
          strapi.log.warn(`[kudos] Failed to notify: ${error?.message || error}`);
        });
    }

    const kudos = await loadKudos(strapi, clubId, actor.id, [{ targetType, targetKey }]);
    return ctx.send({ data: kudos.get(`${targetType}|${targetKey}`) || emptyKudos() });
  },
}));
