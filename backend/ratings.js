// Resolves a Codeforces handle to the rating it had before the contest.
//
// Live contests read `carrot.ratingtable`, the table the 18:00 IST cron fills from
// user.ratedList. Finished contests use contest.ratingChanges instead: once the contest
// has been rated, ratedList already holds the *new* ratings, so it is the wrong source.
//
// Nothing here imports the MySQL pool at module scope — that module opens a connection
// when it is imported. The default dependency reaches it lazily, so a test that injects
// fakes never loads mysql2 and never touches a socket.

export const CHUNK_SIZE = 1000;

const LOOKUP_SQL = "SELECT handle, rating FROM ratingtable WHERE handle IN";

/**
 * Batch-read ratings for the given handles.
 *
 * @param {string[]} handles
 * @param {{ execute: (sql: string, params: unknown[]) => Promise<[object[], unknown]> }} deps
 * @returns {Promise<Map<string, number>>} only the handles the table actually has
 */
export async function lookupRatings(handles, { execute }) {
  const ratings = new Map();
  for (let i = 0; i < handles.length; i += CHUNK_SIZE) {
    const chunk = handles.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const [rows] = await execute(`${LOOKUP_SQL} (${placeholders})`, chunk);
    for (const row of rows) {
      // mysql2 hands back a string for a DECIMAL column, and a string rating would land in
      // the kernel's counts[] array as a named property instead of an index — silently wrong
      // seeds and deltas, no throw. Coerce, and drop anything that is not a number.
      const rating = Number(row.rating);
      if (Number.isFinite(rating) && rating !== 0) ratings.set(row.handle, rating);
    }
  }
  return ratings;
}

const DEFAULT_RATING = 1400;

const RATING_CHANGES_URL = "https://codeforces.com/api/contest.ratingChanges";

/**
 * Read the rating each participant had before a finished contest.
 *
 * `oldRating` is the authoritative pre-contest value once Codeforces has applied the
 * deltas; `user.ratedList` is not, because it has already moved on. An unrated participant
 * comes back with `oldRating: 0`, which is the same 1400 the calculation assumes for an
 * unrated user.
 *
 * @param {number} contestId
 * @param {{ fetch?: typeof fetch }} deps
 * @returns {Promise<Map<string, number> | null>} null when there is nothing usable, so the
 *   caller can fall back to the rating table instead of pinning everyone to the default.
 */
export async function fetchOldRatings(contestId, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  // Bounded, because this runs while the per-contest Redis lock is held (PX 120000 in
  // db/db.js). Undici's default is ~300s, which would outlive the lock, let a second
  // request start a concurrent recompute, and let the first holder delete its lock.
  const res = await fetchFn(`${RATING_CHANGES_URL}?contestId=${contestId}`, {
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  if (data?.status !== "OK" || !Array.isArray(data.result) || data.result.length === 0) {
    return null;
  }

  const ratings = new Map();
  for (const row of data.result) {
    const rating = row.oldRating;
    // 0 means "never rated" and maps to the default; a negative rating is legitimate
    // (Codeforces allows down to -500, and the kernel has MIN_RATING_LIMIT = -500).
    ratings.set(row.handle, typeof rating === "number" && rating !== 0 ? rating : DEFAULT_RATING);
  }
  return ratings;
}

async function defaultExecute(sql, params) {
  const { default: pool } = await import("./db/mysql.js");
  return pool.execute(sql, params);
}

/**
 * Pick the rating source for a contest and return the ratings it can resolve.
 *
 * A finished contest is read from `contest.ratingChanges`; anything else (including a
 * contest whose phase we could not read) comes from the rating table. When a finished
 * contest has no usable ratingChanges — system tests still running, or the call itself
 * failed — it falls back to the table rather than returning nobody's rating.
 *
 * @param {number} contestId
 * @param {string | undefined} phase
 * @param {string[]} handles
 * @param {{ fetch?: typeof fetch, execute?: (sql: string, params: unknown[]) => Promise<unknown> }} deps
 * @returns {Promise<Map<string, number>>}
 */
export async function resolveRatings(contestId, phase, handles, deps = {}) {
  const execute = deps.execute ?? defaultExecute;

  if (phase === "FINISHED") {
    try {
      const oldRatings = await fetchOldRatings(contestId, { fetch: deps.fetch });
      if (oldRatings) {
        // ratingChanges omits out-of-competition participants entirely — measured on
        // contest 2169: 499 of 9,175 standings handles, starting with the top of the board
        // (maspy, StarSilk, KrK). A handle with no rating change was untouched by this
        // contest, so its current table rating *is* its pre-contest rating.
        const missing = handles.filter((handle) => !oldRatings.has(handle));
        if (missing.length) {
          for (const [handle, rating] of await safeLookup(missing, execute)) {
            oldRatings.set(handle, rating);
          }
        }
        return oldRatings;
      }
    } catch {
      // Unreachable API, timeout, HTML error page — the table is still a better answer
      // than treating every participant as unrated.
    }
  }

  return safeLookup(handles, execute);
}

async function safeLookup(handles, execute) {
  try {
    return await lookupRatings(handles, { execute });
  } catch (err) {
    // A missing or renamed table, a permissions error, a transient blip: none of these may
    // take the request down. Contestants fall back to the 1400 default and still serve.
    console.warn(`ratingtable lookup failed for ${handles.length} handles: ${err.message}`);
    return new Map();
  }
}
