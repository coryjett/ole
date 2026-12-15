// Ole (#66): replay saved calls through the live bullets engine and report what it showed. Dev only, never packaged.
//   node scripts/ole-replay.mjs [--json] [--live | --stub [--stub-latency ms]] [--stale ms,ms,...]
//     [--min-interval ms] [--fast-min ms] [--fast-early-min ms] [--fast-cap n] [--tools-max n] [--live-timeout ms]
//     [--quick-timeout ms] [--bench off|<ms>|<n>m|keep] [--lookup-latency <spec|@profile.json>] [--profile name=<spec|@file>]
//     [--seed n] [--lookup-hit 0..1] [--store-hit 0..1,...] [--rewrite-latency ms] [--bullets-only] [--grid <spec|default>] [--grid-top n]
//     [--stub-own] [--breakdown] [--compare | --compare-log <path>] <fixture.json>...
// Recorded replies by default: no network, no keys. --live asks a real OpenAI-compatible model instead and sends it
// the fixture's transcript and briefing; it reads only OLE_REPLAY_API_KEY (required), OLE_REPLAY_BASE_URL (https,
// default OpenAI) and OLE_REPLAY_MODEL (default gpt-5.6-luna, the app's live default in providers.ts), never the
// OPENAI_* variables a shell may already hold. Lookups answer from the fixture.
// Card timing (#198): --stub answers every turn after a fixed latency (1.5 s, or --stub-latency) with one actionable
// card about the newest line from the other side, no network; an exported call replays its early lines and arrival
// times as the app took them. --stale with several values replays each file once per value and prints them side by
// side; the other setting flags override the fixture's settings for every run.
// Lookups (#198): every lookup takes its time on the replay's clock (what the call recorded, else --lookup-latency,
// seeded by --seed), through the live timeout and the tool bench; the stub asks the lookups the call's turns made, at
// the lines they were about; the proactive path runs as in the app (--bullets-only turns both off). --grid sweeps the
// settings and ranks them per call and across calls; --compare checks each call against its live timing line.
// --breakdown splits each slow Right now card (above the call's p75) into where its time went: the line reaching Ole
// (an early line, a final, the user's own), the wait for its turn (the stale window, a turn in flight, the floor or the
// per-minute cap, the usual rhythm for the user's own lines, or an earlier turn that read it without this card), lookups,
// and the model (a proactive card: its queue, its lookup and its rewrite). Render is not on the replay's clock (0).
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const usage = 'usage: node scripts/ole-replay.mjs [--json] [--live | --stub [--stub-latency ms]] [--stale ms,ms,...] [--min-interval ms] [--fast-min ms] [--fast-early-min ms] '
  + '[--fast-cap n] [--tools-max n] [--live-timeout ms] [--quick-timeout ms] [--bench off|<ms>|<n>m|keep] [--lookup-latency <spec|@profile.json>] [--profile name=<spec|@file>] '
  + '[--seed n] [--lookup-hit 0..1] [--store-hit 0..1,...] [--rewrite-latency ms] [--bullets-only] [--grid <spec|default>] [--grid-top n] [--stub-own] [--breakdown] [--compare | --compare-log <path>] <fixture.json>...'

// the engine is TypeScript; vite's module runner loads it as the tests do
const load = async (rel) => (await runnerImport(fileURLToPath(new URL(rel, import.meta.url)), { configFile: false, logLevel: 'silent' })).module
const { replayCall, summarise, scrub, liveChat, parseReplayArgs, compareRuns, costsLine } = await load('../src/main/ole/core/replay.ts')
const { lookupModel, parseLatencySpec, parseGridSpec, gridPoints, gridTable, timingLines, liveLineFor, parseTimingLine, faithfulnessTable } = await load('../src/main/ole/core/replayLookups.ts')
const { timingLine } = await load('../src/main/ole/core/latency.ts')

const args = parseReplayArgs(process.argv.slice(2))
if (args.error) {
  console.error(`${args.error}\n${usage}`)
  process.exit(2)
}
const fail = (msg) => { console.error(msg); process.exit(2) }
const home = (p) => p.startsWith('~/') ? `${homedir()}${p.slice(1)}` : p

/** a latency profile from entries or @file.json, merged in order; null when none was given */
const profileOf = (specs) => {
  let out = null
  for (const spec of specs) {
    const text = spec.startsWith('@') ? readFileSync(home(spec.slice(1)), 'utf8') : spec
    const p = parseLatencySpec(text)
    if (p.error) fail(p.error)
    out = { ...(out ?? {}), ...p }
  }
  return out
}
const cliProfile = profileOf(args.latency)
const profiles = { cli: cliProfile, ...Object.fromEntries(Object.entries(args.profiles).map(([k, v]) => [k, profileOf([v])])) }

