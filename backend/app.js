import express from "express";
import cors from "cors";

/**
 * Builds the HTTP app.
 *
 * The data layer is injected rather than imported so the routes can be tested
 * without MySQL or Redis (see test/app.test.js); backend/master.js passes the
 * real `queryContestResults`.
 *
 * @param {{queryContestResults: (contestId: number|string, userList: string[]) => Promise<object[]>}} deps
 */
export default function createApp({ queryContestResults }) {
    const app = express();

    app.use(cors());
    app.use(express.json());

    app.get("/", (req, res) => {
        res.status(200).json({
            status: "ok",
            message: "Server is working",
        });
    });

    app.post("/contest", async (req, res) => {
        const body = req.body ?? {};
        const contestId = body.contestId;
        // The extension scrapes the handles visible on the ranklist page and posts
        // them here; anything missing or malformed is treated as an empty request.
        const userList = Array.isArray(body.userList)
            ? body.userList.map((handle) => String(handle).trim())
            : [];

        try {
            res.json(await queryContestResults(contestId, userList));
        } catch (error) {
            res.status(500).json({ error: "Internal server error" });
        }
    });

    return app;
}
