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

/**
 * Structured outcome for a single proxy test.
 * Every test produces one of these — never null/undefined —
 * so every proxy has an explicit reason for passing or failing.
 */
export interface ProxyTestOutcome {
  proxy: string;
  passed: boolean;
  /** 'passed' on success; descriptive reason on failure (e.g. 'timeout (10s)', 'DNS error', 'proxy de datacenter') */
  reason: string;
  ping?: number;
  isp?: string;
  country?: string;
  isCloud?: boolean;
  isResidential?: boolean;
}
