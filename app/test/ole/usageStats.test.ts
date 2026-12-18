// Anonymous usage stats (core/usage.ts): opt-in only, an allowlist of events and fields, nothing personal in an error,
// an install id that lives only while the stats are on, and a build without a key that never offers or sends them.
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  appStarted, appVersionOf, callEnded, createUsageClient, COMMON_FIELDS, BRIEFING_STATUSES, durationBucket, errorClass, errorEvent, onboardingStep, scrubMessage, usageHost, validateUsage,
  USAGE_SCHEMA, RECENT_MAX, type SentEvent, type UsageEvent,
} from '../../src/main/ole/core/usage'
import type { OleSettings } from '../../src/main/ole/core/host'
import { providersOf } from '../../src/main/ole/core/providers'
import type { OleBullet, OleProviders } from '../../src/main/ole/core/types'
import { OleUsageStats, UsageOptIn, USAGE_LABEL } from '../../src/renderer/src/ole/OleUsageStats'
import { stepOutcome, usageStepOf } from '../../src/renderer/src/ole/oleUsageSteps'

function setup(o: { key?: string | null; host?: string; settings?: OleSettings; appVersion?: string } = {}) {
  let settings: OleSettings = { ...o.settings }
  let recent: SentEvent[] = []
  const logs: string[] = []
  const fetch = vi.fn(async () => new Response('{}'))
  const timers: Array<() => void> = []
  let n = 0
  const client = createUsageClient({
    key: o.key === undefined ? 'phc_test' : o.key, appVersion: o.appVersion ?? '0.1.4-rc.6', host: o.host ?? 'https://us.i.posthog.com',
    settings: { get: () => settings, patch: (p) => { settings = { ...settings, ...p }; for (const [k, v] of Object.entries(p)) if (v === undefined) delete (settings as Record<string, unknown>)[k]; return settings } },
    fetch: fetch as unknown as typeof globalThis.fetch, now: () => Date.UTC(2026, 11, 14, 12), uuid: () => `id-${++n}`,
    after: (_ms, fn) => { timers.push(fn); return () => { const i = timers.indexOf(fn); if (i >= 0) timers.splice(i, 1) } },
    recent: { read: () => recent, write: (l) => { recent = l }, clear: () => { recent = [] } },
    log: (l) => logs.push(l),
  })
  const sent = () => fetch.mock.calls.map(c => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)) as { api_key: string; batch: SentEvent[] })
  return { client, fetch, sent, timers, logs, settings: () => settings, recent: () => recent }
}

const started = () => appStarted({ osVersion: '15.2.0', arch: 'arm64', previewBuilds: true })
/** Ole's settings as a settings file holds them (before sections, so the migration is part of what is measured) */
const providers = (s: OleSettings = {}): OleProviders => providersOf(s)
const bullet = (rating?: 'up' | 'down'): OleBullet => ({ id: Math.random().toString(36), text: 'secret card text', source: 'crm', at: 0, ...(rating ? { rating } : {}) })

