# Rating Source Restoration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every contestant their real pre-contest rating in `backend/cal.js` so live and final deltas match Codeforces, using a batched read instead of the old per-handle loop.

**Architecture:** A new dependency-injected module `backend/ratings.js` resolves handle→rating: `contest.ratingChanges` for a finished contest, one chunked `SELECT ... WHERE handle IN (...)` against `carrot.ratingtable` otherwise. `getUser` in `cal.js` calls it once per recompute and assigns `rating`/`effectiveRating`. The calculation (lines 1–186) is untouched. Dependencies default lazily, so tests never load `mysql2` or open a socket.

**Tech Stack:** Node 20/22 ESM, `node --test`, `mysql2/promise` (via the existing `backend/db/mysql.js` pool), global `fetch`.

**Spec:** `docs/superpowers/specs/2026-12-11-rating-source-design.md`

## Global Constraints

- `backend/cal.js` lines 1–186 must stay byte-identical to `origin/master` — no change to `Contestant`, `PredictResult`, `RatingCalculator`, the Elo kernel, `predict`, or the FFT wiring. Only the tail (`getUser`, its export) changes.
- No new production dependency. No new schema, no migration, no cron change (18:00 IST stays).
- Never import `backend/db/mysql.js` at module scope in `backend/ratings.js` — it opens a connection at import. Reach it only through a lazy `import()` inside the default dependency.
- Coolify-free honesty about numbers: no invented benchmark claims in code or docs.
- Chunk size for `handle IN (...)` is exactly `1000` — matches `pushContestData`'s existing batch size.
- Every test runs offline and without MySQL: fakes only.
- Commits: one per task, `feat:`/`test:`/`docs:` prefix, no force-push.
- No logging of the empty-table case. The cron's own output is the signal; a log line inside the recompute path would fire on every cold contest and prove nothing a test can assert.

## Review Focus

1. **`ratingChanges` returns `FAILED`** (system tests still running) or an empty `result` — a finished contest must fall back to the rating table, not pin everyone to 1400.
2. **`oldRating` is `0` or a non-number** — an unrated participant in a finished contest must get 1400, never 0.
3. **More than 1,000 handles in one recompute (2,500 in the test)** — must chunk into 3 queries and still return the complete map; no placeholder-count overflow.
4. **A live contest whose table is empty** (cron never ran) — every contestant is 1400 in the math and still displays as unrated; the request completes rather than throwing.
5. **A handle present in standings but absent from `ratingtable`** (registered after the 18:00 import) — `rating` stays `null`, `effectiveRating` is 1400, display stays "unrated".

---

### Task 1: Batched lookup against `ratingtable`

**Files:**
- Create: `backend/ratings.js`
- Test: `test/ratings.test.js`

**Interfaces:**
- Consumes: nothing (first task).
- Produces:
  - `export const CHUNK_SIZE = 1000;`
  - `export async function lookupRatings(handles: string[], deps: { execute: (sql: string, params: unknown[]) => Promise<[object[], unknown]> }): Promise<Map<string, number>>` — returns **only** handles found in the table. Missing handles are absent from the map.

- [ ] **Step 1: Write the failing test**

```js
// test/ratings.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { lookupRatings, CHUNK_SIZE } from "../backend/ratings.js";

// A fake pool: answers the chunked query from a Map, recording every SQL call.
function fakeDb(rows) {
  const calls = [];
  const execute = async (sql, params) => {
    calls.push({ sql, params });
    const found = params.filter((h) => rows.has(h));
    return [found.map((h) => ({ handle: h, rating: rows.get(h) })), []];
  };
  return { calls, execute };
}

test("lookupRatings returns only the handles present in the table", async () => {
  const db = fakeDb(new Map([["alice", 1900], ["bob", 1500]]));
  const got = await lookupRatings(["alice", "bob", "ghost"], { execute: db.execute });
  assert.deepEqual([...got.entries()].sort(), [["alice", 1900], ["bob", 1500]]);
  assert.equal(got.has("ghost"), false);
});

test("lookupRatings chunks 2500 handles into 3 queries of at most 1000", async () => {
  const rows = new Map();
  const handles = [];
  for (let i = 0; i < 2500; i++) {
    handles.push(`u${i}`);
    rows.set(`u${i}`, 800 + (i % 2600));
  }
  const db = fakeDb(rows);
  const got = await lookupRatings(handles, { execute: db.execute });

  assert.equal(db.calls.length, 3);
  assert.deepEqual(db.calls.map((c) => c.params.length), [1000, 1000, 500]);
  assert.equal(got.size, 2500);
  assert.equal(got.get("u2499"), 800 + (2499 % 2600));
});

test("lookupRatings matches a per-handle reference on the same data", async () => {
  const rows = new Map([["a", 1200], ["b", 2400], ["c", 3000]]);
  const batched = await lookupRatings(["a", "b", "c", "d"], { execute: fakeDb(rows).execute });
  const reference = new Map();
  for (const h of ["a", "b", "c", "d"]) if (rows.has(h)) reference.set(h, rows.get(h));
  assert.deepEqual([...batched.entries()].sort(), [...reference.entries()].sort());
});

test("lookupRatings issues no query for an empty handle list", async () => {
  const db = fakeDb(new Map());
  const got = await lookupRatings([], { execute: db.execute });
  assert.equal(got.size, 0);
  assert.equal(db.calls.length, 0);
});

test("CHUNK_SIZE is 1000", () => {
  assert.equal(CHUNK_SIZE, 1000);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/ratings.test.js`
