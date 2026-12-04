// Ole on Yogurt (#204): a meeting's files (call audio, Ole's JSON and Markdown) encrypted at rest. Each file gets its
// own random 256-bit key, wrapped (AES-256-GCM) by the files key that comes from the database key (dataProtection.ts).
// The content is cut into 64 KiB blocks, each sealed on its own with AES-256-GCM under the file's key, so any byte
// range can be read back (the player seeks with range requests) without decrypting the whole file or writing a plain
// copy anywhere. No Electron here.
//
// Layout: header | block 0 | block 1 | ... ; a block is its ciphertext then its 16-byte tag.
// Header (78 bytes): magic "OLEFILE\0" | version 1 | log2 block size | plain size (u64 BE) | wrap IV (12) | wrapped key (32) | wrap tag (16).
// The wrap's AAD is the first 18 bytes, so the plain size is authenticated and a cut file fails. Block i's IV is
// 4 zero bytes then i (u64 BE): the file key is never reused across files, and a block moved elsewhere fails.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, renameSync, rmSync, writeFileSync, fsyncSync } from 'node:fs'
import { open, rename, rm, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'

const MAGIC = Buffer.from('OLEFILE\u0000', 'latin1')
const VERSION = 1
const BLOCK_LOG2 = 16
const BLOCK = 1 << BLOCK_LOG2
const TAG = 16
const IV = 12
const KEY = 32
const PREFIX = MAGIC.length + 2 + 8
export const SEALED_HEADER = PREFIX + IV + KEY + TAG

/** The file's content can't be opened: not sealed, the key doesn't fit, or it was changed or cut. Never says more. */
export class SealedFileError extends Error {
  constructor(readonly reason: 'not-sealed' | 'wrong-key' | 'damaged') {
    super(reason === 'not-sealed' ? 'The file is not sealed' : reason === 'wrong-key' ? 'The key does not open this file' : 'The sealed file is damaged')
    this.name = 'SealedFileError'
  }
}

type Header = { plainSize: number; blockSize: number; prefix: Buffer; wrapIv: Buffer; wrapped: Buffer; wrapTag: Buffer }

/** whether bytes start like a sealed file */
export const looksSealed = (head: Uint8Array): boolean => head.length >= MAGIC.length && Buffer.from(head.subarray(0, MAGIC.length)).equals(MAGIC)

/** whether the file on disk is sealed (false for a missing or short file) */
export function isSealedFile(path: string): boolean {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return false }
  try {
    const head = Buffer.alloc(MAGIC.length)
    return readSync(fd, head, 0, head.length, 0) === head.length && looksSealed(head)
  } catch { return false } finally { closeSync(fd) }
}

/** the on-disk size of a sealed file holding plainSize bytes */
export const sealedSize = (plainSize: number, blockSize = BLOCK): number => SEALED_HEADER + plainSize + Math.ceil(plainSize / blockSize) * TAG

function parseHeader(b: Buffer): Header {
  if (b.length < SEALED_HEADER || !looksSealed(b)) throw new SealedFileError('not-sealed')
  if (b[MAGIC.length] !== VERSION) throw new SealedFileError('damaged')
  const log2 = b[MAGIC.length + 1]
  if (log2 < 12 || log2 > 24) throw new SealedFileError('damaged')
  const size = b.readBigUInt64BE(MAGIC.length + 2)
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new SealedFileError('damaged')
  let at = PREFIX
  const wrapIv = b.subarray(at, at += IV), wrapped = b.subarray(at, at += KEY), wrapTag = b.subarray(at, at += TAG)
  return { plainSize: Number(size), blockSize: 1 << log2, prefix: b.subarray(0, PREFIX), wrapIv, wrapped, wrapTag }
}

function makeHeader(plainSize: number, fileKey: Buffer, master: Uint8Array): Buffer {
  const prefix = Buffer.alloc(PREFIX)
  MAGIC.copy(prefix, 0)
  prefix[MAGIC.length] = VERSION
  prefix[MAGIC.length + 1] = BLOCK_LOG2
  prefix.writeBigUInt64BE(BigInt(plainSize), MAGIC.length + 2)
  return Buffer.concat([prefix, wrap(prefix, fileKey, master)])
}

function wrap(prefix: Buffer, fileKey: Buffer, master: Uint8Array): Buffer {
  const iv = randomBytes(IV)
  const c = createCipheriv('aes-256-gcm', master, iv).setAAD(prefix)
  const wrapped = Buffer.concat([c.update(fileKey), c.final()])
  return Buffer.concat([iv, wrapped, c.getAuthTag()])
}

