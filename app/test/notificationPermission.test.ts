import { afterEach, expect, it, vi } from 'vitest'
import { createNotificationPermission } from '../src/main/notificationPermission'
import type { NotificationSettings } from '../src/main/notificationBridge'

afterEach(() => vi.restoreAllMocks())
const granted = { authorization: 2, alerts: 2, style: 1 }

it.each([
  [{ authorization: 0, alerts: 0, style: 0 }, 'unknown'],
  [{ authorization: 1, alerts: 1, style: 0 }, 'denied'],
  [granted, 'granted'],
  [{ authorization: 2, alerts: 1, style: 0 }, 'asked'],
  [{ authorization: 2, alerts: 2, style: 0 }, 'asked'],
  [{ authorization: 3, alerts: 2, style: 1 }, 'asked'],
] as const)('reads actual authorization and banner policy %j', async (state, access) => {
  const read = vi.fn(async () => state)
  expect(await createNotificationPermission(read).status()).toBe(access)
  expect(read).toHaveBeenCalledWith(false)
})

it('asks the native API and returns denial without inferring permission from a post or saved profile flag', async () => {
  const read = vi.fn(async () => ({ authorization: 1, alerts: 1, style: 0 }))
  expect(await createNotificationPermission(read).request()).toBe('denied')
  expect(read).toHaveBeenCalledExactlyOnceWith(true)
})

it('coalesces concurrent requests and status reads until the OS responds', async () => {
  let resolve!: (state: NotificationSettings) => void
  const read = vi.fn(() => new Promise<NotificationSettings>(done => { resolve = done }))
  const permission = createNotificationPermission(read)
  const a = permission.request(), b = permission.request(), status = permission.status()
  expect(read).toHaveBeenCalledOnce()
  resolve(granted)
  expect(await a).toBe('granted'); expect(await b).toBe('granted'); expect(await status).toBe('granted')
})

it('reflects changes in System Settings and logs only state changes', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  let state = granted
  const permission = createNotificationPermission(async () => state)
  await permission.status(); await permission.status()
  expect(log).toHaveBeenCalledTimes(1)
  state = { authorization: 1, alerts: 1, style: 0 }
  expect(await permission.status()).toBe('denied')
  expect(log).toHaveBeenCalledTimes(2)
  expect(log.mock.calls[1][0]).toContain('PRECALL permission state=denied')
})

it('makes a missing, unsigned or timed-out bridge unknown and retryable, with a redacted error', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const read = vi.fn().mockRejectedValueOnce(Error('Failure for guest@example.test https://call.example/secret')).mockResolvedValue(granted)
  const permission = createNotificationPermission(read)
  expect(await permission.request()).toBe('unknown')
  expect(log.mock.calls[0][0]).toContain('error=Failure for [email] [url]')
  expect(await permission.request()).toBe('granted')
})
