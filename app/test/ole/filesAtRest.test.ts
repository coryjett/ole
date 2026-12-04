// Call audio and Ole's per-meeting files sealed at rest (#204): the format, the recorder's working folder, the
// one-time migration, playback with seeking, re-transcription from a sealed track, and backups.
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isSealedFile, openBuffer, rewrapFile, sealBuffer, sealedSize, sealedStream, sealFile, sealInPlace, SealedFileError, SEALED_HEADER, writeSealedSync,
} from '../../src/main/ole/yogurt/fileCrypt'
import { readOleFile, writeOleFile } from '../../src/main/ole/yogurt/meetingFiles'
import { discardResumeCopies, migrateMeetingFolders, openForResume, openSealedTrack, sealRecording, settleWorkFolders, workDirOf } from '../../src/main/ole/yogurt/audioAtRest'
import { deleteRecording } from '../../src/main/deleteRecording'
import { createAudioHandler } from '../../src/main/audio'
import { uploadedAudio } from '../../src/main/audioUpload'
import { helperDecode } from '../../src/main/asr/backfill'
import { wavBytes } from '../../src/main/asr/transcribe'
import { Capture, hookCapture, recordingFinished, type CaptureProc } from '../../src/main/capture'
import { openStore, type Store } from '../../src/main/store'
import { exportBackup, importBackup } from '../../src/main/backup'
import { openBackup } from '../../src/main/backupSeal'
import { unpack } from '../../src/main/zip'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'