function unwrap(h: Header, master: Uint8Array): Buffer {
  try {
    const d = createDecipheriv('aes-256-gcm', master, h.wrapIv).setAAD(h.prefix).setAuthTag(h.wrapTag)
    return Buffer.concat([d.update(h.wrapped), d.final()])
  } catch { throw new SealedFileError('wrong-key') }
}

const blockIv = (i: number) => { const iv = Buffer.alloc(IV); iv.writeBigUInt64BE(BigInt(i), 4); return iv }

function sealBlock(fileKey: Buffer, i: number, plain: Uint8Array): Buffer {
  const c = createCipheriv('aes-256-gcm', fileKey, blockIv(i))
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
}

function openBlock(fileKey: Buffer, i: number, sealed: Buffer): Buffer {
  if (sealed.length < TAG) throw new SealedFileError('damaged')
  try {
    const d = createDecipheriv('aes-256-gcm', fileKey, blockIv(i)).setAuthTag(sealed.subarray(sealed.length - TAG))
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()])
  } catch { throw new SealedFileError('damaged') }
}

/** Seals bytes held in memory (Ole's JSON and Markdown) */
export function sealBuffer(plain: Uint8Array, master: Uint8Array): Buffer {
  const fileKey = randomBytes(KEY)
  const parts = [makeHeader(plain.length, fileKey, master)]
  for (let i = 0, at = 0; at < plain.length; i++, at += BLOCK) parts.push(sealBlock(fileKey, i, plain.subarray(at, at + BLOCK)))
  return Buffer.concat(parts)
}

/** Opens bytes sealed by sealBuffer or sealFile; throws SealedFileError when they aren't sealed, the key is wrong, or they changed */
export function openBuffer(sealed: Buffer, master: Uint8Array): Buffer {
  const h = parseHeader(sealed)
  if (sealed.length !== sealedSize(h.plainSize, h.blockSize)) throw new SealedFileError('damaged')
  const fileKey = unwrap(h, master)
  const out: Buffer[] = []
  for (let i = 0, at = SEALED_HEADER, left = h.plainSize; left > 0; i++) {
    const n = Math.min(h.blockSize, left)
    out.push(openBlock(fileKey, i, sealed.subarray(at, at + n + TAG)))
    at += n + TAG
    left -= n
  }
  return Buffer.concat(out)
}

/** Writes data sealed to path, atomically (a .sealing file beside it, synced, then renamed over), only the person's (0600) */
export function writeSealedSync(path: string, plain: Uint8Array, master: Uint8Array) {
  const tmp = `${path}.sealing`
  try {
    writeFileSync(tmp, sealBuffer(plain, master), { mode: 0o600 })
    const fd = openSync(tmp, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, path)
  } catch (e) { rmSync(tmp, { force: true }); throw e }
}

/**
 * Seals the file at src into dest (written whole with mode 0600, or removed), block by block, never holding the whole
 * file in memory. Returns the SHA-256 of the plain bytes read, for verifySealed.
 */
export async function sealFile(src: string, dest: string, master: Uint8Array): Promise<{ plainSize: number; sha256: string }> {
  const input = await open(src, 'r')
  let output
  try {
    const plainSize = (await input.stat()).size
    output = await open(dest, 'w', 0o600)
    const fileKey = randomBytes(KEY)
    await output.write(makeHeader(plainSize, fileKey, master), 0, SEALED_HEADER, 0)
    const hash = createHash('sha256')
    const buf = Buffer.alloc(BLOCK)
    let at = 0, out = SEALED_HEADER
    for (let i = 0; at < plainSize; i++) {
      const want = Math.min(BLOCK, plainSize - at)
      let got = 0
      while (got < want) {
        const { bytesRead } = await input.read(buf, got, want - got, at + got)
        if (!bytesRead) throw new Error('the file got shorter while it was being sealed')
        got += bytesRead
      }
      hash.update(buf.subarray(0, want))
      const block = sealBlock(fileKey, i, buf.subarray(0, want))
      await output.write(block, 0, block.length, out)
      out += block.length
      at += want
    }
    // a file that grew meanwhile is not what was sealed
    if ((await input.stat()).size !== plainSize) throw new Error('the file changed while it was being sealed')
    await output.sync()
    await output.close()
    output = undefined
    return { plainSize, sha256: hash.digest('hex') }
  } catch (e) {
    await output?.close().catch(() => {})
    await rm(dest, { force: true })
    throw e
  } finally { await input.close() }
}

