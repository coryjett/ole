import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { LocalDataRows, OleSettings, limitOf, sectionOpen, sectionProblem, SharedSummaryRow, sharedSummary, TranscribeSwitchNotice, type OleSettingsApi, type SecretStatus } from '../../src/renderer/src/ole/OleSettings'
import type { McpServerConfig, OleProviders } from '../../src/main/ole/core/types'
import { providersOf } from '../../src/main/ole/core/providers'
import type { SectionId } from '../../src/main/ole/core/sections'

/** an install as most have it: Prepare on OpenAI with its own key, Live, Notes and Transcription "Same as Prepare" */
const base = providersOf({})
const providers: OleProviders = { ...base, sections: { ...base.sections,
  notes: { ...base.sections.notes, runsOn: 'openai', sameAs: 'prepare' },
  transcription: { ...base.sections.transcription, runsOn: 'openai', sameAs: 'prepare' } } }
const servers: McpServerConfig[] = [
  { id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true },
  { id: 'docs', name: 'Docs', url: 'https://docs.example/mcp', enabled: false },
]
const status: SecretStatus = { openai: { set: true, masked: 'sk-…3456' }, 'mcp:crm': { set: true, masked: 'crm…6789' }, 'mcp:docs': { set: false, masked: '' } }
const api = (): OleSettingsApi => ({
  getProviders: vi.fn(async () => providers), setProviders: vi.fn(async () => providers),
  setSecret: vi.fn(async () => status), secretStatus: vi.fn(async () => status),
  getServers: vi.fn(async () => servers), setServers: vi.fn(async () => servers), testServer: vi.fn(async () => ({ ok: true, tools: 4 })), testOpenAI: vi.fn(async () => ({ ok: true })), adoptOpenAI: vi.fn(async () => ({ switched: [], providers })), revertOpenAI: vi.fn(async () => ({ reverted: [], providers })),
  sectionModels: vi.fn(async () => ({ ok: true, chat: ['gpt-5.6-luna', 'gpt-5.6-terra'], transcribe: ['gpt-transcribe'], realtime: ['gpt-live-transcribe'] })), testSection: vi.fn(async () => ({ ok: true, text: 'Connected' })), openaiModels: vi.fn(async () => ({ ok: true, chat: ['gpt-5.6-luna', 'gpt-5.6-terra'], transcribe: ['gpt-transcribe'] })),
})
const ALL: SectionId[] = ['prepare', 'live', 'notes', 'transcription']
const render = (p: Partial<{ initialServers: McpServerConfig[]; initialProviders: OleProviders; initialOpen: SectionId[] }> = {}) =>
  renderToStaticMarkup(createElement(OleSettings, { api: api(), initialProviders: providers, initialStatus: status, initialServers: servers, initialOpen: ALL, ...p }))
const optionsOf = (html: string, id: string) => {
  const select = html.match(new RegExp(`id="${id}"[^>]*>(.*?)</select>`))?.[1] ?? ''
  return [...select.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1])
}
const withSection = (id: SectionId, c: Partial<OleProviders['sections']['prepare']>): OleProviders => ({ ...providers, sections: { ...providers.sections, [id]: { ...providers.sections[id], ...c } } })

it('four sections, headed and in order: Prepare, Live, Notes, Transcription, each with a one-line description', () => {
  const html = render()
  const at = ['prepare', 'live', 'notes', 'transcription'].map(id => html.indexOf(`data-testid="ole-section-${id}"`))
  expect(at.every(i => i > 0)).toBe(true)
  expect([...at].sort((a, b) => a - b)).toEqual(at)
  // a section with its own connection is headed; one that shares is a single row with its name (opened here)
  expect(html).toMatch(/<h3 class="settings-section-heading"[^>]*>Prepare<\/h3>/)
  for (const t of ['Live', 'Notes', 'Transcription']) expect(html).toMatch(new RegExp(`data-testid="ole-${t.toLowerCase()}-summary"[^>]*>.*?${t} · Same connection as Prepare`))
  // the one-line description shows on a section with its own connection; a shared one shows only its menu, model and Test
  expect(html).not.toContain('data-testid="ole-live-description"')
  const owns = renderToStaticMarkup(createElement(OleSettings, { api: api(), initialProviders: { ...providers, sections: Object.fromEntries(ALL.map(id => [id, { ...providers.sections[id], sameAs: null, runsOn: 'openai' }])) as OleProviders['sections'] }, initialStatus: status, initialServers: servers }))
  expect(owns).toContain('The briefing before a call.')
  expect(owns).toContain('Right now cards, live context, and chat and Ask during a call. Ask outside calls uses it too.')
  expect(owns).toContain('The summary and notes after a call, the running summary and the topics.')
  expect(owns).toContain('Live streaming during a call, and the saved transcription.')
  // the old single choices are gone
  for (const gone of ['id="ole-assistant"', 'id="ole-transcription"', 'id="ole-prepare-on"', 'Anthropic and Vertex']) expect(html).not.toContain(gone)
  expect(html).not.toContain('MCP server URL')
})

