import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type NotificationSettings = { authorization: number; alerts: number; style: number }
let bridge: { settings(request: boolean): Promise<NotificationSettings> } | undefined
/** A subprocess would query its own notification identity, so this must run inside the app. */
export function macNotificationSettings(request: boolean): Promise<NotificationSettings> {
  if (!bridge) {
    const candidates = [process.resourcesPath && join(process.resourcesPath, 'bin/yogurt-notifications.node'),
      join(__dirname, '../../resources/bin/yogurt-notifications.node'), join(__dirname, '../../../resources/bin/yogurt-notifications.node')].filter((s): s is string => !!s)
    const path = candidates.find(existsSync)
    if (!path) throw new Error('Notification permission bridge is missing; rebuild the Mac helpers')
    bridge = createRequire(import.meta.url)(path)
  }
  return bridge!.settings(request)
}
