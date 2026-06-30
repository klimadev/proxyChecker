export function normalizeProxyEntry(input: string): string | null {
  const trimmed = input.trim();

  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
    return null;
  }

  // Handle "protocol://host:port" format (e.g., "socks5://203.0.113.10:1080")
  // [^\s:]+ em vez de [a-zA-Z] porque listas podem ter homoglifos Unicode
  const schemeMatch = trimmed.match(/^([^\s:]+):\/\//);
  if (schemeMatch) {
    return `${schemeMatch[1].toLowerCase()}://${trimmed.slice(schemeMatch[0].length)}`;
  }

  // Handle "protocol:host:port" format (e.g., "socks5:203.0.113.10:1080")
  // Used by many free proxy lists (proxifly, etc.) — single colon, no //
  const protoHostPort = trimmed.match(/^([^\s:]+):([^:]+:\d+)$/);
  if (protoHostPort) {
    return `${protoHostPort[1].toLowerCase()}://${protoHostPort[2]}`;
  }

  // No protocol prefix → assume HTTP
  return `http://${trimmed}`;
}

export function normalizeProxySourceEntries(rawSource: string): string[] {
  return normalizeProxySourceEntriesTagged(rawSource).map(e => e.entry);
}

export interface TaggedEntry {
  entry: string;
  source: string;
}

/**
 * Same as normalizeProxySourceEntries, but tags each entry with the provider
 * it came from so the TUI can show "this proxy is from proxyscrape-v4".
 */
export function normalizeProxySourceEntriesTagged(
  rawSource: string,
  source: string = 'unknown',
): TaggedEntry[] {
  const seen = new Set<string>();
  const entries: TaggedEntry[] = [];

  for (const chunk of rawSource.split(/\r?\n|,/)) {
    const normalized = normalizeProxyEntry(chunk);

    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    entries.push({ entry: normalized, source });
  }

  return entries;
}
