import type { Access } from './permissions'
import { macNotificationSettings, type NotificationSettings } from './notificationBridge'
import { createPreCallLog } from './preCallLog'

/** Read the current signed app's OS state; migrated profile flags and successful posts are not authorization. */
export function createNotificationPermission(read: (request: boolean) => Promise<NotificationSettings> = macNotificationSettings) {
  const log = createPreCallLog()
  let pending: Promise<Access> | undefined
  async function check(request: boolean): Promise<Access> {
    try {
      const state = await read(request)
      const access: Access = state.authorization === 1 ? 'denied'
        : state.authorization === 2 ? state.alerts === 2 && state.style !== 0 ? 'granted' : 'asked'
        : state.authorization === 3 ? 'asked' : 'unknown'
      log('permission', `state=${access} authorization=${state.authorization} alerts=${state.alerts} style=${state.style}`)
      return access
    } catch (error) { log('permission', 'state=unknown', undefined, error); return 'unknown' }
  }
  return { status: () => pending ?? check(false), request: () => pending ??= check(true).finally(() => { pending = undefined }) }
}
