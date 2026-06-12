import * as p from '@clack/prompts';
import { PROTOCOLS, PROTOCOL_LABELS, type Protocol } from './proxy-config.js';

export interface WizardResult {
  protocols: Protocol[];
  minScore: number;
  residentialOnly: boolean;
  omniroute: boolean;
  testOpenCodeZen: boolean;
}

export async function runWizard(): Promise<WizardResult> {
  console.clear();

  p.intro('Proxy Checker');

  // ── Step 1: Protocol multi-select ───────────────────────────────────────────
  const protocolValues = (await p.multiselect({
    message: 'Protocolos aceitos (Espaço=alternar, Enter=confirmar):',
    options: PROTOCOLS.map(p => ({
      value: p,
      label: `${PROTOCOL_LABELS[p]} (${p}://)`,
    })),
    required: true,
    initialValues: [...PROTOCOLS],
  })) as Protocol[];

  // ── Step 2: Min score ───────────────────────────────────────────────────────
  const minScoreRaw = await p.text({
    message: 'Score mínimo (0-100):',
    placeholder: '0',
    validate(value) {
      if (value === '') return;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        return 'Valor deve estar entre 0 e 100';
      }
    },
  });
  const minScore = minScoreRaw === '' ? 0 : Math.min(100, Math.max(0, Number(minScoreRaw)));

  // ── Step 3: Residential only ────────────────────────────────────────────────
  const residentialOnly = await p.confirm({
    message: 'Apenas proxies residenciais?',
    initialValue: false,
  });

  // ── Step 4: OmniRoute export ────────────────────────────────────────────────
  const omniroute = await p.confirm({
    message: 'Exportar também em formato OmniRoute?',
    initialValue: false,
  });

  // ── Step 5: OpenCode Zen test ──────────────────────────────────────────────
  const testOpenCodeZen = await p.confirm({
    message: 'Testar proxies com OpenCode Zen? (verifica se funcionam com a API)',
    initialValue: false,
  });

  // ── Summary ─────────────────────────────────────────────────────────────────
  p.note(
    `Protocolos:       ${protocolValues.join(', ')}\n` +
    `Score mínimo:     ${minScore}\n` +
    `Residenciais?     ${residentialOnly ? 'Sim' : 'Não'}\n` +
    `OmniRoute?        ${omniroute ? 'Sim' : 'Não'}\n` +
    `Testar OpenCode Zen? ${testOpenCodeZen ? 'Sim' : 'Não'}`,
    'Resumo',
  );

  p.outro('Iniciando scan...');

  return { protocols: protocolValues, minScore, residentialOnly, omniroute, testOpenCodeZen };
}
