/**
 * Bounded wait for a Redis lock to be released.
 *
 * The lock in `db.js` is taken with `SET NX PX 120000`, so it expires on its own,
 * but a waiter polls it in a loop. An unbounded loop never returns if the holder
 * dies between writing and releasing, or if Redis stops answering: the request
 * hangs until the client gives up. This caps the wait so a request always ends -
 * either because the lock was released, or because the poll budget ran out and
 * the caller serves whatever MySQL already has.
 */

export const DEFAULT_LOCK_TRIES = 60;
export const DEFAULT_POLL_MS = 1000;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{get: (key: string) => Promise<string|null>}} redis
 * @param {string} key
 * @param {{tries?: number, pollMs?: number, sleep?: (ms: number) => Promise<void>}} [options]
 * @returns {Promise<boolean>} true if the lock was released, false if the budget ran out
 */
export async function waitForLock(redis, key, options = {}) {
    const tries = options.tries ?? DEFAULT_LOCK_TRIES;
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    const sleep = options.sleep ?? realSleep;

    for (let attempt = 1; attempt <= tries; attempt++) {
        const held = (await redis.get(key)) === "1";
        if (!held) {
            return true;
        }
        if (attempt < tries) {
            await sleep(pollMs);
        }
    }

    // One last look: the holder may have released between the final poll and now.
    return (await redis.get(key)) !== "1";
}
