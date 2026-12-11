import { execFileSync } from 'node:child_process'
import { hostname } from 'node:os'
import { helperPath } from '../calendar'

/** Read at pairing and each hello so a renamed Mac is reflected on reconnect. */
export function companionDeviceName(platform: string = process.platform): string {
  if (platform === 'darwin') try {
    const result = JSON.parse(execFileSync(helperPath(), ['computer-name'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    }))
    if (typeof result?.name === 'string' && result.name.trim()) return result.name.trim()
  } catch { /* Missing helper or computer name: keep the hostname fallback. */ }
  return hostname().replace(/\.local$/i, '')
}
