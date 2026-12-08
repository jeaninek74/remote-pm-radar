export const RECYCLE_HEAP_FRACTION = 0.75;
export const RECYCLE_RSS_FRACTION = 0.65;
export const RSS_WATCH_FRACTION = 0.7;
export const DEFAULT_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;
export const PEAK_LOG_STEP_BYTES = 16 * 1024 * 1024;
export const RECYCLE_SLOT_HEADROOM_MS = 3 * 60_000;

export function heapIsHigh(heapUsed: number, heapLimit: number): boolean {
  return heapUsed >= RECYCLE_HEAP_FRACTION * heapLimit;
}

export function memoryLimitBytes(
  constrained: number = process.constrainedMemory?.() ?? 0,
  envMb: string | undefined = process.env.MEMORY_LIMIT_MB,
): number {
  const envLimitMb = Number(envMb);
  if (envMb !== undefined && Number.isFinite(envLimitMb) && envLimitMb > 0) {
    return envLimitMb * 1024 * 1024;
  }
  if (constrained > 0 && constrained < 2 ** 50) return constrained;
  return DEFAULT_MEMORY_LIMIT_BYTES;
}

export function memoryIsHigh({
  heapUsed,
  heapLimit,
  rss,
  memoryLimit,
}: {
  heapUsed: number;
  heapLimit: number;
  rss: number;
  memoryLimit: number;
}): boolean {
  return heapIsHigh(heapUsed, heapLimit) || rss >= RECYCLE_RSS_FRACTION * memoryLimit;
}

export function shouldRecycle({
  heapUsed,
  heapLimit,
  rss,
  memoryLimit,
  refreshing,
  discoveryRunning,
  msToNextSlot,
}: {
  heapUsed: number;
  heapLimit: number;
  rss: number;
  memoryLimit: number;
  refreshing: boolean;
  discoveryRunning: boolean;
  msToNextSlot: number;
}): boolean {
  return memoryIsHigh({ heapUsed, heapLimit, rss, memoryLimit })
    && !refreshing
    && !discoveryRunning
    && msToNextSlot >= RECYCLE_SLOT_HEADROOM_MS;
}

export function peakToLog(
  rss: number,
  memoryLimit: number,
  lastLoggedPeak: number,
): { log: boolean; lastLoggedPeak: number } {
  if (rss < RSS_WATCH_FRACTION * memoryLimit) return { log: false, lastLoggedPeak: 0 };
  if (rss >= lastLoggedPeak + PEAK_LOG_STEP_BYTES) return { log: true, lastLoggedPeak: rss };
  return { log: false, lastLoggedPeak };
}
