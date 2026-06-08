import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { mergeProxyResults, type ProxyResult, type ScoredProxyResult } from './proxy-results.js';

export async function readProxyResults(filePath: string): Promise<ProxyResult[]> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);

    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

export async function persistProxyResults(
  filePath: string,
  incoming: ProxyResult[],
): Promise<ScoredProxyResult[]> {
  await fs.mkdir(dirname(filePath), { recursive: true });

  const existing = await readProxyResults(filePath);
  const merged = mergeProxyResults(existing, incoming);
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.tmp`);

  await fs.writeFile(tempPath, JSON.stringify(merged, null, 2), 'utf8');
  await fs.rename(tempPath, filePath);

  return merged;
}
