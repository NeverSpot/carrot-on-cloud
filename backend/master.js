import "dotenv/config";
import createApp from "./app.js";
import { queryContestResults } from "./db/db.js";

const app = createApp({ queryContestResults });

app.listen(3000, () => console.log("Carrot backend listening on :3000"));

