const TIME_KEY = /(At|Back|Start|Date)$|^winStart$|^mat$/;

export const ms = (t) =>
  t && typeof t.toMillis === 'function' ? t.toMillis() : typeof t === 'number' ? t : 0;

// Turn Firestore timestamps and epoch-millisecond fields into readable ISO dates.
export function clean(v, key = '') {
  if (v && typeof v.toMillis === 'function') return new Date(v.toMillis()).toISOString();
  if (typeof v === 'number' && v > 1e12 && TIME_KEY.test(key)) return new Date(v).toISOString();
  if (Array.isArray(v)) return v.map((x) => clean(x, key));
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, k)]));
  return v;
}

export const pick = (obj, keys) =>
  clean(Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]])));
