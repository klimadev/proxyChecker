import type { ProxyPerformanceInput, ProxyPerformanceScore } from './proxy-scoring.js';

export const mixedProxySourceFixture = `
# comment
192.168.0.1:8080
https://Example.com:443
socks5://203.0.113.10:1080
socks5:203.0.113.11:1080
192.168.0.1:8080
`;

export const parsedProxySourceFixture = [
  'http://192.168.0.1:8080',
  'https://Example.com:443',
  'socks5://203.0.113.10:1080',
  'socks5://203.0.113.11:1080',
];

export const proxyPerformanceFixture: ProxyPerformanceInput = {
  ping: 250,
};

export const normalizedProxyPerformanceFixture: ProxyPerformanceScore = {
  pingScore: 0.917,
  score: 92,
};

export const existingProxyResultsFixture = [
  {
    proxy: 'http://10.0.0.1:8080',
    ping: 150,
    mbps: 2,
    isp: 'ISP A',
    country: 'BR',
    isCloud: false,
  },
  {
    proxy: 'http://10.0.0.2:8080',
    ping: 400,
    mbps: 0.5,
    isp: 'ISP B',
    country: 'US',
    isCloud: true,
  },
];

export const incomingProxyResultsFixture = [
  {
    proxy: 'http://10.0.0.1:8080',
    ping: 120,
    mbps: 2.4,
    isp: 'ISP A+',
    country: 'BR',
    isCloud: false,
  },
  {
    proxy: 'http://10.0.0.3:8080',
    ping: 80,
    mbps: 1.2,
    isp: 'ISP C',
    country: 'DE',
    isCloud: false,
  },
];

// Scores are latency-only: pingScore = 1 - (ping / 3000), score = Math.round(pingScore * 100)
export const mergedProxyResultsFixture = [
  {
    proxy: 'http://10.0.0.3:8080',
    ping: 80,
    mbps: 1.2,
    isp: 'ISP C',
    country: 'DE',
    isCloud: false,
    score: 97,
  },
  {
    proxy: 'http://10.0.0.1:8080',
    ping: 120,
    mbps: 2.4,
    isp: 'ISP A+',
    country: 'BR',
    isCloud: false,
    score: 96,
  },
  {
    proxy: 'http://10.0.0.2:8080',
    ping: 400,
    mbps: 0.5,
    isp: 'ISP B',
    country: 'US',
    isCloud: true,
    score: 87,
  },
];

export const validationLatencyFixture = [100, 150, 200];

export const validationMetricsFixture = {
  median: 150,
  p95: 200,
  successRate: 0.667,
};
