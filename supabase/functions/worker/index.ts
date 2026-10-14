// Carrot on Cloud — worker (pre-warm cron; replaces the EC2 5-minute cron)
// Discovers active/recently-ended CF contests and recomputes predictions when
// the 5-minute cache TTL expires, so no user ever waits for a cold compute.
// Triggered by pg_cron + pg_net with the x-worker-secret header.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false,
  max: 3,
  idle_timeout: 20,
  connect_timeout: 10,
});

const CF_API = "https://codeforces.com/api";
const DEFAULT_RATING = 1400;
const BATCH_SIZE = 1000;

async function assertSecret(req: Request): Promise<boolean> {
  const provided = req.headers.get("x-worker-secret") ?? "";
  const rows = await sql`select value from app_secrets where key = 'worker_secret'`;
  const expected = rows[0]?.value;
  return !!expected && provided === expected;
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

// ── FFT pipeline (same port as functions/contest) ──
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
    if (resLen > n) throw new Error(`resLen ${resLen} > n ${n}`);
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
const RATING_RANGE_LEN = MAX_RATING_LIMIT - MIN_RATING_LIMIT;
const ELO_OFFSET = RATING_RANGE_LEN;
const RATING_OFFSET = -MIN_RATING_LIMIT;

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
    for (const c of this.contestants) counts[c.effectiveRating + RATING_OFFSET] += 1;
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

async function getContestPredictions(contestId: number) {
  const standings = await cfJson(`contest.standings?contestId=${contestId}`);
  const rows: any[] = standings?.rows ?? [];
  const phase: string = standings?.contest?.phase ?? "";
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

async function contestNeedsRefresh(contestId: number): Promise<boolean> {
  const rows = await sql`select max(updated_at) as last_update from contest_results where contest_id = ${contestId}`;
  const lastUpdate = rows[0]?.last_update;
  if (!lastUpdate) return true;
  const diffMs = Date.now() - new Date(lastUpdate).getTime();
  return 5 * 60 * 1000 < diffMs && diffMs <= 10 * 60 * 60 * 1000;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405 });
  }
  try {
    if (!(await assertSecret(req))) {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }

    // Discover contests worth pre-warming: running now, or ended within 10h
    // (matches the 10-hour refresh window in contestNeedsRefresh).
    const list = await cfJson("contest.list?gym=false");
    const nowSec = Date.now() / 1000;
    const candidates = (list as any[])
      .filter((c) => {
        const phase = c.phase;
        const started = (c.startTimeSeconds ?? 0) <= nowSec;
        const endedRecently = (c.endTimeSeconds ?? 0) > nowSec - 10 * 3600;
        return (
          (phase === "RUNNING" && started) ||
          ((phase === "SYSTEM_TEST" || phase === "FINISHED") && endedRecently)
        );
      })
      .slice(0, 2); // wall-clock safety: at most 2 contests per 5-min tick

    const processed: Record<string, number | string> = {};
    for (const c of candidates) {
      const id = c.id;
      try {
        if (await contestNeedsRefresh(id)) {
          const count = await pushContestData(id);
          processed[id] = count;
          console.log(`worker: contest ${id} computed (${count} rows)`);
        } else {
          processed[id] = "cached";
        }
      } catch (e) {
        processed[id] = `error: ${e instanceof Error ? e.message : String(e)}`;
        console.error(`worker: contest ${id} failed`, e);
      }
    }

    return new Response(
      JSON.stringify({ status: "ok", candidates: candidates.map((c) => c.id), processed }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (e) {
    console.error("worker error:", e);
    return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500 });
  }
});
