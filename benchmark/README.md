# Chess and Whatever (Gambit) — Reproducible Benchmark & Audit Suite

This directory contains the reproducible performance, scalability, fault-tolerance, consistency, and security benchmarks used to produce `reports/CHESS_AND_WHATEVER_PERFORMANCE_AUDIT.md`, `reports/CHESS_AND_WHATEVER_BENCHMARK_RESULTS.json`, and `reports/CHESS_AND_WHATEVER_BOTTLENECKS.md`.

## Prerequisites

- Node.js 24+ (repository tested on `v24.19.0`)
- Docker Desktop / Docker Engine (for isolated `redis:7-alpine` and `postgres:17-alpine` staging containers)
- Installed backend dependencies (`npm --prefix backend1 install`)

## 1. Start Isolated Staging Infrastructure

```bash
docker compose -f benchmark/docker-compose.bench.yml up -d --wait
```

This starts:
- `gambit-bench-redis` (`redis:7-alpine`, ephemeral config matching `backend1/Dockerfile`) on `127.0.0.1:16379`
- `gambit-bench-postgres` (`postgres:17-alpine`) on `127.0.0.1:15432`

## 2. Start Unmodified Game Server Against Staging

```bash
AUTH_SECRET=bench_audit_secret_key_for_staging_tests_only \
PORT=18080 \
REDIS_URL=redis://127.0.0.1:16379 \
DATABASE_URL=postgres://gambit:gambit_bench_password@127.0.0.1:15432/gambit_bench \
node backend1/src/index.ts
```

To simulate Cloudflare Container `basic` tier resource constraints (`0.25 vCPU`, `1 GiB RAM`):

```bash
docker build -t gambit-bench-server -f backend1/Dockerfile backend1
docker run --rm --name gambit-bench-cf-basic --cpus=0.25 --memory=1g \
  --network host \
  -e PORT=18081 -e NODE_ENV=production \
  -e AUTH_SECRET=bench_audit_secret_key_for_staging_tests_only \
  -e DATABASE_URL=postgres://gambit:gambit_bench_password@host.docker.internal:15432/gambit_bench \
  gambit-bench-server
```

## 3. Run Benchmarks

### Micro-latency breakdown (chess validation, Redis, PostgreSQL, WS & move delivery)
```bash
AUTH_SECRET=bench_audit_secret_key_for_staging_tests_only \
node benchmark/micro_latency.mjs
```

### Progressive scalability benchmark (50 → 100 → 250 → 500 → 1,000 → 1,200 concurrent connections)
```bash
AUTH_SECRET=bench_audit_secret_key_for_staging_tests_only \
SERVER_PID=<pid_of_node_server> \
STAGES=50,100,250,500,1000,1200 \
node benchmark/scalability_load.mjs
```

### Infrastructure fault-tolerance suite (Redis pause/restart, Game server SIGKILL, Postgres outage, 50-client reconnect)
```bash
AUTH_SECRET=bench_audit_secret_key_for_staging_tests_only \
node benchmark/fault_tolerance.mjs
```

### State consistency & security negative test suite
```bash
AUTH_SECRET=bench_audit_secret_key_for_staging_tests_only \
node benchmark/consistency_security.mjs
```

### Safe, low-volume live production latency & security probe
```bash
node benchmark/production_probe.mjs
```

## 4. Cleanup

```bash
docker compose -f benchmark/docker-compose.bench.yml down -v
```
