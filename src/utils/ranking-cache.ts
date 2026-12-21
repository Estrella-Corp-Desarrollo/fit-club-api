/**
 * The running ranking per club for a few minutes: every member of a club gets
 * the same answer, so it is built once instead of once per athlete opening
 * Home. Any write to plans, runs or running profiles empties it (bootstrap
 * subscribes to their lifecycles), so changes still show at once.
 * In memory, per server instance.
 */

const TTL_MS = 5 * 60 * 1000;

const cache = new Map<number, { expires: number; data: unknown }>();

export const RANKING_CACHE_MODELS = [
  "api::planned-run.planned-run",
  "api::running-activity.running-activity",
  "api::running-profile.running-profile",
];

export const getCachedRanking = (clubId: number) => {
  const hit = cache.get(clubId);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    cache.delete(clubId);
    return null;
  }
  return hit.data;
};

export const setCachedRanking = (clubId: number, data: unknown) => {
  cache.set(clubId, { expires: Date.now() + TTL_MS, data });
};

export const clearRankingCache = () => cache.clear();
