import { micPids, type Prompt } from './detect'
import type { Reading } from './detectSignals'
import { kindFor, watchIds, type Watch } from './callNames'
import { readCall } from './callNames/parse'

/** Only a fresh, identified self plus another participant can advance an accepted countdown. */
export function createPreCallPresence(watch: Watch, now: () => number, myNames: () => string[]) {
  let current = '', generation = 0, othersAt = -Infinity
  let reader: ReturnType<Watch> | undefined
  const stop = () => { generation++; reader?.stop(); reader = undefined; current = ''; othersAt = -Infinity }
  return {
    stop,
    present: () => now() - othersAt < 5000,
    update(call: Prompt | null, reading: Reading) {
      const app = call?.app
      if (!app) { if (current) stop(); return }
      const ids = watchIds(app), pids = micPids(reading.micApps, reading.runningApps, app)
      const key = JSON.stringify([app, pids])
      if (key === current) return
      stop()
      if (!ids.length) return
      current = key
      const mine = generation
      try {
        reader = watch(ids, line => {
          if (mine !== generation) return
          othersAt = -Infinity
          if (line.error || line.hidden || !line.app || !ids.includes(line.app) || !line.windows || !Number.isFinite(line.t) || now() - line.t < 0 || now() - line.t >= 5000) return
          const kind = kindFor(line.app, line.windows, app)
          if (!kind) return
          const r = readCall(kind, line.windows, { myNames: myNames() })
          const normalize = (name: string) => name.normalize('NFKC').trim().toLocaleLowerCase()
          const self = r.me && normalize(r.me)
          // Browser lobbies can list people; a live speaker mark also proves the joined call.
          const others = kind === 'meet' ? r.speaking : r.participants
          if (self && others.some(name => normalize(name) !== self)) othersAt = now()
        }, pids.length ? pids : undefined)
      } catch { stop() }
    },
  }
}
