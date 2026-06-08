export function normalizeProxyEntry(input: string): string | null {
  const trimmed = input.trim();

  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
    return null;
  }

  const normalizedScheme = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (!normalizedScheme) {
    return `http://${trimmed}`;
  }

  return `${normalizedScheme[1].toLowerCase()}://${trimmed.slice(normalizedScheme[0].length)}`;
}

export function normalizeProxySourceEntries(rawSource: string): string[] {
  const seen = new Set<string>();
  const entries: string[] = [];

  for (const chunk of rawSource.split(/\r?\n|,/)) {
    const normalized = normalizeProxyEntry(chunk);

    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    entries.push(normalized);
  }

  return entries;
}
