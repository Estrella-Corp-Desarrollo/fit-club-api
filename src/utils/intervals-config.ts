/**
 * intervals.icu config (coach mode): one coach API key reads the athletes who
 * added the coach in intervals.icu. No OAuth in v1.
 */

const INTERVALS_API = "https://intervals.icu/api/v1";

const getIntervalsApiKey = () => String(process.env.INTERVALS_API_KEY || "").trim();

const isIntervalsReady = () => Boolean(getIntervalsApiKey());

/** Cron rule for polling sync; default every 30 min. */
const getIntervalsSyncRule = () =>
  String(process.env.INTERVALS_SYNC_CRON || "*/30 * * * *").trim();

const isIntervalsSyncEnabled = () =>
  isIntervalsReady() &&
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
  getIntervalsApiKey,
  isIntervalsReady,
  getIntervalsSyncRule,
  isIntervalsSyncEnabled,
  normalizeIntervalsAthleteId,
};
