import test from "node:test";
import assert from "node:assert/strict";

import { waitForLock, DEFAULT_LOCK_TRIES } from "../backend/db/lock-wait.js";

/** A redis stand-in that reports "held" for the first `releaseAfter` polls. */
function fakeRedis(releaseAfter) {
    let polls = 0;
    return {
        polls: () => polls,
        async get() {
            polls++;
            return polls > releaseAfter ? null : "1";
        },
    };
}

/** Records sleeps instead of waiting. */
function fakeSleep() {
    const calls = [];
    const fn = async (ms) => {
        calls.push(ms);
    };
    fn.calls = calls;
    return fn;
}

test("returns true immediately when the lock is already free", async () => {
    const redis = fakeRedis(0);
    const sleep = fakeSleep();
    const released = await waitForLock(redis, "lock:contest:1", { sleep });
    assert.equal(released, true);
    assert.equal(redis.polls(), 1);
    assert.deepEqual(sleep.calls, []);
});

test("returns true once the holder releases, without using the whole budget", async () => {
    const redis = fakeRedis(3);
    const sleep = fakeSleep();
    const released = await waitForLock(redis, "lock:contest:1", { sleep });
    assert.equal(released, true);
    assert.equal(redis.polls(), 4);
    assert.deepEqual(sleep.calls, [1000, 1000, 1000]);
});

test("gives up after the poll budget instead of hanging forever", async () => {
    const redis = fakeRedis(Infinity);
    const sleep = fakeSleep();
    const started = Date.now();
    const released = await waitForLock(redis, "lock:contest:1", { tries: 5, sleep });
    assert.equal(released, false);
    assert.equal(redis.polls(), 6); // 5 polls in the loop + 1 final check
    assert.deepEqual(sleep.calls, [1000, 1000, 1000, 1000]);
    assert.ok(Date.now() - started < 100, "must not block on real time");
});

test("the default budget is bounded", async () => {
    assert.ok(Number.isFinite(DEFAULT_LOCK_TRIES));
    assert.ok(DEFAULT_LOCK_TRIES <= 60, "a request must not wait more than ~60 polls");
});
