// Carrot on Cloud — contest API (Supabase Edge Function port of backend/master.js + db/db.js + cal.js)
// Original: Node.js/Express on AWS EC2 + RDS MySQL + Redis. This port keeps the exact same
// semantics: lazy compute + lock + 5-minute cache TTL + 10-hour refresh window.
// Port fixes (documented): module-level contestants array bug, N+1 rating lookups,
// Redis lock -> atomic contest_jobs row claim with TTL, VARCHAR metrics -> int columns.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false, // transaction pooler
  max: 3,
  idle_timeout: 20,
  connect_timeout: 10,
});

const CF_API = "https://codeforces.com/api";
const DEFAULT_RATING = 1400;
const BATCH_SIZE = 1000;          // same as original pushContestData
const LOCK_TTL_MS = 3 * 60 * 1000; // original Redis lock was PX 2 min; 3 min with margin
const WAIT_BUDGET_MS = 45 * 1000;
const ALLOWED_ORIGIN = "https://codeforces.com";

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

async function cfJson(path: string): Promise<any> {
  const res = await fetch(`${CF_API}/${path}`, {
    headers: { "User-Agent": "carrot-on-cloud" },
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json();
  if (!data || data.status !== "OK") {
    throw new Error(`CF API ${path}: ${data?.comment ?? "FAILED"}`);
  }
  return data.result;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────────────────────────────────────────────────────────
// FFT rating calculation — verbatim port of backend/conv.js, binsearch.js, cal.js
// (adapted from TLE by cheran-senthil/algmyr, based on Mike Mirzayanov's code,
//  originally reverse-engineered in the Carrot extension by meooow25)
// ─────────────────────────────────────────────────────────────────────────────
class FFTConv {
  n: number;
  wr: number[] = [];
  wi: number[] = [];
  rev: number[] = [];

  constructor(n: number) {
    let k = 1;
    while ((1 << k) < n) k++;
    this.n = 1 << k;
    const n2 = this.n >> 1;
    const ang = (2 * Math.PI) / this.n;
    for (let i = 0; i < n2; i++) {
      this.wr[i] = Math.cos(i * ang);
      this.wi[i] = Math.sin(i * ang);
    }
    this.rev = [0];
    for (let i = 1; i < this.n; i++) {
      this.rev[i] = (this.rev[i >> 1] >> 1) | ((i & 1) << (k - 1));
    }
  }

  reverse(a: number[]) {
    for (let i = 1; i < this.n; i++) {
      if (i < this.rev[i]) {
        const tmp = a[i];
        a[i] = a[this.rev[i]];
        a[this.rev[i]] = tmp;
      }
    }
  }

  transform(ar: number[], ai: number[]) {
    this.reverse(ar);
    this.reverse(ai);
    const wr = this.wr, wi = this.wi;
    for (let len = 2; len <= this.n; len <<= 1) {
      const half = len >> 1;
      const diff = this.n / len;
      for (let i = 0; i < this.n; i += len) {
        let pw = 0;
        for (let j = i; j < i + half; j++) {
          const k = j + half;
          const vr = ar[k] * wr[pw] - ai[k] * wi[pw];
          const vi = ar[k] * wi[pw] + ai[k] * wr[pw];
          ar[k] = ar[j] - vr;
          ai[k] = ai[j] - vi;
          ar[j] += vr;
          ai[j] += vi;
          pw += diff;
        }
      }
    }
  }

  convolve(a: number[], b: number[]): number[] {
    if (a.length === 0 || b.length === 0) return [];
    const n = this.n;
    const resLen = a.length + b.length - 1;
    if (resLen > n) {
      throw new Error(`a.length + b.length - 1 = ${resLen}, expected <= ${n}`);
    }
    const cr: number[] = new Array(n).fill(0);
    const ci: number[] = new Array(n).fill(0);
    cr.splice(0, a.length, ...a);
    ci.splice(0, b.length, ...b);
    this.transform(cr, ci);

    cr[0] = 4 * cr[0] * ci[0];
    ci[0] = 0;
    for (let i = 1, j = n - 1; i <= j; i++, j--) {
      const ar = cr[i] + cr[j];
      const ai = ci[i] - ci[j];
      const br = ci[j] + ci[i];
      const bi = cr[j] - cr[i];
      cr[i] = ar * br - ai * bi;
      ci[i] = ar * bi + ai * br;
      cr[j] = cr[i];
      ci[j] = -ci[i];
    }

    this.transform(cr, ci);
    const res: number[] = [];
    res[0] = cr[0] / (4 * n);
    for (let i = 1, j = n - 1; i <= j; i++, j--) {
      res[i] = cr[j] / (4 * n);
      res[j] = cr[i] / (4 * n);
    }
    res.splice(resLen);
    return res;
  }
}

function binarySearch(left: number, right: number, predicate: (x: number) => boolean): number {
  if (left > right) throw new Error(`left ${left} must be <= right ${right}`);
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (predicate(mid)) right = mid;
    else left = mid + 1;
  }
  return left;
}

const MAX_RATING_LIMIT = 6000;
const MIN_RATING_LIMIT = -500;
const RATING_RANGE_LEN = MAX_RATING_LIMIT - MIN_RATING_LIMIT; // 6500
const ELO_OFFSET = RATING_RANGE_LEN;
const RATING_OFFSET = -MIN_RATING_LIMIT; // 500

const ELO_WIN_PROB = new Array<number>(2 * RATING_RANGE_LEN + 1);
for (let i = -RATING_RANGE_LEN; i <= RATING_RANGE_LEN; i++) {
  ELO_WIN_PROB[i + ELO_OFFSET] = 1 / (1 + Math.pow(10, i / 400));
}
const fftConv = new FFTConv(ELO_WIN_PROB.length + RATING_RANGE_LEN - 1);

class Contestant {
  handle: string;
  points: number;
  penalty: number;
  rating: number | null;
  effectiveRating: number;
  rank: number | null = null;
  delta: number | null = null;
  performance: number | null = null;

  constructor(handle: string, points: number, penalty: number, rating: number | null) {
    this.handle = handle;
    this.points = points;
    this.penalty = penalty;
    this.rating = rating;
    this.effectiveRating = rating == null ? DEFAULT_RATING : rating;
  }
}

class RatingCalculator {
  contestants: Contestant[];
  seed: number[] | null = null;
  adjustment = 0;

  constructor(contestants: Contestant[]) {
    this.contestants = contestants;
  }

  calculateDeltas(calcPerfs = false) {
    this.calcSeed();
    this.reassignRanks();
    this.calcDeltas();
    this.adjustDeltas();
    if (calcPerfs) this.calcPerfs();
  }

  calcSeed() {
    const counts: number[] = new Array(RATING_RANGE_LEN).fill(0);
    for (const c of this.contestants) {
      counts[c.effectiveRating + RATING_OFFSET] += 1;
    }
    this.seed = fftConv.convolve(ELO_WIN_PROB, counts);
    for (let i = 0; i < this.seed.length; i++) this.seed[i] += 1;
  }

  getSeed(r: number, exclude: number): number {
    return this.seed![r + ELO_OFFSET + RATING_OFFSET] - ELO_WIN_PROB[r - exclude + ELO_OFFSET];
  }

  reassignRanks() {
    this.contestants.sort((a, b) =>
      a.points !== b.points ? b.points - a.points : a.penalty - b.penalty
    );
    let lastPoints: number | undefined, lastPenalty: number | undefined, rank = 0;
    for (let i = this.contestants.length - 1; i >= 0; i--) {
      const c = this.contestants[i];
      if (c.points !== lastPoints || c.penalty !== lastPenalty) {
        lastPoints = c.points;
        lastPenalty = c.penalty;
        rank = i + 1;
      }
      c.rank = rank;
    }
  }

  calcDelta(contestant: Contestant, assumedRating: number): number {
    const c = contestant;
    const seed = this.getSeed(assumedRating, c.effectiveRating);
    const midRank = Math.sqrt(c.rank! * seed);
    const needRating = this.rankToRating(midRank, c.effectiveRating);
    return Math.trunc((needRating - assumedRating) / 2);
  }

  calcDeltas() {
    for (const c of this.contestants) c.delta = this.calcDelta(c, c.effectiveRating);
  }

  rankToRating(rank: number, selfRating: number): number {
    return binarySearch(2, MAX_RATING_LIMIT, (rating) => this.getSeed(rating, selfRating) < rank) - 1;
  }

  adjustDeltas() {
    this.contestants.sort((a, b) => b.effectiveRating - a.effectiveRating);
    const n = this.contestants.length;
    {
      const deltaSum = this.contestants.reduce((a, b) => a + b.delta!, 0);
      const inc = Math.trunc(-deltaSum / n) - 1;
      this.adjustment = inc;
      for (const c of this.contestants) c.delta! += inc;
    }
    {
      const zeroSumCount = Math.min(4 * Math.round(Math.sqrt(n)), n);
      const deltaSum = this.contestants.slice(0, zeroSumCount).reduce((a, b) => a + b.delta!, 0);
      const inc = Math.min(Math.max(Math.trunc(-deltaSum / zeroSumCount), -10), 0);
      this.adjustment += inc;
      for (const c of this.contestants) c.delta! += inc;
    }
  }

  calcPerfs() {
    for (const c of this.contestants) {
      c.performance = binarySearch(
        MIN_RATING_LIMIT, MAX_RATING_LIMIT,
        (assumedRating) => this.calcDelta(c, assumedRating) + this.adjustment <= 0
      );
    }
  }
}

function predict(contestants: Contestant[], calcPerfs: boolean) {
  new RatingCalculator(contestants).calculateDeltas(calcPerfs);
  return contestants.map((c) => ({
    handle: c.handle,
    rating: c.rating,
    delta: c.delta,
    performance: c.performance,
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Data pipeline — port of cal.js getUser/getDateForContest
// ─────────────────────────────────────────────────────────────────────────────
async function getContestPredictions(contestId: number) {
  const standings = await cfJson(`contest.standings?contestId=${contestId}`);
  const rows: any[] = standings?.rows ?? [];
  const phase: string = standings?.contest?.phase ?? "";
  // FIX: contestants were a module-level array in cal.js (stale state across calls)
  const contestants = rows.map((r: any) =>
    new Contestant(r?.party?.members?.[0]?.handle ?? "?", r.points, r.penalty, null)
  );

  if (phase === "FINISHED") {
    const changes = await cfJson(`contest.ratingChanges?contestId=${contestId}`);
    const rating: Record<string, number> = {};
    for (const u of changes) {
      let r = u.oldRating;
      if (typeof r !== "number" || r === 0) r = DEFAULT_RATING;
      rating[u.handle] = r;
    }
    for (const c of contestants) {
      c.rating = rating[c.handle] ?? null;
      c.effectiveRating = c.rating == null ? DEFAULT_RATING : c.rating;
    }
  } else {
    // Live contest: current ratings from rating_table.
    // FIX: original did one SELECT per user (N+1); this is one batched query per 5K.
    const handles = contestants.map((c) => c.handle);
    const found: Record<string, number> = {};
    for (let i = 0; i < handles.length; i += 5000) {
      const chunk = handles.slice(i, i + 5000);
      const dbRows = await sql`select handle, rating from rating_table where handle in ${sql(chunk)}`;
      for (const r of dbRows) found[r.handle] = r.rating;
    }
    for (const c of contestants) {
      c.rating = found[c.handle] ?? null;
      c.effectiveRating = c.rating == null ? DEFAULT_RATING : c.rating;
    }
  }

  return predict(contestants, true);
}

async function pushContestData(contestId: number): Promise<number> {
  const data = await getContestPredictions(contestId);
  for (let i = 0; i < data.length; i += BATCH_SIZE) {
    const batch = data.slice(i, Math.min(data.length, i + BATCH_SIZE));
    const rows = batch.map((u: any) => ({
      contest_id: contestId,
      handle: u.handle,
      performance: u.performance ?? null,
      delta: u.delta ?? null,
      rating: u.rating ?? null,
    }));
    await sql`
      insert into contest_results ${sql(rows)}
      on conflict (contest_id, handle) do update set
        performance = excluded.performance,
        delta = excluded.delta,
        rating = excluded.rating,
        updated_at = now()
    `;
  }
  return data.length;
}

// ─────────────────────────────────────────────────────────────────────────────
// Query path — port of db.js contestNeedsRefresh + lock + queryContestResults
// ─────────────────────────────────────────────────────────────────────────────
async function contestNeedsRefresh(contestId: number): Promise<boolean> {
  const rows = await sql`select max(updated_at) as last_update from contest_results where contest_id = ${contestId}`;
  const lastUpdate = rows[0]?.last_update;
  if (!lastUpdate) return true;
  const diffMs = Date.now() - new Date(lastUpdate).getTime();
  return 5 * 60 * 1000 < diffMs && diffMs <= 10 * 60 * 60 * 1000;
}

// Atomic job claim with TTL — replaces Redis SET NX PX (same semantics:
// lock expiry acts as automatic recovery, writes are idempotent).
async function claimJob(contestId: number): Promise<boolean> {
  const rows = await sql`
    insert into contest_jobs (contest_id, status, locked_at)
    values (${contestId}, 'processing', now())
    on conflict (contest_id) do update
      set status = 'processing', locked_at = now()
      where contest_jobs.status is distinct from 'processing'
         or contest_jobs.locked_at < now() - interval '3 minutes'
    returning contest_id
  `;
  return rows.length > 0;
}

async function markJobDone(contestId: number) {
  await sql`update contest_jobs set status = 'done', updated_at = now() where contest_id = ${contestId}`;
}

async function queryContestResults(contestId: number, userList: string[]) {
  if (!userList || userList.length === 0) return [];

  if (await contestNeedsRefresh(contestId)) {
    if (await claimJob(contestId)) {
      try {
        await pushContestData(contestId);
      } finally {
        await markJobDone(contestId);
      }
    } else {
      // Someone else is computing — poll like the original Redis lock loop.
      const start = Date.now();
      while (Date.now() - start < WAIT_BUDGET_MS) {
        await sleep(3000);
        const rows = await sql`select status, locked_at from contest_jobs where contest_id = ${contestId}`;
        const job = rows[0];
        if (!job || job.status !== "processing") break;
        if (Date.now() - new Date(job.locked_at).getTime() > LOCK_TTL_MS) break;
      }
    }
  }

  const rows = await sql`
    select handle, contest_id, performance, delta, rating
    from contest_results
    where contest_id = ${contestId} and handle in ${sql(userList)}
  `;
  return rows.map((r: any) => ({
    handle: r.handle,
    contest_id: r.contest_id,
    performance: r.performance,
    delta: r.delta,
    rating: r.rating,
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP handler — port of backend/master.js
// ─────────────────────────────────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  const c = corsHeaders(req);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: c });
  }

  if (req.method === "GET") {
    return new Response(
      JSON.stringify({ status: "ok", message: "Server is working" }),
      { status: 200, headers: { ...c, "Content-Type": "application/json" } }
    );
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...c, "Content-Type": "application/json" },
    });
  }

  try {
    const body = await req.json();
    const contestId = Number(body?.contestId);
    const userList: string[] = Array.isArray(body?.userList)
      ? body.userList.map((u: any) => String(u).trim())
      : [];

    if (!Number.isInteger(contestId) || contestId <= 0) {
      return new Response(JSON.stringify({ error: "Invalid contestId" }), {
        status: 400,
        headers: { ...c, "Content-Type": "application/json" },
      });
    }

    const data = await queryContestResults(contestId, userList);
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { ...c, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("contest error:", err);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...c, "Content-Type": "application/json" },
    });
  }
});
