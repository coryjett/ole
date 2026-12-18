// Ole: a model provider's key from a command the person names ("Get the key from a command"). For a server that only
// takes short-lived credentials: a helper program prints a fresh bearer token on stdout each time it runs. The command
// is split into argv here and run without a shell; the token lives in memory only (never on disk, in settings, in a log,
// in usage stats or in an error message) and is fetched again before it expires.
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'


/** the command is stopped after this long */
export const KEY_COMMAND_TIMEOUT_MS = 15_000
/** more than this on stdout or stderr fails the run (a key is a few KB at most) */
export const KEY_COMMAND_MAX_OUTPUT = 64 * 1024
/** a key that is not a JWT is fetched again this often, unless Settings say otherwise */
export const KEY_REFRESH_DEFAULT_SEC = 60
export const KEY_REFRESH_RANGE = { min: 5, max: 3600 } as const
/** a JWT is fetched again this long before its `exp` */
export const JWT_EARLY_MS = 60_000
/** after a failed run, callers get the same failure for this long instead of starting the command again */
export const KEY_FAIL_BACKOFF_MS = 10_000
export const MAX_KEY_COMMAND_CHARS = 1000

export const KEY_COMMAND_FAILED = "Couldn't get a key from your command"

/**
 * the command could not give a key: the provider is unavailable until it can. Its message is what Settings and Home
 * show, and never holds the command's output
 */
export class KeyCommandError extends Error {
  constructor(readonly why: string) { super(`${KEY_COMMAND_FAILED}: ${why}`); this.name = 'KeyCommandError' }
}

/** a command line that can't be split into arguments */
export class CommandParseError extends Error {
  constructor(message: string) { super(message); this.name = 'CommandParseError' }
}

/**
 * Splits a command line into argv the way a shell would split it, with no shell: words are separated by spaces, '...'
 * is literal, "..." keeps spaces (\" and \\ escape inside it), and outside quotes a backslash escapes a space, a quote or
 * a backslash (any other backslash is kept, so a Windows path works). A word starting with an unquoted ~ or ~/ gets the
 * home folder. Nothing else is special: ; | & $ ` > < are plain characters of an argument.
 */
export function parseCommand(line: string, home: string = homedir()): string[] {
  if (typeof line !== 'string') throw new CommandParseError('The command is empty')
  const out: string[] = []
  let word = '', inWord = false, tilde = false
  let i = 0
  const end = () => {
    if (!inWord) return
    if (tilde && (word === '~' || word.startsWith('~/'))) word = home + word.slice(1)
    out.push(word); word = ''; inWord = false; tilde = false
  }
  while (i < line.length) {
    const c = line[i]
    if (/\s/.test(c)) { end(); i++; continue }
    if (!inWord) { inWord = true; tilde = c === '~' }
    if (c === "'") {
      const close = line.indexOf("'", i + 1)
      if (close < 0) throw new CommandParseError('A quote is not closed')
      word += line.slice(i + 1, close); i = close + 1; continue
    }
    if (c === '"') {
      i++
      for (;;) {
        if (i >= line.length) throw new CommandParseError('A quote is not closed')
        const d = line[i]
        if (d === '"') { i++; break }
        if (d === '\\' && (line[i + 1] === '"' || line[i + 1] === '\\')) { word += line[i + 1]; i += 2; continue }
        word += d; i++
      }
      continue
    }
    if (c === '\\' && i + 1 < line.length && /[\s'"\\]/.test(line[i + 1])) { word += line[i + 1]; i += 2; continue }
    word += c; i++
  }
  end()
  if (!out.length) throw new CommandParseError('The command is empty')
  return out
}

/** the command as Settings keep it: trimmed, at most 1000 characters, and it must split into argv; null otherwise */
export function cleanCommand(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s || s.length > MAX_KEY_COMMAND_CHARS || /[\0\r\n]/.test(s)) return null
  try { parseCommand(s, '~'); return s } catch { return null }
}

/** a JWT's expiry in ms since the epoch, or null when the token is not a JWT with a numeric exp */
export function jwtExpMs(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const json = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    const exp = json?.exp
    return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : null
  } catch { return null }
}

