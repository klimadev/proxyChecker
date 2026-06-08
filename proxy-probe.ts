import fetch from 'node-fetch';
import type { Agent } from 'node:http';
import { buildSpeedTestUrl, SPEED_TEST_SAMPLE_SIZES } from './proxy-config.js';
import {
  calculateMedian,
  calculateP95,
  calculateSuccessRate,
  calculateThroughputMbps,
} from './proxy-metrics.js';

export interface LatencyProbeResult {
  medianPing: number;
  p95Ping: number;
  successRate: number;
  attempts: number;
}

export async function measureProxyLatency(
  agent: Agent,
  targetUrl: string,
  timeoutMs: number,
  attempts = 3,
): Promise<LatencyProbeResult | null> {
  const latencies: number[] = [];
  let successes = 0;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const startedAt = performance.now();

    try {
      const response = await fetch(targetUrl, {
        agent,
        method: 'HEAD',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.ok) {
        successes += 1;
        latencies.push(Math.round(performance.now() - startedAt));
      }
    } catch {
      // Keep probing; failure contributes to success rate.
    }
  }

  if (successes === 0) {
    return null;
  }

  return {
    medianPing: calculateMedian(latencies),
    p95Ping: calculateP95(latencies),
    successRate: calculateSuccessRate(successes, attempts),
    attempts,
  };
}

export async function measureAdaptiveSpeed(
  agent: Agent,
  timeoutMs: number,
  sampleSizes: readonly number[] = SPEED_TEST_SAMPLE_SIZES,
): Promise<number> {
  const measurements: number[] = [];

  for (const bytes of sampleSizes) {
    const startedAt = performance.now();

    try {
      const response = await fetch(buildSpeedTestUrl(bytes), {
        agent,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        continue;
      }

      const buffer = await response.arrayBuffer();
      const throughput = calculateThroughputMbps(buffer.byteLength, performance.now() - startedAt);

      if (throughput > 0) {
        measurements.push(throughput);
      }
    } catch {
      // Try the next sample size.
    }
  }

  if (measurements.length === 0) {
    return 0;
  }

  return Math.max(...measurements);
}
