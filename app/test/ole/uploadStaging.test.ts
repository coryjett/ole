// An imported audio file while it is prepared (#204 follow-up): the staged WAV in meetings/.uploads/ is only the
// person's (0700), sealed from the first byte in an encrypted run, and removed on every way out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSealedWriter, isSealedFile, openBuffer, SealedFileError, sealedPlainSize, sealedSize } from '../../src/main/ole/yogurt/fileCrypt'
import { createAudioUploads, type UploadOutput } from '../../src/main/audioUpload'
import { wavBytes } from '../../src/main/asr/transcribe'
import { openStore, type Store } from '../../src/main/store'

const KEY = Buffer.alloc(32, 7)
const posix = process.platform !== 'win32'
let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ole-upload-staging-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('a sealed file written as a stream', () => {
  it('reads back what was appended, with its start patched at the end, across blocks', async () => {
    const f = join(root, 'out'), w = await createSealedWriter(f, KEY)
    const plain = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 31) & 255))
    for (let at = 0; at < plain.length; at += 7_777) await w.append(plain.subarray(at, at + 7_777))
    const head = Buffer.from('HEAD-PATCHED')
    expect(await w.finish(head)).toBe(plain.length)
    const want = Buffer.from(plain); head.copy(want, 0)
    expect(statSync(f).size).toBe(sealedSize(plain.length))
    expect(openBuffer(readFileSync(f), KEY).equals(want)).toBe(true)
    if (posix) expect(statSync(f).mode & 0o777).toBe(0o600)
  })

  it('never has the plain bytes on disk while it is written', async () => {
    const f = join(root, 'out'), w = await createSealedWriter(f, KEY)
    const marker = Buffer.from('PLAIN-MARKER-'.repeat(20_000))
    await w.append(marker)
    expect(readFileSync(f).includes(Buffer.from('PLAIN-MARKER-'))).toBe(false)
    expect(isSealedFile(f)).toBe(true)
    await w.finish()
    expect(readFileSync(f).includes(Buffer.from('PLAIN-MARKER-'))).toBe(false)
    expect(sealedPlainSize(f)).toBe(marker.length)
  })

  it('a short file, an empty file, and abort', async () => {
    const a = join(root, 'a'), b = join(root, 'b'), c = join(root, 'c')
    const wa = await createSealedWriter(a, KEY); await wa.append(Buffer.from('hi')); await wa.finish(Buffer.from('H'))
    expect(openBuffer(readFileSync(a), KEY).toString()).toBe('Hi')
    const wb = await createSealedWriter(b, KEY); await wb.finish()
    expect(openBuffer(readFileSync(b), KEY).length).toBe(0)
    const wc = await createSealedWriter(c, KEY); await wc.append(Buffer.alloc(70_000, 1)); await wc.abort()
    expect(existsSync(c)).toBe(false)
    await expect(wc.append(Buffer.from('x'))).rejects.toThrow('closed')
  })

  it('a start longer than the first block is refused and the file removed', async () => {
    const f = join(root, 'out'), w = await createSealedWriter(f, KEY)
    await w.append(Buffer.from('abc'))
    await expect(w.finish(Buffer.from('abcd'))).rejects.toThrow()
    expect(existsSync(f)).toBe(false)
  })

  it('the wrong key does not open it', async () => {
    const f = join(root, 'out'), w = await createSealedWriter(f, KEY)
    await w.append(Buffer.from('secret')); await w.finish()
    expect(() => openBuffer(readFileSync(f), Buffer.alloc(32, 1))).toThrow(SealedFileError)
  })
})