const fixtures = args.files.map(file => ({ file, fixture: JSON.parse(readFileSync(home(file), 'utf8')) }))

let chat, liveKey
if (args.live) {
  const { openaiChat, OPENAI_BASE_URL } = await load('../src/main/ole/core/openai.ts')
  const key = process.env.OLE_REPLAY_API_KEY?.trim()
  if (!key) fail('--live needs OLE_REPLAY_API_KEY')
  const baseUrl = process.env.OLE_REPLAY_BASE_URL?.trim() || OPENAI_BASE_URL
  let host
  try { const u = new URL(baseUrl); if (u.protocol !== 'https:') throw new Error(); host = u.host } catch { fail('OLE_REPLAY_BASE_URL must be an https URL') }
  const model = process.env.OLE_REPLAY_MODEL?.trim() || 'gpt-5.6-luna'
  console.error(`--live: the fixture transcript and briefing are sent to ${host}`)
  liveKey = key
  // only the request fields the engine sends; the validated key, model and base URL always win
  chat = liveChat(openaiChat, { key, model, baseUrl })
}

const storeHitOf = (fixture) => { const list = args.storeHit; if (!list) return undefined; const i = fixtures.findIndex(f => f.fixture === fixture); return list[Math.min(i, list.length - 1)] }
const opts = (fixture, settings, profile = cliProfile, trace) => ({
  ...(trace ? { trace } : {}),
  ...(chat ? { chat } : {}),
  ...(args.stub !== null ? { stub: { latencyMs: args.stub, lookups: args.proactive, ...(args.stubOwn ? { own: true } : {}) } } : {}),
  settings,
  lookups: lookupModel({ profile, fixture, seed: args.seed, ...(args.hit !== null ? { hitRate: args.hit } : {}), ...(storeHitOf(fixture) !== undefined ? { storeHit: storeHitOf(fixture) } : {}) }),
  ...(args.proactive ? { proactive: { ...(args.rewriteMs !== null ? { rewriteMs: args.rewriteMs } : {}) } } : {}),
})
const withStale = (staleMs) => ({ ...args.settings, ...(staleMs !== undefined ? { staleMs } : {}) })

/** what the grid ranks a run by */
const scoreOf = (r) => {
  const c = r.timing?.cards, k = r.costs
  return { cards: c?.count ?? 0, p50Ms: c?.p50Ms ?? 60_000, p95Ms: c?.p95Ms ?? 60_000, within: c?.within ?? 0, sourced: k.sourced, unsourced: k.unsourced,
    proactiveShown: r.timing?.proactive?.shown ?? 0, lookupsAttempted: k.attempted, lookupsBenched: k.benched, lookupsTimedOut: k.timedOut, callsPerMin: k.callsPerMin, benchFired: k.benchFired }
}


/** nearest-rank percentile, as latency.ts */
const pct = (xs, p) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length, Math.max(1, Math.ceil(p * s.length))) - 1] }
/** overlap of [a, b] with the spans */
const overlapMs = (a, b, spans) => spans.reduce((n, s) => n + Math.max(0, Math.min(b, s.endMs) - Math.max(a, s.startMs)), 0)

/** one card's time, part by part (ms); the parts add up to the card's time from its line's start */
function partsOf(c, turns, staleMs) {
  // a final's line time: until its words reached Ole in early lines (said), then waiting for the final (finalize)
  const lineMs = Math.max(0, c.about.arrivalMs - c.about.startMs)
  const reached = c.about.heardMs ?? null
  const said = reached === null ? lineMs : Math.min(lineMs, Math.max(0, reached - c.about.startMs))
  const p = { total: c.shownMs - Math.min(c.about.startMs, c.about.arrivalMs), line: lineMs, said, finalize: lineMs - said,
    stale: 0, inflight: 0, cap: 0, rhythm: 0, missed: 0, queue: 0, lookup: c.lookupMs, model: c.modelMs, render: 0 }
  const from = c.about.arrivalMs
  if (c.path === 'proactive') {
    // a proactive card: its moment waited for a lookup slot, the lookup, then the rewrite
    p.queue = c.startMs === null ? Math.max(0, c.shownMs - from) : Math.max(0, c.startMs - from)
    return p
  }
  const gap = Math.max(0, c.startMs - from)
  const before = turns.filter(t => t.endMs <= c.startMs)
  const prev = before.at(-1)
  if (prev && from <= prev.startMs) {
    // an earlier turn started after the line came and did not make this card: the card came from a later turn
    p.missed = gap
    return p
  }
  p.inflight = overlapMs(from, c.startMs, before)
  const rest = gap - p.inflight
  if (c.about.own) p.rhythm = rest
  else { p.stale = Math.min(rest, staleMs); p.cap = rest - p.stale }
  return p
}

