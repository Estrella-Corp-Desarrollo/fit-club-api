/**
 * intervals.icu config. Each club stores its own account in the
 * intervals-account content type (admin panel); INTERVALS_API_KEY /
 * INTERVALS_COACH_ID are the fallback for clubs without one. No OAuth in v1.
 */

const INTERVALS_API = "https://intervals.icu/api/v1";

const getEnvApiKey = () => String(process.env.INTERVALS_API_KEY || "").trim();
const getEnvCoachId = () => String(process.env.INTERVALS_COACH_ID || "").trim();

/** Cron rule for polling sync; default every 30 min. */
const getIntervalsSyncRule = () =>
  String(process.env.INTERVALS_SYNC_CRON || "*/30 * * * *").trim();

const isIntervalsSyncEnabled = () =>
  String(process.env.INTERVALS_SYNC_ENABLED ?? "true").toLowerCase() !== "false";

/** intervals.icu athlete ids look like "i12345". */
const normalizeIntervalsAthleteId = (value: unknown) => {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return null;
  const withPrefix = /^\d+$/.test(raw) ? `i${raw}` : raw;
  return /^i\d+$/.test(withPrefix) ? withPrefix : null;
};

export {
  INTERVALS_API,
  getEnvApiKey,
  getEnvCoachId,
  getIntervalsSyncRule,
  isIntervalsSyncEnabled,
  normalizeIntervalsAthleteId,
};