/** the environment the command gets: the person's own, without the app's and Electron's variables */
export function commandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !/^(ELECTRON_|YOGURT_|OLE_|VITE_|NODE_OPTIONS$|NODE_CHANNEL_FD$|npm_)/i.test(k)) out[k] = v
  return out
}

export type RunResult = { stdout: string; stderr: string }
export type RunCommand = (argv: string[], o: { timeoutMs: number; maxBytes: number; env: NodeJS.ProcessEnv }) => Promise<RunResult>

/** why a run failed, in a few words for Settings and the log (never its output) */
export class RunError extends Error {
  constructor(readonly why: string, readonly stderr = '') { super(why); this.name = 'RunError' }
}

/** execFile, no shell, with a timeout and an output cap */
export const runCommand: RunCommand = (argv, o) => new Promise((resolve, reject) => {
  execFile(argv[0], argv.slice(1), { timeout: o.timeoutMs, maxBuffer: o.maxBytes, env: o.env, shell: false, windowsHide: true, encoding: 'utf8', killSignal: 'SIGKILL' },
    (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr) })
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: string | number }
      const why = e.code === 'ENOENT' ? 'the program was not found'
        : e.code === 'EACCES' ? 'the program could not be run (permission denied)'
          : e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'it printed too much'
            : e.killed || e.signal ? `it timed out after ${Math.round(o.timeoutMs / 1000)} s`
              : typeof e.code === 'number' ? `it exited with code ${e.code}` : 'it could not be run'
      reject(new RunError(why, String(stderr ?? '')))
    })
})

/** where a command stands, for Settings and Home; never the key */
export type KeyStatus = { state: 'idle' | 'ok' | 'failed'; error?: string; at?: number; length?: number; expiresAt?: number }

export type KeyTest = { ok: true; length: number; expiresInSec?: number } | { ok: false; error: string }

/** the first line of what the command wrote to stderr, short, with the key and anything key-shaped taken out */
export function stderrLine(stderr: string, token?: string): string {
  let s = stderr
  if (token) s = s.split(token).join('[key]')
  const line = s.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? ''
  return line.replace(/[A-Za-z0-9_\-+=.]{20,}/g, '[redacted]').replace(/[^\x20-\x7e]/g, '').slice(0, 160)
}

/**
 * The command's key, cached in memory: fetched again 60 s before a JWT's exp, or every refreshSec for any other key. One
 * run at a time; concurrent callers share it. A failure is remembered for a few seconds so a burst of callers doesn't
 * start a failing command again and again.
 */