describe('usage stats: nothing is sent unless the person opted in', () => {
  it('off by default: no event queued, no request', async () => {
    const t = setup()
    expect(t.client.available).toBe(true)
    expect(t.client.on()).toBe(false)
    t.client.capture(started())
    await t.client.flush()
    expect(t.fetch).not.toHaveBeenCalled()
    expect(t.timers).toHaveLength(0)
  })

  it('no key in the build: not offered, cannot be turned on, never sends', async () => {
    for (const key of [null, '', '  ']) {
      const t = setup({ key, settings: { oleUsageStats: true, oleUsageId: 'left-over' } })
      expect(t.client.available).toBe(false)
      expect(t.client.status()).toEqual({ available: false, on: false, asked: false, recent: [] })
      expect(t.client.set(true).on).toBe(false)
      t.client.capture(started())
      await t.client.flush()
      expect(t.fetch).not.toHaveBeenCalled()
    }
  })

  it('a host that is not https (or this computer) turns the stats off', () => {
    expect(usageHost('')).toBe('https://us.i.posthog.com')
    expect(usageHost('https://eu.i.posthog.com/')).toBe('https://eu.i.posthog.com')
    expect(usageHost('http://127.0.0.1:9999')).toBe('http://127.0.0.1:9999')
    expect(usageHost('http://example.com')).toBeNull()
    expect(usageHost('not a url')).toBeNull()
    expect(setup({ host: 'http://example.com' }).client.available).toBe(false)
  })

  it('on: events are batched to /batch/ with the key, an anonymous id, no IP and no geoip', async () => {
    const t = setup()
    t.client.set(true)
    t.client.capture(started())
    t.client.capture(onboardingStep('welcome', 'done')!)
    expect(t.fetch).not.toHaveBeenCalled()
    expect(t.timers).toHaveLength(1)
    await t.client.flush()
    expect(t.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = t.fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://us.i.posthog.com/batch/')
    expect(init.method).toBe('POST')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const body = t.sent()[0]
    expect(body.api_key).toBe('phc_test')
    expect(body.batch.map(e => e.event)).toEqual(['app_started', 'onboarding_step'])
    expect(body.batch[0]).toEqual({
      event: 'app_started', distinct_id: 'id-1', timestamp: '2026-12-14T12:00:00.000Z',
      properties: { os_version: '15.2.0', arch: 'arm64', preview_builds: true, app_version: '0.1.4-rc.6', $lib: 'ole', $geoip_disable: true, $process_person_profile: false },
    })
    // the time is the top-level timestamp only; no $ip (PostHog ignores a null one and the project setting discards it)
    for (const e of body.batch) { expect(e.properties).not.toHaveProperty('timestamp'); expect(e.properties).not.toHaveProperty('$ip') }
    // "See what's sent" shows exactly these
    expect(t.client.status().recent).toEqual(body.batch)
  })

  it('a network failure is dropped silently and never retried', async () => {
    const t = setup()
    t.fetch.mockRejectedValueOnce(new Error('offline'))
    t.client.set(true)
    t.client.capture(started())
    await expect(t.client.flush()).resolves.toBeUndefined()
    await t.client.flush()
    expect(t.fetch).toHaveBeenCalledTimes(1)
  })

  it('"See what\'s sent" lists a batch only after PostHog accepts it with a 2xx', async () => {
    const t = setup()
    t.client.set(true)
    // a pending request: queued and sent, not yet answered, so not listed
    let answer!: (r: Response) => void
    t.fetch.mockImplementationOnce(() => new Promise<Response>(r => { answer = r }))
    t.client.capture(started())
    const flushing = t.client.flush()
    await Promise.resolve()
    expect(t.fetch).toHaveBeenCalledTimes(1)
    expect(t.recent()).toEqual([])
    answer(new Response('{"status":"Ok"}', { status: 200 }))
    await flushing
    expect(t.recent().map(e => e.event)).toEqual(['app_started'])
    expect(t.logs).toEqual([])
  })

  it('a refusal or a network error is not listed and leaves one log line with the status only', async () => {
    const t = setup({ key: 'phc_secret_key' })
    t.client.set(true)
    for (const status of [400, 401, 500]) {
      t.fetch.mockResolvedValueOnce(new Response('{"type":"authentication_error"}', { status }))
      t.client.capture(onboardingStep('servers', 'done')!)
      await t.client.flush()
    }
    t.fetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    t.client.capture(started())
    await t.client.flush()
    expect(t.recent()).toEqual([])
    expect(t.client.status().recent).toEqual([])
    expect(t.logs).toEqual(['usage stats: not sent (status 400)', 'usage stats: not sent (status 401)', 'usage stats: not sent (status 500)', 'usage stats: not sent (TypeError)'])
    // never the key or any of the payload
    for (const l of t.logs) { expect(l).not.toContain('phc_'); expect(l).not.toMatch(/app_started|onboarding|id-1|arm64/) }
  })

  it('opting out while a batch is on its way keeps it out of the list', async () => {
    const t = setup()
    t.client.set(true)
    let answer!: (r: Response) => void
    t.fetch.mockImplementationOnce(() => new Promise<Response>(r => { answer = r }))
    t.client.capture(started())
    const flushing = t.client.flush()
    await Promise.resolve()
    t.client.set(false)
    answer(new Response('{}', { status: 200 }))
    await flushing
    expect(t.recent()).toEqual([])
  })

  it('opting out stops at once: the queue is dropped and nothing more goes', async () => {
    const t = setup()
    t.client.set(true)
    t.client.capture(started())
    t.client.set(false)
    expect(t.timers).toHaveLength(0)
    await t.client.flush()
    t.client.capture(started())
    await t.client.flush()
    expect(t.fetch).not.toHaveBeenCalled()
  })

  it('twenty events send without waiting for the timer', () => {
    const t = setup()
    t.client.set(true)
    for (let i = 0; i < 20; i++) t.client.capture(errorEvent('warn', new TypeError('x'), `warning ${i}`))
    // ten errors a run at most
    expect(t.fetch).not.toHaveBeenCalled()
    for (let i = 0; i < 19; i++) t.client.capture(onboardingStep('openai', 'skipped')!)
    expect(t.fetch).toHaveBeenCalledTimes(1)
    expect(t.sent()[0].batch).toHaveLength(20)
  })

  it('the same error twice in a run is sent once', async () => {
    const t = setup()
    t.client.set(true)
    t.client.capture(errorEvent('warn', new Error('a'), 'saving failed'))
    t.client.capture(errorEvent('warn', new Error('b'), 'saving failed'))
    await t.client.flush()
    expect(t.sent()[0].batch).toHaveLength(1)
  })
})

describe('usage stats: the install id', () => {
  it('is made on opt-in, kept while on, and deleted with the kept payloads on opt-out', async () => {
    const t = setup()
    expect(t.settings().oleUsageId).toBeUndefined()
    t.client.set(true)
    expect(t.settings()).toMatchObject({ oleUsageStats: true, oleUsageId: 'id-1' })
    t.client.set(true)
    expect(t.settings().oleUsageId).toBe('id-1')
    t.client.capture(started())
    await t.client.flush()
    expect(t.recent()).toHaveLength(1)
    t.client.set(false)
    expect(t.settings()).not.toHaveProperty('oleUsageId')
    expect(t.settings()).not.toHaveProperty('oleUsageStats')
    expect(t.recent()).toEqual([])
    t.client.set(true)
    expect(t.settings().oleUsageId).toBe('id-2')
  })

  it('a hand-edited setting without an id is off', async () => {
    const t = setup({ settings: { oleUsageStats: true } })
    expect(t.client.on()).toBe(false)
    t.client.capture(started())
    await t.client.flush()
    expect(t.fetch).not.toHaveBeenCalled()
  })

  it('keeps only the last few payloads', async () => {
    const t = setup()
    t.client.set(true)
    for (let i = 0; i < RECENT_MAX + 3; i++) { t.client.capture(onboardingStep('servers', 'done')!); await t.client.flush() }
    expect(t.client.status().recent).toHaveLength(RECENT_MAX)
  })
})

describe('usage stats: the fields on every event', () => {
  it('every event carries Ole\'s version, the library and no geoip, beside its own fields', async () => {
    const t = setup({ appVersion: '0.1.4-rc.6' })
    t.client.set(true)
    t.client.capture(started())
    t.client.capture(onboardingStep('welcome', 'done')!)
    t.client.capture(errorEvent('warn', new Error('x'), 'saving failed'))
    t.client.capture(callEnded({ durationMs: 1, bullets: [], timing: undefined, servers: 0, tools: 0, providers: providers(), firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'none' }))
    await t.client.flush()
    const batch = t.sent()[0].batch
    expect(batch.map(e => e.event)).toEqual(['app_started', 'onboarding_step', 'error', 'call_ended'])
    for (const e of batch) {
      expect(e.properties).toMatchObject({ app_version: '0.1.4-rc.6', $lib: 'ole', $geoip_disable: true, $process_person_profile: false })
      for (const k of Object.keys(e.properties)) expect([...Object.keys((USAGE_SCHEMA as Record<string, object>)[e.event]), ...COMMON_FIELDS]).toContain(k)
    }
  })
  it('the common fields are pinned, and a version that is not a plain token reads other', () => {
    expect(COMMON_FIELDS).toEqual(['app_version', '$lib', '$geoip_disable', '$process_person_profile'])
    expect(appVersionOf('0.1.4-rc.6')).toBe('0.1.4-rc.6')
    expect(appVersionOf('/Users/me/Ole.app')).toBe('other')
    expect(appVersionOf('')).toBe('unknown')
  })
})

describe('usage stats: asked once', () => {
  it('not asked until the person answers; turning on or off, or leaving them as they are, marks it asked', () => {
    for (const answer of ['on', 'off', 'leave'] as const) {
      const t = setup()
      expect(t.client.status().asked).toBe(false)
      const s = answer === 'on' ? t.client.set(true) : answer === 'off' ? t.client.set(false) : t.client.markAsked()
      expect(s.asked).toBe(true)
      expect(s.on).toBe(answer === 'on')
      expect(t.settings().oleUsageAsked).toBe(true)
    }
  })
  it('someone opted in before the flag existed reads on; turning them on again marks asked', () => {
    const t = setup({ settings: { oleUsageStats: true, oleUsageId: 'old' } })
    expect(t.client.status()).toMatchObject({ on: true, asked: false })
    expect(t.client.set(true).asked).toBe(true)
    expect(t.settings().oleUsageId).toBe('old')
  })
  it('without a key nothing is marked', () => {
    const t = setup({ key: null })
    t.client.markAsked(); t.client.set(true); t.client.set(false)
    expect(t.settings()).toEqual({})
  })
})

describe('usage stats: the allowlist', () => {
  it('the schema is pinned: these events, these fields', () => {
    expect(Object.fromEntries(Object.entries(USAGE_SCHEMA).map(([k, v]) => [k, Object.keys(v)]))).toEqual({
      app_started: ['os_version', 'arch', 'preview_builds'],
      call_ended: ['duration_bucket', 'card_count', 'card_p50_ms', 'card_p95_ms', 'right_now_count', 'model_p50_ms', 'model_p95_ms', 'lookup_p50_ms', 'lookup_p95_ms',
        'first_card_ms', 'helpful_count', 'not_helpful_count', 'pin_count', 'go_deeper_count', 'ask_count', 'lookup_timeouts', 'mcp_servers', 'mcp_tools', 'briefing_status',
        'title_cards_dropped', 'logistics_cards_dropped', 'email_cards_dropped', 'assistant_mode', 'chat_model', 'prepare_model', 'transcription_mode', 'transcribe_model',
        'notes_mode', 'notes_model', 'ask_followups_rewritten', 'ask_thread_turns', 'ask_reworks'],
      // Ask outside calls on a remote model (0.1.8): lookups in the person's own sources, a count only
      library_ask: ['library_ask_server_lookups'],
      onboarding_step: ['step', 'outcome'],
      error: ['source', 'error_class', 'message'],
    })
    expect(USAGE_SCHEMA.call_ended.first_card_ms).toBe('int?')
    expect(USAGE_SCHEMA.library_ask.library_ask_server_lookups).toBe('int')
    // the first run's screens (0.1.8-rc.2: own_server, the OpenAI screen left on "Use my own server instead")
    expect(USAGE_SCHEMA.onboarding_step.step).toEqual(['welcome', 'openai', 'own_server', 'servers', 'calendar', 'record', 'notifications', 'accessibility'])
    expect(USAGE_SCHEMA.call_ended.briefing_status).toEqual(['ready', 'none', 'auto_picked', 'chosen', 'held_internal'])
    // sections (0.1.6): Notes' own mode and model; Transcription may run on a Custom server
    expect(USAGE_SCHEMA.call_ended.notes_mode).toEqual(['local', 'openai', 'custom'])
    expect(USAGE_SCHEMA.call_ended.notes_model).toBe('text')
    expect(USAGE_SCHEMA.call_ended.transcription_mode).toEqual(['local', 'openai', 'custom'])
    expect(BRIEFING_STATUSES).toEqual(['ready', 'none', 'auto_picked', 'chosen', 'held_internal'])
    for (const k of ['model_p50_ms', 'model_p95_ms', 'lookup_p50_ms', 'lookup_p95_ms', 'pin_count', 'go_deeper_count', 'ask_count', 'title_cards_dropped', 'logistics_cards_dropped', 'email_cards_dropped'] as const) expect(USAGE_SCHEMA.call_ended[k]).toBe('int')
  })

  it('an unknown field, a missing field, a wrong type or an unknown event fails', () => {
    const ok = started()
    expect(() => validateUsage(ok as never)).not.toThrow()
    expect(() => validateUsage({ event: 'app_started', properties: { ...ok.properties, title: 'Weekly sync' } })).toThrow(/title is not allowed/)
    const { arch: _, ...missing } = ok.properties as Record<string, unknown>
    expect(() => validateUsage({ event: 'app_started', properties: missing })).toThrow(/arch/)
    expect(() => validateUsage({ event: 'app_started', properties: { ...ok.properties, preview_builds: 'yes' } })).toThrow(/wrong type/)
    expect(() => validateUsage({ event: 'onboarding_step', properties: { step: 'granola', outcome: 'done' } })).toThrow(/wrong type/)
    expect(() => validateUsage({ event: 'meeting_title', properties: {} })).toThrow(/unknown usage event/)
  })

  it('an event that fails the schema is dropped, not sent', async () => {
    const t = setup()
    t.client.set(true)
    t.client.capture({ event: 'app_started', properties: { ...started().properties, attendees: ['a@example.com'] } } as unknown as UsageEvent)
    await t.client.flush()
    expect(t.fetch).not.toHaveBeenCalled()
  })

  it('call_ended: counts, the timing line\'s card latency and timeouts, and Ole\'s own model settings; no text', () => {
    const e = callEnded({
      durationMs: 22 * 60_000, bullets: [{ ...bullet('up'), pinned: true }, bullet('up'), bullet('down'), { ...bullet(), pinned: true }, { ...bullet(), pinned: false }],
      timing: { cards: { count: 3, p50Ms: 2100, p95Ms: 4800, maxMs: 5000, within: 3 },
        turns: { count: 5, fast: 1, failed: 0, ms: { count: 5, p50Ms: 3000, p95Ms: 6000, maxMs: 7000 },
          model: { count: 5, p50Ms: 2200.4, p95Ms: 3900, maxMs: 4000 }, lookups: { count: 2, p50Ms: 800, p95Ms: 2100, maxMs: 2500 } },
        mcp: [{ server: 'Acme CRM', tool: 'search_accounts', calls: 4, p50Ms: 900, p95Ms: 3000, timeouts: 2, errors: 0, cacheHits: 0, storeHits: 0 },
          { server: 'Docs', tool: 'search_docs', calls: 1, p50Ms: 100, p95Ms: 100, timeouts: 1, errors: 0, cacheHits: 0, storeHits: 0 }] },
      servers: 2, tools: 11, providers: providers({ oleAssistant: 'openai', oleChatModel: 'gpt-5-mini', olePrepareModel: 'gpt-5', oleTranscription: 'openai', oleTranscribeModel: 'gpt-transcribe' }),
      firstCardMs: 41_250.6, goDeeper: 2, asks: 3, briefing: 'auto_picked', followupsRewritten: 2, threadTurns: 4, reworks: 1,
    })
    expect(() => validateUsage(e as never)).not.toThrow()
    expect(e.properties).toEqual({
      duration_bucket: '15_30m', card_count: 5, card_p50_ms: 2100, card_p95_ms: 4800, right_now_count: 3,
      model_p50_ms: 2200, model_p95_ms: 3900, lookup_p50_ms: 800, lookup_p95_ms: 2100, first_card_ms: 41_251,
      helpful_count: 2, not_helpful_count: 1, pin_count: 2, go_deeper_count: 2, ask_count: 3, briefing_status: 'auto_picked',
      lookup_timeouts: 3, mcp_servers: 2, mcp_tools: 11, title_cards_dropped: 0, logistics_cards_dropped: 0, email_cards_dropped: 0, assistant_mode: 'openai', chat_model: 'gpt-5-mini', prepare_model: 'gpt-5', transcription_mode: 'openai', transcribe_model: 'gpt-transcribe',
      notes_mode: 'openai', notes_model: 'gpt-5-mini', ask_followups_rewritten: 2, ask_thread_turns: 4, ask_reworks: 1,
    })
    const json = JSON.stringify(e)
    for (const leak of ['secret card text', 'Acme', 'search_accounts', 'crm']) expect(json).not.toContain(leak)
  })

  it('call_ended with nothing measured, local and custom models', () => {
    const none = { firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'none' as const }
    const local = callEnded({ durationMs: 60_000, bullets: [], timing: undefined, servers: 0, tools: 0, providers: providers({ oleAssistant: 'local', oleTranscription: 'local' }), ...none })
    expect(local.properties).toMatchObject({ duration_bucket: 'under_5m', card_count: 0, card_p50_ms: 0, right_now_count: 0, lookup_timeouts: 0,
      model_p50_ms: 0, model_p95_ms: 0, lookup_p50_ms: 0, lookup_p95_ms: 0, first_card_ms: null, pin_count: 0, go_deeper_count: 0, ask_count: 0, briefing_status: 'none', chat_model: 'local', prepare_model: 'off', transcribe_model: 'local', notes_mode: 'local', notes_model: 'local' })
    const custom = callEnded({ durationMs: 0, bullets: [], timing: undefined, servers: 1, tools: 3, providers: providers({ oleAssistant: 'custom', oleCustomBaseUrl: 'https://agw.example.com/v1', oleCustomKeySource: 'command', oleCustomKeyCommand: '~/bin/helper token', olePrepareOn: 'local' }), ...none })
    expect(custom.properties).toMatchObject({ assistant_mode: 'custom', chat_model: 'default', prepare_model: 'local', notes_mode: 'custom', notes_model: 'default' })
    // never an address or a command
    expect(JSON.stringify(custom)).not.toMatch(/agw|example|helper/)
    const odd = providers({ oleAssistant: 'custom' })
    expect(callEnded({ durationMs: 0, bullets: [], timing: undefined, servers: 0, tools: 0, providers: { ...odd, sections: { ...odd.sections, live: { ...odd.sections.live, model: 'my model/with spaces' } } }, ...none }).properties.chat_model).toBe('other')
    expect(() => validateUsage(custom as never)).not.toThrow()
    expect(() => validateUsage(local as never)).not.toThrow()
    // first_card_ms takes a count or null, nothing else; briefing_status only its labels
    expect(() => validateUsage({ ...local, properties: { ...local.properties, first_card_ms: -1 } } as never)).toThrow(/first_card_ms/)
    expect(() => validateUsage({ ...local, properties: { ...local.properties, first_card_ms: '5s' } } as never)).toThrow(/first_card_ms/)
    expect(() => validateUsage({ ...local, properties: { ...local.properties, briefing_status: 'Acme Corp' } } as never)).toThrow(/briefing_status/)
    expect(callEnded({ durationMs: 0, bullets: [], timing: undefined, servers: 0, tools: 0, providers: providers(), ...none, briefing: 'x' as never }).properties.briefing_status).toBe('none')
  })

  it('duration buckets', () => {
    expect([0, 4.9, 5, 14, 15, 29, 30, 59, 60, 240].map(m => durationBucket(m * 60_000)))
      .toEqual(['under_5m', 'under_5m', '5_15m', '5_15m', '15_30m', '15_30m', '30_60m', '30_60m', 'over_60m', 'over_60m'])
  })

  it('onboarding_step takes only the listed steps and outcomes', () => {
    expect(onboardingStep('calendar', 'skipped')).toEqual({ event: 'onboarding_step', properties: { step: 'calendar', outcome: 'skipped' } })
    expect(onboardingStep('granola', 'done')).toBeNull()
    expect(onboardingStep('welcome', 'maybe')).toBeNull()
    expect(onboardingStep({ toString: () => 'welcome' }, 'done')).toBeNull()
  })

  it('app_started reduces odd values to a token', () => {
    expect(appStarted({ osVersion: '', arch: 'my arch', previewBuilds: false }).properties).toEqual({ os_version: 'unknown', arch: 'other', preview_builds: false })
  })
})

describe('usage stats: the error scrubber', () => {
  it('removes paths, URLs, emails, quoted text, ids and keys', () => {
    const cases: Array<[string, string]> = [
      ['ENOENT: no such file, open \'/Users/jane/Library/Application Support/Ole/settings.json\'', 'ENOENT: no such file, open <q>'],
      ['ENOENT: no such file /Users/jane/Ole/x.json', 'ENOENT: no such file <path>'],
      ['cannot read C:\\Users\\jane\\ole.db', 'cannot read <path>'],
      ['fetch https://crm.example.com/api?token=abc failed', 'fetch <url> failed'],
      ['invite for jane.doe@example.com expired', 'invite for <email> expired'],
      ['the model said "we should close the deal by Friday"', 'the model said <q>'],
      ['bad JSON “acme pricing”', 'bad JSON <q>'],
      ['meeting 3f2b8c1e-1d2a-4b5c-9e8f-0123456789ab gone', 'meeting <id> gone'],
      ['key sk-proj-abc123def456ghi789 rejected', 'key <id> rejected'],
      ['host api.acme.io unreachable', 'host <host> unreachable'],
      ["couldn't save, it's locked", "couldn't save, it's locked"],
      ['read and/or write failed', 'read and/or write failed'],
      ['  many\n\nlines\there  ', 'many lines here'],
    ]
    for (const [input, out] of cases) expect(scrubMessage(input)).toBe(out)
  })

  it('caps the message at 200 characters', () => {
    expect(scrubMessage('word '.repeat(100))).toHaveLength(200)
    expect(errorEvent('uncaught', new Error('x '.repeat(300))).properties.message.length).toBeLessThanOrEqual(200)
  })

  it('error class: the error\'s plain name, else Error', () => {
    expect(errorClass(new TypeError('x'))).toBe('TypeError')
    class LockedDatabaseError extends Error { name = 'LockedDatabaseError' }
    expect(errorClass(new LockedDatabaseError())).toBe('LockedDatabaseError')
    expect(errorClass(Object.assign(new Error(), { name: 'has spaces /x' }))).toBe('Error')
    expect(errorClass('a string')).toBe('string')
    expect(errorClass(undefined)).toBe('undefined')
  })

  it('a warning sends Ole\'s own words, never the error\'s message', () => {
    const e = errorEvent('warn', new Error('jane@example.com said "the secret"'), 'saving the call summary failed')
    expect(e.properties).toEqual({ source: 'warn', error_class: 'Error', message: 'saving the call summary failed' })
    expect(() => validateUsage(e as never)).not.toThrow()
  })
})

describe('usage stats: the opt-in on screen', () => {
  const api = { usageStatus: vi.fn(), setUsage: vi.fn() }
  it('the first run\'s checkbox starts unticked', () => {
    const html = renderToStaticMarkup(createElement(UsageOptIn, { api, initial: { available: true, on: false, asked: false, recent: [] } }))
    expect(html).toContain(USAGE_LABEL)
    expect(html).toMatch(/<input data-testid="ole-usage-optin" type="checkbox"\/>/)
    expect(html).not.toContain('checked')
  })
  it('without a key in the build, neither the checkbox nor the Settings section shows', () => {
    const none = { available: false, on: false, asked: false, recent: [] }
    expect(renderToStaticMarkup(createElement(UsageOptIn, { api, initial: none }))).toBe('')
    expect(renderToStaticMarkup(createElement(OleUsageStats, { api, initial: none }))).toBe('')
    // and before main has answered
    expect(renderToStaticMarkup(createElement(UsageOptIn, { api: undefined }))).toBe('')
  })
  it('Settings: the switch off, and no payload list until it is on', () => {
    const html = renderToStaticMarkup(createElement(OleUsageStats, { api, initial: { available: true, on: false, asked: false, recent: [] } }))
    expect(html).toContain('Privacy')
    expect(html).toMatch(/data-testid="ole-usage-switch"[^>]*aria-checked="false"/)
    expect(html).toContain('Never transcripts, titles, names, emails, notes, or anything from your MCP servers.')
    expect(html).not.toContain('See what')
  })
  it('Settings when on: See what\'s sent lists the payloads as sent', () => {
    const sent: SentEvent = { event: 'app_started', distinct_id: 'id-1', timestamp: '2026-12-14T12:00:00.000Z', properties: { arch: 'arm64', $ip: null } }
    const html = renderToStaticMarkup(createElement(OleUsageStats, { api, initial: { available: true, on: true, asked: false, recent: [sent] } }))
    expect(html).toMatch(/aria-checked="true"/)
    expect(html).toContain('See what&#x27;s sent')
    expect(html).toContain('&quot;distinct_id&quot;: &quot;id-1&quot;')
    expect(renderToStaticMarkup(createElement(OleUsageStats, { api, initial: { available: true, on: true, asked: false, recent: [] } }))).toContain('Nothing sent yet.')
  })
})

describe('usage stats: first-run steps', () => {
  it('names the screen on now', () => {
    expect(usageStepOf('intro', undefined)).toBe('welcome')
    expect(usageStepOf('openai', undefined)).toBe('openai')
    expect(usageStepOf('servers', 'calendar')).toBe('servers')
    expect(usageStepOf('steps', 'record')).toBe('record')
    expect(usageStepOf('granola', undefined)).toBeNull()
    expect(usageStepOf('progress', undefined)).toBeNull()
  })
  it('done when what the screen sets up is set up, else skipped', async () => {
    const api = {
      secretStatus: async () => ({ openai: { set: true } }), getServers: async () => [], googleStatus: async () => ({ state: 'disconnected' }),
      permissions: async () => ({ mic: 'granted', systemAudio: 'denied', calendar: 'granted', notifications: 'granted', accessibility: 'unknown' }),
    }
    expect(await stepOutcome('welcome', api)).toBe('done')
    expect(await stepOutcome('openai', api)).toBe('done')
    expect(await stepOutcome('servers', api)).toBe('skipped')
    expect(await stepOutcome('calendar', api)).toBe('done')
    expect(await stepOutcome('record', api)).toBe('skipped')
    expect(await stepOutcome('notifications', api)).toBe('done')
    expect(await stepOutcome('accessibility', api)).toBe('skipped')
    expect(await stepOutcome('calendar', { ...api, permissions: async () => { throw new Error('x') } })).toBe('skipped')
  })
})

describe('the release build without a PostHog key', () => {
  const env = resolve(__dirname, '../../scripts/ole-build-env.sh')
  const stub = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'ole-security-'))
    writeFileSync(join(dir, 'security'), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, 'security'), 0o755)
    return dir
  }
  const run = (bin: string) => spawnSync('/bin/sh', ['-c', `set -e; . "${env}"; echo "key=[$OLE_POSTHOG_KEY]"; sh -c 'test "\${OLE_POSTHOG_KEY+set}" = set && echo exported'`],
    { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmpdir() }, encoding: 'utf8' })

  it.skipIf(process.platform === 'win32')('a missing key warns once and the build goes on with stats off', () => {
    const r = run(stub('exit 44'))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('key=[]')
    expect(r.stdout).toContain('exported')
    expect(r.stderr).toMatch(/warning: no "ole-posthog" key in the login keychain; building without usage stats/)
  })

  it.skipIf(process.platform === 'win32')('a key in the keychain is exported for the build and never printed', () => {
    const r = spawnSync('/bin/sh', ['-c', `set -e; . "${env}"; sh -c 'test "$OLE_POSTHOG_KEY" = phc_from_keychain && echo baked'`],
      { env: { PATH: `${stub('case "$*" in *ole-posthog*-a\\ ole*) echo phc_from_keychain ;; *) echo other ;; esac')}:/usr/bin:/bin`, HOME: tmpdir() }, encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('baked')
    expect(r.stdout + r.stderr).not.toContain('phc_from_keychain')
  })

  it('ole-release.sh reads the keys through it before building', () => {
    const release = readFileSync(resolve(__dirname, '../../scripts/ole-release.sh'), 'utf8')
    expect(release.indexOf('. scripts/ole-build-env.sh')).toBeGreaterThan(0)
    expect(release.indexOf('. scripts/ole-build-env.sh')).toBeLessThan(release.indexOf('sh scripts/release-mac.sh'))
    expect(readFileSync(env, 'utf8')).toContain('security find-generic-password -s ole-posthog -a ole -w')
  })

  it('the build bakes the key from OLE_POSTHOG_KEY only, empty when unset', () => {
    expect(readFileSync(resolve(__dirname, '../../electron.vite.config.ts'), 'utf8')).toMatch(/__OLE_POSTHOG_KEY__: JSON\.stringify\(\(process\.env\.OLE_POSTHOG_KEY \?\? ''\)\.trim\(\)\)/)
  })
})
