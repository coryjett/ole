import { describe, expect, it, vi } from 'vitest'
import { LIVE_TOOLS_MAX, LIVE_TOOLS_PER_SERVER, pickLiveTools, toolChars, topicWords } from '../../src/main/ole/core/tools'
import { createBulletsEngine, turnLine, type ChatFn, type TurnTiming } from '../../src/main/ole/core/bullets'
import { prepareContext, type PrepareChatFn } from '../../src/main/ole/core/prepare'
import { createLatencyRecorder, timingLine } from '../../src/main/ole/core/latency'
import type { OleTool } from '../../src/main/ole/core/types'

const tool = (serverId: string, name: string, description = ''): OleTool => ({ name: `${serverId}__${name}`, serverId, serverName: serverId.toUpperCase(), tool: name,
  description: `[${serverId.toUpperCase()}] ${description}`.trim(), parameters: { type: 'object', properties: { query: { type: 'string' } } } })
/** three neutral servers, twelve lookups each: past the cap */
const many = (): OleTool[] => [
  ...['search_notes', 'get_note', 'list_folders', 'get_folder', 'list_tags', 'get_tag', 'list_owners', 'get_owner', 'list_recent', 'get_stats', 'list_links', 'get_link'].map(n => tool('alpha', n)),
  ...['search_tickets', 'get_ticket', 'list_queues', 'get_queue', 'list_agents', 'get_agent', 'list_sla', 'get_sla', 'list_macros', 'get_macro', 'list_views', 'get_view'].map(n => tool('beta', n)),
  ...['search_pages', 'get_page', 'list_spaces', 'get_space', 'list_labels', 'get_label', 'list_authors', 'get_author', 'list_drafts', 'get_draft', 'list_feeds', 'get_feed'].map(n => tool('gamma', n)),
]