it('Runs on offers only what each section can do: Live never on this computer, Notes and Transcription never off', () => {
  const html = render()
  expect(optionsOf(html, 'ole-prepare-runs-on')).toEqual(['OpenAI', 'Custom server', 'This Mac', 'Off'])
  expect(optionsOf(html, 'ole-live-runs-on')).toEqual(['Same connection as Prepare · OpenAI', 'OpenAI', 'Custom server', 'Off'])
  expect(optionsOf(html, 'ole-notes-runs-on')).toEqual(['Same connection as Prepare · OpenAI', 'OpenAI', 'Custom server', 'This Mac'])
  expect(optionsOf(html, 'ole-transcription-runs-on')).toEqual(['Same connection as Prepare · OpenAI', 'OpenAI', 'Custom server', 'This Mac'])
  // there is no second Connection row (0.1.6-rc.7)
  for (const id of ALL) expect(html).not.toContain(`id="ole-${id}-connection"`)
})

it('"Same as" is a Runs on choice naming the shared connection; the section keeps only its own model and Test', () => {
  const custom = withSection('prepare', { runsOn: 'custom', baseUrl: 'https://agw.example.com/v1', keySource: 'command', keyCommand: '~/bin/helper token', model: 'gpt-5.6-luna' })
  const html = render({ initialProviders: custom })
  expect(optionsOf(html, 'ole-live-runs-on')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'OpenAI', 'Custom server', 'Off'])
  expect(html).toMatch(/id="ole-live-runs-on"[^>]*>.*?<option value="same:prepare" selected="">Same connection as Prepare · Custom server/)
  // no fields of its own while it shares, no description, but its own model picker and Test
  expect(html).not.toContain('id="ole-live-url"')
  expect(html).not.toContain('data-testid="ole-live-key-command"')
  expect(html).not.toContain('data-testid="ole-live-description"')
  expect(html).not.toContain('data-testid="ole-live-shared"')
  expect(html).toContain('id="ole-live-model"')
  expect(html).toContain('data-testid="ole-live-test"')
  // the shared command is never shown, only where it runs
  expect(html).not.toMatch(/id="ole-live-runs-on"[^>]*>[^/]*helper/)
  // Prepare has its own: the address and the command
  expect(html).toContain('value="https://agw.example.com/v1"')
  expect(html).toContain('data-testid="ole-prepare-key-command"')
})