const dirs: string[] = [], stores: Store[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ole-at-rest-')); dirs.push(d); return d }
afterEach(() => {
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
const KEY = Buffer.alloc(32, 7), OTHER = Buffer.alloc(32, 9)
const ID = '00000000-0000-4000-8000-000000000204'
/** an m4a's first bytes: what a plain recording starts with (ftyp box) */
const m4a = (n: number) => Buffer.concat([Buffer.from('\u0000\u0000\u0000\u0018ftypM4A ', 'latin1'), randomBytes(n)])
const readAll = async (s: AsyncIterable<unknown>) => { const out: Buffer[] = []; for await (const c of s) out.push(Buffer.from(c as Buffer)); return Buffer.concat(out) }
/** no plain audio header and no readable JSON anywhere under dir */
function assertNothingPlain(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const b = readFileSync(join(e.parentPath, e.name))
    expect(b.includes('ftyp'), e.name).toBe(false)
    expect(b.includes('OggS'), e.name).toBe(false)
    expect(b.includes('RIFF'), e.name).toBe(false)
    expect(b.includes('"summary"'), e.name).toBe(false)
    expect(b.includes('pangolin'), e.name).toBe(false)
    expect(isSealedFile(join(e.parentPath, e.name)), e.name).toBe(true)
  }
}

describe('the sealed file format', () => {
  it('round-trips any size, block edges included, and is no bigger than it says', () => {
    for (const n of [0, 1, 65535, 65536, 65537, 200_000]) {
      const plain = randomBytes(n), sealed = sealBuffer(plain, KEY)
      expect(sealed.length).toBe(sealedSize(n))
      expect(openBuffer(sealed, KEY).equals(plain)).toBe(true)
    }
  })

  it('refuses the wrong key, a changed byte, a cut file and a moved block, saying nothing more', () => {
    const plain = randomBytes(140_000), sealed = sealBuffer(plain, KEY)
    expect(() => openBuffer(sealed, OTHER)).toThrow(new SealedFileError('wrong-key'))
    const flipped = Buffer.from(sealed); flipped[SEALED_HEADER + 70_000] ^= 1
    expect(() => openBuffer(flipped, KEY)).toThrow(SealedFileError)
    expect(() => openBuffer(sealed.subarray(0, sealed.length - 1), KEY)).toThrow(new SealedFileError('damaged'))
    // the size is authenticated: a header that claims less fails at the key
    const shorter = Buffer.from(sealed); shorter.writeBigUInt64BE(BigInt(65536), 10)
    expect(() => openBuffer(shorter.subarray(0, sealedSize(65536)), KEY)).toThrow(SealedFileError)
    // blocks 0 and 1 swapped
    const B = 65536 + 16, swapped = Buffer.concat([sealed.subarray(0, SEALED_HEADER), sealed.subarray(SEALED_HEADER + B, SEALED_HEADER + 2 * B), sealed.subarray(SEALED_HEADER, SEALED_HEADER + B), sealed.subarray(SEALED_HEADER + 2 * B)])
    expect(() => openBuffer(swapped, KEY)).toThrow(new SealedFileError('damaged'))
  })

  it('reads any byte range of a sealed file without decrypting the rest', async () => {
    const d = tmp(), src = join(d, 'me.m4a'), dest = join(d, 'sealed')
    const plain = m4a(300_000)
    writeFileSync(src, plain)
    await sealFile(src, dest, KEY)
    for (const [a, b] of [[0, 0], [0, 99], [65535, 65536], [65536, 65536 * 2 + 10], [plain.length - 5, plain.length - 1], [123, plain.length - 1]]) {
      const { size, stream } = await sealedStream(dest, KEY, a, b)
      expect(size).toBe(plain.length)
      expect((await readAll(stream)).equals(plain.subarray(a, b + 1))).toBe(true)
    }
  })

  it('moves to another key by rewriting only the header', async () => {
    const d = tmp(), f = join(d, 'x')
    writeSealedSync(f, Buffer.from('hello'), KEY)
    const before = readFileSync(f)
    await rewrapFile(f, KEY, OTHER)
    const after = readFileSync(f)
    expect(after.subarray(SEALED_HEADER).equals(before.subarray(SEALED_HEADER))).toBe(true)
    expect(openBuffer(after, OTHER).toString()).toBe('hello')
    expect(() => openBuffer(after, KEY)).toThrow(SealedFileError)
  })
})

describe("Ole's per-meeting files", () => {
  it('are sealed on disk in an encrypted run and read back; plain ones from before still read', () => {
    const data = tmp()
    const call = JSON.stringify({ summary: 'pangolin numbers', timing: { firstBulletMs: 1200 } })
    writeOleFile(data, ID, 'ole-call.json', call, KEY)
    writeOleFile(data, ID, 'ole-briefing.md', '# Briefing\n\npangolin account', KEY)
    assertNothingPlain(join(data, 'meetings', ID))
    expect(readOleFile(data, ID, 'ole-call.json', KEY)).toBe(call)
    expect(readOleFile(data, ID, 'ole-briefing.md', KEY)).toBe('# Briefing\n\npangolin account')
    expect(() => readOleFile(data, ID, 'ole-call.json', null)).toThrow(SealedFileError)
    expect(readOleFile(data, ID, 'ole-org.json', KEY)).toBeNull()
    // an unencrypted run writes plain; an encrypted one still reads that
    writeOleFile(data, ID, 'ole-org.json', '{"org":"Example"}', null)
    expect(readFileSync(join(data, 'meetings', ID, 'ole-org.json'), 'utf8')).toBe('{"org":"Example"}')
    expect(readOleFile(data, ID, 'ole-org.json', KEY)).toBe('{"org":"Example"}')
  })
})

describe("the recorder's working folder", () => {
  it('is sealed into the meeting folder when the recording ends, then removed', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(join(work, 'original'), { recursive: true })
    const me = m4a(100_000), them = m4a(80_000), orig = m4a(5000)
    writeFileSync(join(work, 'me.m4a'), me)
    writeFileSync(join(work, 'them.m4a'), them)
    writeFileSync(join(work, 'original', 'abc-me.1.m4a'), orig)
    expect(await sealRecording(work, meeting, KEY)).toBe('sealed')
    expect(existsSync(work)).toBe(false)
    assertNothingPlain(meeting)
    expect((await readAll((await openSealedTrack(join(meeting, 'me.m4a'), KEY))!.range())).equals(me)).toBe(true)
    expect((await readAll((await openSealedTrack(join(meeting, 'original', 'abc-me.1.m4a'), KEY))!.range())).equals(orig)).toBe(true)
  })

  it('is kept, plain and whole, when its parts were never joined or sealing fails', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'me.m4a'), m4a(1000))
    writeFileSync(join(work, 'part.1.json'), '{"startMs":5}')
    writeFileSync(join(work, 'me.1.m4a'), m4a(1000))
    expect(await sealRecording(work, meeting, KEY)).toBe('kept')
    expect(readdirSync(work).sort()).toEqual(['me.1.m4a', 'me.m4a', 'part.1.json'])
    // the start-up retry joins it first, then seals
    await settleWorkFolders(data, { key: KEY, busy: () => false, known: () => true, join: async (dir) => { rmSync(join(dir, 'part.1.json')); rmSync(join(dir, 'me.1.m4a')) } })
    expect(existsSync(work)).toBe(false)
    assertNothingPlain(meeting)
    // a meeting folder that can't be written: the working folder stays as it was
    const work2 = workDirOf(data, '00000000-0000-4000-8000-000000000205')
    mkdirSync(work2, { recursive: true })
    const audio = m4a(2000)
    writeFileSync(join(work2, 'them.m4a'), audio)
    const blocked = join(data, 'blocked')
    writeFileSync(blocked, 'a file where the folder should be')
    expect(await sealRecording(work2, blocked, KEY)).toBe('kept')
    expect(readFileSync(join(work2, 'them.m4a')).equals(audio)).toBe(true)
  })

  it('a resumed recording gets the old tracks back in its working folder, still sealed (a plain one is sealed on its way in)', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(meeting, { recursive: true })
    const me = m4a(70_000), them = m4a(30_000)
    writeFileSync(join(meeting, 'me.m4a'), me)
    await sealInPlace(join(meeting, 'me.m4a'), KEY)
    // not migrated yet
    writeFileSync(join(meeting, 'them.m4a'), them)
    await openForResume(meeting, work, KEY)
    assertNothingPlain(work)
    expect((await readAll((await openSealedTrack(join(work, 'me.m4a'), KEY))!.range())).equals(me)).toBe(true)
    expect((await readAll((await openSealedTrack(join(work, 'them.m4a'), KEY))!.range())).equals(them)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(work).mode & 0o777).toBe(0o700)
  })

  it('a resume that never starts takes back only the tracks it copied', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(meeting, { recursive: true })
    writeFileSync(join(meeting, 'me.m4a'), m4a(9000))
    await sealInPlace(join(meeting, 'me.m4a'), KEY)
    // something this resume did not write: an original a join kept
    mkdirSync(join(work, 'original'), { recursive: true })
    writeFileSync(join(work, 'original', 'x-me.1.m4a'), 'kept')
    const copies = await openForResume(meeting, work, KEY)
    expect(copies).toEqual([join(work, 'me.m4a')])
    await discardResumeCopies(copies)
    expect(readdirSync(work)).toEqual(['original'])
    expect(readFileSync(join(work, 'original', 'x-me.1.m4a'), 'utf8')).toBe('kept')
    expect(isSealedFile(join(meeting, 'me.m4a'))).toBe(true)
  })

  it('a resume never writes over a recording not yet sealed, and a failure part way removes only its own copies', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(meeting, { recursive: true })
    writeFileSync(join(meeting, 'me.m4a'), m4a(9000))
    await sealInPlace(join(meeting, 'me.m4a'), KEY)
    // them sealed with another key: checking its copy fails after me was written
    writeFileSync(join(meeting, 'them.m4a'), m4a(9000))
    await sealInPlace(join(meeting, 'them.m4a'), OTHER)
    mkdirSync(join(work, 'original'), { recursive: true })
    writeFileSync(join(work, 'original', 'x-them.1.m4a'), 'kept')
    await expect(openForResume(meeting, work, KEY)).rejects.toThrow()
    expect(readdirSync(work)).toEqual(['original'])
    // parts from an interrupted recording: refused, nothing touched
    writeFileSync(join(work, 'part.1.json'), '{}')
    writeFileSync(join(work, 'me.1.m4a'), 'part audio')
    await expect(openForResume(meeting, work, KEY)).rejects.toThrow()
    expect(readdirSync(work).sort()).toEqual(['me.1.m4a', 'original', 'part.1.json'])
    expect(isSealedFile(join(meeting, 'me.m4a')) && isSealedFile(join(meeting, 'them.m4a'))).toBe(true)
  })

  it('a working folder whose meeting is gone is deleted at start; one that is busy is left', async () => {
    const data = tmp(), a = workDirOf(data, ID), b = workDirOf(data, '00000000-0000-4000-8000-000000000208')
    for (const d of [a, b]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'me.m4a'), m4a(100)) }
    await settleWorkFolders(data, { key: KEY, busy: (id) => id === ID, known: () => false, join: async () => {} })
    expect(existsSync(a)).toBe(true)
    expect(existsSync(b)).toBe(false)
    expect(existsSync(join(data, 'meetings'))).toBe(false)
  })

  it('a gone meeting\'s working folder with parts never joined is kept sealed, and a store error never counts as gone', async () => {
    const data = tmp(), a = workDirOf(data, ID), b = workDirOf(data, '00000000-0000-4000-8000-000000000210')
    mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true })
    writeFileSync(join(a, 'part.1.json'), '{}'); writeFileSync(join(a, 'me.1.m4a'), m4a(100))
    writeFileSync(join(b, 'me.m4a'), m4a(100))
    const logged: string[] = []
    await settleWorkFolders(data, { key: KEY, busy: () => false, known: (id) => (id === ID ? false : 'unknown'), join: async () => { throw new Error('no join for a gone meeting') }, log: (m) => logged.push(m) })
    expect(readdirSync(a).sort()).toEqual(['me.1.m4a', 'part.1.json'])
    // kept, but no plain audio: the part is sealed where it is
    expect(isSealedFile(join(a, 'me.1.m4a'))).toBe(true)
    expect(readFileSync(join(a, 'me.1.m4a')).includes('ftyp')).toBe(false)
    // the store failed: untouched, still plain
    expect(readdirSync(b)).toEqual(['me.m4a'])
    expect(isSealedFile(join(b, 'me.m4a'))).toBe(false)
    expect(logged.join()).toContain('1 files sealed')
  })

  it('the sweep after a failed resume: removes a folder it opened, keeps parts, and touches nothing it never opened', async () => {
    const { cleanupFailedResume } = await import('../../src/main/ole/yogurt/audioAtRest')
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(meeting, { recursive: true })
    writeFileSync(join(meeting, 'me.m4a'), m4a(500))
    await sealInPlace(join(meeting, 'me.m4a'), KEY)
    expect(await cleanupFailedResume(work, await openForResume(meeting, work, KEY))).toBe('removed')
    expect(existsSync(work)).toBe(false)
    // opened, then parts appeared: the folder stays
    const copies = await openForResume(meeting, work, KEY)
    writeFileSync(join(work, 'part.1.json'), '{}')
    expect(await cleanupFailedResume(work, copies)).toBe('parts')
    expect(readdirSync(work)).toEqual(['part.1.json'])
    // failed before it opened (openForResume refused or never ran): nothing touched
    writeFileSync(join(work, 'me.m4a'), 'unsealed recording')
    await expect(openForResume(meeting, work, KEY)).rejects.toThrow()
    expect(await cleanupFailedResume(work, null)).toBe('untouched')
    expect(readdirSync(work).sort()).toEqual(['me.m4a', 'part.1.json'])
  })

  it('deleting a recording removes its working folder too, unless that holds parts never joined', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(meeting, { recursive: true }); mkdirSync(work, { recursive: true })
    writeFileSync(join(meeting, 'me.m4a'), 'sealed stand-in')
    writeFileSync(join(work, 'me.m4a'), m4a(100))
    const store = { meeting: () => ({ state: 'done', transcriptionPending: false, endedAt: 1 }), segments: () => [{ text: 'words' }], notes: () => ({ enhanced: 'x' }) } as never
    const p = { store, dirOf: () => meeting, workDirOf: () => work, busy: () => false, settle: async () => {}, removed: () => {} }
    writeFileSync(join(work, 'part.1.json'), '{}')
    expect(await deleteRecording(ID, p)).toBe('failed')
    expect(existsSync(join(meeting, 'me.m4a'))).toBe(true)
    rmSync(join(work, 'part.1.json'))
    expect(await deleteRecording(ID, p)).toBe('deleted')
    expect(existsSync(work)).toBe(false)
    expect(existsSync(join(meeting, 'me.m4a'))).toBe(false)
  })

  it('the recording counts as finished only once it is sealed', async () => {
    const proc = new EventEmitter() as EventEmitter & CaptureProc
    Object.assign(proc, { stdout: new PassThrough(), stdin: new PassThrough(), kill: () => true })
    let start: (m: { id: string }) => void = () => {}, stop: (m: { id: string }) => void = () => {}
    const order: string[] = []
    let release!: () => void
    hookCapture({
      dirOf: () => '/work', onStart: (fn) => { start = fn }, onStop: (fn) => { stop = fn }, stopMeeting: () => {},
      start: () => new Capture(proc),
      seal: (id, dir) => { order.push(`seal ${id} ${dir}`); return new Promise<void>((r) => { release = r }) },
    })
    start({ id: 'sealing-1' })
    stop({ id: 'sealing-1' })
    let done = false
    void recordingFinished('sealing-1').then(() => { done = true })
    proc.emit('exit', 0, null)
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual(['seal sealing-1 /work'])
    expect(done).toBe(false)
    release()
    await new Promise((r) => setTimeout(r, 10))
    expect(done).toBe(true)
  })
})

