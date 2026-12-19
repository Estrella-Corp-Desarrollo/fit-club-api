/**
 * Kudos: a club member's applause for a training (athlete + local day, the
 * club feed's entry) or for a goal the coach approved. One per giver and target.
 */

export const KUDO_UID = "api::kudo.kudo";
export const KUDO_TARGETS = ["training", "goal"] as const;
export type KudoTarget = (typeof KUDO_TARGETS)[number];

/** Names listed with a kudos count ("Ana, Luis y 3 más"). */
const NAMES_SHOWN = 3;

/** Training target key: the feed entry id, "<userId>|YYYY-MM-DD". */
export const parseTrainingKey = (key: string) => {
  const match = String(key || "").match(/^(\d+)\|(\d{4}-\d{2}-\d{2})$/);
  return match ? { userId: Number(match[1]), date: match[2] } : null;
};

export const kudoUniqueKey = (giverId: number, targetType: KudoTarget, targetKey: string) =>
  `${giverId}|${targetType}|${targetKey}`;

const personName = (user: any) =>
  [user?.name, user?.lastname].filter(Boolean).join(" ").trim() || user?.username || "Alguien";

export type KudosSummary = { count: number; mine: boolean; names: string[] };

/**
 * Kudos per target for the club: count, whether the viewer gave one, and the
 * first givers' names (the viewer first). Keyed "<targetType>|<targetKey>".
 */
export const loadKudos = async (
  strapi: any,
  clubId: number,
  viewerId: number,
  targets: Array<{ targetType: KudoTarget; targetKey: string }>,
) => {
  const result = new Map<string, KudosSummary>();
  if (!targets.length) return result;

  const rows = (await strapi.db.query(KUDO_UID).findMany({
    where: {
      club: { id: clubId },
      targetKey: { $in: [...new Set(targets.map((target) => target.targetKey))] },
    },
    populate: { giver: { select: ["id", "name", "lastname", "username"] } },
    orderBy: { createdAt: "asc" },
  })) as any[];

  for (const row of rows) {
    const key = `${row.targetType}|${row.targetKey}`;
    const summary = result.get(key) || { count: 0, mine: false, names: [] };
    summary.count += 1;
    if (Number(row.giver?.id) === Number(viewerId)) {
      summary.mine = true;
      summary.names.unshift("Tú");
    } else {
      summary.names.push(personName(row.giver));
    }
    result.set(key, summary);
  }
  for (const summary of result.values()) summary.names = summary.names.slice(0, NAMES_SHOWN);
  return result;
};

export const emptyKudos = (): KudosSummary => ({ count: 0, mine: false, names: [] });
