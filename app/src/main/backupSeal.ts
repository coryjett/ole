// Ole (#201): a backup sealed with a passphrase, so the copy that leaves Ole's folder is as protected as the database.
// The whole zip (database snapshot, recordings, Ole's per-meeting files) is encrypted with AES-256-GCM under a key
// stretched from the passphrase with scrypt. Layout: header | ciphertext | 16-byte tag. The header is the GCM AAD.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { open, rm, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'

const MAGIC = Buffer.from('OLEBAK\u0000\u0001', 'latin1')
const SALT = 16, IV = 12, CHECK = 32, TAG = 16
const HEADER = MAGIC.length + 3 + SALT + IV + CHECK
/** scrypt cost: 2^17 (128 MiB, about half a second), as OWASP suggests */
export const BACKUP_COST = 17

export const SEALED_EXTENSION = 'olebackup'

export class WrongPassphraseError extends Error {
  constructor() { super('The passphrase does not open this backup'); this.name = 'WrongPassphraseError' }
}

const scrypt = (pass: string, salt: Buffer, len: number, o: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pass.normalize('NFC'), salt, len, o, (e, k) => (e ? reject(e) : resolve(k))))

/** 64 bytes from the passphrase: the archive key, then a key for the check that tells a wrong passphrase at once */
async function keys(pass: string, salt: Buffer, cost: number) {
  const N = 2 ** cost, r = 8, p = 1
  const k = await scrypt(pass, salt, 64, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 })
  return { enc: k.subarray(0, 32), check: createHmac('sha256', k.subarray(32)).update('ole backup passphrase check').digest() }
}

/** whether the file starts like a sealed backup */
export async function isSealed(file: string): Promise<boolean> {
  const fh = await open(file, 'r')
  try {
    const head = Buffer.alloc(MAGIC.length)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    return bytesRead === MAGIC.length && head.equals(MAGIC)
  } finally { await fh.close() }
}

/** Encrypts plainFile into out (written whole or removed). cost: scrypt's log2 N; tests pass a small one */
export async function sealBackup(plainFile: string, out: string, passphrase: string, cost = BACKUP_COST) {
  const salt = randomBytes(SALT), iv = randomBytes(IV)
  const k = await keys(passphrase, salt, cost)
  const header = Buffer.concat([MAGIC, Buffer.from([cost, 8, 1]), salt, iv, k.check])
  const cipher = createCipheriv('aes-256-gcm', k.enc, iv).setAAD(header)
  const dest = createWriteStream(out, { mode: 0o600 })
  try {
    dest.write(header)
    await pipeline(createReadStream(plainFile), cipher, dest, { end: false })
    await new Promise<void>((resolve, reject) => dest.end(cipher.getAuthTag(), () => resolve()).on('error', reject))
  } catch (e) {
    dest.destroy()
    await rm(out, { force: true })
    throw e
  }
}

/**
 * Decrypts a sealed backup into out, written with mode 0600. A wrong passphrase throws WrongPassphraseError before
 * anything is written; a changed or cut file throws the same at the end, and out is removed. cost: the scrypt cost Ole
 * seals with (tests pass their small one). The file's own cost is never trusted: anything but this one is refused
 * before any key is derived, so a crafted header can't make Ole spend gigabytes and minutes on scrypt.
 */
export async function openBackup(sealed: string, out: string, passphrase: string, cost = BACKUP_COST) {
  const size = (await stat(sealed)).size
  if (size < HEADER + TAG) throw new WrongPassphraseError()
  const fh = await open(sealed, 'r')
  const header = Buffer.alloc(HEADER), tag = Buffer.alloc(TAG)
  try {
    await fh.read(header, 0, HEADER, 0)
    await fh.read(tag, 0, TAG, size - TAG)
  } finally { await fh.close() }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new WrongPassphraseError()
  let at = MAGIC.length
  const [fileCost, r, p] = header.subarray(at, at += 3)
  if (fileCost !== cost || r !== 8 || p !== 1) throw new WrongPassphraseError()
  const salt = header.subarray(at, at += SALT), iv = header.subarray(at, at += IV), check = header.subarray(at, at += CHECK)
  // the pinned cost, not the file's: maxmem follows from it
  const k = await keys(passphrase, salt, cost)
  if (!timingSafeEqual(k.check, check)) throw new WrongPassphraseError()
  const decipher = createDecipheriv('aes-256-gcm', k.enc, iv).setAAD(header).setAuthTag(tag)
  try {
    await pipeline(createReadStream(sealed, { start: HEADER, end: size - TAG - 1 }), decipher, createWriteStream(out, { mode: 0o600 }))
  } catch (e) {
    await rm(out, { force: true })
    if (e instanceof Error && /auth/i.test(e.message)) throw new WrongPassphraseError()
    throw e
  }
}
