import { createHash } from 'node:crypto'

/** Calendar data never belongs in diagnostics, including errors returned by the OS. */
export function preCallError(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[\w.+-]+@[\w.-]+/g, '[email]')
    .replace(/[\r\n]+/g, ' ').slice(0, 300)
}
export const preCallEventHash = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 16)

/** Separate channels keep a polling gate from repeating a notification or source result. */
export function createPreCallLog(write: (line: string) => void = line => console.info(line)) {
  const last = new Map<string, string>()
  return (channel: string, state: string, eventId?: string, error?: unknown) => {
    const event = eventId ? preCallEventHash(eventId) : undefined
    const key = `${channel}:${event ?? ''}`
    const line = `PRECALL ${channel}${event ? ` event=${event}` : ''} ${state}${error === undefined ? '' : ` error=${preCallError(error)}`}`
    if (last.get(key) === line) return
    if (last.size >= 1000) last.delete(last.keys().next().value!)
    last.set(key, line); write(line)
  }
}
