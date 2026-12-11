import { describe, expect, it } from 'vitest'
import { floatingType, floatOverFullScreen } from '../src/main/float'

describe('floating windows (widget, card)', () => {
  const record = (calls: unknown[][]) => ({ setAlwaysOnTop: (...a: unknown[]) => calls.push(['top', ...a]), setVisibleOnAllWorkspaces: (...a: unknown[]) => calls.push(['all', ...a]) })
  it('show over full-screen apps, keep Yogurt in the Dock and stay out of Mission Control', () => {
    const calls: unknown[][] = []
    floatOverFullScreen({ ...record(calls), setHiddenInMissionControl: (...a: unknown[]) => calls.push(['mission control', ...a]) })
    expect(calls).toEqual([
      ['top', true, 'floating'],
      // without skipTransformProcessType Electron turns the whole app into a menu-bar-only one and the Dock icon goes
      ['all', true, { visibleOnFullScreen: true, skipTransformProcessType: true }],
      // an overlay, not a window: Mission Control and App Exposé leave it out
      ['mission control', true],
    ])
  })
  it('Windows and Linux, where Electron has no Mission Control switch, float the same', () => {
    const calls: unknown[][] = []
    expect(() => floatOverFullScreen(record(calls))).not.toThrow()
    expect(calls).toEqual([['top', true, 'floating'], ['all', true, { visibleOnFullScreen: true, skipTransformProcessType: true }]])
  })
})

describe('floating window type', () => {
  it("a Mac keeps the widget's non-activating panel and the card's plain window", () => {
    expect(floatingType('darwin', 'panel')).toBe('panel')
    expect(floatingType('darwin')).toBeUndefined()
  })
  it('Windows and Linux use a tool window: never in Alt+Tab or the taskbar, kept above (no panels there)', () => {
    for (const os of ['win32', 'linux']) {
      expect(floatingType(os, 'panel')).toBe('toolbar')
      expect(floatingType(os)).toBe('toolbar')
    }
    expect(floatingType('win32', 'panel', false)).toBe('toolbar')
  })
  it('Linux makes a window that never takes focus a notification, which window managers never focus (#193)', () => {
    // a toolbar that refuses focus still gets it on some (Mango on Wayland): the keyboard is then stuck on Yogurt
    expect(floatingType('linux', 'panel', false)).toBe('notification')
    expect(floatingType('linux', undefined, false)).toBe('notification')
    expect(floatingType('darwin', 'panel', false)).toBe('panel')
  })
})
