import { readFileSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../scripts/native.mjs', import.meta.url), 'utf8')
const mac = source.slice(source.indexOf("if (process.platform === 'darwin')"), source.indexOf("if (process.platform !== 'win32'"))
describe.each([['POSIX', posix], ['Windows', win32]] as const)('%s paths', (_platform, { join }) => {
  it.each([0, 1, null])('builds the notification bridge before helpers and propagates status %s', status => {
    const spawnSync = vi.fn().mockReturnValueOnce({ status }).mockReturnValue({ status: 0 })
    const exit = vi.fn(code => { throw Error(`exit ${code}`) })
    expect(() => runInNewContext(mac, { join, here: '/build/scripts', spawnSync, process: { platform: 'darwin', execPath: 'node', exit } })).toThrow(`exit ${status ?? 1}`)
    expect(spawnSync.mock.calls[0].slice(0, 2)).toEqual(['node', [join('/build/scripts', 'notification-native.mjs')]])
    expect(spawnSync).toHaveBeenCalledTimes(status === 0 ? 2 : 1)
  })
})
