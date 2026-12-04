export function summarize(samples) {
  if (!samples || samples.length === 0) {
    return { count: 0, min: null, avg: null, p50: null, p95: null, p99: null, max: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    avg: Number((sum / sorted.length).toFixed(2)),
    p50: pct(50),
    p95: pct(95),
    p99: pct(99),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
