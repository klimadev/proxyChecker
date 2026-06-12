import { testProxy } from './proxy-scanner.ts';
import { scoreProxyResult } from './proxy-results.ts';

const result = await testProxy({
  proxyStr: 'socks5://69.61.200.104:36181',
  isTestMode: true,
  includeCloud: true,
  acceptedProtocols: new Set(['socks5']),
  probeTimeoutMs: 5000,
});

if (result) {
  const scored = scoreProxyResult(result);
  console.log('✅ Proxy APROVADO!');
  console.log('   Ping:', result.ping, 'ms');
  console.log('   Score:', scored.score);
  console.log('   ISP:', result.isp);
  console.log('   Country:', result.country);
  console.log('   Cloud:', result.isCloud ? 'Sim' : 'Não');
} else {
  console.log('❌ Proxy FALHOU');
}