export function createKeyCommand(o: {
  run?: RunCommand; now?: () => number; log?: (line: string) => void; timeoutMs?: number; home?: string
  onStatus?: (s: KeyStatus) => void
} = {}) {
  const run = o.run ?? runCommand
  const now = o.now ?? Date.now
  const log = o.log ?? ((l: string) => console.info(l))
  let cache: { command: string; token: string; refreshAt: number } | null = null
  let failed: { command: string; error: KeyCommandError; until: number } | null = null
  let inflight: { command: string; p: Promise<string> } | null = null
  let status: KeyStatus = { state: 'idle' }
  const setStatus = (s: KeyStatus) => { status = s; o.onStatus?.(s) }

  const fetchKey = (command: string, refreshSec: number): Promise<string> => {
    if (inflight?.command === command) return inflight.p
    const p = (async () => {
      let argv: string[]
      try { argv = parseCommand(command, o.home) } catch (e) { throw new KeyCommandError(e instanceof Error ? e.message.toLowerCase() : 'the command is not valid') }
      const started = now()
      let r: RunResult
      try {
        r = await run(argv, { timeoutMs: o.timeoutMs ?? KEY_COMMAND_TIMEOUT_MS, maxBytes: KEY_COMMAND_MAX_OUTPUT, env: commandEnv() })
      } catch (e) {
        const why = e instanceof RunError ? e.why : 'it could not be run'
        const err = e instanceof RunError ? e.stderr : ''
        log(`ole key command: failed, ${why}${err && stderrLine(err) ? `; stderr: ${stderrLine(err)}` : ''}`)
        throw new KeyCommandError(why)
      }
      const token = r.stdout.trim()
      if (!token) { log(`ole key command: failed, it printed nothing${stderrLine(r.stderr) ? `; stderr: ${stderrLine(r.stderr)}` : ''}`); throw new KeyCommandError('it printed nothing') }
      // a bearer token is one header-safe word: a second line or a space means it printed something else too
      if (!/^[\x21-\x7e]+$/.test(token)) { log('ole key command: failed, it printed more than a key'); throw new KeyCommandError('it printed more than a key (one line, no spaces)') }
      const exp = jwtExpMs(token)
      const t = now()
      const refreshAt = exp !== null ? Math.max(t, exp - JWT_EARLY_MS) : t + refreshSec * 1000
      const err = stderrLine(r.stderr, token)
      log(`ole key command: got a key (${token.length} chars) in ${((t - started) / 1000).toFixed(1)}s,${exp !== null ? ' a JWT,' : ''} next run in ${Math.max(0, Math.round((refreshAt - t) / 1000))}s${err ? `; stderr: ${err}` : ''}`)
      cache = { command, token, refreshAt }
      failed = null
      setStatus({ state: 'ok', at: t, length: token.length, ...(exp !== null ? { expiresAt: exp } : {}) })
      return token
    })()
    const entry = { command, p }
    inflight = entry
    p.catch((e: unknown) => {
      const error = e instanceof KeyCommandError ? e : new KeyCommandError('it could not be run')
      failed = { command, error, until: now() + KEY_FAIL_BACKOFF_MS }
      if (cache?.command === command) cache = null
      setStatus({ state: 'failed', error: error.message, at: now() })
    }).finally(() => { if (inflight === entry) inflight = null })
    return p
  }

  const refresh = (command: string, refreshSec: number = KEY_REFRESH_DEFAULT_SEC): Promise<string> => {
    if (cache?.command === command) cache = null
    failed = null
    return fetchKey(command, refreshSec)
  }

  return {
    /** the key for this command: the cached one until it is due, else a run (shared with any run under way) */
    async get(command: string, refreshSec: number = KEY_REFRESH_DEFAULT_SEC): Promise<string> {
      if (cache?.command === command && now() < cache.refreshAt) return cache.token
      if (failed?.command === command && now() < failed.until && inflight?.command !== command) throw failed.error
      return fetchKey(command, refreshSec)
    },
    /** the key in memory while it is still fresh, without running anything; null otherwise */
    cached(command: string): string | null { return cache?.command === command && now() < cache.refreshAt ? cache.token : null },
    /** a new key now (the server refused the last one), shared with any run under way */
    refresh,
    /** Settings' Test: runs the command now and says only whether it gave a key, and how long it is */
    async test(command: string, refreshSec: number = KEY_REFRESH_DEFAULT_SEC): Promise<KeyTest> {
      try {
        const token = await refresh(command, refreshSec)
        const exp = jwtExpMs(token)
        return { ok: true, length: token.length, ...(exp !== null ? { expiresInSec: Math.round((exp - now()) / 1000) } : {}) }
      } catch (e) {
        return { ok: false, error: e instanceof KeyCommandError ? e.message : KEY_COMMAND_FAILED }
      }
    },
    status: (): KeyStatus => status,
    /** forgets the key (the command changed or was turned off) */
    clear() { cache = null; failed = null; if (status.state !== 'idle') setStatus({ state: 'idle' }) },
  }
}
export type KeyCommand = ReturnType<typeof createKeyCommand>
