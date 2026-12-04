// Ole: the one way Ole's per-meeting files get a path (#156). Only a meeting UUID and a known Ole file name are
// accepted, and the result must stay under <data>/meetings/<id>/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { looksSealed, openBuffer, SealedFileError, writeSealedSync } from './fileCrypt'

const MEETING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const OLE_MEETING_FILES = ['ole-bullets.json', 'ole-answers.json', 'ole-call.json', 'ole-org.json', 'ole-briefing.md', 'ole-turns.json'] as const
export type OleMeetingFile = (typeof OLE_MEETING_FILES)[number]

export function oleMeetingFile(dataDir: string, id: string, name: OleMeetingFile): string {
  if (typeof id !== 'string' || !MEETING_ID.test(id)) throw new Error('not a meeting id')
  if (!(OLE_MEETING_FILES as readonly string[]).includes(name)) throw new Error('not an Ole meeting file')
  const root = resolve(join(dataDir, 'meetings'))
  const path = resolve(join(root, id, name))
  if (!path.startsWith(root + sep)) throw new Error('outside the meetings folder')
  return path
}

/**
 * Ole's per-meeting files at rest (#204): written sealed with the files key when the run is encrypted (key given), plain
 * otherwise; read back either way (a file from before the update, or from an unencrypted run, is plain until the
 * start-up migration seals it). A sealed file that the key can't open (or that is read without a key) throws.
 */
export function writeOleFile(dataDir: string, id: string, name: OleMeetingFile, text: string, key: Uint8Array | null) {
  const path = oleMeetingFile(dataDir, id, name)
  mkdirSync(dirname(path), { recursive: true })
  if (key) writeSealedSync(path, Buffer.from(text, 'utf8'), key)
  else writeFileSync(path, text, { mode: 0o600 })
}

/** the file's text, or null when there is none */
export function readOleFile(dataDir: string, id: string, name: OleMeetingFile, key: Uint8Array | null): string | null {
  const path = oleMeetingFile(dataDir, id, name)
  if (!existsSync(path)) return null
  const bytes = readFileSync(path)
  if (!looksSealed(bytes)) return bytes.toString('utf8')
  if (!key) throw new SealedFileError('wrong-key')
  return openBuffer(bytes, key).toString('utf8')
}
