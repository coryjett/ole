// Ole on Yogurt: one ProviderKeys per settings file (core/providerKeys.ts), shared by the session (Prepare, live cards,
// Ask), the notes model (index.ts) and Settings (providers.ts), so the key from a command is run and cached once.
import { createProviderKeys, type ProviderKeys } from '../core/providerKeys'
import { fileSecrets, fileSettings } from './settingsFile'

const byFile = new Map<string, ProviderKeys>()

export function providerKeysFor(file: string): ProviderKeys {
  let keys = byFile.get(file)
  if (!keys) {
    // the command's one-line log goes to the app's log only, never to usage stats: it says how long the key is, never the key
    keys = createProviderKeys({ settings: fileSettings(file), secrets: fileSecrets(file), log: (line) => console.info(line) })
    byFile.set(file, keys)
  }
  return keys
}
