// Numbers in blast-radius summaries (spec 3.4): counts with thousands separators and sizes in
// binary units. Fixed English formatting, independent of the machine's locale.

/** `14600` → `14,600`. */
export function formatCount(n: number): string {
  const whole = Math.trunc(n);
  const sign = whole < 0 ? '-' : '';
  return sign + String(Math.abs(whole)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/** Binary units (1 KB = 1024 B), one decimal below 10, none from 10 up: `1.5 KB`, `7 MB`. */
export function formatBytes(n: number): string {
  let value = Math.max(0, n);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit > 0 && Math.round(value) >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const name = UNITS[unit] ?? 'B';
  if (unit === 0) return `${formatCount(value)} ${name}`;
  if (value < 10) {
    const one = Math.round(value * 10) / 10;
    if (one < 10) return `${one.toFixed(1).replace(/\.0$/, '')} ${name}`;
  }
  return `${formatCount(Math.round(value))} ${name}`;
}

/** `1 file`, `2 files`, `14,600 files`. */
export function countOf(n: number, noun: string): string {
  return `${formatCount(n)} ${n === 1 ? noun : `${noun}s`}`;
}
