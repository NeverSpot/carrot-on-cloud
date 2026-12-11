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