const PARTS = ['line', 'said', 'finalize', 'stale', 'inflight', 'cap', 'rhythm', 'missed', 'queue', 'lookup', 'model', 'render']
async function breakdownOf(fixture) {
  const events = []
  const report = await replayCall(fixture, opts(fixture, withStale(args.stale?.[0]), cliProfile, e => events.push(e)))
  const turns = events.filter(e => e.kind === 'turn')
  const staleMs = report.settings.staleMs ?? 0
  const cards = events.filter(e => e.kind === 'card').map(c => ({ ...c, parts: partsOf(c, turns, staleMs) }))
  const totals = cards.map(c => c.parts.total)
  const p75 = pct(totals, 0.75)
  const slow = cards.filter(c => c.parts.total > p75)
  const sum = (k) => slow.reduce((n, c) => n + c.parts[k], 0)
  const all = slow.reduce((n, c) => n + c.parts.total, 0)
  const kinds = (list) => ({ early: list.filter(c => c.about.early).length, final: list.filter(c => !c.about.early && !c.about.own).length, own: list.filter(c => c.about.own).length })
  const paths = (list) => ({ turn: list.filter(c => c.path === 'turn').length, fast: list.filter(c => c.path === 'fast').length, proactive: list.filter(c => c.path === 'proactive').length })
  return { call: fixture.name, cards: cards.length, p50Ms: pct(totals, 0.5), p75Ms: p75, p95Ms: pct(totals, 0.95), maxMs: totals.length ? Math.max(...totals) : 0,
    duplicates: report.bullets.repeated, perMin: report.durationMs > 0 ? cards.length / (report.durationMs / 60_000) : 0, callsPerMin: report.costs?.callsPerMin ?? 0,
    slow: slow.length, kinds: { all: kinds(cards), slow: kinds(slow) }, paths: { all: paths(cards), slow: paths(slow) },
    parts: Object.fromEntries(PARTS.map(k => [k, { meanMs: slow.length ? Math.round(sum(k) / slow.length) : 0, p50Ms: Math.round(pct(slow.map(c => c.parts[k]), 0.5)), share: all ? sum(k) / all : 0 }])),
    all: cards.map(c => ({ path: c.path, about: c.about.own ? 'own' : c.about.early ? 'early' : 'final', arrivalMs: c.about.arrivalMs, shownMs: c.shownMs, ...c.parts })),
    rows: slow.sort((a, b) => b.parts.total - a.parts.total).map(c => ({ path: c.path, about: c.about.own ? 'own' : c.about.early ? 'early' : 'final', words: c.about.words, ...c.parts })) }
}
const s1 = (ms) => (ms / 1000).toFixed(1)
function breakdownText(b) {
  const head = `${b.call}: ${b.cards} Right now cards (${b.perMin.toFixed(2)} a minute, ${b.duplicates} repeated, model ${b.callsPerMin.toFixed(1)} requests a minute); p50 ${s1(b.p50Ms)}s p75 ${s1(b.p75Ms)}s p95 ${s1(b.p95Ms)}s max ${s1(b.maxMs)}s`
  const kinds = `  about: all early ${b.kinds.all.early}, final ${b.kinds.all.final}, own ${b.kinds.all.own}; slow early ${b.kinds.slow.early}, final ${b.kinds.slow.final}, own ${b.kinds.slow.own}`
    + `; path: all turn ${b.paths.all.turn}, fast ${b.paths.all.fast}, proactive ${b.paths.all.proactive}; slow turn ${b.paths.slow.turn}, fast ${b.paths.slow.fast}, proactive ${b.paths.slow.proactive}`
  const parts = `  slow cards (${b.slow}, > p75), mean s / share (line = said + finalize; the rest add up to the card): ` + PARTS.map(k => `${k} ${s1(b.parts[k].meanMs)} / ${Math.round(b.parts[k].share * 100)}%`).join(', ')
  const cols = ['total', ...PARTS]
  const rows = b.rows.map(r => `    ${r.path.padEnd(9)} ${r.about.padEnd(5)} ${String(r.words).padStart(3)}w  ${cols.map(k => s1(r[k]).padStart(5)).join(' ')}`)
  return [head, kinds, parts, `    path      about words  ${cols.map(k => k.slice(0, 5).padStart(5)).join(' ')}`, ...rows].join('\n')
}

