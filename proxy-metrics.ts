export function calculateMedian(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 0) {
    return Number(((sorted[middle - 1] + sorted[middle]) / 2).toFixed(3));
  }

  return sorted[middle];
}

export function calculateP95(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));

  return sorted[index];
}

export function calculateSuccessRate(successes: number, attempts: number): number {
  if (attempts <= 0) {
    return 0;
  }

  return Number((successes / attempts).toFixed(3));
}

export function calculateThroughputMbps(bytesDownloaded: number, durationMs: number): number {
  if (durationMs <= 0 || bytesDownloaded <= 0) {
    return 0;
  }

  const megabits = (bytesDownloaded * 8) / 1_000_000;
  const seconds = durationMs / 1000;

  return Number((megabits / seconds).toFixed(2));
}