Expected: FAIL — `Cannot find module '../backend/ratings.js'`

- [ ] **Step 3: Implement `lookupRatings` in `backend/ratings.js`**

`SELECT handle, rating FROM carrot.ratingtable WHERE handle IN (?, ?, ...)` with one placeholder per handle in the chunk; `mysql2`'s `execute` resolves `[rows, fields]`. Return a `Map` of the numeric ratings actually returned.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/ratings.test.js`
Expected: PASS, 5 tests

- [ ] **Step 5: Commit**

```bash
git add backend/ratings.js test/ratings.test.js
git commit -m "feat(ratings): batched rating lookup against ratingtable"
```

---

### Task 2: `contest.ratingChanges` for finished contests

**Files:**
- Modify: `backend/ratings.js`
- Test: `test/ratings.test.js`

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces: `export async function fetchOldRatings(contestId: number, deps: { fetch: typeof fetch }): Promise<Map<string, number> | null>` — `null` (not an empty map) when the API is not `OK` or `result` is empty, so the caller can fall back.

- [ ] **Step 1: Write the failing test**

```js
// append to test/ratings.test.js
import { fetchOldRatings } from "../backend/ratings.js";

const ok = (result) => async () => ({ json: async () => ({ status: "OK", result }) });

test("fetchOldRatings maps oldRating per handle", async () => {
  const fakeFetch = ok([
    { handle: "alice", oldRating: 1900, newRating: 1940 },
    { handle: "bob", oldRating: 1500, newRating: 1470 },
  ]);
  const got = await fetchOldRatings(1234, { fetch: fakeFetch });
  assert.deepEqual([...got.entries()].sort(), [["alice", 1900], ["bob", 1500]]);
});

test("fetchOldRatings turns oldRating 0 and non-numbers into 1400", async () => {
  const fakeFetch = ok([
    { handle: "newbie", oldRating: 0 },
    { handle: "weird", oldRating: null },
    { handle: "rated", oldRating: 2100 },
  ]);
  const got = await fetchOldRatings(1234, { fetch: fakeFetch });
  assert.equal(got.get("newbie"), 1400);
  assert.equal(got.get("weird"), 1400);
  assert.equal(got.get("rated"), 2100);
});

test("fetchOldRatings returns null when the API is not OK", async () => {
  const fakeFetch = async () => ({ json: async () => ({ status: "FAILED", comment: "not found" }) });
  assert.equal(await fetchOldRatings(99999, { fetch: fakeFetch }), null);
});

test("fetchOldRatings returns null on an empty result", async () => {
  assert.equal(await fetchOldRatings(1234, { fetch: ok([]) }), null);
});

test("fetchOldRatings requests contest.ratingChanges with the contest id", async () => {
  let called = "";
  const fakeFetch = async (url) => {
    called = String(url);
    return { json: async () => ({ status: "OK", result: [] }) };
  };
  await fetchOldRatings(1850, { fetch: fakeFetch });
  assert.match(called, /contest\.ratingChanges\?contestId=1850/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/ratings.test.js`
Expected: FAIL — `fetchOldRatings is not a function` (or a not-exported error)

