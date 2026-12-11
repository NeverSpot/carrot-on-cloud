# Carrot on Cloud

Carrot on Cloud centralizes Codeforces rating prediction: one calculate-once pipeline per contest, and every client downloads only the rows for the handles it actually displays. On contest 1999 that is **13,245,298 bytes of standings turned into a 12,157-byte response** for a 100-handle page.

A high-performance, cloud-native system that revolutionizes how Codeforces participants view real-time performance data and rating changes during contests.

> **Credits**: Rating calculation algorithm reverse-engineered from the excellent [Carrot extension](https://github.com/meooow25/carrot) by meooow25.

## 📊 The Problem with Existing Solutions

Traditional rating prediction tools like the original Carrot extension suffer from critical scalability issues:

### Client-Side Architecture Issues
In the original Carrot implementation:
- **Every user fetches complete contest data** directly from Codeforces API on every page refresh
- **Every user performs rating calculations** locally in their browser
- **No caching mechanism** - same data downloaded repeatedly by thousands of users

### The Scalability Crisis
Consider a typical Codeforces Div 4 contest with **~40,000 participants**:

| Metric | Original Carrot | Impact |
|--------|----------------|---------|
| **API Requests to CF** | 40,000 requests (one per user) | Massive server load on Codeforces |
| **Data Transfer** | one 13,245,298-byte standings download per user — **~530 GB** for 40,000 viewers | Extreme bandwidth, on Codeforces and on every client |
| **Client Computation** | Each user runs calculations independently | Browser performance degradation |
| **Refresh Cost** | Full re-download + re-calculation | Poor user experience |

**Real-world consequences:**
- Codeforces API gets hammered with redundant requests **during live contests**
- Users experience slow load times (10-30+ seconds)
- Browser tabs freeze during calculation
- CF servers face unnecessary load spikes during peak contest hours
- Multiple refreshes compound the problem exponentially

## 🏗️ System Architecture

### High-Level Architecture

![Contest processing flow](carrot.svg)

### High-Level Design
The system leverages cloud infrastructure to provide a scalable, reliable service:

- **Frontend**: Chrome Extension (Manifest V3) that injects performance metrics into Codeforces standings
- **Reverse Proxy**: Nginx handles HTTPS, SSL termination, and forwards to backend
- **Backend**: Node.js Express server on AWS EC2 for API management and orchestration
- **Database**: Amazon RDS (MySQL) for persistent storage of contest results
- **Cache & Locking**: Redis for distributed locks and concurrency control

### Deployment on AWS

#### Compute & Networking
- **AWS EC2**: Hosts the Node.js application
- **Elastic IP**: Provides static IPv4 address across instance restarts
- **DNS Configuration**: Custom subdomain mapped via A-record for clean API endpoints

#### Reverse Proxy & Security
- **Nginx** configured to:
  - Accept HTTPS requests on port 443
  - Handle SSL certificate management
  - Forward to Express app on localhost:3000
  - Shield backend from direct internet exposure

#### Database Layer
- **Amazon RDS (MySQL)**: Managed database service providing:
  - Automated backups and point-in-time recovery
  - Automatic patching and updates
  - High availability and performance isolation
  - Better scalability than EC2-hosted databases

---

## ✨ How Carrot on Cloud Solves This

**Carrot on Cloud** introduces a centralized backend that acts as an intelligent intermediary between users and Codeforces:

### Architectural Transformation

```
┌─────────────────────────────────────────────────────────────┐
│                    ORIGINAL CARROT                          │
├─────────────────────────────────────────────────────────────┤
│  User 1 → CF API (fetch 40K records) → Calculate locally    │
│  User 2 → CF API (fetch 40K records) → Calculate locally    │
│  User 3 → CF API (fetch 40K records) → Calculate locally    │
│  ...                                                        │
│  User 40K → CF API (fetch 40K records) → Calculate locally  │
│                                                             │
│  Result: 40,000 API calls × 40,000 records each             │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│                 CARROT ON CLOUD                             │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  Backend Server (every 5 min):                              │
│    └─→ CF API (fetch 40K records ONCE) → Calculate →        │
│         Cache in MySQL                                      │
│                                                             │
│  User 1 → Backend API → Cached Data (instant)               │
│  User 2 → Backend API → Cached Data (instant)               │
│  User 3 → Backend API → Cached Data (instant)               │
│  ...                                                        │
│  User 40K → Backend API → Cached Data (instant)             │
│                                                             │
│  Result: 1 API call to CF, 40,000 lightweight responses     │
└─────────────────────────────────────────────────────────────┘
```

### Key Improvements

#### 1. **Centralized Data Fetching**
- The backend re-fetches a live contest's standings **at most once every 5 minutes**, however many clients ask (`contestNeedsRefresh` in `backend/db/db.js`)
- Codeforces is contacted by one process, not by every participant: one download per refresh window instead of one per user
- The FFT runs **once per contest** and the result is written to MySQL; every client is then served from those rows
- Measured on contest 1999: **15,960 participants, a 13.2 MB standings payload**

#### 2. **Server-Side Computation**
- Rating calculations performed **once on server**
- Results cached in MySQL database
- Users receive **pre-computed results instantly**

#### 3. **Massive Data Transfer Reduction**

| Scenario | Original Carrot | Carrot on Cloud | Improvement |
|----------|----------------|-----------------|-------------|
| **CF → Clients** | every browser downloads the full standings | one process downloads them once per refresh window | one download per contest, not one per participant |
| **Backend → Client** | N/A | only the handles that page shows: **12,157 bytes for 100** | **99.9% smaller response** |
| **Computation** | every browser runs the FFT | run once, stored in MySQL | one calculation per contest |

#### 4. **Client Performance Gains**
- **No local computation** - browser stays responsive
- **Instant results** - data arrives pre-calculated from cache
- **Low memory usage** - no need to store 40K participant objects
- **Consistent experience** - no performance degradation during large contests

---

## ⚡ Advanced Optimizations

### 1. Rating Calculation Algorithm

**Credit**: The rating calculation algorithm used in Carrot on Cloud is reverse-engineered from the [original Carrot extension](https://github.com/meooow25/carrot) by meooow25, which implements an efficient FFT-based approach.

**The Algorithm**:
Both the original Carrot and Carrot on Cloud use the same core calculation method based on Fast Fourier Transform (FFT) to compute expected ranks efficiently.

For each participant, the expected rank is calculated based on win probability against all other participants:
```
Expected_Rank[i] = 0.5 + Σ(P(rating[i] beats rating[j])) for all j ≠ i
```

By recognizing that this calculation is mathematically equivalent to a **convolution** operation:
- The rating distribution is treated as a discrete signal
- FFT transforms the problem from time domain to frequency domain
- Convolution is performed in O(N log N) or O(M log M) time (M = rating range ~4000)

**Key Difference**:
- **Original Carrot**: Each client runs the FFT calculation independently in their browser
- **Carrot on Cloud**: Server runs the calculation **once** and serves results to all users

This architectural shift is what enables the massive scalability improvements.

### 2. Redis Distributed Locking

**Problem**: During live contests, when thousands of users refresh their standings pages simultaneously, we risk triggering multiple concurrent data fetches and calculations.

**Solution**: Redis-based distributed locking mechanism

```javascript
// backend/db/db.js, abridged
if (await contestNeedsRefresh(contestId)) {
  const lockKey = `lock:contest:${contestId}`;
  const acquired = await redis.set(lockKey, "1", { NX: true, PX: 120_000 });

  if (acquired) {
    try { await pushContestData(contestId); }   // fetch + FFT + batched upsert
    finally { await redis.del(lockKey); }
  } else {
    // Bounded wait: 60 polls, 1 s apart, then serve whatever MySQL already has.
    const released = await waitForLock(redis, lockKey);
    if (!released) console.warn(`[contest ${contestId}] lock still held; serving stored rows`);
  }
}

return rowsFromMySQL(contestId, userList);   // only the requested handles
```

**Benefits**:
- Only **one fetch** from Codeforces per refresh window, regardless of concurrent users
- Prevents duplicate calculations and duplicate CF traffic
- The waiter is bounded: a holder that died, or a Redis that stopped answering, can no longer pin a request open forever — the request falls through to the stored rows
- Every client gets the same numbers, computed once

### 3. High-Performance Batch Processing

**Database Operations Optimization**:
- **Batch Inserts**: 1,000 rows per `INSERT ... ON DUPLICATE KEY UPDATE`, 100 ms apart (`pushContestData`)
- **Reduced round-trips**: one statement per 1,000 rows instead of one per row
- **Re-runnable**: the upsert overwrites the same keys, so a 5-minute refresh does not duplicate rows

**Impact**: a 40,000-row contest is ~40 statements, not 40,000.

---

## 📈 Performance Comparison

| Metric | Original Carrot | Carrot on Cloud |
|--------|----------------|-----------------|
| **CF requests (live contest)** | one per participant | one per 5-minute refresh window |
| **Bytes to a client** | the full standings (13,245,298 B on contest 1999) | 12,157 B for the 100 handles on screen |
| **Client calculation** | full FFT per user | none, pre-computed |
| **Client work per refresh** | download + parse + FFT | parse a small JSON array |
| **CF server impact** | scales with viewers | flat in the number of viewers |

---

## 🧩 What the code actually does

**One request, in order** (`backend/db/db.js`):

1. `contestNeedsRefresh(contestId)` reads `MAX(updated_at)` for the contest. Rows older than 5 minutes (and younger than 10 hours) are refreshed; a contest with no rows at all is always fetched.
2. The first request takes the Redis lock with `SET lock:contest:<id> 1 NX PX 120000`. If it wins, it fetches the standings, runs the FFT once, and upserts in 1,000-row batches.
3. Every other request calls `waitForLock()` — at most 60 polls, 1 second apart. When the lock clears, or the budget runs out, it reads MySQL.
4. The response contains only the handles the client asked for: `SELECT ... WHERE contest_id = ? AND handle IN (...)`.

**Pre-contest ratings.** A live standings page carries no ratings, and the Elo calculation needs the rating each user had *before* the contest. Two sources, picked per contest by `resolveRatings` in `backend/ratings.js`:

- **Finished contest** — `contest.ratingChanges`, whose `oldRating` is authoritative once Codeforces has applied the deltas. An unrated participant's `oldRating` is 0, which maps to the 1400 default, and a negative rating is kept as-is (Codeforces allows it). When the API has not published the changes yet (system tests still running, or the call fails), it falls back to the table below rather than treating everyone as unrated. Out-of-competition participants — a Div-1 user in a Div-2 round — have **no rating change at all**, so they are topped up from the table, which is exact for them because the contest did not move their rating. Measured on contest 2169 (Educational Round 184): 499 of 9,175 standings handles, starting at rank 1.
- **Live contest** — `carrot.ratingtable`, filled by `backend/db/ruRunner.sh` on cron at 18:00 IST, when no contest is running. Nothing in the live request path waits on the Codeforces API for a rating.

The read is batched — 1,000 handles per `SELECT ... WHERE handle IN (...)` — so a 40,000-participant contest costs ~40 queries instead of one per contestant. A handle the table does not know (registered after the import) keeps `rating = null`: it shows as unrated and is computed at the 1400 default, exactly as Codeforces treats it. If the table read itself fails — missing table, permissions, a blip — the request still serves: those contestants fall back to the 1400 default instead of returning a 500.

```cron
0 18 * * * /home/ec2-user/carrot-on-cloud/backend/db/ruRunner.sh
```

**Tests** — `npm test`, which is `node --test`. 57 tests. No MySQL, no Redis, no network:

| File | Covers |
|---|---|
| `test/conv.test.js` | the FFT against a naive O(n·m) convolution, plus transform sizing |
| `test/binsearch.test.js` | the rank→rating search, including inverted and empty ranges |
| `test/rating.test.js` | ties, unrated defaults, delta ordering, the sum-to-zero adjustment, performance inversion, determinism, 2,000-contestant contests |
| `test/app.test.js` | the HTTP surface with an injected data layer, CORS preflight, the 500 envelope |
| `test/lock-wait.test.js` | all four lock-waiter outcomes, driven by a fake clock |
| `test/ratings.test.js` | both rating sources, the `oldRating` 0/non-number default, chunking 2,500 handles into 3 queries, every fallback path, and a differential check that the batched read matches a per-handle one |
| `test/cal-wiring.test.js` | `getUser` assigning real ratings, and the unrated default surviving an empty table |

`npm run bench` prints the FFT path against the naive O(N²) formulation from 1k to 40k contestants.

CI runs that suite on Node 20 and 22 for every push and pull request (`.github/workflows/ci.yml`).

---

## ⚙️ Setup & Installation

### Backend Setup
1. **Install Dependencies**:
   ```bash
   npm ci
   ```

2. **Environment Configuration**:
   Create a `.env` file (git-ignored):
   ```
   DB_HOST=your-rds-endpoint.amazonaws.com
   DB_USER=admin
   DB_PASSWORD=your-password
   DB_NAME=carrot
   DB_PORT=3306
   REDIS_USERNAME=default
   REDIS_PASSWORD=your-redis-password
   REDIS_HOST=localhost
   REDIS_PORT=6379
   ```

3. **Run the Backend**:
   ```bash
   npm start          # node backend/master.js, listens on :3000
   ```

4. **Run the tests**:
   ```bash
   npm test           # 57 tests, no database needed
   ```

### Frontend Setup
1. Navigate to `chrome://extensions/`
2. Enable **Developer mode**
3. Click **Load unpacked** and select the `frontend` folder
4. The extension will now appear in your browser toolbar

---

## 🎯 Key Takeaways

**Carrot on Cloud transforms a client-heavy architecture into an efficient cloud-native solution:**

✅ **One** Codeforces download per contest per 5-minute window, not one per viewer  
✅ **99.9% smaller responses** — 12,157 B for 100 handles instead of a 13.2 MB standings payload  
✅ **No client-side computation** — the FFT runs once, on the server  
✅ **57 tests** covering the algorithm, both rating sources, the HTTP surface and the lock, runnable without MySQL or Redis  
✅ **Bounded failure** — a dead lock holder degrades to slightly stale rows, never a hung request

By centralizing data fetching and computation while using the same proven FFT algorithm from the original Carrot, we've built a system that scales efficiently while providing a superior user experience.

---

## 🙏 Acknowledgments

- **[Carrot](https://github.com/meooow25/carrot)** by meooow25 - For the brilliant FFT-based rating calculation algorithm that we reverse-engineered and implemented in our backend

---

## 🔗 Links

- **GitHub**: [https://github.com/Neverspot/carrot-on-cloud](https://github.com/Neverspot/carrot-on-cloud)
- **Original Carrot**: [https://github.com/meooow25/carrot](https://github.com/meooow25/carrot)
- **Codeforces**: [https://codeforces.com](https://codeforces.com)

## 📄 License

MIT License - feel free to learn from and build upon this project!
