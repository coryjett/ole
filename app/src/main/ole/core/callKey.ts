// Ole: one key per lookup (#74, #198): same tool, same arguments, whatever the key order, case or spacing in values.
const normalise = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

function canonical(v: unknown): unknown {
  if (typeof v === 'string') return normalise(v)
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])]))
  return v
}

export function callKey(name: string, args: unknown): string {
  return `${name} ${JSON.stringify(canonical(args))}`
}

/**
 * The exact key of a lookup (#198), for the call's local store and the live caches: key order does not matter, and
 * string values are only trimmed with their spacing collapsed. Case is kept, so two records whose ids differ only in
 * case never share a cached answer.
 */
export function exactKey(name: string, args: unknown): string {
  const exact = (v: unknown): unknown => {
    if (typeof v === 'string') return v.trim().replace(/\s+/g, ' ')
    if (Array.isArray(v)) return v.map(exact)
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, exact((v as Record<string, unknown>)[k])]))
    return v
  }
  return `${name} ${JSON.stringify(exact(args))}`
}
