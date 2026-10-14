// Carrot on Cloud — rating sync (replaces ru.js + ruRunner.sh EC2 daily cron)
// Pulls Codeforces user.ratedList into rating_table so live-contest predictions
// resolve current ratings. Triggered daily by pg_cron + pg_net with the worker secret.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false,
  max: 3,
  idle_timeout: 20,
  connect_timeout: 10,
});

const BATCH_SIZE = 5000; // same as ru.js

async function assertSecret(req: Request): Promise<boolean> {
  const provided = req.headers.get("x-worker-secret") ?? "";
  const rows = await sql`select value from app_secrets where key = 'worker_secret'`;
  const expected = rows[0]?.value;
  return !!expected && provided === expected;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405 });
  }
  try {
    if (!(await assertSecret(req))) {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }

    const res = await fetch(
      "https://codeforces.com/api/user.ratedList?activeOnly=false",
      { headers: { "User-Agent": "carrot-on-cloud" }, signal: AbortSignal.timeout(90_000) }
    );
    const data = await res.json();
    if (!data || data.status !== "OK") {
      throw new Error(`CF user.ratedList: ${data?.comment ?? "FAILED"}`);
    }

    // Compact immediately to halve memory before batching.
    const users: [string, number][] = (data.result as any[]).map((u) => [u.handle, u.rating]);
    let inserted = 0;

    for (let i = 0; i < users.length; i += BATCH_SIZE) {
      const batch = users.slice(i, Math.min(users.length, i + BATCH_SIZE));
      const rows = batch.map(([handle, rating]) => ({ handle, rating }));
      await sql`
        insert into rating_table ${sql(rows)}
        on conflict (handle) do update set rating = excluded.rating, updated_at = now()
      `;
      inserted += batch.length;
    }

    console.log(`rating-sync: ${inserted} users upserted`);
    return new Response(
      JSON.stringify({ status: "ok", users: inserted }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (e) {
    console.error("rating-sync error:", e);
    return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500 });
  }
});
