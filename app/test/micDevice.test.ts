import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { micsView, micToUse, parseMicDevices } from '../src/main/micDevice'
const state = vi.hoisted(() => ({ active: null as null | { setMic(id: string | null): void }, start: (_capture: unknown) => {} }))
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../src/main/capture', () => ({ activeCapture: () => state.active, onCaptureStart: (fn: typeof state.start) => { state.start = fn } }))
import { ipcMain } from 'electron'
import { hookMics } from '../src/main/mics'

const mac = { id: 'BuiltInMicrophoneDevice', name: 'MacBook Pro Microphone', isDefault: false }
const yeti = { id: 'usb:yeti', name: 'Yeti Stereo Microphone', isDefault: true }

describe('the microphones yogurt-mac lists', () => {
  it('reads each mic with its id, name and whether the Mac uses it now', () => {
    expect(parseMicDevices({ devices: [
      { uid: 'usb:yeti', name: 'Yeti Stereo Microphone', default: true },
      { uid: 'BuiltInMicrophoneDevice', name: ' MacBook Pro Microphone ', default: false },
    ] })).toEqual([yeti, mac])
  })
  it('drops what it cannot read, and a mic listed twice', () => {
    expect(parseMicDevices({ devices: [
      { uid: '', name: 'No id' }, { uid: 'x', name: '  ' }, { uid: 42, name: 'Bad id' }, null, 'mic',
      { uid: 'usb:yeti', name: 'Yeti Stereo Microphone', default: true }, { uid: 'usb:yeti', name: 'Yeti again', default: false },
    ] })).toEqual([yeti])
    expect(parseMicDevices({ devices: 'nope' })).toEqual([])
    expect(parseMicDevices(null)).toEqual([])
    expect(parseMicDevices({})).toEqual([])
  })
})

describe('which mic a recording uses', () => {
  it('the remembered one when it is here, else Auto', () => {
    expect(micToUse('usb:yeti', [mac, yeti])).toBe('usb:yeti')
    expect(micToUse('usb:gone', [mac, yeti])).toBeNull()
    expect(micToUse(null, [mac, yeti])).toBeNull()
    expect(micToUse(undefined, [])).toBeNull()
  })
})

describe('what the picker shows', () => {
  it('before recording: the remembered mic, else Auto with the default mic name', () => {
    expect(micsView([mac, yeti], 'BuiltInMicrophoneDevice', null)).toEqual({ devices: [mac, yeti], choice: 'BuiltInMicrophoneDevice', using: 'MacBook Pro Microphone', defaultName: 'Yeti Stereo Microphone' })
    expect(micsView([mac, yeti], 'usb:gone', null)).toMatchObject({ choice: null, using: 'Yeti Stereo Microphone' })
    expect(micsView([mac, yeti], null, null)).toMatchObject({ choice: null, using: 'Yeti Stereo Microphone' })
  })
  it('while recording: what the recorder says it uses', () => {
    expect(micsView([mac, yeti], 'usb:yeti', { uid: 'BuiltInMicrophoneDevice', name: 'MacBook Pro Microphone' })).toMatchObject({ choice: 'BuiltInMicrophoneDevice', using: 'MacBook Pro Microphone' })
    // Auto: the default's name as the recorder reported it
    expect(micsView([mac, yeti], 'usb:yeti', { uid: null, name: 'Yeti Stereo Microphone' })).toMatchObject({ choice: null, using: 'Yeti Stereo Microphone' })
    // a mic the list no longer has is not checked
    expect(micsView([yeti], null, { uid: 'BuiltInMicrophoneDevice', name: 'MacBook Pro Microphone' })).toMatchObject({ choice: null })
  })
  it('no mics at all', () => {
    expect(micsView([], null, null)).toEqual({ devices: [], choice: null, using: null, defaultName: null })
  })
})

it('shares saved microphone choices, validation and live capture between native and renderer menus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-mics-')), settingsFile = join(dir, 'settings.json')
  const capture = Object.assign(new EventEmitter(), { setMic: vi.fn() }), send = vi.fn()
  const helper = vi.fn(async () => ({ devices: [{ uid: 'usb', name: 'USB microphone', default: true }] }))
  vi.mocked(ipcMain.handle).mockClear()
  try {
    writeFileSync(settingsFile, JSON.stringify({ language: 'en' }))
    state.active = null
    const mics = hookMics({ helper, settingsFile, send }), changed = vi.fn(), off = mics.onChange(changed)
    const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls)
    const read = () => handlers.get('audio:mics')!({} as never)
    const set = (id: unknown) => handlers.get('audio:set-mic')!({} as never, id)
    expect(mics.setMic('usb')).toBe(true)
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({ language: 'en', mic: 'usb' })
    expect(await read()).toMatchObject({ choice: 'usb', defaultName: 'USB microphone' })
    expect(set(null)).toBe(true)
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({ language: 'en' })
    expect(await mics.read()).toMatchObject({ choice: null, using: 'USB microphone' })
    expect(changed).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith('audio:mics-changed', { fellBack: false })
    for (const invalid of ['', 'bad\nmic', 'bad\rmic', 'x'.repeat(513), 3, undefined]) {
      expect(mics.setMic(invalid)).toBe(false)
      expect(set(invalid)).toBe(false)
    }
    expect(changed).toHaveBeenCalledTimes(2)
    state.active = capture; state.start(capture)
    expect(mics.setMic('usb')).toBe(true)
    expect(capture.setMic).toHaveBeenLastCalledWith('usb')
    capture.emit('mic', { uid: 'usb', name: 'USB microphone' })
    expect(await read()).toMatchObject({ choice: 'usb', using: 'USB microphone' })
    expect(set(null)).toBe(true)
    expect(capture.setMic).toHaveBeenLastCalledWith(null)
    capture.emit('mic', { uid: null, name: 'USB microphone' })
    capture.emit('warn', 'mic-gone')
    expect(send).toHaveBeenLastCalledWith('audio:mics-changed', { fellBack: true })
    expect(await mics.read()).toMatchObject({ choice: null })
    state.active = null; capture.emit('ended')
    off(); changed.mockClear()
    mics.setMic('usb')
    expect(changed).not.toHaveBeenCalled()
  } finally { state.active = null; rmSync(dir, { recursive: true, force: true }) }
})
