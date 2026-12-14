import { expect, it, vi } from 'vitest'
import { createPreCallLog, preCallEventHash } from '../src/main/preCallLog'

it('logs changes independently per event and channel, using only a hashed id', () => {
  const write = vi.fn(), log = createPreCallLog(write)
  log('gate', 'state=no-call-link', 'private-event-id')
  log('gate', 'state=no-call-link', 'private-event-id')
  log('gate', 'state=eligible', 'private-event-id')
  log('notification', 'state=shown', 'private-event-id')
  log('gate', 'state=eligible', 'private-event-id')
  expect(write).toHaveBeenCalledTimes(3)
  for (const [line] of write.mock.calls) {
    expect(line).not.toContain('private-event-id')
    expect(line).toMatch(/^PRECALL \w+ event=[a-f0-9]{16} state=/)
  }
  expect(write.mock.calls[0][0]).toContain(preCallEventHash('private-event-id'))
})

it('redacts addresses and links in native errors and flattens log injection', () => {
  const write = vi.fn(), log = createPreCallLog(write)
  log('notification', 'state=failed', 'id', Error('guest@example.test\nhttps://meet.example/private'))
  expect(write.mock.calls[0][0]).toMatch(/error=\[email\] \[url\]$/)
})
