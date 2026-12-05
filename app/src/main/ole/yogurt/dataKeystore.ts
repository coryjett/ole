// Ole on Yogurt (#201): the Electron half of dataProtection.ts. The database key is sealed with safeStorage the way API
// keys are (secrets.ts), and the questions about an unencrypted or locked database are message boxes shown before any
// window opens.
import { app, dialog, safeStorage, shell } from 'electron'
import { openDataStore, type Keystore } from './dataProtection'
import type { Store } from '../../store'

/**
 * The system keystore, or none. On Linux safeStorage falls back to a fixed, built-in password ("basic_text") when no
 * secret service runs: that seals nothing, so it counts as no keystore.
 */
export const systemKeystore: Keystore = {
  available: () => {
    if (!safeStorage.isEncryptionAvailable()) return false
    if (process.platform !== 'linux') return true
    const backend = safeStorage.getSelectedStorageBackend()
    return backend !== 'basic_text' && backend !== 'unknown'
  },
  seal: (plain) => 'k:' + safeStorage.encryptString(plain).toString('base64'),
  open: (sealed) => {
    if (!sealed.startsWith('k:')) throw new Error('not sealed by the keystore')
    return safeStorage.decryptString(Buffer.from(sealed.slice(2), 'base64'))
  },
}

const LOCKED: Record<'no-key' | 'keystore' | 'wrong-key', string> = {
  'no-key': 'Your meetings database is encrypted, and the key that unlocks it (data-key.json in Ole\'s data folder) is missing.',
  keystore: 'Your meetings database is encrypted, and the system keychain that holds its key could not be reached or refused to open it.',
  'wrong-key': 'Your meetings database is encrypted, and the key on this computer does not unlock it.',
}

/**
 * Opens the store for index.ts. null: Ole can't or mustn't run (the database is locked, or the person chose not to run
 * unencrypted); the caller quits. Fake mode (YOGURT_FAKE) stays plain and asks nothing; with YOGURT_FAKE_SEALED=1 its
 * meeting files are sealed with a key for that run only (#180).
 */
export function openOleDataStore(o: { file: string; fake: boolean }): Store | null {
  const r = openDataStore({
    file: o.file, keystore: systemKeystore, fake: o.fake, fakeSealed: o.fake && process.env.YOGURT_FAKE_SEALED === '1',
    log: (message, error) => console.warn('DATA', message, typeof error === 'string' ? error : error instanceof Error ? error.message : ''),
    askPlain: (why) => {
      // Retry is the default; Escape quits; running unencrypted is never the default
      const answer = dialog.showMessageBoxSync(why === 'no-keystore' ? {
        type: 'warning', title: 'Ole can\'t encrypt your meetings',
        message: 'This computer has no system keychain Ole can use, so your meetings can\'t be encrypted.',
        detail: 'On Linux, Ole needs a secret service such as GNOME Keyring or KWallet: start or unlock it, then choose Retry. If you run unencrypted, transcripts, notes and chats are stored unencrypted in Ole\'s data folder, and account details fetched before a call are kept in memory only. Ole remembers that answer and encrypts your meetings once a keychain is available.',
        buttons: ['Retry', 'Quit', 'Run unencrypted'], defaultId: 0, cancelId: 1, noLink: true,
      } : {
        type: 'warning', title: 'Ole couldn\'t encrypt your meetings',
        message: 'Ole couldn\'t encrypt your meetings database. Nothing was changed.',
        detail: 'Retry tries again (free some disk space first if the disk is full). Run unencrypted starts Ole with your meetings unencrypted for this time only; Ole asks again at the next start. The log in Ole\'s data folder (logs/main.log) says what went wrong.',
        buttons: ['Retry', 'Quit', 'Run unencrypted this time'], defaultId: 0, cancelId: 1, noLink: true,
      })
      return answer === 0 ? 'retry' : answer === 2 ? 'plain' : 'quit'
    },
    warn: (_what, left) => {
      if (left.of === 'sibling') {
        // #198's ole-context.db: account details and docs Ole fetched, refetched as needed
        dialog.showMessageBoxSync({
          type: 'warning', title: 'Unencrypted call data is still on disk',
          message: 'Ole couldn\'t encrypt or delete an older, unencrypted file of account details and docs it fetched for calls. This run keeps them in memory only.',
          detail: `The file is ${left.path}. You can delete it: Ole fetches what it needs again.`,
          buttons: ['OK'], noLink: true,
        })
        shell.showItemInFolder(left.path)
        return
      }
      dialog.showMessageBoxSync({
        type: 'warning', title: 'An unencrypted copy of your meetings is still on disk',
        message: left.why === 'delete-failed'
          ? 'Your meetings are encrypted now, but Ole couldn\'t delete the unencrypted copy it made while encrypting them.'
          : 'Ole kept an unencrypted copy of your meetings because it couldn\'t yet confirm the encrypted database holds everything in it.',
        detail: `The copy is ${left.path}. Ole checks it again at the next start and deletes it once the encrypted database is confirmed. If Ole opens your meetings and everything is there, you can delete the copy yourself.`,
        buttons: ['OK'], noLink: true,
      })
      shell.showItemInFolder(left.path)
    },
  })
  if (r.ok) {
    console.info('DATA', r.encrypted ? `database encrypted${r.migrated ? ' (just encrypted the existing one)' : ''}` : 'database not encrypted')
    return r.store
  }
  if (r.reason === 'locked') {
    console.error('DATA', `database locked: ${r.why}`)
    const answer = dialog.showMessageBoxSync({
      type: 'error', title: 'Ole can\'t open your meetings',
      message: LOCKED[r.why],
      detail: 'Ole won\'t start with a new, empty database in its place. Restore Ole\'s data folder (with data-key.json) from a backup of this computer, or move yogurt.db out of the folder to start over.',
      buttons: ['Quit', 'Show data folder'], defaultId: 0, cancelId: 0, noLink: true,
    })
    if (answer === 1) shell.showItemInFolder(o.file)
  }
  return null
}

/** quit without the app's own quit steps: nothing has started yet */
export const quitUnopened = () => app.exit(0)
