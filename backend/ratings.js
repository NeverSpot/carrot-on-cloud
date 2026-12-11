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

const LOOKUP_SQL = "SELECT handle, rating FROM carrot.ratingtable WHERE handle IN";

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
    for (const row of rows) ratings.set(row.handle, row.rating);
  }
  return ratings;
}
