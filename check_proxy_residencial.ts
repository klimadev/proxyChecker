import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Agent } from 'http';
import pLimit from 'p-limit';
import fs from 'fs/promises';

// --- CONFIGURAÇÕES ---
const TEST_TARGET_PROXY = 'http://179.96.28.58:80';
const CONCURRENCY = 50; // Concorrência alta para varrer rápido
const MAX_TIMEOUT_PING = 3000; // 3s para responder o ping
const TARGET_URL = 'https://www.google.com';

// URL para teste de velocidade (1MB apenas, para ser rápido e não travar)
const SPEED_TEST_URL = 'https://speed.cloudflare.com/__down?bytes=1000000';

const CLOUD_PROVIDERS = ['DigitalOcean', 'Amazon', 'Google', 'Microsoft', 'Hetzner', 'OVH', 'Oracle', 'Linode', 'Alibaba', 'Vultr', 'Choopa'];

interface ProxyResult {
    proxy: string;
    ping: number;     // Latência em ms
    mbps: number;     // Velocidade em MegaBits por segundo
    isp: string;
    country: string;
    isResidential: boolean;
}

const args = process.argv.slice(2);
const IS_TEST_MODE = args.includes('--test');

function getAgent(proxyUrl: string): Agent | null {
    // Mantemos false para encontrar o máximo de proxies possível
    const opts = { rejectUnauthorized: false };
    if (proxyUrl.startsWith('socks')) return new SocksProxyAgent(proxyUrl, opts);
    if (proxyUrl.startsWith('http')) return new HttpsProxyAgent(proxyUrl, opts);
    return null;
}

// Mede quantos MB/s o proxy aguenta
async function measureSpeed(agent: Agent): Promise<number> {
    try {
        const start = performance.now();
        const res = await fetch(SPEED_TEST_URL, {
            agent,
            signal: AbortSignal.timeout(10000) // 10s max para baixar 1MB
        });

        if (!res.ok) return 0;

        const buffer = await res.arrayBuffer();
        const end = performance.now();

        const durationSeconds = (end - start) / 1000;
        const bits = buffer.byteLength * 8;
        const mbps = (bits / 1_000_000) / durationSeconds;

        return parseFloat(mbps.toFixed(2));
    } catch (e) {
        return 0; // Se falhar o download, retorna 0 mas mantém o proxy válido pelo ping
    }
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

    const start = performance.now();
    try {
        // 1. Teste de Latência (Ping)
        const res = await fetch(TARGET_URL, {
            agent: agent,
            signal: AbortSignal.timeout(MAX_TIMEOUT_PING),
            method: 'HEAD'
        });

        const ping = Math.round(performance.now() - start);

        if (res.ok) {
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
            if (IS_TEST_MODE || ping < 800) {
                if (IS_TEST_MODE) console.log(`⏳ [3/3] Medindo Velocidade de Download (1MB)...`);
                mbps = await measureSpeed(agent);
            }

            return {
                proxy: formattedProxy,
                ping,
                mbps,
                isp: ispName,
                country: geoData.country || 'Unknown',
                isResidential
            };
        }
    } catch (e) {
        if (IS_TEST_MODE) console.log(`❌ Erro: ${(e as Error).message}`);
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
            proxiesToTest = rawList.split('\n').map(p => p.trim()).filter(p => p);
            console.log(`📋 Carregados ${proxiesToTest.length} proxies.`);
        } catch (e) { return; }
    }

    const limit = pLimit(IS_TEST_MODE ? 1 : CONCURRENCY);
    const results: ProxyResult[] = [];

    const tasks = proxiesToTest.map(proxy => {
        return limit(async () => {
            const result = await testProxy(proxy);
            if (result) {
                results.push(result);

                const icon = '🏠';
                const speedLabel = result.mbps > 0 ? `| 🚀 ${result.mbps} Mbps` : '';

                if (IS_TEST_MODE) {
                    console.log("\n🎉 RELATÓRIO FINAL:");
                    console.log(`   Ping:    ${result.ping}ms`);
                    console.log(`   Speed:   ${result.mbps} Mbps`);
                    console.log(`   Type:    RESIDENCIAL`);
                    console.log(`   ISP:     ${result.isp} (${result.country})`);
                    console.log(`   Proxy:   ${result.proxy}\n`);
                } else {
                    // Log resumido no scan
                    // Mostra residenciais com bom ping ou velocidade
                    if (result.mbps > 1 || result.ping < 1000) {
                        console.log(`[${result.ping}ms] ${icon} ${result.isp} ${speedLabel}`);
                    }
                }
            }
        });
    });

    await Promise.all(tasks);

    if (!IS_TEST_MODE && results.length > 0) {
        // Ordena por velocidade, depois por ping
        results.sort((a, b) => b.mbps - a.mbps || a.ping - b.ping);

        console.log("\n\n🏆 TOP 5 CAMPEÕES RESIDENCIAIS:");
        results.slice(0, 5).forEach(p => {
             console.log(`🚀 ${p.mbps} Mbps | 📶 ${p.ping}ms | ${p.isp} | ${p.proxy}`);
        });

        // Salva em arquivo
        await fs.writeFile('TEST/bons_proxies_residenciais.json', JSON.stringify(results, null, 2));
        console.log(`\n💾 Lista salva em 'TEST/bons_proxies_residenciais.json' com ${results.length} proxies residenciais.`);
    }
}

main();