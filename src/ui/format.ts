export function bytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${n} B`;
}

export function rate(bps: number | undefined): string {
  return bps ? `${Math.round(bps / (1024 * 1024))} MB/s` : '';
}

export function eta(s: number | undefined): string {
  if (s === undefined || !Number.isFinite(s)) return '';
  if (s < 60) return `${Math.max(1, Math.ceil(s))} s left`;
  return `${Math.ceil(s / 60)} min left`;
}

export const shortHash = (h: string | undefined | null) => (h && h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h ?? '');

export const pct = (done = 0, total = 0) => (total > 0 ? Math.min(100, (done / total) * 100) : 0);
