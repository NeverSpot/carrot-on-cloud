import express from "express";
import cors from "cors";

const CORS_OPTIONS = {
  origin: "https://codeforces.com",
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type"],
};

/**
 * Builds the HTTP surface of the Carrot backend.
 *
 * The data layer is injected so the routes can be exercised without MySQL or
 * Redis: `master.js` passes the real query, tests pass a fake.
 *
 * @param {{ queryContestResults: (contestId: number, userList: string[]) => Promise<object[]> }} deps
 */
export default function createApp({ queryContestResults }) {
  const app = express();

  app.use(cors(CORS_OPTIONS));
  app.options("/contest", cors(CORS_OPTIONS));
  app.use(express.json());

  app.get("/", (req, res) => {
    res.status(200).json({
      status: "ok",
      message: "Server is working",
    });
  });

  app.post("/contest", async (req, res) => {
    let { contestId, userList } = req.body ?? {};
    if (!Array.isArray(userList)) {
      userList = [];
    }
    userList = userList.map((u) => String(u).trim());

    try {
      const data = await queryContestResults(contestId, userList);
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: "Internal server error" });
    }
  });

  return app;
}
