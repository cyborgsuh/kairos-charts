/** Pure scale + formatting math. No state, no DOM, no Intl: every function ports 1:1. */

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Largest "nice" step (1, 2, 2.5, 5 x 10^n) that yields at most maxTicks ticks over span. */
export function niceStep(span: number, maxTicks: number): number {
  const raw = span / Math.max(1, maxTicks);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
}

export function niceTicks(min: number, max: number, maxTicks: number): number[] {
  if (!(max > min)) return [];
  const step = niceStep(max - min, maxTicks);
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

export function decimalsFor(price: number): number {
  const p = Math.abs(price);
  if (!(p > 0)) return 2;
  if (p >= 1) return 2;
  return clamp(Math.ceil(-Math.log10(p)) + 3, 4, 10);
}

export function fmtPrice(v: number, decimals: number): string {
  if (v !== v) return '-';
  const s = Math.abs(v).toFixed(decimals);
  const dot = s.indexOf('.');
  const int = dot < 0 ? s : s.slice(0, dot);
  let out = '';
  for (let i = 0; i < int.length; i++) {
    if (i > 0 && (int.length - i) % 3 === 0) out += ',';
    out += int[i];
  }
  return (v < 0 ? '-' : '') + out + (dot < 0 ? '' : s.slice(dot));
}

export function fmtPct(v: number): string {
  if (v !== v) return '-';
  const s = Math.abs(v).toFixed(2);
  return (v < 0 && s !== '0.00' ? '-' : '+') + s + '%';
}

export function fmtCompact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  return a >= 100 ? v.toFixed(0) : a >= 1 ? v.toFixed(2) : v.toFixed(4);
}

export function fmtDuration(ms: number): string {
  const m = Math.round(ms / 6e4);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
  const d = Math.floor(h / 24);
  return d + 'd' + (h % 24 ? ' ' + (h % 24) + 'h' : '');
}

const two = (n: number): string => (n < 10 ? '0' : '') + n;

/** mm:ss / h:mm:ss / "2d 3h" until a bar closes. */
export function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s >= 86400) return fmtDuration(ms);
  const h = Math.floor(s / 3600);
  return (h ? h + ':' : '') + two(Math.floor((s % 3600) / 60)) + ':' + two(s % 60);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface DateParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  dow: number;
}

export function dateParts(t: number, utc: boolean): DateParts {
  const dt = new Date(t);
  return utc
    ? { y: dt.getUTCFullYear(), mo: dt.getUTCMonth(), d: dt.getUTCDate(), h: dt.getUTCHours(), mi: dt.getUTCMinutes(), dow: dt.getUTCDay() }
    : { y: dt.getFullYear(), mo: dt.getMonth(), d: dt.getDate(), h: dt.getHours(), mi: dt.getMinutes(), dow: dt.getDay() };
}

export function fmtCrosshairTime(t: number, tf: number, utc: boolean): string {
  const p = dateParts(t, utc);
  const date = `${DAYS[p.dow]} ${p.d} ${MONTHS[p.mo]}`;
  return tf >= 864e5 ? `${date} ${p.y}` : `${date} ${two(p.h)}:${two(p.mi)}`;
}

const MIN = 6e4;
const HOUR = 36e5;
const DAY = 864e5;
/** Candidate label steps. Negative = calendar months (so -12 is a year). */
const STEPS = [MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, -1, -3, -6, -12, -24, -60, -120];
const stepMs = (s: number): number => (s > 0 ? s : -s * 30.44 * DAY);

export function pickTimeStep(msPerPx: number, minLabelPx: number): number {
  for (const s of STEPS) if (stepMs(s) / msPerPx >= minLabelPx) return s;
  return STEPS[STEPS.length - 1];
}

export interface TimeLabel {
  text: string;
  major: boolean;
}

/**
 * Label for a row at time `t` whose previous row was at `prev`, or null if no step boundary
 * was crossed between them. Works across collapsed breaks because it compares bucket keys,
 * not pixel distances.
 */
export function timeLabel(t: number, prev: number, step: number, utc: boolean, tzOffsetMs: number): TimeLabel | null {
  if (step > 0 && step < DAY) {
    const a = Math.floor((t - tzOffsetMs) / step);
    if (a === Math.floor((prev - tzOffsetMs) / step)) return null;
    const p = dateParts(t, utc);
    const dayChange = Math.floor((t - tzOffsetMs) / DAY) !== Math.floor((prev - tzOffsetMs) / DAY);
    return dayChange ? { text: `${p.d} ${MONTHS[p.mo]}`, major: true } : { text: `${two(p.h)}:${two(p.mi)}`, major: false };
  }
  const p = dateParts(t, utc);
  const q = dateParts(prev, utc);
  if (step > 0) {
    const days = step / DAY;
    const a = Math.floor((t - tzOffsetMs) / DAY / days);
    if (a === Math.floor((prev - tzOffsetMs) / DAY / days)) return null;
    if (p.y !== q.y) return { text: String(p.y), major: true };
    return p.mo !== q.mo ? { text: MONTHS[p.mo], major: true } : { text: String(p.d), major: false };
  }
  const k = -step;
  if (Math.floor((p.y * 12 + p.mo) / k) === Math.floor((q.y * 12 + q.mo) / k)) return null;
  if (p.y !== q.y || k >= 12) return { text: String(p.y), major: true };
  return { text: MONTHS[p.mo], major: false };
}