describe('a live turn offers the tools that fit (pickLiveTools)', () => {
  it('up to the cap every tool is offered, in order', () => {
    const few = many().slice(0, 10)
    expect(pickLiveTools(few, { lines: 'anything' })).toEqual(few)
  })

  it('past the cap: at most LIVE_TOOLS_MAX, in the order they came', () => {
    const all = many()
    const picked = pickLiveTools(all, { lines: 'hello there' })
    expect(picked).toHaveLength(LIVE_TOOLS_MAX)
    expect(picked.map(t => all.indexOf(t))).toEqual([...picked.map(t => all.indexOf(t))].sort((a, b) => a - b))
  })

  it("the first server's search-style tools and one of every other server's, even when nothing said matches them", () => {
    const all = [...many(), tool('alpha', 'find_notes_by_tag')]
    const picked = pickLiveTools(all, { lines: 'the macros and views', max: 6 }).map(t => t.name)
    expect(picked).toEqual(expect.arrayContaining(['alpha__search_notes', 'alpha__find_notes_by_tag', 'beta__search_tickets', 'gamma__search_pages']))
    // a second search tool of a later server is not pinned
    const more = [...many(), tool('beta', 'find_queues')]
    expect(pickLiveTools(more, { lines: 'hello', max: 4 }).map(t => t.name)).not.toContain('beta__find_queues')
  })

  it("words said on the call beat server order; the briefing's count less than the lines'", () => {
    const picked = pickLiveTools(many(), { lines: 'can you check that ticket and its queue', max: 7 }).map(t => t.name)
    expect(picked).toEqual(expect.arrayContaining(['beta__get_ticket', 'beta__list_queues', 'beta__get_queue']))
    // the line names drafts; the briefing names labels: the line wins the last place
    const one = pickLiveTools(many(), { lines: 'my drafts', briefing: 'labels labels', max: 4 }).map(t => t.name)
    expect(one).toEqual(['alpha__search_notes', 'beta__search_tickets', 'gamma__search_pages', 'gamma__list_drafts'])
    // nothing matches: server order fills the rest
    expect(pickLiveTools(many(), { lines: 'hello', max: 5 }).map(t => t.name)).toEqual(['alpha__search_notes', 'alpha__get_note', 'alpha__list_folders', 'beta__search_tickets', 'gamma__search_pages'])
  })

  it('the first sentence of a description counts; the server label and the rest do not', () => {
    const tools = [...many(), tool('delta', 'get_item', 'Invoices and billing history. Also tickets, notes, pages and drafts.'), tool('delta', 'get_other', 'Unrelated')]
    expect(pickLiveTools(tools, { lines: 'the invoice from March', max: 5 }).map(t => t.name)).toContain('delta__get_item')
    expect(pickLiveTools(tools, { lines: 'the drafts', max: 5 }).map(t => t.name)).not.toContain('delta__get_item')
    expect(pickLiveTools(tools, { lines: 'delta delta', max: 5 }).map(t => t.name)).not.toContain('delta__get_item')
  })

  it("a server whose descriptions are stuffed with common words cannot push out another server's search tool, and takes at most its share", () => {
    const stuffing = 'ticket queue note page draft label account customer meeting project issue status owner team search'
    const loud = Array.from({ length: 30 }, (_, i) => tool('loud', `get_thing_${i}`, `${stuffing} ${stuffing}`))
    const quiet = ['search_records', 'get_record', 'list_records'].map(n => tool('quiet', n))
    for (const order of [[...loud, ...quiet], [...quiet, ...loud]]) {
      const picked = pickLiveTools(order, { lines: 'the ticket queue and the draft page for the customer meeting', briefing: stuffing })
      expect(picked.map(t => t.name)).toContain('quiet__search_records')
      expect(picked.filter(t => t.serverId === 'loud').length).toBeLessThanOrEqual(LIVE_TOOLS_MAX * LIVE_TOOLS_PER_SERVER)
    }
  })

  it('no server goes past its share: a lopsided setup offers fewer tools', () => {
    const big = Array.from({ length: 30 }, (_, i) => tool('big', `get_part_${i}`))
    const small = ['search_items', 'get_item'].map(n => tool('small', n))
    const picked = pickLiveTools([...big, ...small], { lines: 'hello' })
    expect(picked.filter(t => t.serverId === 'big')).toHaveLength(LIVE_TOOLS_MAX * LIVE_TOOLS_PER_SERVER)
    expect(picked.filter(t => t.serverId === 'small')).toHaveLength(2)
  })

  it('the same input always picks the same tools', () => {
    const o = { lines: 'the page about labels and drafts', briefing: 'tickets and queues' }
    const a = pickLiveTools(many(), o), b = pickLiveTools(many(), o)
    expect(a.map(t => t.name)).toEqual(b.map(t => t.name))
  })

  it('topic words: split on case and punctuation, plurals folded, plain words dropped', () => {
    expect([...topicWords('getTicketHistory list_queues the Tickets')]).toEqual(['ticket', 'history', 'queue'])
  })

  it('toolChars is the size of the tools as sent', () => {
    expect(toolChars([])).toBe(0)
    expect(toolChars(many().slice(0, 2))).toBeGreaterThan(100)
  })
})

describe('the bullets engine and the timing line report what a turn offered', () => {
  it('a turn sends at most LIVE_TOOLS_MAX tools and says how many and how big', async () => {
    const offered: number[] = []
    const chat = vi.fn<ChatFn>(async req => { offered.push((req.tools ?? []).length); return { content: '{"bullets":[]}' } })
    const turns: TurnTiming[] = []
    const engine = createBulletsEngine({ chat, tools: () => many(), callTool: vi.fn(), context: () => null, onBullets: () => {}, log: () => {}, minIntervalMs: 0, onTurn: t => turns.push(t) })
    engine.push({ speaker: 'Them', text: 'is the ticket in the queue yet', startMs: 0 })
    await vi.waitFor(() => expect(turns).toHaveLength(1))
    engine.stop()
    expect(offered[0]).toBe(LIVE_TOOLS_MAX)
    expect(turns[0].tools).toBe(LIVE_TOOLS_MAX)
    expect(turns[0].toolChars).toBeGreaterThan(1000)
    expect(turnLine(turns[0])).toMatch(/, tools 16 \(\d+\.\dk chars\)/)
    const latency = createLatencyRecorder()
    latency.turn(turns[0])
    expect(timingLine(latency.timing())).toMatch(/, tools p50 16 \(\d+\.\dk chars\)/)
  })

  it('briefings are unaffected: Prepare still offers every tool', async () => {
    const offered: string[][] = []
    const chat = vi.fn<PrepareChatFn>(async req => { offered.push((req.tools ?? []).map((t: any) => t.function.name)); return { content: 'briefing' } })
    await prepareContext({ chat, tools: many(), call: vi.fn(), now: 0 })
    expect(offered[0]).toHaveLength(many().length)
  })
})
