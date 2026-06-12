// Debug: understand how agent option works in Node's fetch
import { SocksProxyAgent } from 'socks-proxy-agent';

// Test 1: What does passing a function as agent do?
async function testFunctionAsAgent() {
  console.log('=== Test 1: Function as agent option ===');
  const customFetch = (url: string, init?: any) => {
    console.log('  customFetch called with:', url?.substring(0, 40));
    return fetch(url, { ...init });
  };

  try {
    const res = await fetch('https://api64.ipify.org?format=json', {
      agent: customFetch as any,
      signal: AbortSignal.timeout(5000),
    });
    const ip = await res.json();
    console.log('  Result IP:', ip);
    console.log('  customFetch WAS called? (saw log above)');
  } catch (e) {
    console.log('  Error:', e.message);
  }
}

// Test 2: createConnector behavior - what does connector.fetch actually do?
async function testConnectorFlow() {
  console.log('\n=== Test 2: connector.fetch flow ===');
  const proxyUrl = 'socks5://69.61.200.104:36181';
  const agent = new SocksProxyAgent(proxyUrl);
  const connectorFetch = (url: string, init?: any) => fetch(url, { ...init, agent });

  // Case A: Direct use (what connector.fetch is designed for)
  console.log('Case A: Direct call to connector.fetch');
  const resA = await connectorFetch('https://api64.ipify.org?format=json', {
    signal: AbortSignal.timeout(5000),
  });
  const ipA = await resA.json();
  console.log('  Server IP (not proxy IP):', ipA);
  // ^ This would be the SERVER's external IP, not proxy IP
  // Wait no - connectorFetch uses fetch with the SocksProxyAgent
  // The request goes THROUGH the proxy
  console.log('  (response.status:', resA.status, ')');

  // Case B: Pass connectorFetch as agent option (what probeViaIpify does)
  console.log('Case B: connectorFetch as agent option');
  const resB = await fetch('https://api64.ipify.org?format=json', {
    agent: connectorFetch as any,
    signal: AbortSignal.timeout(5000),
  });
  const ipB = await resB.json();
  console.log('  Result IP:', ipB);

  agent.destroy();
}

// Test 3: What type does SocksProxyAgent create?
async function testSocksAgentType() {
  console.log('\n=== Test 3: SocksProxyAgent type ===');
  const agent = new SocksProxyAgent('socks5://69.61.200.104:36181');
  console.log('  constructor.name:', agent.constructor.name);

  // Check if it walks like a duck
  const keys = Object.getOwnPropertyNames(Object.getPrototypeOf(agent));
  console.log('  proto methods:', keys.join(', '));

  // Check dispatcher-like methods
  console.log('  .dispatch?:', typeof (agent as any).dispatch);
  console.log('  .connect?:', typeof (agent as any).connect);
  console.log('  instanceof http.Agent:', agent instanceof (await import('node:http')).Agent);

  agent.destroy();
}

await testFunctionAsAgent();
await testSocksAgentType();
await testConnectorFlow();
