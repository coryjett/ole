// Call audio sealed while it records (#204 follow-up): the recorders' stream format (fileCrypt.ts, version 2), the
// keys main hands a recorder over its stdin, a crash's cut stream recovered as a sealed prefix, and the working
// folder sealed into the meeting's folder without a plain byte on disk.
import { afterEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  fileKeyOf, isSealedFile, isStreamFile, newStreamKey, openBuffer, openSealed, readStream, sealedPlainSize, sealInPlace, SealedFileError,
  sealStreamTo, SEALED_HEADER, streamRecord, STREAM_RECORD_MAX,
} from '../../src/main/ole/yogurt/fileCrypt'
import { helperKeyLines, openForResume, openSealedTrack, sealRecording, settleWorkFolders, workDirOf } from '../../src/main/ole/yogurt/audioAtRest'
import { Capture, captureArgs, hookCapture, type CaptureOpts, type CaptureProc } from '../../src/main/capture'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ole-rec-sealed-')); dirs.push(d); return d }
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })) })
const KEY = Buffer.alloc(32, 7), OTHER = Buffer.alloc(32, 9)
const ID = '00000000-0000-4000-8000-000000000214'
/** a plain m4a's first bytes (ftyp) and an Ogg page's capture pattern: neither may reach the disk */
const audio = (n: number) => Buffer.concat([Buffer.from('\u0000\u0000\u0000\u0018ftypM4A OggS', 'latin1'), randomBytes(n)])
const readAll = async (s: AsyncIterable<unknown>) => { const out: Buffer[] = []; for await (const c of s) out.push(Buffer.from(c as Buffer)); return Buffer.concat(out) }

/** what a recorder does with a "new" line: the header, then one record per piece it writes */
function writeStream(path: string, pieces: Buffer[], master = KEY, line?: string): Buffer {
  const [, keyHex, headerHex] = (line ?? (() => { const s = newStreamKey(master); return `new ${s.fileKey.toString('hex')} ${s.header.toString('hex')}` })()).split(' ')
  const fileKey = Buffer.from(keyHex, 'hex')
  writeFileSync(path, Buffer.from(headerHex, 'hex'), { mode: 0o600 })
  pieces.forEach((p, i) => appendFileSync(path, streamRecord(fileKey, i, p)))
  return fileKey
}
function assertNoPlainAudio(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const b = readFileSync(join(e.parentPath, e.name))
    if (e.name.endsWith('.json')) continue
    expect(b.includes('ftyp'), e.name).toBe(false)
    expect(b.includes('OggS'), e.name).toBe(false)
    expect(isSealedFile(join(e.parentPath, e.name)), e.name).toBe(true)
  }
}

