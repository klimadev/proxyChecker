import assert from 'node:assert/strict';
import test from 'node:test';

import {
  mixedProxySourceFixture,
  existingProxyResultsFixture,
  incomingProxyResultsFixture,
  mergedProxyResultsFixture,
  normalizedProxyPerformanceFixture,
  parsedProxySourceFixture,
  validationLatencyFixture,
  validationMetricsFixture,
  proxyPerformanceFixture,
} from './proxy-fixtures.js';
import {
  normalizeProxyEntry,
  normalizeProxySourceEntries,
} from './proxy-source.js';
import {
  clampNumber,
  normalizeProxyPerformance,
  normalizeToUnitInterval,
} from './proxy-scoring.js';
import {
  calculateMedian,
  calculateP95,
  calculateSuccessRate,
  calculateThroughputMbps,
} from './proxy-metrics.js';
import {
  mergeProxyResults,
  rankProxyResults,
} from './proxy-results.js';
import { persistProxyResults } from './proxy-storage.js';
import { classifyCloud, type IspInfo } from './proxy-scanner.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('normalizeProxyEntry normalizes proxy URLs', () => {
  assert.equal(normalizeProxyEntry(' 192.168.0.1:8080 '), 'http://192.168.0.1:8080');
  assert.equal(normalizeProxyEntry('HTTPS://Example.com:443'), 'https://Example.com:443');
  assert.equal(normalizeProxyEntry('socks5://203.0.113.10:1080'), 'socks5://203.0.113.10:1080');
});

test('normalizeProxySourceEntries trims, skips comments, and deduplicates', () => {
  assert.deepEqual(normalizeProxySourceEntries(mixedProxySourceFixture), parsedProxySourceFixture);
});

test('clampNumber and normalizeToUnitInterval stay within bounds', () => {
  assert.equal(clampNumber(-5, 0, 10), 0);
  assert.equal(clampNumber(12, 0, 10), 10);
  assert.equal(normalizeToUnitInterval(5, 0, 10), 0.5);
  assert.equal(normalizeToUnitInterval(2, 0, 10, { invert: true }), 0.8);
});

test('normalizeProxyPerformance returns a stable score breakdown', () => {
  assert.deepEqual(normalizeProxyPerformance(proxyPerformanceFixture), normalizedProxyPerformanceFixture);
});

test('validation metrics summarize latencies and success rate', () => {
  assert.equal(calculateMedian(validationLatencyFixture), validationMetricsFixture.median);
  assert.equal(calculateP95(validationLatencyFixture), validationMetricsFixture.p95);
  assert.equal(calculateSuccessRate(2, 3), validationMetricsFixture.successRate);
});

test('calculateThroughputMbps converts bytes and duration to Mbps', () => {
  assert.equal(calculateThroughputMbps(1_000_000, 1000), 8);
});

test('rankProxyResults sorts by score, speed, then ping', () => {
  const ranked = rankProxyResults(incomingProxyResultsFixture);
  assert.equal(ranked[0].proxy, 'http://10.0.0.1:8080');
  assert.equal(ranked[1].proxy, 'http://10.0.0.3:8080');
});

test('mergeProxyResults keeps the best duplicate and ranks output', () => {
  assert.deepEqual(
    mergeProxyResults(existingProxyResultsFixture, incomingProxyResultsFixture),
    mergedProxyResultsFixture,
  );
});

test('persistProxyResults merges and writes atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-checker-'));
  const filePath = join(dir, 'results.json');

  try {
    await persistProxyResults(filePath, existingProxyResultsFixture);
    const persisted = await persistProxyResults(filePath, incomingProxyResultsFixture);
    const raw = await readFile(filePath, 'utf8');

    assert.deepEqual(JSON.parse(raw), mergedProxyResultsFixture);
    assert.deepEqual(persisted, mergedProxyResultsFixture);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('classifyCloud detects cloud by well-known provider name', () => {
  const fixture: IspInfo = {
    status: 'success', country: 'US', city: '',
    isp: 'DigitalOcean, LLC', org: 'DigitalOcean, LLC',
  };
  assert.equal(classifyCloud(fixture), true);
});

test('classifyCloud does NOT flag ISP with cloud-like substring in the name', () => {
  const fixture: IspInfo = {
    status: 'success', country: 'BR', city: '',
    isp: 'Amazonas Telecom', org: 'Amazonas Telecom',
  };
  assert.equal(classifyCloud(fixture), false);
});

test('classifyCloud detects cloud via ISP/ORG mismatch and datacenter hints', () => {
  const fixture: IspInfo = {
    status: 'success', country: 'US', city: '',
    isp: 'Some Local ISP', org: 'Google Cloud Platform',
  };
  assert.equal(classifyCloud(fixture), true);
});

test('classifyCloud returns false for matching ISP/ORG (residential pattern)', () => {
  const fixture: IspInfo = {
    status: 'success', country: 'BR', city: '',
    isp: 'Claro', org: 'Claro',
  };
  assert.equal(classifyCloud(fixture), false);
});
