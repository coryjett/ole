// Ole: the one place a model provider's key is read for chat (#17). Every request to the Custom server (Prepare, live
// cards, Ask, notes, the model list and Test) takes its key from `custom` here: the saved key, or the key a command
// prints (keyCommand.ts), cached in memory and fetched again before it expires. Transcription keeps OpenAI's own key.
import type { SecretStore, SettingsStore } from './host'
import { createKeyCommand, KeyCommandError, type KeyCommand, type KeyStatus, type KeyTest, KEY_COMMAND_FAILED } from './keyCommand'
import type { KeyAuth } from './openai'
import { providersOf } from './providers'

/** what keeps the Custom server's key from working, for Home and Settings; null when nothing is known to */
export type KeyProblem = string | null

export function createProviderKeys(d: { settings: SettingsStore; secrets: SecretStore; command?: KeyCommand; log?: (line: string) => void }) {
  const listeners = new Set<() => void>()
  const changed = () => { for (const fn of listeners) try { fn() } catch { /* a listener's own problem */ } }
  const command = d.command ?? createKeyCommand({ log: d.log, onStatus: changed })
  /** how the server last took the key: KEY_REFUSED_403 or KEY_REFUSED_401, null after a success */
  let refused: string | null = null
  const p = () => providersOf(d.settings.get())
  const usesCommand = () => p().customKeySource === 'command'

  const custom: KeyAuth = {
    async get() {
      const now = p()
      if (now.customKeySource !== 'command') return d.secrets.read('custom') ?? ''
      if (!now.customKeyCommand) throw new KeyCommandError('add the command in Settings')
      return command.get(now.customKeyCommand, now.customKeyRefreshSec)
    },
    async refresh() {
      const now = p()
      // a saved key doesn't change by asking again: no retry
      if (now.customKeySource !== 'command' || !now.customKeyCommand) return null
      return command.refresh(now.customKeyCommand, now.customKeyRefreshSec)
    },
    report(problem) { if (problem !== refused) { refused = problem; changed() } },
  }

  return {
    custom,
    /** Settings' Test for the command: whether it gave a key and its length, never the key */
    async test(): Promise<KeyTest> {
      const now = p()
      if (!now.customKeyCommand) return { ok: false, error: `${KEY_COMMAND_FAILED}: add the command first` }
      return command.test(now.customKeyCommand, now.customKeyRefreshSec)
    },
    /** the command's last run, when the Custom server uses one */
    status(): KeyStatus { return usesCommand() ? command.status() : { state: 'idle' } },
    /** what Home shows while the Assistant is the Custom server: the command failing, else the server refusing the key */
    problem(): KeyProblem {
      const now = p()
      if (now.assistant !== 'custom') return null
      if (now.customKeySource === 'command') { const s = command.status(); if (s.state === 'failed') return s.error ?? KEY_COMMAND_FAILED }
      return refused
    },
    /** told when the command's status or the server's answer changes */
    onChange(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn) } },
    /** the command changed or was turned off: the key in memory goes */
    forget() { command.clear(); refused = null; changed() },
  }
}
export type ProviderKeys = ReturnType<typeof createProviderKeys>
