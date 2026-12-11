/**
 * Benchmarks the rating pipeline against the naive O(N^2) formulation.
 *
 * Run with: node bench/rating.bench.js
 *
 * The FFT path convolves the whole rating histogram with the Elo kernel once
 * per contest, so its cost depends on the rating range (13,001 buckets) and not
 * on the number of contestants. The naive path sums the win probability against
 * every other contestant for every lookup, which is O(N) per contestant.
 */
process.env.NODE_ENV = "test";

const { Contestant, RatingCalculator } = await import("../backend/cal.js");

const DEFAULT_RATING = 1400;

function makeContestants(n) {
    // Deterministic pseudo-contest: score falls off with index, ratings are spread
    // over the real Codeforces range.
    const rows = new Array(n);
    for (let i = 0; i < n; i++) {
        const points = Math.max(0, 5000 - Math.floor((i * 5000) / n) + ((i * 31) % 97));
        const penalty = (i * 104729) % 900;
        const rating = i % 17 === 0 ? null : 800 + ((i * 37) % 2700);
        rows[i] = new Contestant(`u${i}`, points, penalty, rating);
    }
    return rows;
}

/** Same algorithm, but seeds computed by direct pairwise summation. */
class NaiveRatingCalculator extends RatingCalculator {
    calcSeed() {
        this._ratings = new Float64Array(this.contestants.length);
        for (let i = 0; i < this.contestants.length; i++) {
            this._ratings[i] = this.contestants[i].effectiveRating;
        }
    }

    getSeed(r, exclude) {
        let seed = 1;
        const ratings = this._ratings;
        for (let i = 0; i < ratings.length; i++) {
            seed += 1 / (1 + Math.pow(10, (ratings[i] - r) / 400));
        }
        // remove the contestant being evaluated, then re-add at the assumed rating
        seed -= 1 / (1 + Math.pow(10, (exclude - r) / 400));
        return seed;
    }
}

function time(fn) {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function bench(Calculator, n, calcPerfs, runs = 3) {
    const times = [];
    for (let r = 0; r < runs; r++) {
        const contestants = makeContestants(n);
        times.push(time(() => new Calculator(contestants).calculateDeltas(calcPerfs)));
    }
    return { ms: median(times), min: Math.min(...times) };
}

console.log(`node ${process.version} | ${process.platform} ${process.arch}`);
console.log(`contestants | FFT deltas+perfs | FFT deltas | naive deltas | naive deltas+perfs | speedup (deltas)`);
console.log("---");

const sizes = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n) && n > 0);
const defaultSizes = [1000, 5000, 10000, 40000];
for (const n of sizes.length ? sizes : defaultSizes) {
    // Warm up the JIT and the FFT precomputation.
    bench(RatingCalculator, Math.min(n, 2000), true, 1);

    const fftFull = bench(RatingCalculator, n, true);
    const fftDeltas = bench(RatingCalculator, n, false);
    // The pairwise seed is O(N^2): past 10k it runs for minutes, so cap it.
    const naiveDeltas = n <= 10000 ? bench(NaiveRatingCalculator, n, false, 1) : null;
    // Perf recalculation is a binary search over the rating range: with a naive
    // seed that is ~13 * N^2 instead of ~13 * N * log(R), so cap it.
    const naiveFull = n <= 5000 ? bench(NaiveRatingCalculator, n, true, 1) : null;

    console.log(
        [
            String(n).padEnd(11),
            `${fftFull.ms.toFixed(1)} ms`.padEnd(17),
            `${fftDeltas.ms.toFixed(1)} ms`.padEnd(11),
            `${naiveDeltas ? naiveDeltas.ms.toFixed(1) + " ms" : "n/a"}`.padEnd(13),
            `${naiveFull ? naiveFull.ms.toFixed(1) + " ms" : "n/a"}`.padEnd(18),
            naiveDeltas && fftDeltas.ms > 0
                ? `${(naiveDeltas.ms / Math.max(fftDeltas.ms, 0.001)).toFixed(1)}x`
                : "-",
        ].join(" | ")
    );
}
