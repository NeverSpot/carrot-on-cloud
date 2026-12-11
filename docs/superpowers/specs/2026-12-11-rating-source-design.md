# Rating source for `cal.js` — design

2026-12-11 · approved approach: **B, batched restore; cron stays at 18:00 IST**

## Intent

`backend/cal.js` computes deltas from each contestant's pre-contest rating. On `master`
that rating is never set: the `ratingtable` lookup is commented out and the
`contest.ratingChanges` branch is gone, so every contestant is treated as 1400 and every
delta is wrong. The server-side design is otherwise intact — `ruRunner.sh` still fills
`carrot.ratingtable` at 18:00 IST — so the pipeline is complete except for the join that
reads it.

## Why this shape (approaches considered)

- **A — restore the old block verbatim.** `await pool.execute(...)` inside the
  per-contestant loop: 16k–40k sequential round-trips per recompute, multiplied by the
  5-minute live refresh. Correct output, unusable cost.
- **B — same semantics, batched.** Chosen. `contest.ratingChanges` once for a finished
  contest; one chunked `SELECT ... WHERE handle IN (...)` for a live one. Same numbers as
  A, ~40 queries instead of ~40,000.
- **C — snapshot the rating into `contest_results`.** Schema change, no user-visible gain,
  does not fix the read path.

This also matches the original Carrot: `cache/ratings.js` caches `user.ratedList` per
browser (18 MB fetched, 5 MB stored, refreshed within the hour before a contest), and a
finished contest uses `ratingChanges.oldRating`. `ru.js` is that same `user.ratedList`
fetch, done once for everybody.

## Goals

1. Every contestant gets their real pre-contest rating, so deltas match Codeforces.
2. Finished contests use `contest.ratingChanges.oldRating` — after scoring, `ratedList`
   already holds the *new* ratings, so it is the wrong source there.
3. Live contests read `carrot.ratingtable`, the table the 18:00 IST cron fills.
4. Unknown handle → 1400, the same default Codeforces uses for an unrated user.
5. The read is batched, and testable without MySQL or the network.

## Non-goals

- The calculation (FFT, rank, seed, adjustment, performance). `cal.js` lines 1–186 stay
  byte-identical; only the input rating is set.
- Cron timing. 18:00 IST stays; the known staleness edge (a contest ending between 18:00
  and the next contest's start leaves those users' ratings one contest old) is accepted.
- `backend/db/ratingUpdate.js`, a second importer that duplicates `ru.js` per-row. Flagged,
  not removed.

## Design

New module `backend/ratings.js`, no import-time side effects:

```js
resolveRatings(contestId, phase, handles, deps = {}) -> Map<handle, rating>
```

- `phase === "FINISHED"`: one `GET contest.ratingChanges`. Map `oldRating` per handle; a
  non-number or `0` becomes 1400 (a negative rating is kept — Codeforces allows below zero).
  If the call fails or returns nothing (system tests still running), fall through to the
  table lookup rather than pinning everyone to 1400.
- **Out-of-competition top-up (added after review, measured on contest 2169):**
  `ratingChanges` omits participants who earned no rating change — a Div-1 user in a Div-2
  round. On contest 2169 that is 499 of 9,175 standings handles, starting at rank 1. Handles
  missing from the returned map are looked up in the table, which is exact for them: the
  contest did not move their rating, so their current table rating is the pre-contest one.
- Otherwise (live): chunk `handles` at 1,000 and run
  `SELECT handle, rating FROM ratingtable WHERE handle IN (...)`. Handles missing from the
  result become 1400. `Number()` the column (a DECIMAL arrives as a string and would land in
  the kernel's `counts[]` as a named property) and skip anything non-finite or `0`.
- **Bounded failure:** any error from the table read degrades to an empty map plus one
  `console.warn`, so a missing table or a blip serves 1400-default rows instead of a 500.
  The `ratingChanges` request carries `AbortSignal.timeout(10_000)` because it runs inside
  the per-contest Redis lock (`PX 120000`); an unbounded fetch could outlive the lock.
- `deps` carries `{ fetch, execute }`. Both default lazily — `fetch` from the global,
  `execute` from a dynamic `import("./db/mysql.js")` — so a test that injects fakes never
  loads `mysql2` and never opens a socket.

`getUser` in `cal.js` then does, after building the contestant list:

```js
const ratings = await resolveRatings(contestId, result.contest.phase, handles);
for (const c of contestants) {
  c.rating = ratings.get(c.handle) ?? null;
  c.effectiveRating = c.rating == null ? DEFAULT_RATING : c.rating;
}
```

Three lines in `getUser`, one new file. `db.js`, `app.js`, `master.js`, the cron, the
schema and the calculation are untouched.

## What's left to the builder

Chunk size (1,000 proposed, matching `pushContestData`) and whether to log when a live
contest's handles are fully absent from `ratingtable` (a signal the cron did not run).

## Verification

- New `test/ratings.test.js`: finished path incl. `oldRating` of 0 and a non-number; live
  path incl. chunking (2,500 handles → 3 queries) and a missing handle; `ratingChanges`
  failing over to the table.
- A differential test: the batched result equals a per-handle reference implementation on
  the same fixture — the guarantee that B reproduces A's numbers.
- `cal.js` lines 1–186 still byte-identical to `master` (diff empty).
- `npm test` green locally, then CI green on the push.
