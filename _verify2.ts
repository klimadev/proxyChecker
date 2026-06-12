import { testProxy } from './proxy-scanner.ts';
import { probeViaIpify, type ProxyFetch } from './proxy-probe.ts';

// Test 1: Verify timeout signal propagates correctly
console.log('=== Test 1: Timeout propagation ===');
const result = await testProxy({
  proxyStr: 'socks5://69.61.200.104:36181',
  isTestMode: false,
  includeCloud: true,
  acceptedProtocols: new Set(['socks5']),
  probeTimeoutMs: 1, // 1ms — should timeout immediately
});
console.log('Result with 1ms timeout:', result ? 'UNEXPECTED SUCCESS' : 'EXPECTED TIMEOUT (null)');

// Test 2: Verify normal timeout works
console.log('\n=== Test 2: Normal probeViaIpify via ProxyFetch ===');
const agentRes = await testProxy({
  proxyStr: 'socks5://69.61.200.104:36181',
  isTestMode: false,
  includeCloud: true,
  acceptedProtocols: new Set(['socks5']),
  probeTimeoutMs: 5000,
});
console.log('Result with 5s timeout:', agentRes ? `OK ping=${agentRes.ping}ms` : 'FAILED');

// Test 3: Verify probeViaIpify handles network errors
console.log('\n=== Test 3: Network error handling ===');
const mockFetch: ProxyFetch = async (url, init?) => {
  throw new Error('Simulated network failure');
};
const errResult = await probeViaIpify(mockFetch, 5000);
console.log('Error result:', errResult.ok === false ? 'OK (correctly failed)' : 'UNEXPECTED');
console.log('Error message:', errResult.error);

// Test 4: Verify probeViaIpify handles non-200 response
console.log('\n=== Test 4: Non-200 handling ===');
const mockFetchNon200: ProxyFetch = async (url, init?) => {
  return new Response('not found', { status: 404 });
};
const non200Result = await probeViaIpify(mockFetchNon200, 5000);
console.log('Non-200 result:', non200Result.ok === false ? 'OK (correctly failed)' : 'UNEXPECTED');
console.log('Error:', non200Result.error);

// Test 5: Verify probeViaIpify handles non-JSON response
console.log('\n=== Test 5: Non-JSON handling ===');
const mockFetchNoJson: ProxyFetch = async (url, init?) => {
  return new Response('plain text body', { status: 200 });
};
const noJsonResult = await probeViaIpify(mockFetchNoJson, 5000);
console.log('Non-JSON result:', noJsonResult.ok === false ? 'OK (correctly failed)' : 'UNEXPECTED');
console.log('Error:', noJsonResult.error);

// Test 6: Verify probeViaIpify handles JSON without ip field
console.log('\n=== Test 6: JSON without ip field ===');
const mockFetchNoIp: ProxyFetch = async (url, init?) => {
  return new Response('{"other": "data"}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const noIpResult = await probeViaIpify(mockFetchNoIp, 5000);
console.log('Missing IP result:', noIpResult.ok === false ? 'OK (correctly failed)' : 'UNEXPECTED');
console.log('Error:', noIpResult.error);
