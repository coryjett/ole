// Ole: early lines (#198, card latency part 6). A transcript line used to reach Ole only when its chunk closed (1 s of
// quiet or 15 s of talk) and its final text came back, about 15 s after the speech started on a monologue. The
// transcriber's live words (whisper's quick readings, Apple's volatile words, a streamed transcription's deltas) are
// there seconds earlier. This cuts them into short lines for the live call companion only: at a live point the host
// marks (a 0.6 s pause or 3 s of talk, asr/chunker.ts), after 3 s of talk on any reading, and at a completed clause
// whose words have stayed the same for 0.7 s. The saved transcript is never touched; the final line still comes and stands in for the early lines it
// covers (session.ts). Pure, no clock of its own: tests pass `now`.

/** a live word as the host gives it: its text and its place on the meeting clock */
export type LiveWordIn = { text: string; startMs: number; endMs: number; glue?: boolean }

/** the other side's live words of the chunk being spoken (the host's LiveReading, asr/pipeline.ts) */
export type LiveReading = {
  meetingId: string
  track: 'me' | 'them'
  /** where the chunk being spoken starts: a new value is a new chunk */
  chunkStartMs: number
  endMs: number
  words: readonly LiveWordIn[]
  speaker?: string | null
  /** a live point: a short pause, or a long stretch of talk with none */
  point?: 'pause' | 'max'
}

/** a short line made from live words, before its final */
export type EarlyLine = { track: 'me' | 'them'; speaker: string | null; text: string; startMs: number; endMs: number; why: 'pause' | 'max' | 'clause' }

/**
 * a word unchanged across readings this long is stable: later readings are not going to change it. 0.7 s since the
 * alpha.54 call (was 1 s): a finished clause goes sooner
 */
export const EARLY_STABLE_MS = 700
/**
 * an early line closes after this much talk with no pause or finished clause, whatever reading brings it (was the
 * chunker's 5 s live point): all but the last word, which the audio may have cut in two
 */
export const EARLY_MAX_MS = 3_000
/** an early line has at least this many words (a question may have fewer): "Yes." or "Okay so" waits for more */
export const EARLY_MIN_WORDS = 3
/** a completed clause ends in one of these */
const CLAUSE_END = /[.?!]["')\]]*$/

const key = (w: string) => w.toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, '')
const join = (ws: readonly LiveWordIn[]) => ws.map((w, i) => (i === 0 || w.glue ? w.text : ` ${w.text}`)).join('').replace(/\s+/g, ' ').trim()

type TrackState = {
  chunkStartMs: number
  /** words of this chunk already given out as early lines */
  given: number
  /** each word's position: what it read and since when it reads so */
  seen: Array<{ key: string; since: number }>
}

export type EarlyLines = {
  /** a reading of the chunk being spoken: the early lines it completes, oldest first (often none) */
  reading(r: LiveReading): EarlyLine[]
  /** the final line of a stretch came: its chunk is done, and a late reading of it is ignored */
  final(track: 'me' | 'them', startMs: number, endMs: number): void
  /** a new call */
  reset(): void
}

export function createEarlyLines(o: { now: () => number; stableMs?: number; minWords?: number; maxMs?: number }): EarlyLines {
  const stableMs = o.stableMs ?? EARLY_STABLE_MS
  const maxMs = o.maxMs ?? EARLY_MAX_MS
  const minWords = o.minWords ?? EARLY_MIN_WORDS
  let state: Partial<Record<'me' | 'them', TrackState>> = {}
  /**
   * per track, where the latest final started: a reading of a chunk that starts there or before is late (its chunk is
   * done). Its start, not its end: a chunk cut at 15 s goes on in a chunk starting where the first one ends
   */
  let finalStart: Record<'me' | 'them', number> = { me: -Infinity, them: -Infinity }

  return {
    reading(r) {
      if (r.chunkStartMs <= finalStart[r.track]) return []
      let st = state[r.track]
      if (!st || st.chunkStartMs !== r.chunkStartMs) st = state[r.track] = { chunkStartMs: r.chunkStartMs, given: 0, seen: [] }
      const at = o.now()
      const words = r.words.filter(w => key(w.text) || /[.?!]/.test(w.text))
      st.seen = words.map((w, i) => {
        const k = key(w.text) || w.text
        const was = st!.seen[i]
        return was && was.key === k ? was : { key: k, since: at }
      })
      // the stable words lead the reading: a changed word makes every word after it new again
      let stable = 0
      while (stable < st.seen.length && at - st.seen[stable].since >= stableMs) stable++
      let cut = st.given
      let why: EarlyLine['why'] = 'clause'
      // how long the words not given yet have run: from where they start (the chunk's start for its first line) to the reading's end
      const from = st.given === 0 ? r.chunkStartMs : Math.max(r.chunkStartMs, words[st.given]?.startMs ?? r.endMs)
      // a long stretch with no pause (the host's live point, or EARLY_MAX_MS on this reading): all but its last word,
      // which the audio may have cut in two
      const longCut = () => { cut = Math.max(stable, words.length - 1); why = 'max' }
      if (r.point === 'pause') { cut = words.length; why = 'pause' }
      else if (r.point === 'max') longCut()
      else {
        for (let i = stable - 1; i >= st.given; i--) if (CLAUSE_END.test(words[i].text)) { cut = i + 1; break }
        if (cut === st.given && st.given < words.length && r.endMs - from >= maxMs) longCut()
      }
      const piece = words.slice(st.given, cut)
      if (!piece.length) return []
      const text = join(piece)
      if (piece.filter(w => key(w.text)).length < minWords && !text.endsWith('?')) return []
      const startMs = st.given === 0 ? r.chunkStartMs : Math.max(r.chunkStartMs, piece[0].startMs)
      const endMs = r.point ? Math.max(r.endMs, piece[piece.length - 1].endMs) : piece[piece.length - 1].endMs
      st.given = cut
      return [{ track: r.track, speaker: r.speaker ?? null, text, startMs, endMs: Math.max(startMs, endMs), why }]
    },
    final(track, startMs, endMs) {
      finalStart[track] = Math.max(finalStart[track], startMs)
      const st = state[track]
      if (st && st.chunkStartMs >= startMs - 100 && st.chunkStartMs < endMs) delete state[track]
    },
    reset() { state = {}; finalStart = { me: -Infinity, them: -Infinity } },
  }
}
