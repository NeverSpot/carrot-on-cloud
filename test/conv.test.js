import test from "node:test";
import assert from "node:assert/strict";
import FFTConv from "../backend/conv.js";

/** Reference implementation: O(n*m) convolution. */
function naiveConvolve(a, b) {
    const out = new Array(a.length + b.length - 1).fill(0);
    for (let i = 0; i < a.length; i++) {
        for (let j = 0; j < b.length; j++) {
            out[i + j] += a[i] * b[j];
        }
    }
    return out;
}

/** Deterministic PRNG so a failure is always reproducible. */
function mulberry32(seed) {
    return function () {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function assertCloseArray(actual, expected, eps = 1e-9) {
    assert.equal(actual.length, expected.length, "result length");
    for (let i = 0; i < expected.length; i++) {
        assert.ok(
            Math.abs(actual[i] - expected[i]) <= eps,
            `index ${i}: got ${actual[i]}, expected ${expected[i]}`
        );
    }
}

test("convolve reproduces the documented example", () => {
    const conv = new FFTConv(8);
    const res = conv.convolve([0.125, 0.25, 0.5], [4, 3, 2, 1]);
    assertCloseArray(res, [0.5, 1.375, 3, 2.125, 1.25, 0.5]);
});

test("convolve matches the naive O(n*m) reference on random inputs", () => {
    const rand = mulberry32(20260101);
    for (let caseNo = 0; caseNo < 20; caseNo++) {
        const lenA = 1 + Math.floor(rand() * 40);
        const lenB = 1 + Math.floor(rand() * 40);
        const a = Array.from({ length: lenA }, () => Math.floor(rand() * 2000) - 1000);
        const b = Array.from({ length: lenB }, () => Math.floor(rand() * 2000) - 1000);
        const conv = new FFTConv(a.length + b.length - 1);
        // FFT round-trip error grows with the magnitude of the operands.
        assertCloseArray(conv.convolve(a, b), naiveConvolve(a, b), 1e-6);
    }
});

test("convolve of a histogram with the win-probability kernel keeps total mass", () => {
    // Rating histograms are non-negative integers; the convolution of a kernel
    // that sums to S with a histogram of N ones must sum to N * S.
    const kernel = [0.25, 0.5, 0.75, 1, 0.75, 0.5, 0.25];
    const hist = [1, 0, 0, 1, 0, 0, 1];
    const conv = new FFTConv(kernel.length + hist.length - 1);
    const sum = conv.convolve(kernel, hist).reduce((acc, v) => acc + v, 0);
    const kernelSum = kernel.reduce((acc, v) => acc + v, 0);
    assert.ok(Math.abs(sum - 3 * kernelSum) < 1e-9, `mass ${sum}`);
});

test("convolve returns an empty array when either operand is empty", () => {
    const conv = new FFTConv(8);
    assert.deepEqual(conv.convolve([], [1, 2, 3]), []);
    assert.deepEqual(conv.convolve([1, 2, 3], []), []);
});

test("convolve rejects inputs longer than the transform size", () => {
    const conv = new FFTConv(4); // rounds up to n = 4
    assert.equal(conv.n, 4);
    assert.throws(
        () => conv.convolve([1, 2, 3], [1, 2, 3]),
        /expected <= 4/
    );
});

test("transform size rounds up to the next power of two", () => {
    assert.equal(new FFTConv(1).n, 2); // k starts at 1, so n = 2 is the floor
    assert.equal(new FFTConv(2).n, 2);
    assert.equal(new FFTConv(5).n, 8);
    assert.equal(new FFTConv(8).n, 8);
    assert.equal(new FFTConv(9).n, 16);
});
