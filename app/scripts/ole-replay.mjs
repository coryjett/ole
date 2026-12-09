// Ole (#66): replay saved calls through the live bullets engine and report what it showed. Dev only, never packaged.
//   node scripts/ole-replay.mjs [--json] [--live | --stub [--stub-latency ms]] [--stale ms,ms,...]
//     [--min-interval ms] [--fast-min ms] [--fast-early-min ms] [--fast-cap n] [--tools-max n] [--live-timeout ms]
//     [--quick-timeout ms] [--bench off|<ms>|<n>m|keep] [--lookup-latency <spec|@profile.json>] [--profile name=<spec|@file>]
//     [--seed n] [--lookup-hit 0..1] [--store-hit 0..1,...] [--rewrite-latency ms] [--bullets-only] [--grid <spec|default>] [--grid-top n]
//     [--compare | --compare-log <path>] <fixture.json>...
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
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const usage = 'usage: node scripts/ole-replay.mjs [--json] [--live | --stub [--stub-latency ms]] [--stale ms,ms,...] [--min-interval ms] [--fast-min ms] [--fast-early-min ms] '
  + '[--fast-cap n] [--tools-max n] [--live-timeout ms] [--quick-timeout ms] [--bench off|<ms>|<n>m|keep] [--lookup-latency <spec|@profile.json>] [--profile name=<spec|@file>] '
  + '[--seed n] [--lookup-hit 0..1] [--store-hit 0..1,...] [--rewrite-latency ms] [--bullets-only] [--grid <spec|default>] [--grid-top n] [--compare | --compare-log <path>] <fixture.json>...'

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
const opts = (fixture, settings, profile = cliProfile) => ({
  ...(chat ? { chat } : {}),
  ...(args.stub !== null ? { stub: { latencyMs: args.stub, lookups: args.proactive } } : {}),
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
