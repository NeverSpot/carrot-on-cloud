process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";

// Assigned above before the dynamic import: mysql.js reads NODE_ENV when it is
// first evaluated, and static imports would hoist past the assignment.
const { Contestant, RatingCalculator, PredictResult } = await import("../backend/cal.js");

const DEFAULT_RATING = 1400;

function makeContestants(rows) {
    return rows.map(([handle, points, penalty, rating]) =>
        new Contestant(handle, points, penalty, rating)
    );
}

/** Runs the full pipeline and returns the contestants, sorted by handle for stable assertions. */
function run(rows, calcPerfs = true) {
    const contestants = makeContestants(rows);
    new RatingCalculator(contestants).calculateDeltas(calcPerfs);
    return contestants;
}

// A small, fully deterministic contest: three contestants, distinct scores.
const DISTINCT = [
    ["alice", 900, 100, 1900],
    ["bob", 700, 120, 1500],
    ["carol", 500, 90, 1200],
];

test("contestants with equal points and penalty share a rank", () => {
    const contestants = run(
        [
            ["top1", 1000, 50, 2000],
            ["top2", 1000, 50, 1800],
            ["mid", 800, 60, 1600],
        ],
        false
    );
    const byHandle = Object.fromEntries(contestants.map((c) => [c.handle, c]));
    assert.equal(byHandle.top1.rank, 2);
    assert.equal(byHandle.top2.rank, 2);
    assert.equal(byHandle.mid.rank, 3);
});

test("an unrated contestant is treated as 1400", () => {
    const unrated = new Contestant("newbie", 500, 10, null);
    assert.equal(unrated.effectiveRating, DEFAULT_RATING);
    const withRating = new Contestant("rated", 500, 10, 1400);
    assert.equal(withRating.effectiveRating, unrated.effectiveRating);

    const result = new PredictResult("newbie", null, 0, null);
    assert.equal(result.effectiveRating, DEFAULT_RATING);
});

test("a better placement yields a larger delta at equal rating", () => {
    const contestants = run(
        [
            ["winner", 1000, 10, 1800],
            ["second", 900, 20, 1800],
            ["last", 100, 300, 1800],
        ],
        false
    );
    const byHandle = Object.fromEntries(contestants.map((c) => [c.handle, c]));
    assert.ok(byHandle.winner.delta > byHandle.second.delta, "winner > second");
    assert.ok(byHandle.second.delta > byHandle.last.delta, "second > last");
    assert.ok(byHandle.winner.delta > 0, "beating peers above you is positive");
    assert.ok(byHandle.last.delta < 0, "losing to peers below you is negative");
});

test("the same placement against stronger fields scores better", () => {
    // Identical score line, different average opponent rating.
    const weakField = run(
        [
            ["me", 500, 100, 1500],
            ["a", 400, 100, 1000],
            ["b", 300, 100, 1000],
        ],
        false
    ).find((c) => c.handle === "me");

    const strongField = run(
        [
            ["me", 500, 100, 1500],
            ["a", 400, 100, 2500],
            ["b", 300, 100, 2500],
        ],
        false
    ).find((c) => c.handle === "me");

    assert.ok(
        strongField.delta > weakField.delta,
        `strong field ${strongField.delta} should beat weak field ${weakField.delta}`
    );
});

test("deltas are integers and the adjustment keeps the average near zero", () => {
    const rows = Array.from({ length: 200 }, (_, i) => [
        `u${i}`,
        Math.floor(1000 / (1 + i / 20)),
        200 + (i % 37),
        800 + ((i * 137) % 2700),
    ]);
    const contestants = run(rows, false);

    for (const c of contestants) {
        assert.ok(Number.isInteger(c.delta), `${c.handle} delta ${c.delta}`);
        assert.ok(Number.isFinite(c.delta), `${c.handle} delta must be finite`);
    }

    const sum = contestants.reduce((acc, c) => acc + c.delta, 0);
    // adjustDeltas() applies a clamped second correction, so the sum is near
    // zero rather than exactly zero; the clamp is at most 10 per contestant.
    assert.ok(Math.abs(sum) <= 10 * contestants.length, `sum ${sum}`);
    assert.ok(Math.abs(sum / contestants.length) <= 10, `mean ${sum / contestants.length}`);
});

test("performance inverts the delta calculation", () => {
    const contestants = run(DISTINCT, true);
    const calculator = new RatingCalculator(DISTINCT.map(([h, p, pen, r]) => new Contestant(h, p, pen, r)));
    calculator.calculateDeltas(true);

    for (const c of contestants) {
        assert.ok(Number.isInteger(c.performance), `${c.handle} performance`);
        const deltaAtPerf = calculator.calcDelta(c, c.performance) + calculator.adjustment;
        // binarySearch() lands on the first rating whose delta+adjustment <= 0,
        // so one point lower must still be positive.
        assert.ok(deltaAtPerf <= 0, `${c.handle}: delta at performance ${deltaAtPerf}`);
        assert.ok(
            calculator.calcDelta(c, c.performance - 1) + calculator.adjustment > 0,
            `${c.handle}: performance is not the boundary`
        );
    }
});

test("the seed decreases monotonically as the assumed rating rises", () => {
    const contestants = new RatingCalculator(makeContestants(DISTINCT));
    contestants.calcSeed();
    let previous = Infinity;
    for (let rating = 0; rating <= 4000; rating += 100) {
        const seed = contestants.getSeed(rating, 1500);
        assert.ok(seed <= previous + 1e-9, `seed grew at rating ${rating}: ${seed} > ${previous}`);
        previous = seed;
    }
});

test("the calculation is deterministic", () => {
    const a = run(DISTINCT, true).map((c) => [c.handle, c.rank, c.delta, c.performance]);
    const b = run(DISTINCT, true).map((c) => [c.handle, c.rank, c.delta, c.performance]);
    assert.deepEqual(a, b);
});

test("a 2,000-contestant contest produces finite results for everyone", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [
        `h${i}`,
        (i * 7919) % 5000,
        (i * 104729) % 900,
        800 + ((i * 31) % 2600),
    ]);
    const contestants = run(rows, false);
    assert.equal(contestants.length, 2000);
    for (const c of contestants) {
        assert.ok(Number.isFinite(c.delta) && Number.isInteger(c.delta), `${c.handle} delta`);
        assert.ok(c.rank >= 1 && c.rank <= 2000, `${c.handle} rank ${c.rank}`);
    }
});
