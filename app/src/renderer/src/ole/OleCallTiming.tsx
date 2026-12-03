// Ole: how fast Ole was on a finished call (#198), folded away under the call's sources: time to a Right now card,
// how long the Live summary and the main topics took to catch up, and each MCP tool's latency, timeouts and cache
// hits. Numbers only. Targets: a card within 5 s, the summary within 30 s, MCP detail within 3 s (OLE.md).
import type { OleCallTiming, OleLatencyStat } from '../../../main/ole/core/types'
import { CARD_TARGET_MS, MCP_TARGET_MS, SUMMARY_TARGET_MS } from '../../../main/ole/core/latency'

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`
const line = (s: OleLatencyStat) => `median ${secs(s.p50Ms)}, 95% within ${secs(s.p95Ms)}, slowest ${secs(s.maxMs)} (${s.count})`

export function OleCallTimingView({ timing }: { timing: OleCallTiming | undefined }) {
  if (!timing) return null
  const rows: Array<[string, string]> = []
  if (timing.cards) rows.push([`Right now cards (target ${secs(CARD_TARGET_MS)})`, `${line(timing.cards)}; ${timing.cards.within} of ${timing.cards.count} on time`])
  if (timing.cards?.fromArrival) rows.push(['Cards from the line reaching Ole', line(timing.cards.fromArrival)])
  if (timing.bullets) rows.push(['All bullets', line(timing.bullets)])
  if (timing.summary) rows.push([`Live summary (target ${secs(SUMMARY_TARGET_MS)})`, line(timing.summary)])
  if (timing.topics) rows.push(['Main topics', line(timing.topics)])
  if (timing.prefetch) rows.push(['Prefetch with the briefing', `${timing.prefetch.kept} of ${timing.prefetch.calls} requests in ${secs(timing.prefetch.ms)}`])
  if (timing.lookups) rows.push(['Lookups', `${timing.lookups.made} made, ${timing.lookups.cacheHits} cached, ${timing.lookups.empty} empty, ${timing.lookups.dropped} dropped`])
  return <details data-testid="ole-call-timing" className="settings-group" style={{ padding: 12, margin: '8px 0' }}>
    <summary className="cursor-pointer text-[13px] font-semibold">Call timing</summary>
    <dl className="mt-2 text-[12px] leading-[18px]">
      {rows.map(([k, v]) => <div key={k}><dt className="inline font-semibold">{k}: </dt><dd className="inline">{v}</dd></div>)}
    </dl>
    {!!timing.mcp?.length && <table data-testid="ole-call-timing-mcp" className="mt-2 text-[12px] leading-[18px]">
      <caption className="text-left font-semibold">MCP lookups (detail target {secs(MCP_TARGET_MS)})</caption>
      <thead><tr><th className="pr-3 text-left">Server, tool</th><th className="pr-3">Requests</th><th className="pr-3">Median</th><th className="pr-3">95%</th><th className="pr-3">Timeouts</th><th className="pr-3">Errors</th><th className="pr-3">Cache hits</th><th>Store hits</th></tr></thead>
      <tbody>{timing.mcp.map(m => <tr key={`${m.server}/${m.tool}`}>
        <td className="pr-3">{m.server}, {m.tool}</td><td className="pr-3 text-center">{m.calls}</td><td className="pr-3 text-center">{m.calls ? secs(m.p50Ms) : '-'}</td>
        <td className="pr-3 text-center">{m.calls ? secs(m.p95Ms) : '-'}</td><td className="pr-3 text-center">{m.timeouts}</td><td className="pr-3 text-center">{m.errors}</td>
        <td className="pr-3 text-center">{m.cacheHits}</td><td className="text-center">{m.storeHits}</td></tr>)}</tbody>
    </table>}
  </details>
}