describe("the recorders' sealed stream", () => {
  it('reads back what was appended, record by record, and is never taken for a finished file', async () => {
    const dir = tmp(), f = join(dir, 'me.m4a')
    const pieces = [audio(600), audio(9000), audio(70_000), audio(1)]
    writeStream(f, pieces)
    expect(isSealedFile(f)).toBe(true)
    expect(isStreamFile(f)).toBe(true)
    const r = { torn: true, plainSize: 0 }
    expect((await readAll(readStream(f, KEY, r))).equals(Buffer.concat(pieces))).toBe(true)
    expect(r).toEqual({ torn: false, plainSize: Buffer.concat(pieces).length })
    // the player, backups and sealedPlainSize only take finished files
    await expect(openSealed(f, KEY)).rejects.toBeInstanceOf(SealedFileError)
    expect(() => openBuffer(readFileSync(f), KEY)).toThrow(SealedFileError)
    expect(sealedPlainSize(f)).toBeNull()
    // the wrong key opens nothing
    await expect(readAll(readStream(f, OTHER))).rejects.toMatchObject({ reason: 'wrong-key' })
  })

  it('a crash that cuts the last record anywhere keeps every whole record before it', async () => {
    const dir = tmp(), f = join(dir, 'them.ogg')
    const pieces = [audio(300), audio(500), audio(700)]
    writeStream(f, pieces)
    const whole = readFileSync(f), lastStart = whole.length - (4 + pieces[2].length + 16)
    for (const cut of [lastStart + 1, lastStart + 3, lastStart + 4, lastStart + 200, whole.length - 1]) {
      writeFileSync(f, whole.subarray(0, cut))
      const r = { torn: false, plainSize: 0 }
      expect((await readAll(readStream(f, KEY, r))).equals(Buffer.concat(pieces.slice(0, 2))), String(cut)).toBe(true)
      expect(r.torn).toBe(true)
    }
    // a tail of zeros (what a power cut can leave) reads the same way
    writeFileSync(f, Buffer.concat([whole.subarray(0, lastStart), Buffer.alloc(40)]))
    expect((await readAll(readStream(f, KEY))).equals(Buffer.concat(pieces.slice(0, 2)))).toBe(true)
    // only the header: nothing recorded yet
    writeFileSync(f, whole.subarray(0, SEALED_HEADER))
    expect((await readAll(readStream(f, KEY))).length).toBe(0)
  })

  it('a changed or moved record before the end is damage, not a crash', async () => {
    const dir = tmp(), f = join(dir, 'me.ogg')
    const pieces = [audio(300), audio(300), audio(300)]
    writeStream(f, pieces)
    const whole = readFileSync(f)
    const changed = Buffer.from(whole); changed[SEALED_HEADER + 10] ^= 1
    writeFileSync(f, changed)
    await expect(readAll(readStream(f, KEY))).rejects.toMatchObject({ reason: 'damaged' })
    // records 0 and 1 swapped (same lengths): each record's index is in its IV
    const rec = 4 + pieces[0].length + 16, a = SEALED_HEADER
    writeFileSync(f, Buffer.concat([whole.subarray(0, a), whole.subarray(a + rec, a + 2 * rec), whole.subarray(a, a + rec), whole.subarray(a + 2 * rec)]))
    await expect(readAll(readStream(f, KEY))).rejects.toMatchObject({ reason: 'damaged' })
    // a header that says finished (version 1) cannot be pasted on: the version is under the wrap's tag
    const v1 = Buffer.from(whole); v1[8] = 1
    writeFileSync(f, v1)
    await expect(readAll(readStream(f, KEY))).rejects.toBeInstanceOf(SealedFileError)
    expect(() => streamRecord(KEY, 0, Buffer.alloc(0))).toThrow(RangeError)
    expect(() => streamRecord(KEY, 0, Buffer.alloc(STREAM_RECORD_MAX + 1))).toThrow(RangeError)
  })

  it('becomes a finished sealed file, block for block, with no plain copy; a cut stream gives its sealed prefix', async () => {
    const dir = tmp(), src = join(dir, 'me.m4a'), dest = join(dir, 'out.m4a')
    // records that straddle the 64 KiB blocks
    const pieces = [audio(10), audio(65_536), audio(140_000), audio(5)]
    writeStream(src, pieces)
    expect(await sealStreamTo(src, dest, KEY)).toEqual({ plainSize: Buffer.concat(pieces).length, torn: false })
    expect(isStreamFile(dest)).toBe(false)
    expect((await readAll((await openSealedTrack(dest, KEY))!.range())).equals(Buffer.concat(pieces))).toBe(true)
    expect(existsSync(`${dest}.sealing`)).toBe(false)
    // crash mid-record: the last record is cut off
    truncateSync(src, readFileSync(src).length - 3)
    expect((await sealStreamTo(src, dest, KEY)).torn).toBe(true)
    expect((await readAll((await openSealedTrack(dest, KEY))!.range())).equals(Buffer.concat(pieces.slice(0, 3)))).toBe(true)
    assertNoPlainAudio(dir)
    // a stream the key does not open leaves dest as it was and no half-made copy
    const before = readFileSync(dest)
    await expect(sealStreamTo(src, dest, OTHER)).rejects.toThrow()
    expect(readFileSync(dest).equals(before)).toBe(true)
    expect(existsSync(`${dest}.sealing`)).toBe(false)
  })
})

