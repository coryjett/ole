// Ole: the one place a section's key is read (#17, 0.1.6 sections). Every model request of a section (Prepare, live
// cards, Ask and chat, notes, the running summary, topics, the model list, Test, and transcription) takes its key from
// auth(section) here: the saved key for the connection it resolves to (sections.ts), or the key a command prints
// (keyCommand.ts). One cached runner per distinct command, so two sections with the same command share one key and one
// run; the key is in memory only and fetched again before it expires.
import type { SecretStore, SettingsStore } from './host'
import { createKeyCommand, KeyCommandError, type KeyCommand, type KeyStatus, type KeyTest, type RunCommand, KEY_COMMAND_FAILED } from './keyCommand'
import { OpenAIError, type KeyAuth } from './openai'
import { providersOf } from './providers'
import { isRemote, resolveSection, secretCandidates, SECTION_IDS, SECTION_TITLES, type ResolvedSection, type SectionId } from './sections'
import type { SecretName } from './types'

/** what keeps a section's key from working, for Home and Settings; null when nothing is known to */
export type KeyProblem = string | null

export function createProviderKeys(d: {
  settings: SettingsStore; secrets: SecretStore
  /** one runner for every command (tests); by default one is made per distinct command */
  command?: KeyCommand
  /** how each runner runs its command (tests); execFile by default */
  run?: RunCommand
  log?: (line: string) => void
}) {
  const listeners = new Set<() => void>()
  const changed = () => { for (const fn of listeners) try { fn() } catch { /* a listener's own problem */ } }
  /** one runner per distinct command line: sections with the same command share its key and its runs */
  const runners = new Map<string, KeyCommand>()
  const runnerFor = (command: string): KeyCommand => {
    if (d.command) return d.command
    let r = runners.get(command)
    if (!r) { r = createKeyCommand({ log: d.log, onStatus: changed, ...(d.run ? { run: d.run } : {}) }); runners.set(command, r) }
    return r
  }
  /** how each connection's server last took the key (by the section that owns it): a refusal, or null after a success */
  const refused = new Map<SectionId, string>()
  const p = () => providersOf(d.settings.get())
  const resolved = (section: SectionId): ResolvedSection => resolveSection(p().sections, section)
  /** the saved key for a resolved connection: the first set of its candidates (sections.secretCandidates) */
  const savedKey = (r: ResolvedSection): string => {
    const now = p()
    for (const name of secretCandidates(now.sections, r, now.legacyCustomUrl)) { const k = d.secrets.read(name as SecretName); if (k) return k }
    return ''
  }
  const commandStatus = (r: ResolvedSection): KeyStatus =>
    isRemote(r.runsOn) && r.keySource === 'command' && r.keyCommand ? runnerFor(r.keyCommand).status() : { state: 'idle' }

  /** how a connection's server took its key or its audio, told for any section that uses it; null clears it */
  const report = (section: SectionId, problem: string | null) => {
    const owner = resolved(section).from
    const before = refused.get(owner) ?? null
    if (problem === before) return
    if (problem) refused.set(owner, problem); else refused.delete(owner)
    changed()
  }

  /** the key a section's requests carry now */
  const key = async (section: SectionId): Promise<string> => {
    const r = resolved(section)
    if (!isRemote(r.runsOn)) return ''
    if (r.keySource !== 'command') {
      const k = savedKey(r)
      if (!k && r.runsOn === 'openai') throw new OpenAIError('Add an OpenAI key in Settings')
      return k
    }
    if (!r.keyCommand) throw new KeyCommandError('add the command in Settings')
    return runnerFor(r.keyCommand).get(r.keyCommand, r.keyRefreshSec)
  }

  const auths = new Map<SectionId, KeyAuth>()
  /** a section's key as a getter: read per request, refreshed and retried once on a 401 or 403 (openai.ts) */
  const auth = (section: SectionId): KeyAuth => {
    let a = auths.get(section)
    if (!a) {
      a = {
        get: () => key(section),
        async refresh() {
          const r = resolved(section)
          // a saved key doesn't change by asking again: no retry
          if (r.keySource !== 'command' || !r.keyCommand || !isRemote(r.runsOn)) return null
          return runnerFor(r.keyCommand).refresh(r.keyCommand, r.keyRefreshSec)
        },
        report(problem) { report(section, problem) },
      }
      auths.set(section, a)
    }
    return a
  }

  /** what a section's connection has to say: its command failing, else its server refusing the key */
  const problemOf = (section: SectionId): KeyProblem => {
    const r = resolved(section)
    if (!isRemote(r.runsOn)) return null
    const s = commandStatus(r)
    if (s.state === 'failed') return s.error ?? KEY_COMMAND_FAILED
    return refused.get(r.from) ?? null
  }

  /**
   * whether a section can make a model call now: it runs on OpenAI or a Custom server with an address, and has a key
   * (saved, or a command to run). A Custom server may run without a key. Library chat uses it to fall back to this
   * computer's model, as it did before sections, on an install with no OpenAI key yet
   */
  const ready = (section: SectionId): boolean => {
    const r = resolved(section)
    if (!isRemote(r.runsOn)) return false
    if (r.runsOn === 'custom' && !r.baseUrl) return false
    if (r.keySource === 'command') return !!r.keyCommand
    return r.runsOn === 'custom' || !!savedKey(r)
  }

  return {
    auth,
    ready,
    key,
    /**
     * the key right now without waiting (the Realtime socket opens synchronously): a saved key, or a command's key while
     * it is fresh; null when none is in memory yet, and then a run is started so the next connection has one
     */
    peek(section: SectionId): string | null {
      const r = resolved(section)
      if (!isRemote(r.runsOn)) return null
      if (r.keySource !== 'command') return savedKey(r) || null
      if (!r.keyCommand) return null
      const runner = runnerFor(r.keyCommand)
      const k = runner.cached(r.keyCommand)
      if (!k) void runner.get(r.keyCommand, r.keyRefreshSec).catch(() => {})
      return k
    },
    /** a fresh command key for the next connection (the Realtime socket reconnects), in the background */
    renew(section: SectionId): void {
      const r = resolved(section)
      if (isRemote(r.runsOn) && r.keySource === 'command' && r.keyCommand) void runnerFor(r.keyCommand).refresh(r.keyCommand, r.keyRefreshSec).catch(() => {})
    },
    report,
    /** Settings' Test for a section's command: whether it gave a key and its length, never the key */
    async test(section: SectionId): Promise<KeyTest> {
      const r = resolved(section)
      if (!r.keyCommand) return { ok: false, error: `${KEY_COMMAND_FAILED}: add the command first` }
      return runnerFor(r.keyCommand).test(r.keyCommand, r.keyRefreshSec)
    },
    /** the last run of the command a section uses */
    status: (section: SectionId): KeyStatus => commandStatus(resolved(section)),
    problemOf,
    /** what Home shows: the first section whose key isn't working, named when it is Transcription */
    problem(): KeyProblem {
      for (const id of SECTION_IDS) {
        const why = problemOf(id)
        if (why) return (id === 'transcription' ? `${SECTION_TITLES.transcription}: ${why}` : why).replace(/\.\s*$/, '')
      }
      return null
    },
    /** told when a command's status or a server's answer changes */
    onChange(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn) } },
    /** a command changed or was turned off: keys in memory for commands no section uses go, and old refusals with them */
    forget() {
      const used = new Set(SECTION_IDS.map(id => resolved(id)).filter(r => isRemote(r.runsOn) && r.keySource === 'command').map(r => r.keyCommand))
      if (d.command) d.command.clear()
      for (const [cmd, r] of runners) if (!used.has(cmd)) { r.clear(); runners.delete(cmd) }
      refused.clear()
      changed()
    },
    /** how many command runners are alive: one per distinct command (tests) */
    runnerCount: () => d.command ? 1 : runners.size,
  }
}
export type ProviderKeys = ReturnType<typeof createProviderKeys>
