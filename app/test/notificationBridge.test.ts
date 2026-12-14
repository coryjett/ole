import { afterEach, expect, it, vi } from 'vitest'
const native = vi.hoisted(() => ({ exists: true, load: vi.fn(), settings: vi.fn(async (_request: boolean) => ({ authorization: 2, alerts: 2, style: 1 })) }))
vi.mock('node:fs', () => ({ existsSync: () => native.exists }))
vi.mock('node:module', () => ({ createRequire: () => (path: string) => { native.load(path); return { settings: native.settings } } }))
afterEach(() => { vi.resetModules(); vi.clearAllMocks(); native.exists = true })

it('loads the in-process addon once and forwards read versus request without a helper subprocess', async () => {
  const { macNotificationSettings } = await import('../src/main/notificationBridge')
  expect(await macNotificationSettings(false)).toMatchObject({ authorization: 2 })
  await macNotificationSettings(true)
  expect(native.load).toHaveBeenCalledOnce()
  expect(native.load.mock.calls[0][0].replaceAll('\\', '/')).toMatch(/resources\/bin\/yogurt-notifications\.node$/)
  expect(native.settings.mock.calls).toEqual([[false], [true]])
})

it('reports an incomplete build without loading any native code', async () => {
  native.exists = false
  const { macNotificationSettings } = await import('../src/main/notificationBridge')
  expect(() => macNotificationSettings(false)).toThrow('rebuild the Mac helpers')
  expect(native.load).not.toHaveBeenCalled()
})
