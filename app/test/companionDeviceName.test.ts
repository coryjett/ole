import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { hostname } from 'node:os'
import { helperPath } from '../src/main/calendar'
import { companionDeviceName } from '../src/main/companion/deviceName'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
vi.mock('node:os', () => ({ hostname: vi.fn(() => 'MacBook-Pro-1056.local') }))
vi.mock('../src/main/calendar', () => ({ helperPath: vi.fn(() => '/fixture/yogurt-mac') }))
afterEach(() => vi.clearAllMocks())

it.each(["Alex's MacBook Pro", '李明的 MacBook Pro', 'Studio.local'])('uses the computer name without hostname rewriting (%s)', name => {
  vi.mocked(execFileSync).mockReturnValue(JSON.stringify({ name }))
  expect(companionDeviceName('darwin')).toBe(name)
  expect(execFileSync).toHaveBeenCalledWith('/fixture/yogurt-mac', ['computer-name'], {
    encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
  })
  expect(hostname).not.toHaveBeenCalled()
})
it.each(['{}', '{"name":null}', '{"name":""}', '{"name":"   "}', '{"name":42}', 'null', 'not JSON'])('falls back when the helper has no readable name (%s)', response => {
  vi.mocked(execFileSync).mockReturnValue(response)
  expect(companionDeviceName('darwin')).toBe('MacBook-Pro-1056')
})
it.each(['missing helper', 'helper failed', 'timeout'])('falls back after %s', reason => {
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error(reason) })
  expect(companionDeviceName('darwin')).toBe('MacBook-Pro-1056')
})
it.each(['win32', 'linux'])('keeps the hostname and never invokes the native helper on %s', platform => {
  expect(companionDeviceName(platform)).toBe('MacBook-Pro-1056')
  expect(execFileSync).not.toHaveBeenCalled()
  expect(helperPath).not.toHaveBeenCalled()
})
it('reads the computer name afresh on every call', () => {
  vi.mocked(execFileSync).mockReturnValueOnce(JSON.stringify({ name: "Alex's MacBook Pro" }))
    .mockReturnValueOnce(JSON.stringify({ name: "Alex's Studio" }))
  expect(companionDeviceName('darwin')).toBe("Alex's MacBook Pro")
  expect(companionDeviceName('darwin')).toBe("Alex's Studio")
  expect(execFileSync).toHaveBeenCalledTimes(2)
})