// the person's own: Prepare on a Custom server with a command, Live and Notes "Same as Prepare", Transcription on OpenAI
const mine: OleProviders = { ...providers, sections: {
  prepare: { ...providers.sections.prepare, runsOn: 'custom', baseUrl: 'https://agw.example.com/v1', keySource: 'command', keyCommand: '~/bin/helper token', model: 'gpt-5.6-luna', sameAs: null },
  live: { ...providers.sections.live, sameAs: 'prepare', model: 'gpt-5.6-luna' },
  notes: { ...providers.sections.notes, sameAs: 'prepare', model: 'gpt-5.6-terra' },
  transcription: { ...providers.sections.transcription, sameAs: null, runsOn: 'openai', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' } } }

describe('one Runs on menu (0.1.6-rc.7)', () => {
  it('Prepare is a plain Runs on menu with no Connection row; who shares it is said under the menu', () => {
    const html = render({ initialProviders: mine })
    expect(optionsOf(html, 'ole-prepare-runs-on')).toEqual(['OpenAI', 'Custom server', 'This Mac', 'Off'])
    expect(html).toMatch(/id="ole-prepare-runs-on"[^>]*>.*?<option value="custom" selected="">Custom server/)
    expect(html).not.toContain('id="ole-prepare-connection"')
    expect(html).not.toContain('ole-prepare-connection-own')
    expect(html).toMatch(/data-testid="ole-prepare-runs-on-reason"[^>]*>Live and Notes share this connection\.</)
    // nobody shares it: nothing more is said
    const alone = render({ initialProviders: { ...mine, sections: { ...mine.sections, live: { ...mine.sections.live, sameAs: null, runsOn: 'openai' }, notes: { ...mine.sections.notes, sameAs: null, runsOn: 'local' } } } })
    expect(alone).not.toContain('ole-prepare-runs-on-reason')
  })
  it('Live and Notes list "Same as" Prepare and Transcription with their connections, then their own; Transcription only Prepare', () => {
    const html = render({ initialProviders: mine })
    expect(optionsOf(html, 'ole-live-runs-on')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'Off'])
    expect(optionsOf(html, 'ole-notes-runs-on')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'This Mac'])
    expect(optionsOf(html, 'ole-transcription-runs-on')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'OpenAI', 'Custom server', 'This Mac'])
    // Transcription has its own OpenAI: that choice is selected, with its key below
    expect(html).toMatch(/id="ole-transcription-runs-on"[^>]*>.*?<option value="openai" selected="">OpenAI/)
    expect(html).toContain('data-testid="ole-key-openai-transcription"')
  })
  it('a section others share offers no "Same as", only its own places, with who shares it underneath', () => {
    const p: OleProviders = { ...mine, sections: { ...mine.sections, live: { ...mine.sections.live, sameAs: null, runsOn: 'openai' }, notes: { ...mine.sections.notes, sameAs: 'live' } } }
    const html = render({ initialProviders: p })
    expect(optionsOf(html, 'ole-live-runs-on')).toEqual(['OpenAI', 'Custom server', 'Off'])
    expect(html).toMatch(/data-testid="ole-live-runs-on-reason"[^>]*>Notes shares this connection\.</)
    expect(optionsOf(html, 'ole-notes-runs-on')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'Same connection as Live · OpenAI', 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'This Mac'])
  })
  it('the note that others use the connection is not shown until it is being changed', () => {
    // it appears on a change (Runs on, the address, the key or the command): see oleSettings.spec, and dependentsNote in sections.test
    expect(render({ initialProviders: mine })).not.toContain('ole-prepare-dependents-note')
  })
})

