export interface ProxyPerformanceInput {
  ping: number;
  mbps: number;
}

export interface ProxyPerformanceScore {
  pingScore: number;
  speedScore: number;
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

export function normalizeProxyPerformance(input: ProxyPerformanceInput): ProxyPerformanceScore {
  const pingScore = normalizeToUnitInterval(input.ping, 0, 3000, { invert: true });
  const speedScore = normalizeToUnitInterval(input.mbps, 0, 10);
  const score = Math.round((pingScore * 0.7 + speedScore * 0.3) * 100);

  return {
    pingScore,
    speedScore,
    score,
  };
}
