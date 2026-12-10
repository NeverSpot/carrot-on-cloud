import test from "node:test";
import assert from "node:assert/strict";
import binarySearch from "../backend/binsearch.js";

test("returns left when the predicate is true everywhere", () => {
    assert.equal(binarySearch(0, 10, () => true), 0);
});

test("returns right when the predicate is false everywhere", () => {
    assert.equal(binarySearch(0, 10, () => false), 10);
});

test("returns the first index where the predicate becomes true", () => {
    for (let pivot = 0; pivot <= 10; pivot++) {
        assert.equal(binarySearch(0, 10, (x) => x >= pivot), pivot);
    }
});

test("works on the rating range the calculator uses", () => {
    // rankToRating() searches [2, 6000]; the answer must be the last value
    // for which seed < rank, i.e. one below the first satisfying index.
    const firstTrue = binarySearch(2, 6000, (r) => r >= 4321);
    assert.equal(firstTrue, 4321);
});

test("rejects an inverted range", () => {
    assert.throws(() => binarySearch(10, 0, () => true), /must be <=/);
});

test("empty range returns left without calling the predicate", () => {
    let calls = 0;
    const result = binarySearch(7, 7, () => {
        calls++;
        return true;
    });
    assert.equal(result, 7);
    assert.equal(calls, 0);
});
