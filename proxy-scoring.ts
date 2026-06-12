export interface ProxyPerformanceInput {
  ping: number;
}

export interface ProxyPerformanceScore {
  pingScore: number;
  score: number;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function normalizeToUnitInterval(
  value: number,
  min: number,
  max: number,
  options: { invert?: boolean } = {},
): number {
  const span = max - min;

  if (span <= 0) {
    return 0;
  }

  const bounded = clampNumber(value, min, max);
  const normalized = (bounded - min) / span;
  const scaled = options.invert ? 1 - normalized : normalized;

  return Number(scaled.toFixed(3));
}

/**
 * Score a proxy based purely on latency (ping).
 *
 * Ping range: 0–3000 ms, inverted so lower ping → higher score.
 * Speed component was removed — it added complexity without real benefit
 * for the primary use case (finding responsive proxies fast).
 */
export function normalizeProxyPerformance(input: ProxyPerformanceInput): ProxyPerformanceScore {
  const pingScore = normalizeToUnitInterval(input.ping, 0, 3000, { invert: true });
  const score = Math.round(pingScore * 100);

  return {
    pingScore,
    score,
  };
}