describe('the staged WAV of an imported audio file', () => {
  let store: Store, source: string, meetings: string
  const sealedOutput = (path: string) => createSealedWriter(path, KEY).then((w): UploadOutput => ({ append: (b) => w.append(b), finish: async (h) => { await w.finish(h) }, abort: () => w.abort() }))
  const make = (sealed: boolean) => createAudioUploads({ root: meetings, store, recording: () => false, prepared: vi.fn(), changed: vi.fn(), send: vi.fn(), ...(sealed ? { sealedOutput } : {}) })
  const staged = () => existsSync(join(meetings, '.uploads')) ? readdirSync(join(meetings, '.uploads'), { recursive: true }).map(String).filter((n) => n.endsWith('.wav')) : []
  beforeEach(() => {
    store = openStore(':memory:'); meetings = join(root, 'meetings'); source = join(root, 'Planning.wav')
    writeFileSync(source, wavBytes(new Float32Array(320)))
  })
  afterEach(() => store.close())
  async function prepare(u: ReturnType<typeof make>) {
    const file = await u.select(1, source)
    await u.start(1, file.token, 'Planning', Date.now() - 1000)
    await u.write(1, file.token, new Float32Array(40_000).fill(0.25), 1)
    return file
  }

  it('is sealed from the first byte, 0700, and moved into the meeting sealed', async () => {
    const u = make(true), file = await prepare(u)
    const [name] = staged()
    const path = join(meetings, '.uploads', name)
    expect(isSealedFile(path)).toBe(true)
    const pcm = Buffer.alloc(64); for (let i = 0; i < 32; i++) pcm.writeInt16LE(Math.round(0.25 * 32767), i * 2)
    expect(readFileSync(path).includes(pcm)).toBe(false)
    if (posix) {
      expect(statSync(join(meetings, '.uploads')).mode & 0o777).toBe(0o700)
      expect(statSync(join(meetings, '.uploads', file.token)).mode & 0o777).toBe(0o700)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
    await u.finish(1, file.token)
    expect(staged()).toEqual([])
    expect(existsSync(join(meetings, '.uploads', file.token))).toBe(false)
    const wav = openBuffer(readFileSync(join(meetings, file.token, 'them.wav')), KEY)
    expect(wav.readUInt32LE(40)).toBe(80_000)
    expect(wav.length).toBe(44 + 80_000)
    expect(wav.readInt16LE(44)).toBe(Math.round(0.25 * 32767))
  })

  it('a plain run stages plain, 0700, and still removes it', async () => {
    const u = make(false), file = await prepare(u)
    const path = join(meetings, '.uploads', staged()[0])
    expect(isSealedFile(path)).toBe(false)
    if (posix) expect(statSync(join(meetings, '.uploads')).mode & 0o777).toBe(0o700)
    await u.finish(1, file.token)
    expect(staged()).toEqual([])
    expect(readFileSync(join(meetings, file.token, 'them.wav')).readUInt32LE(40)).toBe(80_000)
  })

  it('a failure removes the staged file, and a retry stages a new one', async () => {
    const u = make(true), file = await prepare(u)
    await u.failed(1, file.token, 'read')
    expect(staged()).toEqual([])
    await u.start(1, file.token, 'Planning', Date.now() - 1000)
    await u.write(1, file.token, new Float32Array(1600), 1)
    await u.finish(1, file.token)
    expect(staged()).toEqual([])
    expect(sealedPlainSize(join(meetings, file.token, 'them.wav'))).toBe(44 + 3200)
  })

  it('a cancel removes the staged file', async () => {
    const u = make(true), file = await prepare(u)
    await u.cancel(1, file.token)
    expect(staged()).toEqual([])
    expect(existsSync(join(meetings, file.token, 'them.wav'))).toBe(false)
  })

  it('a finish that fails removes the staged file', async () => {
    const u = make(true), file = await prepare(u)
    writeFileSync(source, wavBytes(new Float32Array(321)))
    await expect(u.finish(1, file.token)).rejects.toThrow('changed')
    expect(staged()).toEqual([])
    await u.cancel(1, file.token)
  })

  it('quit removes it at once, and the next start clears whatever a crash left', async () => {
    const u = make(true), file = await prepare(u)
    u.disposeSync()
    expect(existsSync(join(meetings, '.uploads', file.token))).toBe(false)
    mkdirSync(join(meetings, '.uploads', 'left-by-a-crash'), { recursive: true })
    writeFileSync(join(meetings, '.uploads', 'left-by-a-crash', 'audio.wav'), wavBytes(new Float32Array(16)))
    await make(true).clearStaging()
    expect(existsSync(join(meetings, '.uploads'))).toBe(false)
  })
})
