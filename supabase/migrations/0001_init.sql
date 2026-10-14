-- Carrot on Cloud — free-tier Supabase revival
-- Postgres port of backend/RES.txt (MySQL) + ru.js/ratingtable + distributed lock
-- Replaces: AWS EC2 + RDS MySQL + Redis + Nginx ($400 student credits, now exhausted)

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Pre-computed predictions (was: carrot.contest_results in MySQL)
create table if not exists contest_results (
    contest_id  int         not null,
    handle      text        not null,
    performance int,
    delta       int,
    rating      int,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    constraint contest_results_pk primary key (contest_id, handle)
);

create index if not exists contest_results_handle_contest_id_index
    on contest_results (handle, contest_id);

-- Current rating of every rated CF user (was: carrot.ratingtable, fed by ru.js via EC2 cron)
create table if not exists rating_table (
    handle     text primary key,
    rating     int not null,
    updated_at timestamptz not null default now()
);

-- Job/lock rows: replaces Redis SET NX PX distributed lock.
-- status='processing' + locked_at TTL gives the same semantics as the original
-- Redis lock, including "lock expiry acts as automatic recovery".
create table if not exists contest_jobs (
    contest_id int primary key,
    status     text not null default 'processing',
    locked_at  timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- Secrets for cron-triggered worker functions (pg_net calls pass these back)
create table if not exists app_secrets (
    key   text primary key,
    value text not null
);
