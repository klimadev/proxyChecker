import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Agent } from 'http';
import pLimit from 'p-limit';
import fs from 'fs/promises';
import { PROXY_SOURCE_URLS } from './proxy-config.js';
import { measureAdaptiveSpeed, measureProxyLatency } from './proxy-probe.js';
import { persistProxyResults } from './proxy-storage.js';
import { scoreProxyResult, type ProxyResult } from './proxy-results.js';
import { normalizeProxySourceEntries } from './proxy-source.js';

// --- CONFIGURAÇÕES ---
const TEST_TARGET_PROXY = 'http://179.96.28.58:80';
const CONCURRENCY = 50; // Concorrência alta para varrer rápido
const MAX_TIMEOUT_PING = 3000; // 3s para responder o ping
const TARGET_URL = 'https://www.google.com';
const OUTPUT_FILE = 'TEST/bons_proxies_residenciais.json';

const CLOUD_PROVIDERS = ['DigitalOcean', 'Amazon', 'Google', 'Microsoft', 'Hetzner', 'OVH', 'Oracle', 'Linode', 'Alibaba', 'Vultr', 'Choopa'];

const args = process.argv.slice(2);
const IS_TEST_MODE = args.includes('--test');

function getAgent(proxyUrl: string): Agent | null {
    // Mantemos false para encontrar o máximo de proxies possível
    if (proxyUrl.startsWith('socks')) return new SocksProxyAgent(proxyUrl);
    if (proxyUrl.startsWith('http')) return new HttpsProxyAgent(proxyUrl);
    return null;
}

async function checkISP(ip: string) {
    try {
        const res = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,city,isp,org`);
        return await res.json() as any;
    } catch (e) { return {}; }
}

async function testProxy(proxyStr: string): Promise<ProxyResult | null> {
    let formattedProxy = proxyStr;
    if (!formattedProxy.includes('://')) formattedProxy = `http://${formattedProxy}`;

    const agent = getAgent(formattedProxy);
    if (!agent) return null;

    if (IS_TEST_MODE) console.log(`⏳ [1/3] Pingando: ${formattedProxy}...`);

    try {
        const latency = await measureProxyLatency(agent, TARGET_URL, MAX_TIMEOUT_PING, 3);

        if (latency) {
            // 2. Verifica ISP
            if (IS_TEST_MODE) console.log(`⏳ [2/3] Checando ISP...`);
            const ip = formattedProxy.split('://')[1].split(':')[0];
            const geoData = await checkISP(ip);
            const ispName = geoData.isp || geoData.org || 'Desconhecido';

            const isCloud = CLOUD_PROVIDERS.some(p =>
                ispName.toLowerCase().includes(p.toLowerCase()) ||
                (geoData.org && geoData.org.toLowerCase().includes(p.toLowerCase()))
            );

            const isResidential = !isCloud;

            // Só processa se for residencial
            if (!isResidential) return null;

            // 3. Teste de Velocidade (Só se for Ping bom ou Test Mode)
            let mbps = 0;
            if (IS_TEST_MODE || latency.medianPing < 800 || latency.successRate >= 0.67) {
                if (IS_TEST_MODE) console.log(`⏳ [3/3] Medindo Velocidade de Download...`);
                mbps = await measureAdaptiveSpeed(agent, 10000);
            }

            return {
                proxy: formattedProxy,
                ping: latency.medianPing,
                p95Ping: latency.p95Ping,
                successRate: latency.successRate,
                mbps,
                isp: ispName,
                country: geoData.country || 'Unknown',
                isResidential
            };
        }
    } catch (e) {
        if (IS_TEST_MODE) console.log(`❌ Erro: ${(e as Error).message}`);
    } finally {
        agent.destroy();
    }
    return null;
}

async function main() {
    let proxiesToTest: string[] = [];

    if (IS_TEST_MODE) {
        console.log("🧪 MODO DE TESTE ÚNICO");
        proxiesToTest = [TEST_TARGET_PROXY];
    } else {
        console.log("🌍 MODO SCAN GLOBAL PARA PROXIES RESIDENCIAIS");
        try {
            const rawList = await (await fetch('https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt')).text();
            const sources = await Promise.all(PROXY_SOURCE_URLS.map(async (url) => await (await fetch(url)).text()));
            proxiesToTest = normalizeProxySourceEntries([rawList, ...sources].join('\n'));
            console.log(`📋 Carregados ${proxiesToTest.length} proxies.`);
        } catch (e) { return; }
    }

    const limit = pLimit(IS_TEST_MODE ? 1 : CONCURRENCY);
    const results: ProxyResult[] = [];

    const tasks = proxiesToTest.map(proxy => {
        return limit(async () => {
            const result = await testProxy(proxy);
            if (result) {
                const scoredResult = scoreProxyResult(result);
                results.push(scoredResult);

                const icon = '🏠';
                const speedLabel = scoredResult.mbps > 0 ? `| 🚀 ${scoredResult.mbps} Mbps` : '';

                if (IS_TEST_MODE) {
                    console.log("\n🎉 RELATÓRIO FINAL:");
                    console.log(`   Ping:    ${scoredResult.ping}ms`);
                    console.log(`   P95:     ${(scoredResult.p95Ping ?? 0)}ms`);
                    console.log(`   Rate:    ${(((scoredResult.successRate ?? 0) * 100)).toFixed(0)}%`);
                    console.log(`   Speed:   ${scoredResult.mbps} Mbps`);
                    console.log(`   Score:   ${scoredResult.score}`);
                    console.log(`   Type:    RESIDENCIAL`);
                    console.log(`   ISP:     ${scoredResult.isp} (${scoredResult.country})`);
                    console.log(`   Proxy:   ${scoredResult.proxy}\n`);
                } else {
                    // Log resumido no scan
                    // Mostra residenciais com bom ping ou velocidade
                    if (scoredResult.mbps > 1 || scoredResult.ping < 1000) {
                        console.log(`[${scoredResult.ping}ms|score:${scoredResult.score}] ${icon} ${scoredResult.isp} ${speedLabel}`);
                    }
                }
            }
        });
    });

    await Promise.all(tasks);

    if (IS_TEST_MODE) {
        if (results.length === 0) {
            console.log("\n⚠️  Modo de teste concluído sem proxy válido; o alvo de teste pode estar indisponível.");
        } else {
            console.log(`\n✅ Modo de teste concluído com ${results.length} resultado(s).`);
        }
        return;
    }

    if (results.length > 0) {
        const savedResults = await persistProxyResults(OUTPUT_FILE, results);

        console.log("\n\n🏆 TOP 5 CAMPEÕES RESIDENCIAIS:");
        savedResults.slice(0, 5).forEach(p => {
             console.log(`🚀 ${p.mbps} Mbps | 📶 ${p.ping}ms | score:${p.score} | ${p.isp} | ${p.proxy}`);
        });

        // Salva em arquivo
        console.log(`\n💾 Lista salva em '${OUTPUT_FILE}' com ${savedResults.length} proxies residenciais.`);
    }
}

main();