describe('the one-time migration', () => {
  it('seals every plain track, kept original and Ole file, each verified, and finds nothing the second time', async () => {
    const meetings = join(tmp(), 'meetings'), dir = join(meetings, ID)
    mkdirSync(join(dir, 'original'), { recursive: true })
    const me = m4a(150_000), call = '{"summary":"pangolin"}'
    writeFileSync(join(dir, 'me.m4a'), me)
    writeFileSync(join(dir, 'them.ogg'), Buffer.concat([Buffer.from('OggS'), randomBytes(5000)]))
    writeFileSync(join(dir, 'original', 'x-them.1.ogg'), Buffer.concat([Buffer.from('OggS'), randomBytes(500)]))
    writeFileSync(join(dir, 'ole-call.json'), call)
    writeFileSync(join(dir, 'ole-briefing.md'), 'pangolin brief')
    // what a crash left half-sealed
    writeFileSync(join(dir, 'me.m4a.sealing'), 'junk')
    expect(await migrateMeetingFolders(meetings, { key: KEY })).toEqual({ sealed: 5, failed: 0, waiting: 0 })
    assertNothingPlain(dir)
    expect((await readAll((await openSealedTrack(join(dir, 'me.m4a'), KEY))!.range())).equals(me)).toBe(true)
    expect(readOleFile(join(meetings, '..'), ID, 'ole-call.json', KEY)).toBe(call)
    expect(await migrateMeetingFolders(meetings, { key: KEY })).toEqual({ sealed: 0, failed: 0, waiting: 0 })
  })

  it('removes stale intermediates beside a final track, and keeps them when there is no final track', async () => {
    const meetings = join(tmp(), 'meetings'), dir = join(meetings, ID), lone = join(meetings, '00000000-0000-4000-8000-000000000209')
    mkdirSync(dir, { recursive: true }); mkdirSync(lone, { recursive: true })
    writeFileSync(join(dir, 'me.m4a'), m4a(2000))
    for (const f of ['me.joined.m4a', 'me.m4a.tmp', 'them.m4a.joined', 'me.f32', 'them.ogg.sealing']) writeFileSync(join(dir, f), m4a(50))
    writeFileSync(join(lone, 'me.joined.m4a'), m4a(50))
    expect(await migrateMeetingFolders(meetings, { key: KEY })).toEqual({ sealed: 1, failed: 0, waiting: 0 })
    expect(readdirSync(dir)).toEqual(['me.m4a'])
    assertNothingPlain(dir)
    expect(readdirSync(lone)).toEqual(['me.joined.m4a'])
  })

  it('keeps an original it could not seal, leaves no half-made copy, and waits for folders with parts', async () => {
    const meetings = join(tmp(), 'meetings'), dir = join(meetings, ID)
    mkdirSync(dir, { recursive: true })
    const them = m4a(3000)
    writeFileSync(join(dir, 'them.m4a'), them)
    // not something that can be sealed: a folder where a track should be
    mkdirSync(join(dir, 'me.m4a'))
    const logged: string[] = []
    const r = await migrateMeetingFolders(meetings, { key: KEY, log: (m) => logged.push(m) })
    expect(r).toEqual({ sealed: 1, failed: 1, waiting: 0 })
    expect(statSync(join(dir, 'me.m4a')).isDirectory()).toBe(true)
    expect(readdirSync(dir).filter((f) => f.endsWith('.sealing'))).toEqual([])
    expect(logged.join()).not.toContain(dir)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      // an unreadable file: kept exactly as it was
      const d2 = join(meetings, '00000000-0000-4000-8000-000000000206')
      mkdirSync(d2)
      writeFileSync(join(d2, 'me.m4a'), them)
      chmodSync(join(d2, 'me.m4a'), 0o200)
      const r2 = await migrateMeetingFolders(meetings, { key: KEY, skip: (id) => id === ID })
      chmodSync(join(d2, 'me.m4a'), 0o600)
      expect(r2.failed).toBe(1)
      expect(readFileSync(join(d2, 'me.m4a')).equals(them)).toBe(true)
    }
    const d3 = join(meetings, '00000000-0000-4000-8000-000000000207')
    mkdirSync(d3)
    writeFileSync(join(d3, 'me.m4a'), them)
    writeFileSync(join(d3, 'part.1.json'), '{}')
    const r3 = await migrateMeetingFolders(meetings, { key: KEY, skip: (id) => id !== '00000000-0000-4000-8000-000000000207' })
    expect(r3).toEqual({ sealed: 0, failed: 0, waiting: 1 })
    expect(isSealedFile(join(d3, 'me.m4a'))).toBe(false)
  })
})

