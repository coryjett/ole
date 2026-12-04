import { t } from '../shared/i18n'
import { PRODUCT_NAME } from '../shared/brand'
import { dayLabel } from '../shared/dates'
import { formatElapsed } from '../shared/wave'
import type { UpdateStatus } from '../shared/types'
import { scheduleItems, type TraySchedule } from './ole/yogurt/traySchedule'

export type TrayItem = { id: 'status' | 'open' | 'new' | 'stop' | 'pause' | 'ask' | 'join' | 'recent' | 'settings' | 'quit' | 'sep' | 'heading' | 'more' | 'recording-note' | 'version' | 'check-updates' | 'restart-update' | `note:${string}` | `event:${string}`
  label: string; enabled: boolean; accelerator?: string; submenu?: TrayItem[]
  /** Ole: a second line under the label (a meeting's times; macOS only) */
  sublabel?: string }
type Recent = { id: string; title: string; startedAt: number }
/** Ole: the updater as the menu shows it (updates.ts), and whether a call records (no restart then) */
export type TrayUpdate = UpdateStatus & { recording: boolean }

export const trayTitle = (active: { elapsedMs: number; paused: boolean } | null): string =>
  active ? `${active.paused ? '' : '● '}${formatElapsed(active.elapsedMs)}` : ''

/**
 * Ole: the version, then Check for updates, what the check is doing, or Restart to update once a version is ready.
 * Only the version in a build that never updates, and while updates are turned off (unless one is already ready).
 */
export function updateItems(u?: TrayUpdate): TrayItem[] {
  if (!u) return []
  const version: TrayItem = { id: 'version', label: t('Yogurt {version}', { version: u.version }), enabled: false }
  if (u.state === 'ready' && u.next) return [version, { id: 'restart-update', label: t('Restart to update to {version}', { version: u.next }), enabled: !u.recording }]
  if (!u.available || !u.on) return [version]
  if (u.state === 'checking') return [version, { id: 'check-updates', label: t('Checking for updates…'), enabled: false }]
  if (u.state === 'downloading') return [version, { id: 'check-updates', label: u.next ? t('Downloading version {version}…', { version: u.next }) : t('Checking for updates…'), enabled: false }]
  if (u.state === 'latest') return [version, { id: 'check-updates', label: t('Latest version'), enabled: false }]
  return [version, { id: 'check-updates', label: t('Check for updates'), enabled: true }]
}

/**
 * Keep native and hidden-test menus identical; only the native icon is optional.
 * Ole: the schedule (ole/yogurt/traySchedule.ts) above the usual items, while recording too, and the updater near the end.
 */
export function trayItems(active: { id?: string; title: string; paused?: boolean; eventId?: string | null } | null, recent: Recent[] = [], now = Date.now(), os = 'darwin', schedule?: TraySchedule, update?: TrayUpdate): TrayItem[] {
  const sep: TrayItem = { id: 'sep', label: '', enabled: true }
  const open: TrayItem = { id: 'open', label: t('Open Yogurt'), enabled: true }
  const ask: TrayItem = { id: 'ask', label: t('Ask Yogurt'), enabled: true }
  const settings: TrayItem = { id: 'settings', label: t('Settings…'), accelerator: os === 'darwin' ? 'Command+,' : 'Ctrl+,', enabled: true }
  const quit: TrayItem = { id: 'quit', label: t('Quit Yogurt'), enabled: true }
  const history: TrayItem = { id: 'recent', label: t('Recent'), enabled: recent.length > 0, submenu: [...recent].sort((a, b) => b.startedAt - a.startedAt).slice(0, 5)
    .map(m => ({ id: `note:${m.id}`, label: `${m.title || t('Untitled meeting')} · ${dayLabel(m.startedAt)}`, enabled: true })) }
  const days = schedule ? scheduleItems(schedule, now, os, active ? { eventId: active.eventId } : undefined) : []
  const plan = days.length ? [...days, sep] : []
  const updates = updateItems(update)
  const tail = updates.length ? [sep, ...updates, sep, quit] : [sep, quit]
  if (!active) return [...plan, { id: 'new', label: t('Start recording'), enabled: true }, ask, history, sep, open, settings, ...tail]
  return [
    { id: 'status', label: active.paused ? t('Paused · {title}', { title: active.title }) : t('Recording · {title}', { title: active.title }), enabled: false },
    { id: 'pause', label: active.paused ? t('Resume recording') : t('Pause recording'), enabled: true },
    { id: 'stop', label: t('Finish recording'), enabled: true }, sep,
    ...plan, ask, open, history, settings, ...tail,
  ]
}

/**
 * How the icon looks. A Mac: the template mark (the system tints it) with the timer beside it.
 * Windows and Linux have no text beside a tray icon: a color mark, a recording one while it records, the time in the tooltip.
 * Ole: not recording and a meeting on or within the hour (`meeting`, from traySchedule's trayMeetingTitle) takes the timer's place.
 */
export function trayLook(os: string, active: { paused: boolean } | null, elapsedMs: number, meeting?: string): { icon: 'tray' | 'tray-color' | 'tray-recording'; template: boolean; title: string | null; tooltip: string } {
  const idleMeeting = !active && meeting ? meeting : undefined
  const tooltip = active?.paused ? t('Recording paused') : active ? t('Yogurt is recording') : idleMeeting ? `${PRODUCT_NAME} · ${idleMeeting}` : PRODUCT_NAME
  if (os === 'darwin') return { icon: 'tray', template: true, title: idleMeeting ?? trayTitle(active ? { elapsedMs, paused: active.paused } : null), tooltip }
  return { icon: active && !active.paused ? 'tray-recording' : 'tray-color', template: false, title: null, tooltip: active ? `${tooltip} · ${formatElapsed(elapsedMs)}` : tooltip }
}

/** dbus-send's answer to NameHasOwner org.kde.StatusNotifierWatcher: is there a tray to show an icon in? */
export const hasTrayHost = (stdout: string): boolean => /\bboolean true\b/.test(stdout)