- [ ] **Step 3: Implement `fetchOldRatings` in `backend/ratings.js`**

`GET https://codeforces.com/api/contest.ratingChanges?contestId=<id>`; require `status === "OK"` and a non-empty `result`; map `handle → oldRating`, replacing anything that is not a positive number with `1400`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/ratings.test.js`
Expected: PASS, 10 tests

- [ ] **Step 5: Commit**

```bash
git add backend/ratings.js test/ratings.test.js
git commit -m "feat(ratings): read oldRating from contest.ratingChanges"
```

---

### Task 3: `resolveRatings` decides the source

**Files:**
- Modify: `backend/ratings.js`
- Test: `test/ratings.test.js`

**Interfaces:**
- Consumes: `lookupRatings(handles, { execute })`, `fetchOldRatings(contestId, { fetch })`.
- Produces: `export async function resolveRatings(contestId: number, phase: string | undefined, handles: string[], deps?: { fetch?: typeof fetch, execute?: Function }): Promise<Map<string, number>>`. With `deps` omitted it defaults to global `fetch` and a lazy `import("./db/mysql.js")`.

- [ ] **Step 1: Write the failing test**

```js
// append to test/ratings.test.js
import { resolveRatings } from "../backend/ratings.js";

const rows = new Map([["alice", 1900], ["bob", 1500]]);

