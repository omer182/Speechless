/** Small in-memory rate limits: `max` uses of a key per window. Cleared by a restart. */
const buckets = new Map<string, { n: number; until: number }>();

/** Counts one use of `key`; false once it has been used `max` times in the window. */
export function allow(key: string, max: number, windowMs: number, now = Date.now()): boolean {
  let b = buckets.get(key);
  if (!b || b.until <= now) buckets.set(key, (b = { n: 0, until: now + windowMs }));
  if (b.n >= max) return false;
  b.n++;
  return true;
}

/** Looks without counting: true while `key` still has room. */
export function hasRoom(key: string, max: number, now = Date.now()): boolean {
  const b = buckets.get(key);
  return !b || b.until <= now || b.n < max;
}

/** The key an address is limited under. IPv6 counts by /64: one home or phone holds a whole /64. */
export function ipKey(addr: unknown): string {
  if (typeof addr !== 'string' || !addr) return 'unknown';
  const a = addr.toLowerCase().split('%')[0];
  if (!a.includes(':')) return a;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1];
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export function sweepLimits(now = Date.now()) {
  for (const [key, b] of buckets) if (b.until <= now) buckets.delete(key);
}