describe('playback of a sealed track', () => {
  it('serves the whole file and any range, so the player can seek', async () => {
    const meetings = join(tmp(), 'meetings'), dir = join(meetings, ID)
    mkdirSync(dir, { recursive: true })
    const plain = m4a(200_000)
    writeFileSync(join(dir, 'me.m4a'), plain)
    await sealInPlace(join(dir, 'me.m4a'), KEY)
    const handle = createAudioHandler({ dirOf: (id) => join(meetings, id), known: () => true, ready: async () => {}, exts: ['m4a'], sealed: (f) => openSealedTrack(f, KEY) })
    const get = (range?: string) => handle(new Request(`yogurt-audio://${ID}/me`, range ? { headers: { range } } : {}))
    const whole = await get()
    expect(whole.status).toBe(200)
    expect(whole.headers.get('content-length')).toBe(String(plain.length))
    expect(whole.headers.get('content-type')).toBe('audio/mp4')
    expect(Buffer.from(await whole.arrayBuffer()).equals(plain)).toBe(true)
    for (const [range, from, to] of [['bytes=0-1', 0, 1], ['bytes=65530-140000', 65530, 140000], ['bytes=150000-', 150000, plain.length - 1], ['bytes=-100', plain.length - 100, plain.length - 1]] as const) {
      const r = await get(range)
      expect(r.status).toBe(206)
      expect(r.headers.get('content-range')).toBe(`bytes ${from}-${to}/${plain.length}`)
      expect(Buffer.from(await r.arrayBuffer()).equals(plain.subarray(from, to + 1))).toBe(true)
    }
    expect((await get(`bytes=${plain.length}-`)).status).toBe(416)
  })
})