test("resolveRatings uses ratingChanges when the contest is FINISHED", async () => {
  const got = await resolveRatings(1234, "FINISHED", ["alice", "bob"], {
    fetch: ok([{ handle: "alice", oldRating: 1900 }, { handle: "bob", oldRating: 1500 }]),
    execute: fakeDb(rows).execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(got.get("bob"), 1500);
});

test("resolveRatings falls back to the table when ratingChanges fails", async () => {
  const db = fakeDb(rows);
  const got = await resolveRatings(1234, "FINISHED", ["alice", "bob"], {
    fetch: async () => ({ json: async () => ({ status: "FAILED" }) }),
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(db.calls.length, 1);
});

test("resolveRatings falls back to the table when ratingChanges is empty", async () => {
  const db = fakeDb(rows);
  const got = await resolveRatings(1234, "FINISHED", ["alice"], {
    fetch: ok([]),
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
});

test("resolveRatings uses the table for a live contest, without calling ratingChanges", async () => {
  let fetched = false;
  const got = await resolveRatings(1234, "CODING", ["alice", "ghost"], {
    fetch: async () => { fetched = true; return { json: async () => ({ status: "OK", result: [] }) }; },
    execute: fakeDb(rows).execute,
  });
  assert.equal(fetched, false);
  assert.equal(got.get("alice"), 1900);
  assert.equal(got.has("ghost"), false);
});

test("resolveRatings also treats a missing phase as live", async () => {
  const got = await resolveRatings(1234, undefined, ["alice"], {
    fetch: async () => { throw new Error("must not be called"); },
    execute: fakeDb(rows).execute,
  });
  assert.equal(got.get("alice"), 1900);
});

test("resolveRatings survives an empty table for a live contest", async () => {
  const got = await resolveRatings(1234, "CODING", ["alice"], {
    fetch: async () => { throw new Error("must not be called"); },
    execute: fakeDb(new Map()).execute,
  });
  assert.equal(got.size, 0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/ratings.test.js`
Expected: FAIL — `resolveRatings is not a function` (or a not-exported error)

- [ ] **Step 3: Implement `resolveRatings` in `backend/ratings.js`**

Order: `FINISHED` → `fetchOldRatings`; if it returns `null`, fall through to `lookupRatings`. Any other phase, including `undefined`, → `lookupRatings`. Default `deps.execute` is `async (sql, params) => (await import("./db/mysql.js")).default.execute(sql, params)`; default `deps.fetch` is `globalThis.fetch`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/ratings.test.js`
Expected: PASS, 16 tests

- [ ] **Step 5: Confirm no MySQL is loaded when fakes are injected**

Run: `node --test test/ratings.test.js 2>&1 | grep -ci "redis\|mysql"`
Expected: `0`

- [ ] **Step 6: Commit**

```bash
git add backend/ratings.js test/ratings.test.js
git commit -m "feat(ratings): resolve finished vs live rating source with fallback"
```

---

### Task 4: Wire the ratings into `cal.js`

**Files:**
- Modify: `backend/cal.js:186-220` (the tail only — `getUser` and its export)
- Test: `test/cal-wiring.test.js`

**Interfaces:**
- Consumes: `resolveRatings(contestId, phase, handles, deps)` from Task 3.
- Produces: `export async function getUser(contestID: number, deps?: { fetch?: typeof fetch, execute?: Function })` — returns `Contestant[]` with `rating`/`effectiveRating` populated. `export default getDataForContest(contestId)` keeps its current signature.

- [ ] **Step 1: Write the failing test**

```js
// test/cal-wiring.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { getUser } from "../backend/cal.js";

const standings = {
  status: "OK",
  result: {
    contest: { id: 1234, phase: "CODING" },
    rows: [
      { party: { members: [{ handle: "alice" }] }, points: 900, penalty: 100 },
      { party: { members: [{ handle: "ghost" }] }, points: 700, penalty: 120 },
    ],
  },
};

const fakeFetch = async () => ({ json: async () => standings });
const fakeExecute = async (sql, params) => [
  params.filter((h) => h === "alice").map((h) => ({ handle: h, rating: 1900 })),
  [],
];

test("getUser fills each contestant's real pre-contest rating", async () => {
  const [alice, ghost] = await getUser(1234, { fetch: fakeFetch, execute: fakeExecute });
  assert.equal(alice.handle, "alice");
  assert.equal(alice.rating, 1900);
  assert.equal(alice.effectiveRating, 1900);
  assert.equal(ghost.rating, null);
  assert.equal(ghost.effectiveRating, 1400);
});

test("getUser works without injected deps and returns contestants even when the table is empty", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => standings });
  try {
    const rows = await getUser(1234, { execute: async () => [[], []] });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].effectiveRating, 1400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/cal-wiring.test.js`
Expected: FAIL — `getUser is not a function` (it is not exported yet)

- [ ] **Step 3: Change the tail of `backend/cal.js`**

Do all of it below line 186, so the first 186 lines stay byte-identical — ESM hoists imports, so the new import can sit at the top of the tail. Specifically:

1. Immediately before `// new Code written by me`, add `import { resolveRatings } from './ratings.js';`
2. `export async function getUser(contestID, deps = {})`. For the standings call use `const fetchFn = deps.fetch ?? fetch;` and `await fetchFn(...)`.
3. After `const contestants = [...]`, read the phase: `const phase = data?.result?.contest?.phase;` and call `const ratings = await resolveRatings(contestID, phase, contestants.map((c) => c.handle), deps);`
4. Replace the `// finding rating for each user` loop body with:

```js
c.rating = ratings.get(c.handle) ?? null;
c.effectiveRating = c.rating == null ? DEFAULT_RATING : c.rating;
```

The comment above the loop about the shared array stays. `export default async function getDataForContest(contestId)` keeps its current signature and body.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/cal-wiring.test.js`
Expected: PASS, 2 tests

- [ ] **Step 5: Prove the calculation is untouched**

Run: `git show origin/master:backend/cal.js | sed -n '1,186p' > /tmp/a.txt && sed -n '1,186p' backend/cal.js > /tmp/b.txt && diff /tmp/a.txt /tmp/b.txt`
Expected: no output (identical)

- [ ] **Step 6: Commit**

```bash
git add backend/cal.js test/cal-wiring.test.js
git commit -m "fix(cal): give every contestant their pre-contest rating"
```

---

### Task 5: Full suite, CI and the review of the merged result

**Files:** none created; verification only.

**Interfaces:**
- Consumes: everything above.
- Produces: a green run on both Node versions.

- [ ] **Step 1: Run the whole suite**

Run: `npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)"`
Expected: `pass` equals `tests`, `fail 0` — the 30 existing tests plus the 18 new ones.

- [ ] **Step 2: Confirm the benchmark still runs**

Run: `timeout 240 npm run bench 2>&1 | tail -4`
Expected: it completes and prints its table; no reference to `ratingtable`.

- [ ] **Step 3: Push and open the PR**

```bash
git push -u origin fix/rating-source
gh pr create --base master --title "fix: restore the pre-contest rating source in cal.js" --body "See docs/superpowers/specs/2026-12-11-rating-source-design.md"
```

- [ ] **Step 4: Wait for CI and report the two job conclusions**

Run: `gh pr checks --watch`
Expected: `test (20)` and `test (22)` both pass.
