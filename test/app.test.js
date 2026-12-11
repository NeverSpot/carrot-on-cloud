import test from "node:test";
import assert from "node:assert/strict";
import createApp from "../backend/app.js";

/** Boots the app on an ephemeral port and returns its base URL plus a closer. */
async function startApp(queryContestResults) {
    const app = createApp({ queryContestResults });
    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    return {
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

test("GET / reports healthy", async () => {
    const { base, close } = await startApp(async () => []);
    try {
        const res = await fetch(`${base}/`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { status: "ok", message: "Server is working" });
    } finally {
        await close();
    }
});

test("POST /contest forwards the id and trimmed handles to the data layer", async () => {
    const seen = [];
    const { base, close } = await startApp(async (contestId, userList) => {
        seen.push({ contestId, userList });
        return [{ handle: "alice", delta: 12, performance: 1832 }];
    });
    try {
        const res = await fetch(`${base}/contest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contestId: 2176, userList: [" alice ", "bob\n"] }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), [
            { handle: "alice", delta: 12, performance: 1832 },
        ]);
        assert.deepEqual(seen, [{ contestId: 2176, userList: ["alice", "bob"] }]);
    } finally {
        await close();
    }
});

test("POST /contest returns an OpenAI-style 500 envelope when the data layer throws", async () => {
    const { base, close } = await startApp(async () => {
        throw new Error("mysql is down");
    });
    try {
        const res = await fetch(`${base}/contest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contestId: 1, userList: ["alice"] }),
        });
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), { error: "Internal server error" });
    } finally {
        await close();
    }
});

test("POST /contest tolerates a body without userList", async () => {
    const { base, close } = await startApp(async (contestId, userList) => [{ contestId, count: userList.length }]);
    try {
        const res = await fetch(`${base}/contest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contestId: 99 }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), [{ contestId: 99, count: 0 }]);
    } finally {
        await close();
    }
});

test("CORS is open, which is what the extension needs today", async () => {
    const { base, close } = await startApp(async () => []);
    try {
        // `cors()` with no options sends `*`. Recorded here so a future tightening
        // to https://codeforces.com shows up as a test change, not a surprise.
        const res = await fetch(`${base}/`, {
            headers: { Origin: "https://codeforces.com" },
        });
        assert.equal(res.headers.get("access-control-allow-origin"), "*");

        const preflight = await fetch(`${base}/contest`, {
            method: "OPTIONS",
            headers: {
                Origin: "https://codeforces.com",
                "Access-Control-Request-Method": "POST",
            },
        });
        assert.ok(preflight.status < 400, `preflight status ${preflight.status}`);
        assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    } finally {
        await close();
    }
});
