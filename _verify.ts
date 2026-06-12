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
  console.log('APROVADO: ping=' + result.ping + 'ms score=' + scored.score);
} else {
  console.log('FALHOU');
}
