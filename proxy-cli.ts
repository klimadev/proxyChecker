import { PROTOCOLS, type Protocol } from './proxy-config.js';

export interface CliConfig {
  protocols: Protocol[];
  minScore: number;
  residentialOnly: boolean;
  isTestMode: boolean;
  isInteractive: boolean;
  /** File path to an OmniRoute bulk-import file for adding custom proxies. */
  omnirouteImport?: string;
  /** When true, also export results in OmniRoute bulk format. */
  omniroute: boolean;
  /** When true, test approved proxies with OpenCode Zen API. */
  testOpenCodeZen: boolean;
  /** When true, enable verbose debug logging throughout the scan. */
  isDebug: boolean;
}

const HELP_TEXT = `
Uso: node check_proxy.js [opcoes]

Opcoes:
  --protocols <lista>    Protocolos aceitos (ex: http,socks5 — padrao: todos)
  --min-score <num>      Score minimo 0-100 (padrao: 0)
  --residential-only     Testar apenas proxies residenciais
  --omniroute            Exportar resultados tambem em formato OmniRoute
  --omniroute-import <f> Importar proxies de arquivo OmniRoute bulk
  --opencode-zen         Testar proxies aprovados com OpenCode Zen API
  --test                 Modo teste: busca CDN, testa amostra de 30 proxies
  --debug                Log detalhado de cada etapa do scan
  --help                 Mostrar esta ajuda

Exemplos:
  node check_proxy.js
  node check_proxy.js --protocols http,socks5 --min-score 50
  node check_proxy.js --protocols socks5 --min-score 70 --residential-only --omniroute
  node check_proxy.js --omniroute-import meus_proxies.txt
  node check_proxy.js --opencode-zen
  node check_proxy.js --test
  node check_proxy.js --test --debug
`;

function showHelp(): void {
  console.log(HELP_TEXT);
  process.exit(0);
}

const SUPPORTED_FLAGS = new Set([
  '--protocols',
  '--min-score',
  '--residential-only',
  '--omniroute',
  '--omniroute-import',
  '--opencode-zen',
  '--test',
  '--debug',
  '--help',
]);

export function parseCliArgs(args: string[]): CliConfig {
  const hasFlags = args.some(a => SUPPORTED_FLAGS.has(a));
  let i = 0;

  const config: CliConfig = {
    protocols: [...PROTOCOLS],
    minScore: 0,
    residentialOnly: false,
    isTestMode: false,
    isInteractive: !hasFlags,
    omniroute: false,
    testOpenCodeZen: false,
    isDebug: false,
  };

  while (i < args.length) {
    switch (args[i]) {
      case '--help':
        showHelp();

      case '--protocols': {
        i += 1;
        const raw = args[i];
        if (!raw) {
          console.error('--protocols requer uma lista separada por virgula');
          process.exit(1);
        }
        const selected = raw.split(',').map(s => s.trim().toLowerCase() as Protocol);

        const invalid = selected.filter(s => !(PROTOCOLS as readonly string[]).includes(s));
        if (invalid.length > 0) {
          console.error(`Protocolos invalidos: ${invalid.join(', ')}. Aceitos: ${PROTOCOLS.join(', ')}`);
          process.exit(1);
        }

        config.protocols = selected;
        break;
      }

      case '--min-score': {
        i += 1;
        const raw = args[i];
        if (!raw) {
          console.error('--min-score requer um numero 0-100');
          process.exit(1);
        }
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          console.error('--min-score deve ser um numero entre 0 e 100');
          process.exit(1);
        }
        config.minScore = parsed;
        break;
      }

      case '--residential-only':
        config.residentialOnly = true;
        break;

      case '--omniroute':
        config.omniroute = true;
        break;

      case '--omniroute-import': {
        i += 1;
        const filePath = args[i];
        if (!filePath) {
          console.error('--omniroute-import requer um caminho de arquivo');
          process.exit(1);
        }
        config.omnirouteImport = filePath;
        break;
      }

      case '--test':
        config.isTestMode = true;
        break;

      case '--opencode-zen':
        config.testOpenCodeZen = true;
        break;

      case '--debug':
        config.isDebug = true;
        break;

      default:
        i += 1;
        continue;
    }

    i += 1;
  }

  return config;
}
