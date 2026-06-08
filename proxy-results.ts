import { normalizeProxyPerformance } from './proxy-scoring.js';

export interface ProxyResult {
  proxy: string;
  ping: number;
  p95Ping?: number;
  successRate?: number;
  mbps: number;
  isp: string;
  country: string;
  isCloud?: boolean;
  isResidential?: boolean;
  score?: number;
}

export interface ScoredProxyResult extends ProxyResult {
  score: number;
}

export function scoreProxyResult(result: ProxyResult): ScoredProxyResult {
  const performance = normalizeProxyPerformance({ ping: result.ping, mbps: result.mbps });

  return {
    ...result,
    score: performance.score,
  };
}

export function compareProxyResults(left: ScoredProxyResult, right: ScoredProxyResult): number {
  if (left.score !== right.score) {
    return right.score - left.score;
  }

  if (left.mbps !== right.mbps) {
    return right.mbps - left.mbps;
  }

  return left.ping - right.ping;
}

export function rankProxyResults(results: ProxyResult[]): ScoredProxyResult[] {
  return [...results].map(scoreProxyResult).sort(compareProxyResults);
}

function isBetterProxyResult(candidate: ScoredProxyResult, current: ScoredProxyResult): boolean {
  return compareProxyResults(candidate, current) < 0;
}

export function mergeProxyResults(
  existing: ProxyResult[],
  incoming: ProxyResult[],
): ScoredProxyResult[] {
  const byProxy = new Map<string, ScoredProxyResult>();

  for (const result of [...existing, ...incoming]) {
    const scored = scoreProxyResult(result);
    const current = byProxy.get(scored.proxy);

    if (!current || isBetterProxyResult(scored, current)) {
      byProxy.set(scored.proxy, scored);
    }
  }

  return rankProxyResults([...byProxy.values()]);
}
