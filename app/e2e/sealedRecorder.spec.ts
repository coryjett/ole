import { expect, test } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { helperKeyLines } from '../src/main/ole/yogurt/audioAtRest'
import { isSealedFile, isStreamFile, readStream, sealedStream, sealStreamTo } from '../src/main/ole/yogurt/fileCrypt'

// Ole (#204 follow-up): the Mac recorder writes its tracks sealed from the first byte when Yogurt hands it keys on
// stdin (--sealed). CI only, like audioCompact.spec.ts: committed fixtures and testInfo.outputPath, no devices.
const helper = join(import.meta.dirname, '../resources/bin/yogurt-audio')
const tracks = ['me', 'them'] as const
const KEY = Buffer.alloc(32, 0x5a)
const fixture = (track: string) => join(import.meta.dirname, `fixtures/meeting-${track}.wav`)
/** runs the helper with its keys first on stdin */
function sealedRun(args: string[], lines: string[], extra = ''): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [...args, '--sealed'], { env: { ...process.env, YOGURT_AUDIO_TEST: '1' }, stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []; let stderr = ''
    child.stdout.on('data', (b: Buffer) => out.push(b)); child.stderr.on('data', (b) => { stderr += String(b) })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr }))
    child.stdin.end(lines.map((l) => l + '\n').join('') + 'go\n' + extra)
  })
}
/** the plain bytes go to decode - (as re-transcription does): seconds of 16 kHz audio back */
async function decodedSeconds(file: string): Promise<number> {
  const parts: Buffer[] = []
  if (isStreamFile(file)) for await (const c of readStream(file, KEY)) parts.push(c)
  else { const { stream } = await sealedStream(file, KEY); for await (const c of stream) parts.push(c as Buffer) }
  return new Promise((resolve, reject) => {
    const child = execFile(helper, ['decode', '-'], { encoding: 'buffer', maxBuffer: 1 << 28 }, (error, stdout) => (error ? reject(error) : resolve(stdout.length / 4 / 16000)))
    child.stdin!.end(Buffer.concat(parts))
  })
}
function assertNothingPlain(dir: string) {
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name)
    if (!statSync(path).isFile() || name.endsWith('.json')) continue
    const bytes = readFileSync(path)
    expect(bytes.includes('ftyp'), name).toBe(false)
    expect(isSealedFile(path), name).toBe(true)
  }
}

test('the sealed writer leaves no plain audio, a crash keeps whole segments, and join and inspect read it with keys', async ({}, info) => {
  test.setTimeout(120_000)
  const live = info.outputPath('sealed-live'), done = info.outputPath('sealed-done'), meeting = info.outputPath('sealed-meeting')
  for (const dir of [live, done, meeting]) mkdirSync(dir, { recursive: true })
  // finished: both tracks sealed streams that decode to the fixture's length
  const finished = await sealedRun(['writer-probe', '--dir', done, '--me', fixture('me'), '--them', fixture('them')], helperKeyLines(done, 2, KEY), 'finish\n')
  expect(finished.code, finished.stderr).toBe(0)
  const fed = JSON.parse(finished.stdout.toString().split('\n').find((l) => l.includes('"writer-fed"'))!) as { inputMs: number }
  assertNothingPlain(done)
  for (const track of tracks) {
    expect(isStreamFile(join(done, `${track}.m4a`))).toBe(true)
    expect(Math.abs((await decodedSeconds(join(done, `${track}.m4a`))) * 1000 - fed.inputMs)).toBeLessThanOrEqual(1000)
  }
  // crash: no finish, the helper simply goes; every whole segment it wrote is still there
  const crashed = await sealedRun(['writer-probe', '--dir', live, '--me', fixture('me'), '--them', fixture('them')], helperKeyLines(live, 2, KEY))
  expect(crashed.code, crashed.stderr).toBe(0)
  assertNothingPlain(live)
  const kept = await decodedSeconds(join(live, 'me.m4a'))
  expect(kept * 1000).toBeGreaterThanOrEqual(fed.inputMs - 5000 - 1000)
  // join: the finished probe as part 0, the crashed one as part 1, read with their keys and written sealed
  for (const track of tracks) renameSync(join(live, `${track}.m4a`), join(done, `${track}.1.m4a`))
  writeFileSync(join(done, 'part.1.json'), JSON.stringify({ startMs: 20_000 }))
  const joined = await sealedRun(['join', '--dir', done], helperKeyLines(done, 2, KEY))
  expect(joined.code, joined.stderr).toBe(0)
  assertNothingPlain(done)
  expect(Math.abs((await decodedSeconds(join(done, 'me.m4a'))) - 20 - kept)).toBeLessThanOrEqual(1)
  const inspected = await sealedRun(['inspect', '--dir', done], helperKeyLines(done, 0, KEY))
  expect(inspected.code, inspected.stderr).toBe(0)
  expect(Math.abs(JSON.parse(inspected.stdout.toString()).durationMs / 1000 - 20 - kept)).toBeLessThanOrEqual(1)
  // what Yogurt keeps in the meeting folder: a finished sealed file with the same audio
  await sealStreamTo(join(done, 'me.m4a'), join(meeting, 'me.m4a'), KEY)
  assertNothingPlain(meeting)
  expect(Math.abs((await decodedSeconds(join(meeting, 'me.m4a'))) - 20 - kept)).toBeLessThanOrEqual(1)
})
