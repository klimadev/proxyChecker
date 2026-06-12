import { SocksProxyAgent } from 'socks-proxy-agent';
import { probeViaIpify } from './proxy-probe.ts';

// Test A: function that returns an Agent instance
async function testFunctionReturningAgent() {
  console.log('=== Test A: agent = function returning Agent ===');
  const agent = new SocksProxyAgent('socks5://69.61.200.104:36181');
  const factory = (url: URL) => {
    console.log('  factory called with:', url.hostname);
    return agent;
  };
  try {
    const res = await fetch('https://api64.ipify.org?format=json', {
      agent: factory,
      signal: AbortSignal.timeout(5000),
    });
    console.log('  Status:', res.status);
    const data = await res.json();
    console.log('  IP:', data);
  } catch (e) {
    console.log('  Error:', (e as Error).message);
  } finally { agent.destroy(); }
}

// Test B: What does probeViaIpify do with connector.fetch?
async function testProbeViaIpifyDirect() {
  console.log('\n=== Test B: probeViaIpify with connector.fetch ===');

  const proxyUrl = 'socks5://69.61.200.104:36181';
  const connectorFetch = (url: string, init?: any) => {
    const agent = new SocksProxyAgent(proxyUrl);
    return fetch(url, { ...init, agent }).finally(() => agent.destroy());
  };

  const result = await probeViaIpify(connectorFetch as any, 5000);
  console.log('  Result:', JSON.stringify(result, null, 2));
}

// Test C: What does connector.fetch return when called as agent factory?
async function testConnectorAsFactory() {
  console.log('\n=== Test C: connector.fetch as factory ===');
  const proxyUrl = 'socks5://69.61.200.104:36181';
  const agent = new SocksProxyAgent(proxyUrl);
  const connectorFetch = (url: string, init?: any) => fetch(url, { ...init, agent });

  console.log('  typeof connectorFetch:', typeof connectorFetch);

  // Simulate what Node's fetch does when agent is a function
  const url = new URL('https://api64.ipify.org?format=json');
  const returned = connectorFetch(url, undefined);
  console.log('  returned instanceof Promise:', returned instanceof Promise);
  const resolved = await returned;
  console.log('  resolved:', typeof resolved);
  console.log('  resolved.constructor.name:', resolved?.constructor?.name);
  console.log('  resolved has body?:', 'body' in resolved);
  console.log('  resolved has ok?:', 'ok' in resolved);

  agent.destroy();
}

await testFunctionReturningAgent();
await testConnectorAsFactory();
await testProbeViaIpifyDirect();