describe('keys for a sealed recorder', () => {
  it('names the key of each sealed track and part (never a plain one), and gives fresh keys whose headers open with the files key', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'me.m4a'), audio(100)); await sealInPlace(join(dir, 'me.m4a'), KEY)
    const partKey = writeStream(join(dir, 'me.1.m4a'), [audio(50)])
    writeFileSync(join(dir, 'them.m4a'), audio(100)) // plain, from an older version
    writeFileSync(join(dir, 'part.1.json'), '{"startMs":10}')
    writeFileSync(join(dir, 'notes.txt'), 'x')
    const lines = helperKeyLines(dir, 2, KEY)
    const keys = lines.filter((l) => l.startsWith('key ')).sort()
    expect(keys).toEqual([`key me.1.m4a ${partKey.toString('hex')}`, `key me.m4a ${fileKeyOf(join(dir, 'me.m4a'), KEY).toString('hex')}`])
    const fresh = lines.filter((l) => l.startsWith('new '))
    expect(fresh).toHaveLength(2)
    expect(new Set(fresh.map((l) => l.split(' ')[1])).size).toBe(2)
    // a recorder writes with a fresh key; main reads it back with the files key alone
    const f = join(dir, 'them.2.ogg'), piece = audio(4000)
    writeStream(f, [piece], KEY, fresh[0])
    expect((await readAll(readStream(f, KEY))).equals(piece)).toBe(true)
    expect(fileKeyOf(f, KEY).toString('hex')).toBe(fresh[0].split(' ')[1])
  })

  it('reach the recorder on stdin only: --sealed on the command line, fresh keys at each start and restart, nothing in a plain run', async () => {
    expect(captureArgs('/w', { sealed: ['new aa bb'] })).toEqual(['record', '--dir', '/w', '--sealed'])
    expect(captureArgs('/w', { sealed: ['new aa bb'] }).join(' ')).not.toContain('aa')
    expect(captureArgs('/w')).toEqual(['record', '--dir', '/w'])
    const starts: Array<CaptureOpts | undefined> = []
    const procs: Array<EventEmitter & CaptureProc> = []
    const begin = (_dir: string, o?: CaptureOpts) => {
      starts.push(o)
      const proc = new EventEmitter() as EventEmitter & CaptureProc
      Object.assign(proc, { stdout: new PassThrough(), stdin: new PassThrough(), kill: () => true })
      procs.push(proc)
      return new Capture(proc)
    }
    let n = 0
    for (const sealed of [true, false]) {
      let start: (m: { id: string }) => void = () => {}, stop: (m: { id: string }) => void = () => {}
      hookCapture({
        dirOf: () => '/work', onStart: (fn) => { start = fn }, onStop: (fn) => { stop = fn }, stopMeeting: () => {}, start: begin,
        join: async () => {}, keys: (_dir, fresh) => (sealed ? Array.from({ length: fresh }, () => `new ${++n}`) : null),
      })
      const id = `keys-${sealed}`
      start({ id })
      // the recorder crashes and comes back as part 1, with keys of its own
      procs.at(-1)!.emit('exit', 1, null)
      await new Promise((r) => setTimeout(r, 1200))
      stop({ id })
      procs.at(-1)!.emit('exit', 0, null)
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(starts[0]?.sealed).toEqual(['new 1', 'new 2'])
    expect(starts[1]).toMatchObject({ part: 1, sealed: ['new 3', 'new 4'] })
    expect(starts[2]).toBeUndefined()
    expect(starts[3]?.sealed).toBeUndefined()
  })
})

