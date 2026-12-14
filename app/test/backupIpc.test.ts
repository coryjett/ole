import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dialog } from 'electron'
import { exportBackup, importBackup } from '../src/main/backup'
import { hookBackup } from '../src/main/backupIpc'

const handlers = new Map<string, (e: unknown, arg?: unknown) => Promise<unknown>>()
vi.mock('electron', () => ({
  app: { getPath: () => '/docs', getVersion: () => '1.0.0' },
  ipcMain: { handle: (channel: string, handler: (e: unknown, arg?: unknown) => Promise<unknown>) => handlers.set(channel, handler), on: () => {} },
  dialog: {
    showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: '/docs/backup.zip' })),
    showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['/docs/backup.zip'] })),
    showMessageBox: vi.fn(async () => ({ response: 1 })),
  },
  shell: { showItemInFolder: vi.fn() },
}))
vi.mock('../src/main/backup', () => ({
  exportBackup: vi.fn(async () => ({ meetings: 2 })),
  importBackup: vi.fn(async () => ({ ok: true, added: 2, skipped: 0 })),
}))
const changed = vi.fn(), setRecordingIndicator = vi.fn()
const beforeExport = vi.fn<() => string | undefined>(() => undefined)
let recording = false
beforeEach(() => {
  vi.resetAllMocks(); handlers.clear(); recording = false
  hookBackup({ db: {} as never, meetingsDir: '/meetings', staging: '/data/staging', window: () => undefined, recording: () => recording, getRecordingIndicator: () => 'notch', setRecordingIndicator, changed, beforeExport })
})
const PASS = { passphrase: 'correct horse' }
/** export with a passphrase unless told otherwise; import as the window first asks */
const call = (channel: string, arg: unknown = channel === 'backup:export' ? PASS : undefined) => handlers.get(channel)!({}, arg)

