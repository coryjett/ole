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