describe('a recording sealed from the first byte', () => {
  it('ends in the meeting folder sealed, with its originals, and nothing plain in either folder at any point', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(join(work, 'original'), { recursive: true })
    const me = [audio(1000), audio(80_000)], them = [audio(2000)], orig = [audio(3000)]
    writeStream(join(work, 'me.m4a'), me)
    writeStream(join(work, 'them.m4a'), them)
    writeStream(join(work, 'original', 'abc-me.1.m4a'), orig)
    // a resume's copy of an old track, still sealed as it was
    const old = audio(5000)
    writeFileSync(join(work, 'original', 'def-me.m4a'), old); await sealInPlace(join(work, 'original', 'def-me.m4a'), KEY)
    assertNoPlainAudio(work)
    expect(await sealRecording(work, meeting, KEY)).toBe('sealed')
    expect(existsSync(work)).toBe(false)
    assertNoPlainAudio(meeting)
    for (const [f, want] of [['me.m4a', me], ['them.m4a', them], ['original/abc-me.1.m4a', orig], ['original/def-me.m4a', [old]]] as const) {
      expect(isStreamFile(join(meeting, f)), f).toBe(false)
      expect((await readAll((await openSealedTrack(join(meeting, f), KEY))!.range())).equals(Buffer.concat(want)), f).toBe(true)
    }
  })

  it('a crash mid-record: the next start joins and seals what was whole, and the cut track plays up to there', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(work, { recursive: true })
    const me = [audio(4000), audio(4000), audio(4000)]
    writeStream(join(work, 'me.m4a'), me)
    truncateSync(join(work, 'me.m4a'), readFileSync(join(work, 'me.m4a')).length - 100)
    // a restart's part, then the app went too
    writeStream(join(work, 'me.1.m4a'), [audio(500)])
    writeFileSync(join(work, 'part.1.json'), '{"startMs":9000}')
    const joined: string[] = []
    await settleWorkFolders(data, {
      key: KEY, busy: () => false, known: () => true, log: () => {},
      // a stand-in join: the real one reads the parts with their keys and writes the joined track as a new stream
      join: async (dir) => {
        joined.push(...helperKeyLines(dir, 0, KEY).map((l) => l.split(' ')[1]).sort())
        rmSync(join(dir, 'me.1.m4a')); rmSync(join(dir, 'part.1.json'))
      },
    })
    expect(joined).toEqual(['me.1.m4a', 'me.m4a'])
    expect(existsSync(work)).toBe(false)
    assertNoPlainAudio(meeting)
    expect((await readAll((await openSealedTrack(join(meeting, 'me.m4a'), KEY))!.range())).equals(Buffer.concat(me.slice(0, 2)))).toBe(true)
  })

  it('a resume copies the sealed tracks in, the new part is a stream, and the end puts back finished sealed files', async () => {
    const data = tmp(), work = workDirOf(data, ID), meeting = join(data, 'meetings', ID)
    mkdirSync(meeting, { recursive: true })
    const old = audio(20_000)
    writeFileSync(join(meeting, 'me.m4a'), old); await sealInPlace(join(meeting, 'me.m4a'), KEY)
    await openForResume(meeting, work, KEY)
    const lines = helperKeyLines(work, 2, KEY)
    expect(lines.filter((l) => l.startsWith('key ')).map((l) => l.split(' ')[1])).toEqual(['me.m4a'])
    // the recorder writes part 1 as a stream, and the join (stand-in) writes the joined track as one too
    const fresh = lines.filter((l) => l.startsWith('new '))
    writeStream(join(work, 'me.1.m4a'), [audio(700)], KEY, fresh[0])
    assertNoPlainAudio(work)
    const joinedTrack = Buffer.concat([old, audio(700)])
    rmSync(join(work, 'me.1.m4a'))
    writeStream(join(work, 'me.m4a'), [joinedTrack], KEY, fresh[1])
    expect(await sealRecording(work, meeting, KEY)).toBe('sealed')
    expect((await readAll((await openSealedTrack(join(meeting, 'me.m4a'), KEY))!.range())).equals(joinedTrack)).toBe(true)
    assertNoPlainAudio(meeting)
  })
})
