// Ole on Yogurt (#204): call audio and Ole's per-meeting files sealed at rest (fileCrypt.ts) when the run is encrypted.
//
// The recorders (Swift on macOS, Rust on Windows and Linux) write into a working folder of their own,
// <data>/recording/<id>/ (0700, never the meeting's folder and never the system temp folder). In an encrypted run they
// write it sealed from the first byte: main hands each recorder a fresh file key and header per file over its stdin
// (helperKeyLines), and the recorder appends sealed records (fileCrypt.ts, version 2). Joining restarted parts and
// inspecting a resume read the sealed files the same way, with their keys, so no plain audio reaches the disk. When
// the recording ends, each track (and each original the join kept) is turned into a finished sealed file in the
// meeting's folder, decrypted again and compared, and only then is the working folder removed. A failure keeps the
// working folder for the next start. No Electron here; the key comes in from the caller.
import { existsSync, mkdirSync, chmodSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Readable } from 'node:stream'
import { errorForLog } from '../core/logSafe'
import { copySealedTo, fileKeyOf, isSealedFile, isStreamFile, newStreamKey, openSealed, sealInPlace, sealStreamTo, sealVerifiedTo } from './fileCrypt'
import { OLE_MEETING_FILES } from './meetingFiles'

const MEETING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** a meeting's two tracks, as the recorders and imports name them */
export const TRACK_FILE = /^(me|them)\.(m4a|ogg|wav)$/
/** what a recorder leaves until its parts are joined */
const PART_FILE = /^part\.\d+\.json$|^(me|them)\.\d+\.(m4a|ogg|wav)$/
/** a track or a part's audio: what a recorder may need the key of */
const RECORDER_AUDIO = /^(me|them)(\.\d+)?\.(m4a|ogg|wav)$/
const AUDIO_FILE = /\.(m4a|ogg|wav)$/i
/**
 * Every name a track goes by in a meeting's folder: the final track, and what a join, an older version or a crash
 * leaves beside it (.joined, .tmp, .sealing, the .f32 scratch). deleteRecording removes the same names.
 */
export const AUDIO_NAME = /^(me|them)(\.joined)?\.(m4a|ogg|wav|f32)(\.joined|\.tmp|\.sealing)?$/

/** where a meeting's recorder writes while it records, when the run is encrypted */
export const recordingRoot = (dataDir: string) => join(dataDir, 'recording')
export function workDirOf(dataDir: string, id: string): string {
  if (!MEETING_ID.test(id)) throw new Error('not a meeting id')
  return join(recordingRoot(dataDir), id)
}