describe('re-transcribing an old meeting from its sealed recording', () => {
  it('an imported WAV reads back sample for sample', async () => {
    const dir = tmp(), f = join(dir, 'them.wav')
    const samples = Float32Array.from({ length: 40_000 }, (_, i) => Math.round(Math.sin(i / 10) * 20000) / 32768)
    writeFileSync(f, wavBytes(samples))
    await sealInPlace(f, KEY)
    const track = (await openSealedTrack(f, KEY))!
    const out: number[] = []
    for await (const s of uploadedAudio(f, track.range(44))) out.push(...s)
    expect(out.length).toBe(samples.length)
    expect(out.every((x, i) => Math.abs(x - samples[i]) < 1e-4)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('a recorded track goes to the decoder on stdin (decode -), decrypted as it is read', async () => {
    const dir = tmp(), f = join(dir, 'me.m4a')
    // a stand-in decoder: says how it was called, then passes stdin through (float32 in, float32 out)
    const bin = join(dir, 'decoder.sh')
    writeFileSync(bin, `#!/bin/sh\necho "$1 $2" > "${join(dir, 'args')}"\ncat\n`)
    chmodSync(bin, 0o755)
    const floats = Float32Array.from({ length: 50_000 }, (_, i) => i / 50_000)
    writeFileSync(f, Buffer.from(floats.buffer))
    await sealInPlace(f, KEY)
    const track = (await openSealedTrack(f, KEY))!
    const got: number[] = []
    for await (const s of helperDecode(bin, f, track.range())) got.push(...s)
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe('decode -')
    expect(Float32Array.from(got)).toEqual(floats)
    // nothing plain was written beside it
    expect(readdirSync(dir).sort()).toEqual(['args', 'decoder.sh', 'me.m4a'])
  })
})

describe('backups of sealed meeting files', { timeout: 30_000 }, () => {
  const COST = 10, PASS = 'correct horse battery'
  function meetingIn(s: Store) {
    return s.createMeeting({ title: 'Board prep', startedAt: 1000, endedAt: 2000, eventId: null, app: null, attendees: [], state: 'done' })
  }

  it('stay sealed inside a sealed backup, and open on another computer with its own key', async () => {
    const s = openStore(join(tmp(), 'yogurt.db'), { key: Buffer.alloc(32, 5) }); stores.push(s)
    const m = meetingIn(s), data = tmp(), meetings = join(data, 'meetings'), dir = join(meetings, m.id)
    mkdirSync(dir, { recursive: true })
    const me = m4a(90_000)
    writeFileSync(join(dir, 'me.m4a'), me)
    await sealInPlace(join(dir, 'me.m4a'), KEY)
    writeOleFile(data, m.id, 'ole-call.json', '{"summary":"pangolin"}', KEY)
    const out = join(tmp(), 'b.olebackup'), staging = join(tmp(), 'staging')
    await exportBackup({ db: s.db, meetingsDir: meetings, out, appVersion: '1', staging, passphrase: PASS, cost: COST, filesKey: KEY })
    // the computer's own files are unchanged by the export
    expect(openBuffer(readFileSync(join(dir, 'ole-call.json')), KEY).toString()).toContain('pangolin')
    // inside the archive: still sealed, not with this computer's key, and the backup's key beside them
    const look = tmp(), zip = join(look, 'b.zip')
    await openBackup(out, zip, PASS, COST)
    await unpack(zip, join(look, 'x'))
    assertNothingPlain(join(look, 'x', 'meetings', m.id))
    expect(() => openBuffer(readFileSync(join(look, 'x', 'meetings', m.id, 'ole-call.json')), KEY)).toThrow(SealedFileError)
    expect(existsSync(join(look, 'x', 'files-key.json'))).toBe(true)
    // another computer: its own key
    const t = openStore(join(tmp(), 'yogurt.db'), { key: Buffer.alloc(32, 6) }); stores.push(t)
    const there = join(tmp(), 'meetings')
    expect(await importBackup({ db: t.db, meetingsDir: there, zip: out, staging: join(tmp(), 'staging'), passphrase: PASS, cost: COST, filesKey: OTHER })).toMatchObject({ ok: true, added: 1 })
    assertNothingPlain(join(there, m.id))
    expect((await readAll((await openSealedTrack(join(there, m.id, 'me.m4a'), OTHER))!.range())).equals(me)).toBe(true)
    expect(readOleFile(join(there, '..'), m.id, 'ole-call.json', OTHER)).toBe('{"summary":"pangolin"}')
  })

  it('without a passphrase (the confirmed choice) carry them plain, and an encrypted run seals what it imports', async () => {
    const s = openStore(join(tmp(), 'yogurt.db'), { key: Buffer.alloc(32, 5) }); stores.push(s)
    const m = meetingIn(s), meetings = join(tmp(), 'meetings'), dir = join(meetings, m.id)
    mkdirSync(dir, { recursive: true })
    const me = m4a(10_000)
    writeFileSync(join(dir, 'me.m4a'), me)
    await sealInPlace(join(dir, 'me.m4a'), KEY)
    const out = join(tmp(), 'b.zip')
    await exportBackup({ db: s.db, meetingsDir: meetings, out, appVersion: '1', staging: join(tmp(), 'staging'), filesKey: KEY })
    const look = join(tmp(), 'x')
    await unpack(out, look)
    expect(readFileSync(join(look, 'meetings', m.id, 'me.m4a')).equals(me)).toBe(true)
    expect(existsSync(join(look, 'files-key.json'))).toBe(false)
    const t = openStore(join(tmp(), 'yogurt.db'), { key: Buffer.alloc(32, 6) }); stores.push(t)
    const there = join(tmp(), 'meetings')
    expect(await importBackup({ db: t.db, meetingsDir: there, zip: out, staging: join(tmp(), 'staging'), filesKey: OTHER })).toMatchObject({ ok: true, added: 1 })
    assertNothingPlain(join(there, m.id))
    expect((await readAll((await openSealedTrack(join(there, m.id, 'me.m4a'), OTHER))!.range())).equals(me)).toBe(true)
  })
})
