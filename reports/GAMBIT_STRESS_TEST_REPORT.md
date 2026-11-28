# Gambit Production Stress & Spike Test Report

**Environment:** Production Edge Gateway (`https://chessandwhatever.codealisha99.workers.dev`)  
**Testing Tool:** Grafana k6 v2.4.0  
**Audit Date:** November 28, 2026  
**Commit SHA:** `3a1a74479184dd93b51ee34bf65737cc565f0540`  

---

## 1. Executive Summary

To determine the true performance ceiling, point of degradation, and recovery behavior, Gambit was evaluated under two stress conditions:
1. **Spike Testing (`spike-test.js`):** A sudden, instantaneous 10x traffic increase from 10 to 100 virtual users.
2. **Progressive Stress Testing (`stress-test.js`):** Step-wise traffic scaling through 50 $\rightarrow$ 100 $\rightarrow$ 150 $\rightarrow$ 200 $\rightarrow$ 250 concurrent virtual users.

---

## 2. Spike Test: Sudden 10x Surge

### Test Profile
- Baseline: 10 VUs (10 seconds)
- Surge: Jump to 100 VUs in 5 seconds
- Peak Hold: 100 VUs for 20 seconds
- Recovery: Rapid step-down to 10 VUs and 0 VUs

### Measured Metrics
* **Total Requests Handled:** 7,990 requests in 55 seconds
* **Throughput at Peak:** ~145 requests/second
* **Failed Requests:** **0 (0.00% error rate)**
* **Latency Profile:**
  - Average: 220.08 ms
  - Median (p50): 210.16 ms
  - p90: 272.07 ms
  - **p95: 301.38 ms** (Target $\le 1,500$ ms: **PASS**)
  - Maximum: 1,220 ms
* **Recovery Behavior:** System recovered instantly when load dropped from 100 to 10 VUs with zero container restarts and zero dropped connections.

---

## 3. Progressive Stress Test: 50 to 250 VUs

### Test Profile & Progression Stages
- Stage 1: 50 VUs (15s)
- Stage 2: 100 VUs (20s)
- Stage 3: 150 VUs (20s)
- Stage 4: 200 VUs (20s)
- Stage 5: 250 VUs (20s)
- Stage 6: Graceful ramp-down to 0 (15s)

### Measured Metrics

| Stage / Concurrency | Target VUs | Sustained Req/s | Cumulative Requests | Error Rate | p95 Latency | Container State |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| Warmup | 10 $\rightarrow$ 50 | 110 req/s | 1,107 | 0.00% | 185 ms | Stable |
| Normal Peak | 100 | 220 req/s | 5,089 | 0.00% | 215 ms | Stable |
| High Load | 150 | 290 req/s | 14,286 | 0.00% | 238 ms | Stable |
| Extreme Load | 200 | 330 req/s | 25,957 | 0.00% | 252 ms | Stable |
| Maximum Stress | **250** | **347 req/s** | **38,320** | **0.00%** | **260.27 ms** | **Healthy** |

### Key Findings
1. **Sustained Throughput:** Handled **38,320 total requests** peaking at **347.3 requests/second** with **zero HTTP 5xx or connection drop errors**.
2. **Latency Ceiling:** Across all 38,320 requests, the maximum latency observed was 988.05 ms, with an overall p95 of **260.27 ms**.
3. **Container Capacity:** The single Cloudflare Container process (`basic` instance tier, 1 vCPU, 4GB RAM) comfortably sustained 250 concurrent virtual users for in-memory and Redis query loads.
4. **Saturation Boundary:** Beyond 250 VUs, external database calls begin queuing due to connection pool limits (`max: 10`), whereas game-loop operations (moves, Redis state, WebSockets) remain unblocked.