describe('backup IPC results', () => {
  it('refuses a stale snapshot while a retained note is unsaved, before opening or replacing any file', async () => {
    beforeExport.mockReturnValueOnce('note-with-unsaved-text')
    expect(await call('backup:export')).toEqual({ ok: false, error: 'unsaved', meetingId: 'note-with-unsaved-text' })
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
    expect(exportBackup).not.toHaveBeenCalled()
  })
  it('checks retained text again after the save dialog returns', async () => {
    beforeExport.mockReturnValueOnce(undefined).mockReturnValueOnce('new-unsaved-text')
    expect(await call('backup:export')).toEqual({ ok: false, error: 'unsaved', meetingId: 'new-unsaved-text' })
    expect(exportBackup).not.toHaveBeenCalled()
  })
  it('returns normal export and import results, and refreshes the meeting list after import', async () => {
    expect(await call('backup:export')).toEqual({ ok: true, meetings: 2 })
    expect(await call('backup:import')).toEqual({ ok: true, added: 2, skipped: 0 })
    expect(changed).toHaveBeenCalledOnce()
    expect(exportBackup).toHaveBeenCalledWith(expect.objectContaining({ recordingIndicator: 'notch' }))
    expect(setRecordingIndicator).toHaveBeenCalledExactlyOnceWith('pill') // older backup
  })
  it('restores the pill choice even when every meeting already exists', async () => {
    vi.mocked(importBackup).mockResolvedValueOnce({ ok: true, added: 0, skipped: 2, showRecordingPill: false })
    await call('backup:import')
    expect(setRecordingIndicator).toHaveBeenCalledExactlyOnceWith('off')
    expect(changed).not.toHaveBeenCalled()
  })
  it('refreshes committed notes even if restoring the preference fails and the import must be retried', async () => {
    setRecordingIndicator.mockImplementationOnce(() => { throw new Error('settings unavailable') })
    expect(await call('backup:import')).toEqual({ ok: false, error: 'failed' })
    expect(changed).toHaveBeenCalledOnce()
  })
  it('turns dialog rejection into a visible failure result', async () => {
    vi.mocked(dialog.showSaveDialog).mockRejectedValueOnce(new Error('dialog failed'))
    vi.mocked(dialog.showOpenDialog).mockRejectedValueOnce(new Error('dialog failed'))
    expect(await call('backup:export')).toEqual({ ok: false, error: 'failed' })
    expect(await call('backup:import')).toEqual({ ok: false, error: 'failed' })
    expect(exportBackup).not.toHaveBeenCalled()
    expect(importBackup).not.toHaveBeenCalled()
  })
  it('returns failure for an unexpected import rejection without notifying success', async () => {
    vi.mocked(importBackup).mockRejectedValueOnce(new Error('cannot prepare import'))
    expect(await call('backup:import')).toEqual({ ok: false, error: 'failed' })
    expect(changed).not.toHaveBeenCalled()
    expect(setRecordingIndicator).not.toHaveBeenCalled()
  })
  it('preserves a committed import result if notifying a closed window fails', async () => {
    changed.mockImplementationOnce(() => { throw new Error('window closed') })
    expect(await call('backup:import')).toEqual({ ok: true, added: 2, skipped: 0 })
  })
  it('checks again for recording after the file dialog closes', async () => {
    vi.mocked(dialog.showOpenDialog).mockImplementationOnce(async () => {
      recording = true
      return { canceled: false, filePaths: ['/docs/backup.zip'] }
    })
    expect(await call('backup:import')).toEqual({ ok: false, error: 'recording' })
    expect(importBackup).not.toHaveBeenCalled()
  })

  it('Ole #201: exports sealed with the passphrase, staged in Ole\'s folder, with no question asked', async () => {
    vi.mocked(exportBackup).mockResolvedValueOnce({ meetings: 2 })
    expect(await call('backup:export')).toEqual({ ok: true, meetings: 2 })
    expect(vi.mocked(exportBackup).mock.calls[0][0]).toMatchObject({ passphrase: 'correct horse', staging: '/data/staging' })
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(vi.mocked(dialog.showSaveDialog).mock.calls[0][0]).toMatchObject({ defaultPath: expect.stringMatching(/\.olebackup$/) })
  })
  it('Ole #201: without a passphrase or an explicit choice nothing is exported', async () => {
    expect(await call('backup:export', null)).toEqual({ ok: false, error: 'passphrase' })
    expect(await call('backup:export', { passphrase: 'short' })).toEqual({ ok: false, error: 'passphrase' })
    expect(dialog.showSaveDialog).not.toHaveBeenCalled()
    expect(exportBackup).not.toHaveBeenCalled()
  })
  it('Ole #201: an unencrypted export is confirmed first; cancelling exports nothing', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    expect(await call('backup:export', { unencrypted: true })).toEqual({ ok: false, error: 'cancelled' })
    expect(exportBackup).not.toHaveBeenCalled()
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    vi.mocked(exportBackup).mockResolvedValueOnce({ meetings: 1 })
    expect(await call('backup:export', { unencrypted: true })).toEqual({ ok: true, meetings: 1 })
    expect(vi.mocked(exportBackup).mock.calls[0][0]).not.toHaveProperty('passphrase')
  })
  it('Ole #201: a sealed import asks for the passphrase, then reads the same file without picking it again', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/docs/sealed.olebackup'] })
    vi.mocked(importBackup).mockResolvedValueOnce({ ok: false, error: 'passphrase' })
      .mockResolvedValueOnce({ ok: false, error: 'wrong-passphrase' })
      .mockResolvedValueOnce({ ok: true, added: 1, skipped: 0 })
    expect(await call('backup:import')).toEqual({ ok: false, error: 'passphrase' })
    expect(await call('backup:import', { passphrase: 'not this one' })).toEqual({ ok: false, error: 'wrong-passphrase' })
    expect(await call('backup:import', PASS)).toEqual({ ok: true, added: 1, skipped: 0 })
    expect(dialog.showOpenDialog).toHaveBeenCalledOnce()
    expect(vi.mocked(importBackup).mock.calls.map((c) => [c[0].zip, c[0].passphrase, c[0].staging])).toEqual([
      ['/docs/sealed.olebackup', undefined, '/data/staging'], ['/docs/sealed.olebackup', 'not this one', '/data/staging'], ['/docs/sealed.olebackup', 'correct horse', '/data/staging']])
  })
})