/** A sealed file written as a stream: bytes appended in order, the start patched once at the end (finish), never plain on disk */
export type SealedWriter = { size: number; append(bytes: Uint8Array): Promise<void>; finish(head?: Uint8Array): Promise<number>; abort(): Promise<void> }

/**
 * Opens path (mode 0600) for a sealed file written as a stream (an imported recording as it is prepared). Each full
 * block is sealed and written as soon as it fills; the first block stays in memory until finish, so finish(head) can
 * replace its first bytes (a WAV header whose sizes are known only at the end). finish writes the rest and the header,
 * syncs, then reads the whole file back through its tags; on any failure, or abort, the file is removed.
 */
export async function createSealedWriter(path: string, master: Uint8Array): Promise<SealedWriter> {
  const out = await open(path, 'w', 0o600)
  const fileKey = randomBytes(KEY)
  let first: Buffer | null = null, pending = Buffer.alloc(0), blocks = 0, at = SEALED_HEADER, size = 0, done = false
  // a header from the start (its size says 0 until finish), so even a file a crash left is told sealed, never plain
  try { await out.write(makeHeader(0, fileKey, master), 0, SEALED_HEADER, 0) } catch (e) { await out.close().catch(() => {}); await rm(path, { force: true }); throw e }
  const fail = async (e: unknown): Promise<never> => { done = true; await out.close().catch(() => {}); await rm(path, { force: true }); throw e }
  const flush = async (block: Buffer) => {
    if (blocks === 0) first = Buffer.from(block)
    else { const sealed = sealBlock(fileKey, blocks, block); await out.write(sealed, 0, sealed.length, at); at += sealed.length }
    if (blocks === 0) at += block.length + TAG
    blocks++
  }
  return {
    get size() { return size },
    async append(bytes: Uint8Array) {
      if (done) throw new Error('The sealed file is closed')
      try {
        pending = pending.length ? Buffer.concat([pending, bytes]) : Buffer.from(bytes)
        size += bytes.length
        while (pending.length >= BLOCK) { await flush(pending.subarray(0, BLOCK)); pending = pending.subarray(BLOCK) }
      } catch (e) { await fail(e) }
    },
    async finish(head?: Uint8Array) {
      if (done) throw new Error('The sealed file is closed')
      try {
        if (pending.length || blocks === 0) { await flush(pending); pending = Buffer.alloc(0) }
        const zero = Buffer.from(first ?? Buffer.alloc(0))
        if (head) { if (head.length > zero.length) throw new Error('The start to patch is longer than the first block'); zero.set(head, 0) }
        const block0 = size ? sealBlock(fileKey, 0, zero) : Buffer.alloc(0)
        await out.write(block0, 0, block0.length, SEALED_HEADER)
        await out.write(makeHeader(size, fileKey, master), 0, SEALED_HEADER, 0)
        await out.sync()
        await out.close()
        done = true
        if ((await stat(path)).size !== sealedSize(size)) throw new SealedFileError('damaged')
        const { stream } = await sealedStream(path, master)
        let read = 0
        for await (const chunk of stream) read += (chunk as Buffer).length
        if (read !== size) throw new SealedFileError('damaged')
        return size
      } catch (e) { return fail(e) }
    },
    async abort() { if (!done) { done = true; await out.close().catch(() => {}) } await rm(path, { force: true }) },
  }
}

/** A sealed file opened for reading: its plain size and any plain byte range, decrypted block by block as it is read */
export type SealedReader = { size: number; range(start?: number, end?: number): Readable; close(): Promise<void> }

/**
 * Opens a sealed file for reading. The key and size are checked here (throws SealedFileError); each block is
 * checked as it is read, and a changed block ends the stream with SealedFileError('damaged').
 */
export async function openSealed(path: string, master: Uint8Array): Promise<SealedReader> {
  const fh = await open(path, 'r')
  try {
    const head = Buffer.alloc(SEALED_HEADER)
    const { bytesRead } = await fh.read(head, 0, SEALED_HEADER, 0)
    const h = parseHeader(head.subarray(0, bytesRead))
    if ((await fh.stat()).size !== sealedSize(h.plainSize, h.blockSize)) throw new SealedFileError('damaged')
    const fileKey = unwrap(h, master)
    let closed = false
    return {
      size: h.plainSize,
      range(start = 0, end = h.plainSize - 1) {
        async function* blocks() {
          if (h.plainSize === 0 || end < start) return
          const first = Math.floor(start / h.blockSize), last = Math.floor(Math.min(end, h.plainSize - 1) / h.blockSize)
          for (let i = first; i <= last; i++) {
            if (closed) return
            const n = Math.min(h.blockSize, h.plainSize - i * h.blockSize)
            const sealed = Buffer.alloc(n + TAG)
            const at = SEALED_HEADER + i * (h.blockSize + TAG)
            let got = 0
            while (got < sealed.length) {
              const r = await fh.read(sealed, got, sealed.length - got, at + got)
              if (!r.bytesRead) throw new SealedFileError('damaged')
              got += r.bytesRead
            }
            const plain = openBlock(fileKey, i, sealed)
            const from = i === first ? start - i * h.blockSize : 0
            const to = i === last ? Math.min(end, h.plainSize - 1) - i * h.blockSize + 1 : plain.length
            yield plain.subarray(from, to)
          }
        }
        return Readable.from(blocks(), { objectMode: false })
      },
      async close() { if (!closed) { closed = true; await fh.close() } },
    }
  } catch (e) { await fh.close(); throw e }
}

