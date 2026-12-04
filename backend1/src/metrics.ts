import { monitorEventLoopDelay } from "node:perf_hooks";

const MAX_SAMPLES = 512;

class RollingHistogram {
  private readonly buf = new Float64Array(MAX_SAMPLES);
  private index = 0;
  private filled = 0;
  private totalCount = 0;
  private totalSum = 0;
  private allTimeMax = 0;

  observe(valueMs: number): void {
    if (!Number.isFinite(valueMs) || valueMs < 0) return;
    this.buf[this.index] = valueMs;
    this.index = (this.index + 1) % MAX_SAMPLES;
    if (this.filled < MAX_SAMPLES) this.filled++;
    this.totalCount++;
    this.totalSum += valueMs;
    if (valueMs > this.allTimeMax) this.allTimeMax = valueMs;
  }

  summary() {
    if (this.filled === 0) {
      return { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    }
    const slice = Array.from(this.buf.subarray(0, this.filled)).sort((a, b) => a - b);
    const pct = (p: number) => {
      const i = Math.min(slice.length - 1, Math.max(0, Math.ceil((p / 100) * slice.length) - 1));
      return Number(slice[i]!.toFixed(2));
    };
    return {
      count: this.totalCount,
      avg: Number((this.totalSum / Math.max(1, this.totalCount)).toFixed(2)),
      p50: pct(50),
      p95: pct(95),
      p99: pct(99),
      max: Number(this.allTimeMax.toFixed(2)),
    };
  }
}

const elMonitor = monitorEventLoopDelay({ resolution: 20 });
elMonitor.enable();

const startedAt = Date.now();
let prevCpu = process.cpuUsage();
let prevCpuAt = performance.now();

const histograms = {
  move_validation_ms: new RollingHistogram(),
  move_commit_db_ms: new RollingHistogram(),
  move_commit_redis_ms: new RollingHistogram(),
  move_delivery_ms: new RollingHistogram(),
  auth_ticket_ms: new RollingHistogram(),
  ws_upgrade_ms: new RollingHistogram(),
  pg_query_ms: new RollingHistogram(),
  redis_op_ms: new RollingHistogram(),
};

const counters = {
  moves_accepted_total: 0,
  moves_rejected_total: 0,
  moves_duplicate_total: 0,
  moves_failed_persist_total: 0,
  games_started_total: 0,
  games_finished_total: 0,
  games_recovered_total: 0,
  dlq_enqueued_total: 0,
  dlq_flushed_total: 0,
  ws_connections_total: 0,
  ws_disconnects_total: 0,
  ws_limit_rejections_total: 0,
  auth_failures_total: 0,
  rate_limit_triggers_total: 0,
  ticket_replay_attempts_total: 0,
  unauthorized_game_actions_total: 0,
};

export type HistogramName = keyof typeof histograms;
export type CounterName = keyof typeof counters;

export const metrics = {
  observe(name: HistogramName, ms: number): void {
    histograms[name].observe(ms);
  },
  inc(name: CounterName, delta = 1): void {
    counters[name] += delta;
  },
  snapshot(gauges: Record<string, number> = {}) {
    const nowCpu = process.cpuUsage(prevCpu);
    const nowAt = performance.now();
    const elapsedMs = Math.max(1, nowAt - prevCpuAt);
    const cpuPct = Number((((nowCpu.user + nowCpu.system) / 1000 / elapsedMs) * 100).toFixed(2));
    prevCpu = process.cpuUsage();
    prevCpuAt = nowAt;

    const mem = process.memoryUsage();
    return {
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      process: {
        cpuPct,
        rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
        heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
        heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
        eventLoopDelayMs: {
          p50: Number((elMonitor.percentile(50) / 1e6).toFixed(2)),
          p95: Number((elMonitor.percentile(95) / 1e6).toFixed(2)),
          p99: Number((elMonitor.percentile(99) / 1e6).toFixed(2)),
          max: Number((elMonitor.max / 1e6).toFixed(2)),
        },
      },
      gauges,
      counters: { ...counters },
      histograms: Object.fromEntries(Object.entries(histograms).map(([k, h]) => [k, h.summary()])),
    };
  },
  toPrometheus(gauges: Record<string, number> = {}): string {
    const snap = this.snapshot(gauges);
    const lines: string[] = [];
    lines.push(`# TYPE gambit_uptime_seconds gauge`);
    lines.push(`gambit_uptime_seconds ${snap.uptimeSec}`);
    lines.push(`# TYPE gambit_process_cpu_percent gauge`);
    lines.push(`gambit_process_cpu_percent ${snap.process.cpuPct}`);
    lines.push(`# TYPE gambit_process_rss_mb gauge`);
    lines.push(`gambit_process_rss_mb ${snap.process.rssMb}`);
    lines.push(`# TYPE gambit_process_heap_used_mb gauge`);
    lines.push(`gambit_process_heap_used_mb ${snap.process.heapUsedMb}`);
    lines.push(`# TYPE gambit_event_loop_delay_p95_ms gauge`);
    lines.push(`gambit_event_loop_delay_p95_ms ${snap.process.eventLoopDelayMs.p95}`);
    for (const [k, v] of Object.entries(snap.gauges)) {
      lines.push(`# TYPE gambit_${k} gauge`);
      lines.push(`gambit_${k} ${v}`);
    }
    for (const [k, v] of Object.entries(snap.counters)) {
      lines.push(`# TYPE gambit_${k} counter`);
      lines.push(`gambit_${k} ${v}`);
    }
    for (const [k, h] of Object.entries(snap.histograms)) {
      lines.push(`# TYPE gambit_${k}_p50 gauge`);
      lines.push(`gambit_${k}_p50 ${h.p50}`);
      lines.push(`# TYPE gambit_${k}_p95 gauge`);
      lines.push(`gambit_${k}_p95 ${h.p95}`);
      lines.push(`# TYPE gambit_${k}_p99 gauge`);
      lines.push(`gambit_${k}_p99 ${h.p99}`);
    }
    return lines.join("\n") + "\n";
  },
};
