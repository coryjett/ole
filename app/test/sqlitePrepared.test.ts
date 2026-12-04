// The SQLite seam reuses prepared statements by their SQL (sqlite.ts, cachePrepared): this library's prepare costs
// about twice node:sqlite's, and Yogurt prepares at every call site.
import { expect, it } from 'vitest'
import { openDb } from '../src/main/sqlite'

it('the same SQL gets the same statement, and it still answers after the schema changes', () => {
  const db = openDb(':memory:')
  try {
    db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT); INSERT INTO t VALUES ('x', 'one')")
    const sql = 'SELECT * FROM t WHERE id = ?'
    expect(db.prepare(sql)).toBe(db.prepare(sql))
    expect(db.prepare(sql).get('x')).toEqual({ id: 'x', a: 'one' })
    db.exec("ALTER TABLE t ADD COLUMN b TEXT NOT NULL DEFAULT 'two'")
    expect(db.prepare(sql).get('x')).toEqual({ id: 'x', a: 'one', b: 'two' })
    // a statement's result is complete before the next use of it
    const ids = db.prepare('SELECT id FROM t').all().map((r) => String(r.id))
    for (const id of ids) db.prepare('INSERT INTO t (id, a) VALUES (?, ?)').run(`${id}2`, 'copy')
    expect(db.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 2 })
  } finally { db.close() }
})

it('keeps a bounded number of statements', () => {
  const db = openDb(':memory:')
  try {
    const first = db.prepare('SELECT 0')
    for (let i = 1; i <= 600; i++) db.prepare(`SELECT ${i}`)
    // the oldest went; a new one is made and still works
    const again = db.prepare('SELECT 0')
    expect(again).not.toBe(first)
    expect(again.get()).toEqual({ 0: 0 })
  } finally { db.close() }
})
