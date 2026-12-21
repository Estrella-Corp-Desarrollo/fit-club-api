/**
 * Kudos: a club member's applause for a training (athlete + local day, the
 * club feed's entry) or for a goal the coach approved. One per giver and target.
 */

export const KUDO_UID = "api::kudo.kudo";
export const KUDO_TARGETS = ["training", "goal"] as const;
export type KudoTarget = (typeof KUDO_TARGETS)[number];

/** Names listed with a kudos count ("Tú, Carlos, Angel +2"). */
const NAMES_SHOWN = 3;

/** Training target key: the feed entry id, "<userId>|YYYY-MM-DD". */
export const parseTrainingKey = (key: string) => {
  const match = String(key || "").match(/^(\d+)\|(\d{4}-\d{2}-\d{2})$/);
  return match ? { userId: Number(match[1]), date: match[2] } : null;
};

export const kudoUniqueKey = (giverId: number, targetType: KudoTarget, targetKey: string) =>
  `${giverId}|${targetType}|${targetKey}`;

const firstWord = (value: unknown) => String(value || "").trim().split(/\s+/)[0] || "";

/** First name only ("Carlos"); the club knows each other. */
const firstName = (user: any) => firstWord(user?.name) || firstWord(user?.username) || "Alguien";

/** "Carlos P." when two givers of the same target share a first name. */
const withInitial = (user: any) => {
  const initial = firstWord(user?.lastname).charAt(0).toUpperCase();
  return initial ? `${firstName(user)} ${initial}.` : firstName(user);
};

/** Short names for the givers shown, the viewer as "Tú". */
const giverNames = (givers: any[], viewerId: number) => {
  const others = givers.filter((giver) => Number(giver?.id) !== Number(viewerId));
  const count = new Map<string, number>();
  for (const giver of others) count.set(firstName(giver), (count.get(firstName(giver)) || 0) + 1);
  const names = others.map((giver) =>
    (count.get(firstName(giver)) || 0) > 1 ? withInitial(giver) : firstName(giver),
  );
  return givers.length > others.length ? ["Tú", ...names] : names;
};

export type KudosSummary = { count: number; mine: boolean; names: string[] };

/**
 * Kudos per target for the club: count, whether the viewer gave one, and the
 * first givers' first names (the viewer as "Tú", first). Keyed "<targetType>|<targetKey>".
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

  const giversByKey = new Map<string, any[]>();
  for (const row of rows) {
    const key = `${row.targetType}|${row.targetKey}`;
    const summary = result.get(key) || { count: 0, mine: false, names: [] };
    summary.count += 1;
    if (Number(row.giver?.id) === Number(viewerId)) summary.mine = true;
    result.set(key, summary);
    giversByKey.set(key, [...(giversByKey.get(key) || []), row.giver]);
  }
  for (const [key, summary] of result) {
    summary.names = giverNames(giversByKey.get(key) || [], viewerId).slice(0, NAMES_SHOWN);
  }
  return result;
};

export const emptyKudos = (): KudosSummary => ({ count: 0, mine: false, names: [] });