describe('shared sections start collapsed (0.1.6-rc.6)', () => {
  const closed = () => render({ initialProviders: mine, initialOpen: [] })
  it('a section "Same as" another is one row: its name, what it shares and its models, a button with aria-expanded', () => {
    const html = closed()
    expect(html).toMatch(/<button type="button" data-testid="ole-live-summary" aria-expanded="false"[^>]*class="settings-row settings-disclosure">.*?Live · Same connection as Prepare · gpt-5.6-luna/)
    expect(html).toMatch(/data-testid="ole-notes-summary" aria-expanded="false".*?Notes · Same connection as Prepare · gpt-5.6-terra/)
    expect(html).toMatch(/data-testid="ole-section-live" data-collapsed="true"/)
    // none of its rows while collapsed
    for (const gone of ['id="ole-live-runs-on"', 'id="ole-live-model"', 'data-testid="ole-live-test"', 'data-testid="ole-live-description"']) expect(html).not.toContain(gone)
  })
  it('a section with its own connection stays expanded: Prepare always, Transcription on its own key', () => {
    const html = closed()
    for (const id of ['prepare', 'transcription']) {
      expect(html).toMatch(new RegExp(`data-testid="ole-section-${id}" data-collapsed="false"`))
      expect(html).toContain(`id="ole-${id}-runs-on"`)
      expect(html).not.toContain(`data-testid="ole-${id}-summary"`)
    }
    // and one on this computer
    const local = render({ initialProviders: { ...mine, sections: { ...mine.sections, notes: { ...mine.sections.notes, sameAs: null, runsOn: 'local' } } }, initialOpen: [] })
    expect(local).toMatch(/data-testid="ole-section-notes" data-collapsed="false"/)
  })
  it('opened, it shows the Runs on menu at the top, then only its model and Test', () => {
    const html = render({ initialProviders: mine, initialOpen: ['live'] })
    expect(html).toMatch(/data-testid="ole-live-summary" aria-expanded="true"/)
    const section = html.slice(html.indexOf('data-testid="ole-section-live"'), html.indexOf('data-testid="ole-section-notes"'))
    const at = ['id="ole-live-runs-on"', 'id="ole-live-model"', 'data-testid="ole-live-test"'].map(x => section.indexOf(x))
    expect(at.every(i => i > 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    for (const gone of ['ole-live-description', 'ole-live-url', 'ole-live-key-source', 'ole-key-', 'ole-live-shared']) expect(section).not.toContain(gone)
  })
  it('collapsed: one row, "Same as Prepare" and the models; Transcription switched to "Same as Prepare" collapses too', () => {
    expect(closed()).toMatch(/data-testid="ole-live-summary-text"[^>]*>Live · Same connection as Prepare · gpt-5\.6-luna</)
    const p: OleProviders = { ...mine, sections: { ...mine.sections, transcription: { ...mine.sections.transcription, sameAs: 'prepare' } } }
    const html = render({ initialProviders: p, initialOpen: [] })
    expect(html).toMatch(/data-testid="ole-section-transcription" data-collapsed="true"/)
    expect(html).toMatch(/data-testid="ole-transcription-summary-text"[^>]*>Transcription · Same connection as Prepare · gpt-live-transcribe \/ gpt-transcribe</)
    expect(html).not.toContain('id="ole-transcription-runs-on"')
  })
  it('Transcription shows its live and saved models; a server picking its own says so', () => {
    const p: OleProviders = { ...mine, sections: { ...mine.sections, transcription: { ...mine.sections.transcription, sameAs: 'prepare', model: '', liveModel: '' } } }
    expect(sharedSummary(p, 'transcription')).toBe('Transcription · Same connection as Prepare · Server default / Server default')
    const o: OleProviders = { ...providers }
    expect(sharedSummary(o, 'transcription')).toBe('Transcription · Same connection as Prepare · gpt-live-transcribe / gpt-transcribe')
    expect(sharedSummary({ ...o, openaiStreaming: false }, 'transcription')).toBe('Transcription · Same connection as Prepare · gpt-transcribe')
    expect(sharedSummary(o, 'live')).toBe('Live · Same connection as Prepare · gpt-5.6-luna')
  })
  it('an error opens it: a failed command, a refused key, a missing model or a failed Test; nothing wrong keeps it closed', () => {
    const base = { section: 'live' as SectionId, keyProblem: null, models: null, model: 'gpt-5.6-luna', liveModel: '', result: null }
    expect(sectionProblem(base)).toBe('')
    expect(sectionProblem({ ...base, keyProblem: "Couldn't get a key from your command: the program was not found" })).toMatch(/^Couldn't get a key/)
    expect(sectionProblem({ ...base, keyProblem: 'The server refused the key (403)' })).toBe('The server refused the key (403)')
    expect(sectionProblem({ ...base, models: { ok: true, chat: ['gpt-5.6-terra'], transcribe: [] } })).toBe("gpt-5.6-luna isn't available to this key")
    expect(sectionProblem({ ...base, models: { ok: true, chat: ['gpt-5.6-luna'], transcribe: [] } })).toBe('')
    expect(sectionProblem({ ...base, section: 'transcription', model: 'gpt-transcribe', liveModel: 'gpt-live-x', models: { ok: true, chat: [], transcribe: ['gpt-transcribe'], realtime: ['gpt-live-transcribe'] } })).toBe("gpt-live-x isn't available to this key")
    expect(sectionProblem({ ...base, models: { ok: false, error: 'Key refused', chat: [], transcribe: [] } })).toBe('Key refused')
    expect(sectionProblem({ ...base, result: { ok: false, text: 'Not found (404)' } })).toBe('Not found (404)')
    // a problem opens it while it lasts; closed on that problem it stays closed, and a new one opens it again
    expect(sectionOpen(true, false)).toBe(false)
    expect(sectionOpen(true, true)).toBe(true)
    expect(sectionOpen(false, false)).toBe(true)
    expect(sectionOpen(true, false, 'The server refused the key (403)')).toBe(true)
    expect(sectionOpen(true, false, 'The server refused the key (403)', 'The server refused the key (403)')).toBe(false)
    expect(sectionOpen(true, false, "Couldn't get a key from your command", 'The server refused the key (403)')).toBe(true)
    expect(sectionOpen(true, false, '', 'The server refused the key (403)')).toBe(false)
  })
  it('the status line shows on the collapsed row', () => {
    const html = renderToStaticMarkup(createElement(SharedSummaryRow, { id: 'live', summary: 'Live · Same connection as Prepare · gpt-5.6-luna', open: false, problem: 'The server refused the key (403)', onToggle: () => {} }))
    expect(html).toMatch(/data-testid="ole-live-summary" aria-expanded="false"/)
    expect(html).toMatch(/data-testid="ole-live-status" role="alert"[^>]*>The server refused the key \(403\)</)
    expect(renderToStaticMarkup(createElement(SharedSummaryRow, { id: 'live', summary: 'Live', open: false, problem: '', onToggle: () => {} }))).not.toContain('ole-live-status')
  })
})

it('"Same as" is not offered to a section on this computer as a target, and never a chain', () => {
  const local = withSection('prepare', { runsOn: 'local' })
  const html = render({ initialProviders: local })
  expect(html).not.toContain('Same as Prepare')
  // Live had Prepare's connection: it keeps running where it ran, with its own fields
  expect(html).toContain('data-testid="ole-key-openai-live"')
  expect(html).toContain('data-testid="ole-prepare-local"')
})

it('key fields show the masked value, never the key', () => {
  const html = render()
  expect(html).toContain('Saved: sk-…3456')
  expect(html).toMatch(/id="ole-key-openai"[^>]*type="password"/)
  expect(html).not.toContain('sk-test')
  expect(html).toContain('data-testid="ole-key-openai-clear"')
  // the password inputs start empty: the saved key is never put back in the field
  for (const m of html.matchAll(/<input[^>]*type="password"[^>]*>/g)) expect(m[0]).toContain('value=""')
})

it('lists each MCP server with its URL, toggle, masked key, Test and Remove', () => {
  const html = render()
  expect(html).toContain('MCP servers')
  expect(html).toMatch(/data-testid="ole-server-crm"/)
  expect(html).toMatch(/data-testid="ole-server-crm-url"[^>]*>https:\/\/crm\.example\/mcp/)
  expect(html).toMatch(/data-testid="ole-server-crm-enabled"[^>]*aria-checked="true"/)
  expect(html).toMatch(/data-testid="ole-server-docs-enabled"[^>]*aria-checked="false"/)
  expect(html).toMatch(/data-testid="ole-key-mcp-crm-status"[^>]*>Key: Saved: crm…6789/)
  expect(html).toMatch(/data-testid="ole-key-mcp-docs-status"[^>]*>Key: Not set/)
  expect(html).toMatch(/id="ole-key-mcp-crm"[^>]*type="password"/)
  expect(html).toContain('data-testid="ole-key-mcp-crm-clear"')
  expect(html).not.toContain('data-testid="ole-key-mcp-docs-clear"')
  expect(html).toContain('data-testid="ole-server-crm-test"')
  expect(html).toContain('data-testid="ole-server-docs-remove"')
  expect(html).toContain('data-testid="ole-server-add-name"')
  expect(html).toContain('data-testid="ole-server-add-url"')
})

it('shows an empty-state line with no servers and hides Add at ten', () => {
  expect(render({ initialServers: [] })).toContain('No MCP servers yet')
  const ten = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, url: 'https://a.example/mcp', enabled: true }))
  expect(render({ initialServers: ten })).not.toContain('data-testid="ole-server-add"')
})

