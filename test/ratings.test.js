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
  for (const c of db.calls) {
    assert.equal((c.sql.match(/\?/g) || []).length, c.params.length, "placeholder count must equal param count");
  }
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

import { resolveRatings } from "../backend/ratings.js";

const tableRows = new Map([["alice", 1900], ["bob", 1500]]);

test("resolveRatings uses ratingChanges when the contest is FINISHED", async () => {
  const got = await resolveRatings(1234, "FINISHED", ["alice", "bob"], {
    fetch: ok([{ handle: "alice", oldRating: 1900 }, { handle: "bob", oldRating: 1500 }]),
    execute: fakeDb(tableRows).execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(got.get("bob"), 1500);
});

test("resolveRatings falls back to the table when ratingChanges fails", async () => {
  const db = fakeDb(tableRows);
  const got = await resolveRatings(1234, "FINISHED", ["alice", "bob"], {
    fetch: async () => ({ json: async () => ({ status: "FAILED" }) }),
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(db.calls.length, 1);
});

test("resolveRatings falls back to the table when ratingChanges is empty", async () => {
  const db = fakeDb(tableRows);
  const got = await resolveRatings(1234, "FINISHED", ["alice"], {
    fetch: ok([]),
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
});

test("resolveRatings falls back to the table when ratingChanges throws", async () => {
  // The design says "if the call fails or returns nothing" — a network throw is a failure
  // too, not just an API-level FAILED status.
  const db = fakeDb(tableRows);
  const got = await resolveRatings(1234, "FINISHED", ["alice"], {
    fetch: async () => {
      throw new Error("ETIMEDOUT");
    },
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(db.calls.length, 1);
});

test("resolveRatings uses the table for a live contest, without calling ratingChanges", async () => {
  let fetched = false;
  const got = await resolveRatings(1234, "CODING", ["alice", "ghost"], {
    fetch: async () => {
      fetched = true;
      return { json: async () => ({ status: "OK", result: [] }) };
    },
    execute: fakeDb(tableRows).execute,
  });
  assert.equal(fetched, false);
  assert.equal(got.get("alice"), 1900);
  assert.equal(got.has("ghost"), false);
});

test("resolveRatings also treats a missing phase as live", async () => {
  const got = await resolveRatings(1234, undefined, ["alice"], {
    fetch: async () => {
      throw new Error("must not be called");
    },
    execute: fakeDb(tableRows).execute,
  });
  assert.equal(got.get("alice"), 1900);
});

test("resolveRatings survives an empty table for a live contest", async () => {
  const got = await resolveRatings(1234, "CODING", ["alice"], {
    fetch: async () => {
      throw new Error("must not be called");
    },
    execute: fakeDb(new Map()).execute,
  });
  assert.equal(got.size, 0);
});

// --- findings from the review pass, 2026-12-11 ---
// A finished contest's ratingChanges omits out-of-competition participants entirely:
// measured on contest 2169, 499 of 9175 standings handles have no row (maspy, StarSilk,
// KrK, Sugar_fan...). Those users must be topped up from the table, not defaulted to 1400.

test("resolveRatings tops up finished ratings the API omits", async () => {
  const db = fakeDb(new Map([["ooc", 2800]]));
  const got = await resolveRatings(2169, "FINISHED", ["alice", "ooc"], {
    fetch: ok([{ handle: "alice", oldRating: 1900 }]),
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(got.get("ooc"), 2800);
  assert.equal(db.calls.length, 1);
  assert.deepEqual(db.calls[0].params, ["ooc"], "only the missing handle is looked up");
});

test("resolveRatings asks the table for nothing when ratingChanges covers every handle", async () => {
  const db = fakeDb(new Map([["alice", 1900]]));
  const got = await resolveRatings(2169, "FINISHED", ["alice"], {
    fetch: ok([{ handle: "alice", oldRating: 1900 }]),
    execute: db.execute,
  });
  assert.equal(got.get("alice"), 1900);
  assert.equal(db.calls.length, 0);
});

test("fetchOldRatings keeps a negative oldRating (Codeforces allows ratings below zero)", async () => {
  const got = await fetchOldRatings(2176, { fetch: ok([{ handle: "Sqrt_-1", oldRating: -26 }]) });
  assert.equal(got.get("Sqrt_-1"), -26);
});

test("fetchOldRatings bounds the request with a timeout signal", async () => {
  let opts;
  const fakeFetch = async (url, o) => {
    opts = o;
    return { json: async () => ({ status: "OK", result: [] }) };
  };
  await fetchOldRatings(1, { fetch: fakeFetch });
  assert.ok(opts && opts.signal instanceof AbortSignal, "fetch must be given an AbortSignal");
});

test("lookupRatings coerces a string rating from the driver to a number", async () => {
  const got = await lookupRatings(["alice"], {
    execute: async () => [[{ handle: "alice", rating: "1900" }], []],
  });
  assert.strictEqual(got.get("alice"), 1900);
});

test("lookupRatings skips a non-numeric rating instead of poisoning the map", async () => {
  const got = await lookupRatings(["alice", "bad"], {
    execute: async () => [[{ handle: "alice", rating: "1900" }, { handle: "bad", rating: null }], []],
  });
  assert.strictEqual(got.get("alice"), 1900);
  assert.equal(got.has("bad"), false);
});

test("resolveRatings degrades to an empty map when the table query fails", async () => {
  const got = await resolveRatings(1234, "CODING", ["alice"], {
    fetch: async () => {
      throw new Error("must not be called");
    },
    execute: async () => {
      throw Object.assign(new Error("Table 'carrot.ratingtable' doesn't exist"), { code: "ER_NO_SUCH_TABLE" });
    },
  });
  assert.equal(got.size, 0, "a broken read must not 500 the request");
});
