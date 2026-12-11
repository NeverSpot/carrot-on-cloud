import "dotenv/config";
import createApp from "./app.js";
import {queryContestResults} from "./db/db.js";

// The only place the real data layer meets the HTTP surface. Tests build the
// same app with a fake query, so the routes are covered without MySQL or Redis.
const app = createApp({queryContestResults});

app.listen(3000, () => {
    console.log("Carrot on Cloud listening on port 3000");
});