it('renders the warm-up instructions textarea with its count', () => {
  const html = render({ initialProviders: { ...providers, warmupInstructions: 'Lead with risks.' } })
  expect(html).toContain('Warm-up instructions')
  expect(html).toContain('Sent to the model each time Ole prepares for a call.')
  expect(html).toMatch(/<textarea[^>]*data-testid="ole-warmup"[^>]*rows="8"[^>]*>Lead with risks\.<\/textarea>/)
  expect(html).toMatch(/placeholder="How should Ole prepare\?/)
  expect(html).toMatch(/data-testid="ole-warmup-count"[^>]*>16 \/ 8000</)
})

it('renders disabled controls while loading', () => {
  const html = renderToStaticMarkup(createElement(OleSettings, { api: api() }))
  expect(html).toContain('Loading…')
  expect(html).toMatch(/<textarea[^>]*disabled/)
  expect(html).toMatch(/data-testid="ole-server-add-save"[^>]*disabled/)
})

it('Live streaming sits in Transcription when it runs on OpenAI or a server, on by default, and is gone on this computer (#85)', () => {
  const on = render()
  expect(on).toMatch(/data-testid="ole-transcribe-streaming"[^>]*aria-checked="true"/)
  expect(on).toContain('If streaming isn&#x27;t available, Ole sends audio in chunks with the saved model.')
  expect(on.indexOf('ole-transcribe-streaming')).toBeGreaterThan(on.indexOf('data-testid="ole-section-transcription"'))
  // two models: live and saved
  expect(on).toContain('id="ole-transcription-live-model"')
  expect(on).toContain('id="ole-transcription-model"')
  const off = render({ initialProviders: { ...providers, openaiStreaming: false } })
  expect(off).toMatch(/data-testid="ole-transcribe-streaming"[^>]*aria-checked="false"/)
  expect(off).not.toContain('id="ole-transcription-live-model"')
  expect(render({ initialProviders: withSection('transcription', { runsOn: 'local', sameAs: null }) })).not.toContain('ole-transcribe-streaming')
})

it('a retiring transcription model Ole replaced: a dismissible notice under the saved model (#89)', () => {
  const html = render({ initialProviders: { ...providers, transcribeModelSwitched: { from: 'gpt-4o-mini-transcribe', to: 'gpt-transcribe', retires: '2027-02-26' } } })
  expect(html).toMatch(/data-testid="ole-transcribe-switched"[^>]*role="status"[^>]*>Switched from gpt-4o-mini-transcribe to gpt-transcribe: gpt-4o-mini-transcribe is retired by OpenAI on February 26, 2027\./)
  expect(html).toContain('data-testid="ole-transcribe-switched-dismiss"')
  expect(html.indexOf('ole-transcribe-switched')).toBeGreaterThan(html.indexOf('ole-transcription-model-advice'))
  expect(render()).not.toContain('ole-transcribe-switched')
})

it('Dismiss on the notice clears it (#89)', () => {
  const onDismiss = vi.fn()
  const el = TranscribeSwitchNotice({ s: { from: 'whisper-1', to: 'gpt-transcribe', retires: '2027-02-26' }, onDismiss })
  const kids = ([] as unknown[]).concat((el.props as { children: unknown }).children)
  const button = kids.find((k): k is { props: { onClick: () => void; 'data-testid': string } } => !!k && typeof k === 'object' && (k as { props?: Record<string, unknown> }).props?.['data-testid'] === 'ole-transcribe-switched-dismiss')
  button!.props.onClick()
  expect(onDismiss).toHaveBeenCalledOnce()
})

describe('Local data: Keep account data for (#198)', () => {
  it('shows the default, 90 days, with a hint that says what it is, that Ole fetches again, and the default', () => {
    const html = render()
    expect(html).toContain('Local data')
    expect(html).toMatch(/<label for="ole-retention-days"[^>]*>Keep account data for<\/label>/)
    expect(html).toMatch(/<input id="ole-retention-days"[^>]*value="90"/)
    expect(html).toContain('Records Ole fetched for an account before its calls, kept on this computer.')
    expect(html).toContain('Ole fetches them again when needed. Default 90 days.')
    expect(html).toContain('>days<')
    expect(html).not.toContain('data-testid="ole-retention-days-error"')
  })

  it('accepts only whole numbers from 1 to 365', () => {
    expect(limitOf('30', { min: 1, max: 365 })).toBe(30)
    expect(limitOf(' 365 ', { min: 1, max: 365 })).toBe(365)
    expect(limitOf('1', { min: 1, max: 365 })).toBe(1)
    for (const bad of ['0', '366', '2.5', '-3', '', 'abc', '1e2', '30 days']) expect(limitOf(bad, { min: 1, max: 365 })).toBeNull()
  })

  it('a value outside the range shows an inline error instead of saving', () => {
    const patch = vi.fn()
    const html = renderToStaticMarkup(createElement(LocalDataRows, { prefetchRetentionDays: 400, disabled: false, patch }))
    expect(html).toMatch(/data-testid="ole-retention-days-error"[^>]*role="alert"[^>]*>Enter a whole number from 1 to 365\.</)
    expect(html).toContain('aria-invalid="true"')
    expect(patch).not.toHaveBeenCalled()
  })
})

it('Calls: the menu bar meeting name switch, on by default, its help text naming screen sharing', () => {
  const html = render()
  expect(html).toMatch(/data-testid="ole-tray-meeting-name"[^>]*aria-checked="true"/)
  expect(html).toContain('Show the meeting name in the menu bar')
  expect(html).toContain('Screen sharing shows the menu bar too')
  expect(render({ initialProviders: { ...providers, trayMeetingName: false } })).toMatch(/data-testid="ole-tray-meeting-name"[^>]*aria-checked="false"/)
})
