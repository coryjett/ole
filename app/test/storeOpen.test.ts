import { afterEach, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/main/store'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })) })

// The schema is made and upgraded in one transaction (#192): one disk sync for a new database instead of ~70.
it('an upgrade that fails part way leaves the old schema as it was, and the file closed', () => {
  const d = mkdtempSync(join(tmpdir(), 'yogurt-open-')); dirs.push(d)
  const file = join(d, 'yogurt.db')
  const old = new DatabaseSync(file)
  // attendees that are not JSON make the people backfill throw, after most columns were already added
  old.exec(`CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, event_id TEXT, app TEXT, attendees TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, language TEXT);
    INSERT INTO meetings (id, title, started_at, attendees, state) VALUES ('a', 'Sync', 1, '{', 'done')`)
  old.close()
  expect(() => openStore(file)).toThrow(SyntaxError)
  const after = new DatabaseSync(file)
  const cols = (after.prepare('PRAGMA table_info(meetings)').all() as { name: string }[]).map((r) => r.name)
  const tables = (after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
  after.close()
  expect(cols).toEqual(['id', 'title', 'started_at', 'ended_at', 'event_id', 'app', 'attendees', 'state', 'language'])
  expect(tables).toEqual(['meetings'])
  // the failed open closed its handle: on Windows an open file cannot be removed
  rmSync(d, { recursive: true, force: true })
})

it('a new database is made, and reopens, in one go', () => {
  const d = mkdtempSync(join(tmpdir(), 'yogurt-open-')); dirs.push(d)
  const file = join(d, 'yogurt.db')
  const s = openStore(file)
  const m = s.createMeeting({ title: 'Sync', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
  expect(s.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
  expect(s.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
  expect(s.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
  s.close()
  const again = openStore(file)
  expect(again.meeting(m.id)?.title).toBe('Sync')
  again.close()
})
