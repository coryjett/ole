import { EventEmitter } from 'node:events'
import dgram from 'node:dgram'
import { createRequire } from 'node:module'
import { networkInterfaces } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bonjourAdvertiser, type Advertiser } from '../src/main/companion/advertise'

vi.mock('node:os', () => ({ networkInterfaces: vi.fn() }))
const require = createRequire(import.meta.url)
const systemOs: typeof import('node:os') = require('node:os')
const dns: { decode(buffer: Buffer): { answers?: { type: string; data: unknown; ttl: number }[] } } = require('dns-packet')
const interfaces = (address: string, name = 'en0'): ReturnType<typeof networkInterfaces> => ({ [name]: [{ family: 'IPv4', internal: false, address, netmask: '255.255.255.0', cidr: `${address}/24`, mac: '02:00:00:00:00:01' }] })
function network(value: ReturnType<typeof networkInterfaces>) {
  vi.mocked(networkInterfaces).mockReturnValue(value)
  vi.mocked(systemOs.networkInterfaces).mockReturnValue(value)
}

class Socket extends EventEmitter {
  error: NodeJS.ErrnoException | null = null
  sent = 0
  packets: ReturnType<typeof dns.decode>[] = []
  close = vi.fn((cb?: () => void) => cb?.())
  bind(_port: number, _address: unknown, cb: () => void) { setTimeout(() => { this.emit('listening'); cb() }, 0) }
  address() { return { port: 5353 } }
  addMembership() {}
  dropMembership() {}
  setMulticastTTL() {}
  setMulticastLoopback() {}
  setMulticastInterface() {}
  send(_buffer: Buffer, _offset: number, _length: number, _port: number, _address: string, cb: (error: NodeJS.ErrnoException | null) => void) {
    this.sent++
    this.packets.push(dns.decode(_buffer))
    const error = this.error
    setTimeout(() => cb(error), 0)
  }
}