if (args.breakdown) {
  const out = []
  for (const { fixture } of fixtures) out.push(await breakdownOf(fixture))
  // written out before exiting: a pipe takes 64 KB at a time
  const text = args.json ? JSON.stringify(out.length === 1 ? out[0] : out, null, 2) : out.map(b => `${breakdownText(b)}\n`).join('\n')
  process.stdout.write(`${text}\n`, () => process.exit(0))
  await new Promise(() => {})
}

if (args.compare) {
  // each call against its own end-of-call timing line, replayed at the settings it ran with (the command line's apply)
  let log = ''
  try { log = readFileSync(home(args.compare), 'utf8') } catch { fail(`can't read ${args.compare}`) }
  const logged = timingLines(log)
  for (const { fixture } of fixtures) {
    const found = liveLineFor(fixture, logged)
    const report = await replayCall(fixture, opts(fixture, withStale(args.stale?.[0])))
    if (!found) { console.log(scrub(`${fixture.name}: no timing line in the log matches this call (by its end time, or its early and final line counts)\n`, [liveKey])); continue }
    console.log(scrub(`${faithfulnessTable(fixture.name, found.numbers, parseTimingLine(timingLine(report.timing)))}\n${costsLine(report.costs)}\n`, [liveKey]))
  }
  process.exit(0)
}

if (args.grid) {
  const axes = parseGridSpec(args.grid)
  if (axes.error) fail(axes.error)
  const points = gridPoints(axes)
  for (const p of points) if (p.profile && !(p.profile in profiles)) fail(`--grid profile ${p.profile}: give it with --profile ${p.profile}=<spec>`)
  console.error(`--grid: ${points.length} settings x ${fixtures.length} calls`)
  const byLabel = new Map()
  const title = (name) => `${name}: ${points.length} settings, ranked (score: p50 s + p95 s / 4 + 0.5 per lookup-backed card lost against the best run + 0.1 per model request a minute; lower is better)`
  for (const { fixture } of fixtures) {
    const runs = []
    for (const p of points) {
      const report = await replayCall(fixture, opts(fixture, { ...args.settings, ...p.settings }, p.profile ? profiles[p.profile] : cliProfile))
      const score = scoreOf(report)
      runs.push({ label: p.label, score })
      byLabel.set(p.label, [...(byLabel.get(p.label) ?? []), score])
    }
    if (args.json) console.log(scrub(JSON.stringify({ call: fixture.name, runs }), [liveKey]))
    else console.log(scrub(`${gridTable(title(fixture.name), runs, args.gridTop).text}\n`, [liveKey]))
  }
  if (fixtures.length > 1) {
    // across calls: counts added up, card times and requests a minute averaged
    const agg = [...byLabel].map(([label, list]) => {
      const sum = (k) => list.reduce((n, s) => n + s[k], 0), avg = (k) => sum(k) / list.length
      return { label, score: { cards: sum('cards'), p50Ms: avg('p50Ms'), p95Ms: avg('p95Ms'), within: sum('within'), sourced: sum('sourced'), unsourced: sum('unsourced'), proactiveShown: sum('proactiveShown'),
        lookupsAttempted: sum('lookupsAttempted'), lookupsBenched: sum('lookupsBenched'), lookupsTimedOut: sum('lookupsTimedOut'), callsPerMin: avg('callsPerMin'), benchFired: sum('benchFired') } }
    })
    if (args.json) console.log(scrub(JSON.stringify({ call: 'all', runs: agg }), [liveKey]))
    else console.log(scrub(gridTable(`all ${fixtures.length} calls: counts added up, p50, p95 and requests a minute averaged`, agg, args.gridTop).text, [liveKey]))
  }
  process.exit(0)
}

const reports = []
for (const { fixture } of fixtures) {
  if (args.stale && args.stale.length > 1) {
    // one call, one run per staleMs, side by side
    const runs = []
    for (const staleMs of args.stale) runs.push({ label: `stale ${staleMs}`, report: await replayCall(fixture, opts(fixture, withStale(staleMs))) })
    reports.push(...runs.map(r => r.report))
    if (!args.json) console.log(scrub(compareRuns(runs), [liveKey]) + '\n')
    continue
  }
  const report = await replayCall(fixture, opts(fixture, withStale(args.stale?.[0])))
  reports.push(report)
  if (!args.json) console.log(scrub(summarise(report), [liveKey]) + '\n')
}
if (args.json) console.log(scrub(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2), [liveKey]))