/** A sealed file's plain bytes as a stream that closes the file when it ends or is destroyed */
export async function sealedStream(path: string, master: Uint8Array, start?: number, end?: number): Promise<{ size: number; stream: Readable }> {
  const r = await openSealed(path, master)
  const stream = r.range(start, end)
  const done = () => { void r.close() }
  stream.once('close', done)
  stream.once('end', done)
  stream.once('error', done)
  return { size: r.size, stream }
}

/** Throws unless the sealed file opens with the key and its plain bytes hash to sha256 */
export async function verifySealed(path: string, master: Uint8Array, sha256: string) {
  const { stream } = await sealedStream(path, master)
  const hash = createHash('sha256')
  for await (const chunk of stream) hash.update(chunk as Buffer)
  if (hash.digest('hex') !== sha256) throw new SealedFileError('damaged')
}

/** Writes a sealed file's plain bytes to dest (mode 0600), whole or removed */
export async function unsealFile(src: string, dest: string, master: Uint8Array) {
  const { stream } = await sealedStream(src, master)
  const out = await open(dest, 'w', 0o600)
  try {
    let at = 0
    for await (const chunk of stream) { const b = chunk as Buffer; await out.write(b, 0, b.length, at); at += b.length }
    await out.sync()
  } catch (e) { await out.close().catch(() => {}); await rm(dest, { force: true }); throw e }
  await out.close()
}

/**
 * Seals a plain file where it is, keeping the original until the sealed copy is verified: sealed beside it as
 * <path>.sealing, decrypted again and compared (SHA-256), then renamed over it. Any failure removes the copy and
 * leaves the original as it was.
 */
export async function sealInPlace(path: string, master: Uint8Array) {
  const tmp = `${path}.sealing`
  try {
    const { sha256 } = await sealFile(path, tmp, master)
    await verifySealed(tmp, master, sha256)
    await rename(tmp, path)
  } catch (e) { await rm(tmp, { force: true }); throw e }
}

/** Seals the plain file src into dest the same verified way (dest is replaced only once the copy checks out) */
export async function sealVerifiedTo(src: string, dest: string, master: Uint8Array) {
  const tmp = `${dest}.sealing`
  try {
    const { sha256 } = await sealFile(src, tmp, master)
    await verifySealed(tmp, master, sha256)
    await rename(tmp, dest)
  } catch (e) { await rm(tmp, { force: true }); throw e }
}

/**
 * Gives a sealed file's key a new wrapping key, rewriting only its header (the content is untouched): a backup's files
 * move from this computer's key to the backup's own, and back to the importing computer's.
 */
export async function rewrapFile(path: string, from: Uint8Array, to: Uint8Array) {
  const fh = await open(path, 'r+')
  try {
    const head = Buffer.alloc(SEALED_HEADER)
    const { bytesRead } = await fh.read(head, 0, SEALED_HEADER, 0)
    const h = parseHeader(head.subarray(0, bytesRead))
    if ((await fh.stat()).size !== sealedSize(h.plainSize, h.blockSize)) throw new SealedFileError('damaged')
    const fileKey = unwrap(h, from)
    const next = Buffer.concat([Buffer.from(h.prefix), wrap(Buffer.from(h.prefix), fileKey, to)])
    await fh.write(next, 0, next.length, 0)
    await fh.sync()
  } finally { await fh.close() }
}

/** for tests and checks: the plain size a sealed file says it holds, or null when it isn't sealed */
export function sealedPlainSize(path: string): number | null {
  if (!existsSync(path) || !isSealedFile(path)) return null
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(SEALED_HEADER)
    const n = readSync(fd, head, 0, SEALED_HEADER, 0)
    return parseHeader(head.subarray(0, n)).plainSize
  } finally { closeSync(fd) }
}