let socket: Socket
let sockets: Socket[]
let adv: Advertiser
const advert = { name: 'Yogurt test', port: 50500, txt: { pairing: '1' } }
beforeEach(() => {
  vi.useFakeTimers()
  socket = new Socket()
  sockets = []
  vi.spyOn(dgram, 'createSocket').mockImplementation(() => {
    const next = sockets.length ? new Socket() : socket
    sockets.push(next)
    return next as unknown as ReturnType<typeof dgram.createSocket>
  })
  vi.spyOn(systemOs, 'networkInterfaces')
  network(interfaces('192.0.2.2'))
  adv = bonjourAdvertiser(vi.fn())
  adv.onFailure = vi.fn()
  adv.onRecovery = vi.fn()
})
afterEach(async () => {
  const stopped = adv.destroy?.()
  await vi.advanceTimersByTimeAsync(10)
  await stopped
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each(['EHOSTUNREACH', 'EPERM', 'EACCES'])('reports a refused multicast send once for %s, even though Bonjour ignores it', async (code) => {
  socket.error = Object.assign(new Error('send failed'), { code })
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(socket.sent).toBeGreaterThan(3)
  expect(adv.onFailure).toHaveBeenCalledTimes(1)
})

it('does not report failure on a healthy network without any phone or incoming packets', async () => {
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(socket.sent).toBeGreaterThan(3)
  expect(adv.onFailure).not.toHaveBeenCalled()
  expect(adv.onRecovery).toHaveBeenCalledTimes(1)
})

it('retries a refused announcement and recovers without restarting pairing', async () => {
  socket.error = Object.assign(new Error('No route to host'), { code: 'EHOSTUNREACH' })
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  expect(adv.onFailure).toHaveBeenCalledTimes(1)
  expect(adv.onRecovery).not.toHaveBeenCalled()
  socket.error = null
  await vi.advanceTimersByTimeAsync(1100)
  expect(adv.onRecovery).toHaveBeenCalledTimes(1)
  // Losing permission after an earlier successful announcement must be observable too.
  socket.error = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
  await vi.advanceTimersByTimeAsync(4000)
  expect(adv.onFailure).toHaveBeenCalledTimes(2)
  socket.error = null
  await vi.advanceTimersByTimeAsync(1100)
  expect(adv.onRecovery).toHaveBeenCalledTimes(2)
})

it.each(['ENETDOWN', 'ENETUNREACH', 'ENOBUFS', 'EINVAL'])('does not call a %s failure a permission block', async (code) => {
  socket.error = Object.assign(new Error('network changed'), { code })
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  expect(adv.onFailure).not.toHaveBeenCalled()
})

it('does not call a missing route a permission block while offline', async () => {
  vi.mocked(networkInterfaces).mockReturnValue({})
  socket.error = Object.assign(new Error('No route to host'), { code: 'EHOSTUNREACH' })
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  expect(adv.onFailure).not.toHaveBeenCalled()
})

it('handles a fatal socket error through the Bonjour error callback', async () => {
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(1000)
  socket.emit('error', Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
  expect(adv.onFailure).toHaveBeenCalledTimes(1)
})

it('does not turn a warning from an unused multicast interface into a failure', async () => {
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(1000)
  socket.emit('error', Object.assign(new Error('No route to host'), { code: 'EHOSTUNREACH' }))
  expect(adv.onFailure).not.toHaveBeenCalled()
})

it('stops retries and ignores late send results after cancellation or destruction', async () => {
  socket.error = Object.assign(new Error('send failed'), { code: 'EPERM' })
  adv.publish(advert)
  adv.stop()
  await vi.advanceTimersByTimeAsync(2000)
  expect(adv.onFailure).not.toHaveBeenCalled()
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  expect(adv.onFailure).toHaveBeenCalledTimes(1)
  const stopped = adv.destroy?.()
  await vi.advanceTimersByTimeAsync(10)
  await stopped
  const sent = socket.sent
  await vi.advanceTimersByTimeAsync(10_000)
  expect(socket.sent).toBe(sent)
  expect(socket.close).toHaveBeenCalledTimes(1)
  expect(adv.onFailure).toHaveBeenCalledTimes(1)
  expect(adv.onRecovery).not.toHaveBeenCalled()
})


const addresses = (s: Socket) => s.packets.flatMap(p => p.answers ?? []).filter(r => r.type === 'A' && r.ttl > 0).map(r => r.data)
it('rebuilds the advert and socket after an address change, without restarting the companion', async () => {
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  expect(addresses(socket)).toContain('192.0.2.2')
  expect(sockets).toHaveLength(1)
  network(interfaces('198.51.100.9'))
  await vi.advanceTimersByTimeAsync(4000)
  expect(addresses(sockets.at(-1)!)).toContain('198.51.100.9')
  expect(sockets).toHaveLength(2)
  expect(socket.close).toHaveBeenCalledOnce()
  expect(addresses(sockets[1])).toContain('198.51.100.9')
  expect(addresses(sockets[1])).not.toContain('192.0.2.2')
  expect(sockets[1].packets.flatMap(p => p.answers ?? []).find(r => r.type === 'SRV' && r.ttl > 0)?.data).toMatchObject({ port: advert.port })
  const recovered = vi.mocked(adv.onRecovery!).mock.calls.length
  socket.emit('error', Object.assign(new Error('old socket'), { code: 'EACCES' }))
  expect(adv.onFailure).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(sockets).toHaveLength(2)
  expect(adv.onRecovery).toHaveBeenCalledTimes(recovered)
})

it('handles Wi-Fi off and back on, including the same address, and a newly named interface', async () => {
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  network({})
  await vi.advanceTimersByTimeAsync(4000)
  expect(socket.close).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(1)
  expect(adv.onFailure).not.toHaveBeenCalled()
  network(interfaces('192.0.2.2'))
  await vi.advanceTimersByTimeAsync(4000)
  expect(sockets).toHaveLength(2)
  expect(addresses(sockets[1])).toContain('192.0.2.2')
  network(interfaces('192.0.2.2', 'en5'))
  await vi.advanceTimersByTimeAsync(4000)
  expect(sockets).toHaveLength(3)
  expect(sockets[1].close).toHaveBeenCalledOnce()
  expect(addresses(sockets[2])).toContain('192.0.2.2')
})

it('does not republish for reordered interfaces, and cannot resurrect after stop or destroy', async () => {
  const first = interfaces('192.0.2.2'), second = interfaces('198.51.100.9', 'en5')
  network({ ...first, ...second })
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(2000)
  network({ ...second, ...first })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sockets).toHaveLength(1)
  expect(adv.onRecovery).toHaveBeenCalledOnce()
  adv.stop()
  network(interfaces('203.0.113.8'))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sockets).toHaveLength(1)
  adv.publish(advert)
  await vi.advanceTimersByTimeAsync(4000)
  expect(sockets).toHaveLength(2)
  expect(addresses(sockets[1])).toContain('203.0.113.8')
  const done = adv.destroy?.()
  await vi.advanceTimersByTimeAsync(10)
  await done
  network(interfaces('198.51.100.7'))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sockets).toHaveLength(2)
  expect(sockets[1].close).toHaveBeenCalledOnce()
})
