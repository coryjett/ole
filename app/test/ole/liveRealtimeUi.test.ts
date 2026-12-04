// What the person sees of #198: a card whose source was slow says so, then shows its detail; an answer given while a
// source was slow says it will update; a finished call's timing folds away under its sources; a server can be marked
// as shared knowledge. Static rendering only.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { OleAnswers } from '../../src/renderer/src/ole/OleAsk'
import { OleCallTimingView } from '../../src/renderer/src/ole/OleCallTiming'
import { OleSettings, type OleSettingsApi } from '../../src/renderer/src/ole/OleSettings'
import { createLatencyRecorder } from '../../src/main/ole/core/latency'
import type { McpServerConfig } from '../../src/main/ole/core/types'

const card = { id: 'b1', text: '429s seen before', source: 'ticket 4821', at: 0, act: true as const }
const render = (b: object) => renderToStaticMarkup(createElement(OleBullets, { bullets: [{ ...card, ...b }], prepared: null, spotlight: true, onPin: () => {}, onRate: () => {} }))

describe('near real-time on screen (#198)', () => {
  it('a slow card says so until its detail arrives', () => {
    expect(render({ slow: true })).toContain('Source was slow: detail follows when it answers')
    const filled = render({ detail: 'Fixed in 2.3 by raising the burst limit' })
    expect(filled).toContain('data-testid="ole-bullet-detail"')
    expect(filled).not.toContain('Source was slow')
    expect(render({})).not.toContain('ole-bullet-slow')
  })

  it('an answer given while a source was slow says it will update', () => {
    const html = renderToStaticMarkup(createElement(OleAnswers, { answers: [{ id: 'a1', question: 'q', text: 'From the briefing', at: 0, ok: true, slow: true }] }))
    expect(html).toContain('Source was slow: updating when it answers')
  })

  it('the call timing folds away and reads in plain numbers', () => {
    const r = createLatencyRecorder()
    r.card(3200, 1200, true); r.card(8000, 2000, true); r.summary(21_000)
    r.mcp('Source', 'list_people', 'ok', 900); r.mcp('Source', 'list_people', 'timeout'); r.prefetch({ calls: 3, kept: 2, ms: 1400 })
    const html = renderToStaticMarkup(createElement(OleCallTimingView, { timing: r.timing() }))
    expect(html).toContain('<details data-testid="ole-call-timing"')
    expect(html).toContain('Right now cards (target 5.0 s')
    expect(html).toContain('1 of 2 on time')
    expect(html).toContain('Live summary (target 30.0 s)')
    expect(html).toContain('Source, list_people')
    expect(renderToStaticMarkup(createElement(OleCallTimingView, { timing: undefined }))).toBe('')
  })

  it('a server can be marked as shared knowledge in Settings', () => {
    const servers: McpServerConfig[] = [{ id: 'docs', name: 'Docs', url: 'https://docs.example/mcp', enabled: true, knowledge: true }, { id: 'src', name: 'Source', url: 'https://source.example/mcp', enabled: true }]
    const api = { getProviders: vi.fn(), setProviders: vi.fn(), setSecret: vi.fn(), secretStatus: vi.fn(), getServers: vi.fn(), setServers: vi.fn(), testServer: vi.fn(), testOpenAI: vi.fn() } as unknown as OleSettingsApi
    const html = renderToStaticMarkup(createElement(OleSettings, { api, initialServers: servers, initialStatus: {}, initialProviders: { transcription: 'local', assistant: 'openai', openaiTranscribeModel: 'gpt-transcribe', transcribeModelSwitched: null, openaiStreaming: true, openaiChatModel: 'm', openaiPrepareModel: 'm', customBaseUrl: '', customModel: '', prepareOn: 'assistant', warmupInstructions: '', hideWhileSharing: false, autoPrepare: true, autoPrepareLead: 10 } }))
    expect(html).toMatch(/data-testid="ole-server-docs-knowledge" type="checkbox" checked=""/)
    expect(html).toMatch(/data-testid="ole-server-src-knowledge" type="checkbox"\/>/)
    expect(html).toContain('never customer data')
  })
})