/** makes the working folder (and its parent) only the person's: 0700 */
export function makeWorkDir(dir: string) {
  for (const d of [join(dir, '..'), dir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
    try { chmodSync(d, 0o700) } catch { /* Windows: the profile's own ACLs */ }
  }
}

const list = (dir: string): string[] => { try { return readdirSync(dir) } catch { return [] } }
export const hasParts = (dir: string): boolean => list(dir).some((f) => PART_FILE.test(f))

export type SealResult = 'sealed' | 'kept' | 'empty'

/**
 * What a recorder reads on its stdin before anything else when it runs sealed (--sealed): "key NAME HEX" for each
 * sealed track or part already in dir (a join or an inspect reads them), then "new KEY HEADER" (hex) for each file it
 * may create (fresh: a recording makes two, a join two). The caller ends the list with "go". Keys never go on the
 * command line or in the environment, and nothing here is logged.
 */
export function helperKeyLines(dir: string, fresh: number, key: Uint8Array): string[] {
  const lines: string[] = []
  for (const f of list(dir)) {
    if (!RECORDER_AUDIO.test(f)) continue
    const file = join(dir, f)
    if (isSealedFile(file)) lines.push(`key ${f} ${fileKeyOf(file, key).toString('hex')}`)
  }
  for (let i = 0; i < fresh; i++) {
    const s = newStreamKey(key)
    lines.push(`new ${s.fileKey.toString('hex')} ${s.header.toString('hex')}`)
  }
  return lines
}

/**
 * One working-folder file into its place in the meeting's folder, verified: a recorder's stream becomes a finished
 * sealed file (a crash's cut last record left out), a finished sealed file (a resume's copy) is copied, and a plain one
 * (left by an older version) is sealed.
 */
async function sealInto(src: string, dest: string, key: Uint8Array) {
  if (!isSealedFile(src)) await sealVerifiedTo(src, dest, key)
  else if (isStreamFile(src)) await sealStreamTo(src, dest, key)
  else await copySealedTo(src, dest, key)
}

/**
 * Seals a finished recording's working folder into the meeting's folder: each track, then each original a join kept
 * (original/). Every file is sealed beside its destination, verified, then renamed in. The working folder goes only
 * after all of them; parts that were never joined, or any failure, keep it (kept) for the next start.
 */
export async function sealRecording(workDir: string, meetingDir: string, key: Uint8Array, log?: (message: string, error?: unknown) => void): Promise<SealResult> {
  if (!existsSync(workDir)) return 'empty'
  if (hasParts(workDir)) return 'kept'
  const tracks = list(workDir).filter((f) => TRACK_FILE.test(f))
  const originals = list(join(workDir, 'original')).filter((f) => AUDIO_FILE.test(f))
  try {
    if (tracks.length || originals.length) await mkdir(meetingDir, { recursive: true })
    for (const f of tracks) {
      await sealInto(join(workDir, f), join(meetingDir, f), key)
      // the other kind of the same track (a meeting recorded elsewhere, then resumed here) would shadow the new one
      for (const other of list(meetingDir)) if (other !== f && TRACK_FILE.test(other) && other.split('.')[0] === f.split('.')[0]) await rm(join(meetingDir, other), { force: true })
    }
    if (originals.length) {
      await mkdir(join(meetingDir, 'original'), { recursive: true })
      for (const f of originals) await sealInto(join(workDir, 'original', f), join(meetingDir, 'original', f), key)
    }
  } catch (e) {
    log?.('sealing a recording failed; its working folder is kept for the next start', errorForLog(e))
    return 'kept'
  }
  await rm(workDir, { recursive: true, force: true })
  return tracks.length || originals.length ? 'sealed' : 'empty'
}

/**
 * Resuming a sealed meeting's recording (append): the recorder joins the new part onto the old tracks, so those are
 * copied into the working folder (0700), where the new part is recorded too. They stay sealed: the recorder reads them
 * with their keys (helperKeyLines). A track still plain (not yet migrated) is sealed on its way in. Returns the files
 * written, for discardResumeCopies when the resume never starts. A working folder that already holds tracks or parts (a recording not yet sealed) is refused,
 * never written over; a failure part way removes what this call wrote and nothing else.
 */
export async function openForResume(meetingDir: string, workDir: string, key: Uint8Array): Promise<string[]> {
  if (list(workDir).some((f) => AUDIO_NAME.test(f) || PART_FILE.test(f))) throw new Error('the working folder still holds a recording')
  makeWorkDir(workDir)
  const written: string[] = []
  try {
    for (const f of list(meetingDir).filter((x) => TRACK_FILE.test(x))) {
      const src = join(meetingDir, f), dest = join(workDir, f)
      if (isSealedFile(src)) await copySealedTo(src, dest, key)
      else await sealVerifiedTo(src, dest, key)
      written.push(dest)
    }
  } catch (e) { await discardResumeCopies(written); throw e }
  return written
}

/** a resume that never started: only the tracks openForResume copied go (the folder, its parts and originals stay) */
export async function discardResumeCopies(files: readonly string[]) {
  for (const f of files) await rm(f, { force: true })
}

/**
 * A resume that never started: when it opened the folder itself (copies, from openForResume), its copied tracks go,
 * then the folder unless it holds parts. When it never opened it (null), nothing is touched; the start-up sealing
 * deals with whatever is there.
 */
export async function cleanupFailedResume(workDir: string, copies: readonly string[] | null): Promise<'untouched' | 'removed' | 'parts'> {
  if (!copies) return 'untouched'
  await discardResumeCopies(copies)
  return removeWorkDir(workDir)
}

/** a meeting's working folder goes with its recording (deleteRecording); one with parts is kept (failed), like the meeting folder's */
export async function removeWorkDir(dir: string): Promise<'removed' | 'parts'> {
  if (hasParts(dir)) return 'parts'
  await rm(dir, { recursive: true, force: true })
  return 'removed'
}

/**
 * At start: recordings a quit or crash left in working folders are joined (when they have parts) and sealed, each on
 * its own; one failing never stops the others. busy: a meeting that is recording again (left alone). A folder whose
 * meeting no longer exists (known false) is deleted, its plain audio belonging to nothing; one that holds parts never
 * joined is kept with its audio sealed in place; known 'unknown' (the store failed) leaves it as it is.
 */
export async function settleWorkFolders(dataDir: string, o: { key: Uint8Array; join: (dir: string) => Promise<void>; busy: (id: string) => boolean; known: (id: string) => boolean | 'unknown'; log?: (message: string, error?: unknown) => void }) {
  const root = recordingRoot(dataDir)
  for (const id of list(root)) {
    const dir = join(root, id)
    if (!MEETING_ID.test(id) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory() || o.busy(id)) continue
    try {
      const known = o.known(id)
      // the store couldn't say: never taken as gone
      if (known === 'unknown') continue
      if (!known) {
        // parts never joined may hold words the transcript lacks: kept even without a meeting, but sealed where they are
        if (hasParts(dir)) {
          const sealed = await sealAudioInPlace(dir, o.key)
          o.log?.(`a working folder with parts never joined has no meeting; kept, ${sealed.sealed} files sealed, ${sealed.failed} failed and left as they were`)
          continue
        }
        await rm(dir, { recursive: true, force: true })
        continue
      }
      if (hasParts(dir)) await o.join(dir)
      await sealRecording(dir, join(dataDir, 'meetings', id), o.key, o.log)
    } catch (e) { o.log?.('a left-over recording could not be finished; kept for the next start', errorForLog(e)) }
  }
}

/** every plain audio file in a folder and its original/, sealed in place (each verified before the plain one goes) */
async function sealAudioInPlace(dir: string, key: Uint8Array): Promise<{ sealed: number; failed: number }> {
  const r = { sealed: 0, failed: 0 }
  for (const d of [dir, join(dir, 'original')]) {
    for (const f of list(d).filter((x) => AUDIO_FILE.test(x))) {
      const file = join(d, f)
      if (isSealedFile(file)) continue
      try { await sealInPlace(file, key); r.sealed++ } catch { r.failed++ }
    }
  }
  return r
}

/** a meeting folder's files that are sealed at rest: the tracks, the originals a join kept, Ole's files */
export function sealableFiles(meetingDir: string): string[] {
  const top = list(meetingDir).filter((f) => TRACK_FILE.test(f) || (OLE_MEETING_FILES as readonly string[]).includes(f)).map((f) => join(meetingDir, f))
  const originals = list(join(meetingDir, 'original')).filter((f) => AUDIO_FILE.test(f)).map((f) => join(meetingDir, 'original', f))
  return [...top, ...originals]
}

export type MigrationResult = { sealed: number; failed: number; waiting: number }

/**
 * The one-time migration, run at each start of an encrypted run (it finds nothing to do once it is done): every plain
 * track, kept original and Ole file in each meeting's folder is sealed in place, verified before it replaces the
 * original; a failure leaves that original as it was and is counted. A folder with parts still to join waits for the
 * join (waiting). What a crash left half-sealed (*.sealing) is removed first, and the intermediates a join or an older
 * version left (.joined, .tmp, .f32) once the folder has a final track. skip: a meeting that is recording.
 */
export async function migrateMeetingFolders(meetingsDir: string, o: { key: Uint8Array; skip?: (id: string) => boolean; log?: (message: string, error?: unknown) => void }): Promise<MigrationResult> {
  const r: MigrationResult = { sealed: 0, failed: 0, waiting: 0 }
  for (const id of list(meetingsDir)) {
    const dir = join(meetingsDir, id)
    if (!MEETING_ID.test(id) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory() || o.skip?.(id)) continue
    if (hasParts(dir)) { r.waiting++; continue }
    for (const d of [dir, join(dir, 'original')]) for (const f of await readdir(d).catch(() => [] as string[])) if (f.endsWith('.sealing')) await rm(join(d, f), { force: true })
    // what a join, an older version or a crash left beside a final track (.joined, .tmp, .f32): stale once the track is there
    const names = list(dir)
    if (names.some((f) => TRACK_FILE.test(f))) for (const f of names) if (AUDIO_NAME.test(f) && !TRACK_FILE.test(f)) await rm(join(dir, f), { force: true })
    for (const file of sealableFiles(dir)) {
      if (isSealedFile(file)) continue
      try { await sealInPlace(file, o.key); r.sealed++ } catch (e) { r.failed++; o.log?.(`sealing ${basename(file)} failed; the original is kept`, errorForLog(e)) }
    }
  }
  return r
}

/** One track opened for the player or the decoder: its plain size and any byte range of it */
export type TrackSource = { size: number; range(start?: number, end?: number): Readable; close(): Promise<void> }

/** A sealed track opened for reading (null when the file is plain); the file closes when each range stream ends */
export async function openSealedTrack(file: string, key: Uint8Array | null): Promise<TrackSource | null> {
  if (!isSealedFile(file)) return null
  if (!key) throw new Error('this recording is encrypted and this run has no key')
  const sealed = await openSealed(file, key)
  let open = 0
  const closeIfIdle = () => { if (open === 0) void sealed.close() }
  return {
    size: sealed.size,
    range(start, end) {
      open++
      const s = sealed.range(start, end)
      let done = false
      const finish = () => { if (done) return; done = true; open--; closeIfIdle() }
      s.once('close', finish); s.once('end', finish); s.once('error', finish)
      return s
    },
    close: () => sealed.close(),
  }
}
