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

// cal.js:212 is the single line that chooses the rating source. A FINISHED contest must
// reach contest.ratingChanges, not the table — nothing else in the suite proves the switch.
test("getUser takes ratings from ratingChanges for a finished contest", async () => {
  const finished = {
    status: "OK",
    result: {
      contest: { id: 1234, phase: "FINISHED" },
      rows: [
        { party: { members: [{ handle: "alice" }] }, points: 900, penalty: 100 },
        { party: { members: [{ handle: "ooc" }] }, points: 700, penalty: 120 },
      ],
    },
  };
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(String(url));
    if (String(url).includes("ratingChanges")) {
      return { json: async () => ({ status: "OK", result: [{ handle: "alice", oldRating: 1900 }] }) };
    }
    return { json: async () => finished };
  };
  const execute = async (sql, params) => [
    params.filter((h) => h === "ooc").map((h) => ({ handle: h, rating: 2800 })),
    [],
  ];

  const [alice, ooc] = await getUser(1234, { fetch: fetchFn, execute });
  assert.equal(alice.rating, 1900, "finished contest must use oldRating");
  assert.equal(ooc.rating, 2800, "out-of-competition handle tops up from the table");
  assert.ok(urls.some((u) => u.includes("contest.ratingChanges")), "ratingChanges must be called");
});
