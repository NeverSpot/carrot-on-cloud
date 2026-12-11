# Carrot on Cloud

[![ci](https://github.com/NeverSpot/carrot-on-cloud/actions/workflows/ci.yml/badge.svg)](https://github.com/NeverSpot/carrot-on-cloud/actions/workflows/ci.yml)

Carrot on Cloud is a high-performance system consisting of a browser extension and a scalable backend designed to display real-time performance data and rating changes for Codeforces contests.

## 🍊 What this is

An upgrade of [meooow25/carrot](https://github.com/meooow25/carrot), the client-side Codeforces
rating predictor. Carrot runs in the browser: every user downloads the full standings and runs
the FFT over the whole contest to fill in one column of one page.

Carrot on Cloud moves that computation to a server.

- **One computation per contest.** Clients `POST /contest` with the handles they can actually
  see, and get back only those rows. The full standings never leave the server.
- **Bounded refresh.** A live contest is recomputed at most once per 5 minutes, and never after
  the data is 10 hours old (`contestNeedsRefresh` in `backend/db/db.js`).
- **One worker at a time.** A `SET NX PX 120000` lock in Redis elects a single recomputation for
  a contest; everyone else waits instead of running the same FFT again.
- **Pre-contest ratings, pre-fetched.** Rating changes need each participant's rating *before*
  the contest, so a cron (`backend/db/ruRunner.sh` -> `ru.js`) imports the whole
  `user.ratedList` into MySQL at 18:00 IST, when no contest is running. Live ranking tables then
  never block on a rate-limited CF call mid-contest.

  ```cron
  0 18 * * * /home/ec2-user/carrot-on-cloud/backend/db/ruRunner.sh
  ```

### Measured on contest 1999 (Codeforces Round 964, Div. 4)

| what a client transfers | bytes | vs standings |
| --- | --- | --- |
| full `contest.standings` payload, 15,960 rows | 13,245,298 | 1x |
| the 100-handle slice this server returns | 12,157 | 1,090x smaller (99.91% less) |

`curl -s -o st.json "https://codeforces.com/api/contest.standings?contestId=1999"; wc -c st.json`

## ✅ Tests and benchmarks

```bash
npm ci
npm test                     # 30 tests, node --test, no database or network required
node bench/rating.bench.js   # median of 3 runs, this machine
```

The FFT is the reason one server can do this at all: a full recomputation of a 40,000-contestant
contest takes 160 ms on one core, so recomputing once per contest beats every browser doing it
independently. The benchmark compares the FFT seed against the pairwise formulation for reference.

| contestants | FFT deltas + performance | FFT deltas | pairwise deltas | pairwise deltas + performance |
| --- | --- | --- | --- | --- |
| 1,000 | 15.9 ms | 8.9 ms | 368 ms | 4,755 ms |
| 5,000 | 30.2 ms | 14.4 ms | 9,357 ms | 125,968 ms |
| 10,000 | 51.5 ms | 12.8 ms | 36,937 ms | n/a |
| 40,000 | 160.5 ms | 39.6 ms | n/a | n/a |

Node v24.13.0, win32 x64, single core. Reproduce with `node bench/rating.bench.js 1000 5000`.
The tests cover the FFT convolution against an O(n·m) reference, rank assignment with ties, the
delta-sum invariant, the performance binary search, and the HTTP surface with an injected data
layer.

## ❓ Why This Project Exists

Codeforces participants often want to see their projected rating changes and performance metrics during or immediately after a contest. While several tools exist for this, they often struggle with:
- **Accuracy**: Real-time calculations need to match the official Codeforces algorithm precisely.
- **Speed**: Fetching data for thousands of participants and recalculating ranks can be slow.
- **Scalability**: Popular contests can attract tens of thousands of users, leading to high server load and redundant calculations.

**Carrot on Cloud** addresses these by providing a highly optimized, cloud-native backend that handles data processing efficiently, ensuring users get near-instant results even during peak contest times.

## 🏗️ High-Level System Design

The system is designed for efficiency and reliability, handling large-scale data fetching and processing through a distributed architecture.

- **Frontend**: A Chrome Extension (Manifest V3) that injects performance metrics directly into the Codeforces standings page.
- **Reverse Proxy**: Nginx handles incoming HTTPS requests, terminates SSL, and forwards traffic to the backend.
- **Backend**: A Node.js Express server running on AWS EC2. It manages API requests, coordinates data fetching from Codeforces, and handles database operations.
- **Database (RDS)**: Amazon RDS (MySQL) is used for persistent storage of contest results, ensuring data durability and high availability.
- **Cache & Concurrency Control (Redis)**: Redis is used to implement a distributed locking mechanism, preventing redundant processing and optimizing server resources.

---

## 🚀 Deployment Architecture on AWS

The application is deployed on AWS to ensure scalability and uptime.

### 1. Compute & Networking
- **AWS EC2**: The Node.js application is hosted on an EC2 instance.
- **Elastic IP**: A static IPv4 address (Elastic IP) is associated with the EC2 instance to ensure the IP remains constant across restarts.
- **Subdomain Mapping**: A custom subdomain is linked to the Elastic IP via A-record in the DNS settings, providing a user-friendly endpoint for the extension.

### 2. Reverse Proxy & HTTPS
- **Nginx**: Configured as a reverse proxy to:
    - Receive HTTPS requests on port `443`.
    - Secure the communication using SSL certificates.
    - Forward requests to the Express application running locally on port `3000`.
- This setup ensures that the backend application is not directly exposed to the internet and can handle SSL termination efficiently.

### 3. Database (Amazon RDS)
- **RDS MySQL**: Instead of running a database on the EC2 instance, a dedicated Amazon RDS instance is used. This provides automated backups, patching, and better performance isolation.

---

## 🔒 Advanced Features & Optimizations

### ⚡ Key Optimization: FFT-based Delta Calculation

The traditional way to calculate rating changes for $N$ participants involves an $O(N^2)$ algorithm, as each person's expected rank depends on every other person's rating. For a large contest with 30,000+ participants, this results in nearly a billion operations, which is too slow for real-time updates.

**How it works:**
- We treat the rating distribution as a discrete signal.
- The expected rank calculation is mathematically equivalent to a **convolution** of the rating distribution with the Elo win-probability function.
- By using the **Fast Fourier Transform (FFT)**, we can perform this convolution in $O(N \log N)$ or $O(M \log M)$ time (where $M$ is the rating range).
- This optimization reduces calculation time from seconds to **milliseconds**, allowing the backend to serve thousands of requests without lag.

### 1. Redis Distributed Locking
To prevent a "thundering herd" problem where multiple users requesting the same new contest results trigger multiple simultaneous scraping/calculation processes, we use **Redis Locks**:
- When a request for an unprocessed contest arrives, the system attempts to acquire a lock in Redis (`lock:contest:contestId`).
- The first request acquires the lock and begins the data processing (fetching from Codeforces and calculating deltas).
- Subsequent concurrent requests for the same `contestId` will see the lock, wait, and periodically poll until the first request completes the processing.
- Once the data is cached in the database, all waiting requests are served from the DB, drastically saving CPU and Network I/O.

### 2. High-Speed Batching
Processing contest data involves handling thousands of users at once. To optimize database performance:
- **Batch Inserts**: Instead of inserting records one by one, the system groups records into batches (e.g., 1000 records per batch).
- **Reduced Overhead**: This significantly reduces the number of round-trips to the RDS instance and minimizes transaction overhead, making the initial data ingestion extremely fast.



---

## ⚙️ Setup & Installation

### Backend Setup
1. **Install Dependencies**: `npm install`
2. **Environment Configuration**: Create a `.env` file with `DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, and `PORT`.
3. **Run the Backend**: `node backend/master.js`

### Frontend Setup
1. Navigate to `chrome://extensions/`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `frontend` folder.


