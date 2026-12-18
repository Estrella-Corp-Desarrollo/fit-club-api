/**
 * Pure helpers to suggest which FitClub user is an intervals.icu athlete,
 * by name (intervals.icu does not expose the athlete's email to coaches).
 */

const normalize = (value = "") =>
  String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const tokens = (value = "") => normalize(value).split(" ").filter((t) => t.length > 1);

const fullName = (user: any) =>
  [user?.name, user?.lastname].filter(Boolean).join(" ") || user?.username || "";

/**
 * 1 = same full name; 0.8 = first and last token match (middle names differ);
 * 0.6 = shares 2+ tokens; 0 = no match.
 */
const nameScore = (intervalsName: string, user: any) => {
  const left = normalize(intervalsName);
  const right = normalize(fullName(user));
  if (!left || !right) return 0;
  if (left === right) return 1;

  const a = tokens(left);
  const b = tokens(right);
  if (a.length && b.length && a[0] === b[0] && a[a.length - 1] === b[b.length - 1]) {
    return 0.8;
  }

  const shared = a.filter((t) => b.includes(t)).length;
  return shared >= 2 ? 0.6 : 0;
};

/** Best user by name; null when nothing matches or two users tie. */
const suggestUser = (intervalsName: string, users: any[]) => {
  let best = null;
  let bestScore = 0;
  let tie = false;

  for (const user of users) {
    const score = nameScore(intervalsName, user);
    if (score > bestScore) {
      best = user;
      bestScore = score;
      tie = false;
    } else if (score > 0 && score === bestScore) {
      tie = true;
    }
  }

  return best && !tie ? { user: best, score: bestScore } : null;
};

export { normalize, fullName, nameScore, suggestUser };
