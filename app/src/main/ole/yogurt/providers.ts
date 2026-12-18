// Ole on Yogurt: the provider settings (core/providers.ts) over Yogurt's settings file, and their IPC.
import { ipcMain } from 'electron'
import type { OleProviders } from '../core/types'
import { adoptOpenAI as adopt, PROVIDER_DEFAULTS, providersOf, revertOpenAI as revert } from '../core/providers'
import { providerHandlers } from '../core/settingsHandlers'
import { fileSecrets, fileSettings } from './settingsFile'
import { providerKeysFor } from './providerKeys'

export { PROVIDER_DEFAULTS, providersOf }

/** told after Settings change the providers, so the windows follow "hide while sharing" at once (#51) */
let changed: ((p: OleProviders) => void) | undefined

/** told when a save changes the account data retention (#198), so the session purges at once (yogurt/session.ts) */
let retentionChanged: (() => void) | undefined
let retentionSeen: number | undefined

/** the session follows saved changes to "Keep account data for"; one listener, the latest session's */
export function onOleRetentionChanged(fn: () => void, now: OleProviders): void {
  retentionChanged = fn
  retentionSeen = now.prefetchRetentionDays
}

/** told when a save changes the product terms, so the session rebuilds the docs index for them (yogurt/session.ts) */
let termsChanged: (() => void) | undefined
let termsSeen: string | undefined
const termsKey = (p: OleProviders) => p.productTerms.map(t => t.toLowerCase()).join('\n')

/** the session follows saved changes to the product terms; one listener, the latest session's */
export function onOleProductTermsChanged(fn: () => void, now: OleProviders): void {
  termsChanged = fn
  termsSeen = termsKey(now)
}

const handlers = (file: string) => providerHandlers({ settings: fileSettings(file), secrets: fileSecrets(file), keys: providerKeysFor(file), onChange: p => {
  changed?.(p)
  if (p.prefetchRetentionDays !== retentionSeen) { retentionSeen = p.prefetchRetentionDays; retentionChanged?.() }
  if (termsKey(p) !== termsSeen) { termsSeen = termsKey(p); termsChanged?.() }
} })

export const setProviders = (file: string, patch: unknown): OleProviders => handlers(file).set(patch)
export const adoptOpenAI = (file: string) => adopt(fileSettings(file))
export const revertOpenAI = (file: string, o: { undo: boolean }) => revert(fileSettings(file), o)

export function hookOleProviders(d: { file: string; onChange?: (p: OleProviders) => void }): void {
  changed = d.onChange
  const h = handlers(d.file)
  ipcMain.handle('ole:providers:get', () => h.get())
  ipcMain.handle('ole:providers:set', (_e, patch: unknown) => h.set(patch))
  ipcMain.handle('ole:openai:test', () => h.openaiTest())
  ipcMain.handle('ole:openai:adopt', () => h.openaiAdopt())
  ipcMain.handle('ole:openai:revert', (_e, undo: unknown) => h.openaiRevert(undo))
  ipcMain.handle('ole:openai:models', () => h.openaiModels())
  // each section's models, Test, and key command Test and status (0.1.6 sections); the section is checked in the handlers
  ipcMain.handle('ole:section:models', (_e, section: unknown) => h.sectionModels(section))
  ipcMain.handle('ole:section:test', (_e, section: unknown) => h.sectionTest(section))
  ipcMain.handle('ole:section:key-test', (_e, section: unknown) => h.sectionKeyTest(section))
  ipcMain.handle('ole:section:key-status', (_e, section: unknown) => h.sectionKeyStatus(section))
}
