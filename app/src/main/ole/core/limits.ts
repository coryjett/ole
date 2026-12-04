// Ole: the local data limit Settings > Ole offers (#198): how long an account not used keeps the records Ole fetched for
// it. Pure, no imports, so the Settings screen shares the range with the main process.

/** days an unused account keeps its prefetched records unless `olePrefetchRetentionDays` says otherwise (accountStore.ts) */
export const RETENTION_DAYS = 90

/** what Settings accepts: a whole number in this range, anything else is not saved */
export const RETENTION_DAYS_RANGE = { min: 1, max: 365 } as const

/** a whole number within the range */
export const inRange = (v: unknown, r: { min: number; max: number }): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= r.min && v <= r.max
