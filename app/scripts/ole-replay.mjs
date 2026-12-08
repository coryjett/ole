// Ole (#66): replay saved calls through the live bullets engine and report what it showed. Dev only, never packaged.
//   node scripts/ole-replay.mjs [--json] [--live | --stub [--stub-latency ms]] [--stale ms,ms,...]
//     [--min-interval ms] [--fast-min ms] [--fast-early-min ms] <fixture.json>...
// Recorded replies by default: no network, no keys. --live asks a real OpenAI-compatible model instead and sends it
// the fixture's transcript and briefing; it reads only OLE_REPLAY_API_KEY (required), OLE_REPLAY_BASE_URL (https,
// default OpenAI) and OLE_REPLAY_MODEL (default gpt-5.6-luna, the app's live default in providers.ts), never the
// OPENAI_* variables a shell may already hold. Lookups always answer from the fixture.
// Card timing (#198): --stub answers every turn after a fixed latency (1.5 s, or --stub-latency) with one actionable
// card about the newest line from the other side, no network; an exported call replays its early lines and arrival
// times as the app took them. --stale with several values replays each file once per value and prints them side by
// side; the other setting flags override the fixture's settings for every run.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const usage = 'usage: node scripts/ole-replay.mjs [--json] [--live | --stub [--stub-latency ms]] [--stale ms,ms,...] [--min-interval ms] [--fast-min ms] [--fast-early-min ms] <fixture.json>...'

// the engine is TypeScript; vite's module runner loads it as the tests do
const load = async (rel) => (await runnerImport(fileURLToPath(new URL(rel, import.meta.url)), { configFile: false, logLevel: 'silent' })).module
const { replayCall, summarise, scrub, liveChat, parseReplayArgs, compareRuns } = await load('../src/main/ole/core/replay.ts')

const args = parseReplayArgs(process.argv.slice(2))
if (args.error) {
  console.error(`${args.error}\n${usage}`)
  process.exit(2)
}

let chat, liveKey
if (args.live) {
  const { openaiChat, OPENAI_BASE_URL } = await load('../src/main/ole/core/openai.ts')
  const key = process.env.OLE_REPLAY_API_KEY?.trim()
  if (!key) { console.error('--live needs OLE_REPLAY_API_KEY'); process.exit(2) }
  const baseUrl = process.env.OLE_REPLAY_BASE_URL?.trim() || OPENAI_BASE_URL
  let host
  try { const u = new URL(baseUrl); if (u.protocol !== 'https:') throw new Error(); host = u.host } catch {
    console.error('OLE_REPLAY_BASE_URL must be an https URL'); process.exit(2)
  }
  const model = process.env.OLE_REPLAY_MODEL?.trim() || 'gpt-5.6-luna'
  console.error(`--live: the fixture transcript and briefing are sent to ${host}`)
  liveKey = key
  // only the request fields the engine sends; the validated key, model and base URL always win
  chat = liveChat(openaiChat, { key, model, baseUrl })
}

const opts = (staleMs) => ({ ...(chat ? { chat } : {}), ...(args.stub !== null ? { stub: { latencyMs: args.stub } } : {}),
  settings: { ...args.settings, ...(staleMs !== undefined ? { staleMs } : {}) } })
const reports = []
for (const file of args.files) {
  const fixture = JSON.parse(readFileSync(file, 'utf8'))
  if (args.stale && args.stale.length > 1) {
    // one call, one run per staleMs, side by side
    const runs = []
    for (const staleMs of args.stale) runs.push({ label: `stale ${staleMs}`, report: await replayCall(fixture, opts(staleMs)) })
    reports.push(...runs.map(r => r.report))
    if (!args.json) console.log(scrub(compareRuns(runs), [liveKey]) + '\n')
    continue
  }
  const report = await replayCall(fixture, opts(args.stale?.[0]))
  reports.push(report)
  if (!args.json) console.log(scrub(summarise(report), [liveKey]) + '\n')
}
if (args.json) console.log(scrub(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2), [liveKey]))
