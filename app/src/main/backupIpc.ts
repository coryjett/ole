import type { RecordingIndicator } from '../shared/types'
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { Db as DatabaseSync } from './sqlite'
import { exportBackup, importBackup } from './backup'
import { SEALED_EXTENSION } from './backupSeal'
import { isFake } from './paths'
import { t } from '../shared/i18n'

const pad = (n: number) => String(n).padStart(2, '0')
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** Ole (#201): the shortest passphrase a sealed backup takes */
export const MIN_PASSPHRASE = 8
const passphraseOf = (o: unknown): string | undefined => {
  const p = o && typeof o === 'object' ? (o as { passphrase?: unknown }).passphrase : undefined
  return typeof p === 'string' && p.length >= MIN_PASSPHRASE && p.length <= 1024 ? p : undefined
}
const unencryptedAsked = (o: unknown) => !!o && typeof o === 'object' && (o as { unencrypted?: unknown }).unencrypted === true

/**
 * Backup in Settings. The window only says export or import; the file always comes from the Mac's own save or open
 * panel (tests name it with YOGURT_BACKUP_PATH), and Show in Finder shows only the file just written.
 * Ole (#201): a backup is sealed with a passphrase the person types in Settings; exporting without one is a separate
 * choice, confirmed here. Its plain pieces are staged in staging (Ole's data folder), never the system's temp folder.
 */
export function hookBackup(d: { db: DatabaseSync; meetingsDir: string; staging: string; window: () => BrowserWindow | undefined; recording: () => boolean; getRecordingIndicator(): RecordingIndicator; setRecordingIndicator(value: RecordingIndicator): void; changed: () => void; beforeExport: () => string | undefined
  /** Ole (#204): the key this run's meeting files are sealed with (null: plain) */
  filesKey?: () => Uint8Array | null }) {
  let last: string | undefined
  /** a sealed backup picked for import, waiting for its passphrase */
  let pending: string | undefined
  const fakePath = () => (isFake() ? process.env.YOGURT_BACKUP_PATH : undefined)
  ipcMain.handle('backup:status', () => ({ recording: d.recording() }))
  ipcMain.handle('backup:export', async (_e: unknown, choice?: unknown) => {
    try {
      const passphrase = passphraseOf(choice)
      if (!passphrase && !unencryptedAsked(choice)) return { ok: false, error: 'passphrase' }
      let unsaved = d.beforeExport()
      if (unsaved) return { ok: false, error: 'unsaved', meetingId: unsaved }
      if (!passphrase && !isFake()) {
        const opts = { type: 'warning' as const, title: 'Export without a passphrase?', message: 'Export without a passphrase?',
          detail: 'Anyone who gets this file can read every transcript, note and chat in it. A backup with a passphrase is encrypted.',
          buttons: [t('Cancel'), 'Export unencrypted'], defaultId: 0, cancelId: 0, noLink: true }
        const win = d.window()
        const answer = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
        if (answer.response !== 1) return { ok: false, error: 'cancelled' }
      }
      let path = fakePath()
      if (!path) {
        const ext = passphrase ? SEALED_EXTENSION : 'zip'
        const opts = { title: t('Export backup'), defaultPath: join(app.getPath('documents'), `Ole backup ${today()}.${ext}`), filters: [passphrase ? { name: 'Ole backup', extensions: [ext] } : { name: 'Zip', extensions: [ext] }] }
        const win = d.window()
        const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
        if (r.canceled || !r.filePath) return { ok: false, error: 'cancelled' }
        path = r.filePath
      }
      // A save panel is asynchronous; recheck before taking the database snapshot.
      if (d.recording()) return { ok: false, error: 'recording' }
      unsaved = d.beforeExport()
      if (unsaved) return { ok: false, error: 'unsaved', meetingId: unsaved }
      const r = await exportBackup({ db: d.db, meetingsDir: d.meetingsDir, out: path, appVersion: app.getVersion(), staging: d.staging, filesKey: d.filesKey?.() ?? null, recordingIndicator: d.getRecordingIndicator(), ...(passphrase ? { passphrase } : {}) })
      last = path
      return { ok: true, meetings: r.meetings }
    } catch (e) {
      console.error('backup export failed', e)
      return { ok: false, error: 'failed' }
    }
  })
  ipcMain.handle('backup:import', async (_e: unknown, given?: unknown) => {
    try {
      // a recording writes into the database all the time: one thing at a time
      if (d.recording()) return { ok: false, error: 'recording' }
      // a passphrase is for the sealed backup picked last time; without one a new file is picked
      const passphrase = passphraseOf(given)
      let path = passphrase ? pending : undefined
      path ??= fakePath()
      if (!path) {
        const opts = { title: t('Import notes'), defaultPath: app.getPath('documents'), properties: ['openFile' as const], filters: [{ name: 'Backup', extensions: ['zip', SEALED_EXTENSION] }] }
        const win = d.window()
        const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
        if (r.canceled || !r.filePaths[0]) return { ok: false, error: 'cancelled' }
        path = r.filePaths[0]
      }
      if (d.recording()) return { ok: false, error: 'recording' }
      const r = await importBackup({ db: d.db, meetingsDir: d.meetingsDir, zip: path, staging: d.staging, filesKey: d.filesKey?.() ?? null, ...(passphrase ? { passphrase } : {}) })
      pending = !r.ok && (r.error === 'passphrase' || r.error === 'wrong-passphrase') ? path : undefined
      if (r.ok && r.added) {
        try { d.changed() } catch (e) { console.warn('backup imported; window refresh failed', e) }
      }
      if (r.ok) d.setRecordingIndicator(r.recordingIndicator ?? (r.showRecordingPill === false ? 'off' : 'pill'))
      return r
    } catch (e) {
      console.error('backup import failed', e)
      return { ok: false, error: 'failed' }
    }
  })
  ipcMain.on('backup:show', () => { if (last && !isFake()) shell.showItemInFolder(last) })
}
