// Ole: the Custom server's key from a command (core/keyCommand.ts, core/providerKeys.ts): argv without a shell, the
// timeout, refresh by a JWT's exp or by interval, one run at a time, one refresh and retry on a 401 or 403, and the key
// kept out of logs, usage stats and status text.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  cleanCommand, commandEnv, createKeyCommand, jwtExpMs, KEY_COMMAND_FAILED, KeyCommandError, parseCommand, runCommand, stderrLine, type RunCommand,
} from '../../src/main/ole/core/keyCommand'
import { createProviderKeys } from '../../src/main/ole/core/providerKeys'
import { KEY_REFUSED_401, KEY_REFUSED_403, openaiChat, openaiText } from '../../src/main/ole/core/openai'
import { listOpenAIModels, testOpenAI } from '../../src/main/ole/core/openaiTest'
import { providersOf, setProviders } from '../../src/main/ole/core/providers'
import { providerHandlers } from '../../src/main/ole/core/settingsHandlers'
import { callEnded } from '../../src/main/ole/core/usage'
import { errorForLog } from '../../src/main/ole/core/logSafe'
import type { OleSettings, SecretStore, SettingsStore } from '../../src/main/ole/core/host'
import { KeyCommandRows, keyStatusLine, keyTestText } from '../../src/renderer/src/ole/OleSettings'

const BASE = 'https://gateway.example.com/v1'
const memorySettings = (s: OleSettings = {}): SettingsStore => ({ get: () => s, patch: (p) => (s = { ...s, ...p }) })
const noSecrets: SecretStore = { read: () => null, write: () => {}, remove: () => {} }
const commandSettings = (extra: OleSettings = {}) => memorySettings({ oleAssistant: 'custom', oleCustomBaseUrl: BASE, oleCustomKeySource: 'command', oleCustomKeyCommand: '~/bin/helper credential --client-id ole', ...extra })
const jwt = (exp: number) => ['eyJhbGciOiJub25lIn0', Buffer.from(JSON.stringify({ exp })).toString('base64url'), 'c2ln'].join('.')
const ok = () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] }), { status: 200 })
const msgs = [{ role: 'user' as const, content: 'q' }]
const authOf = (init?: RequestInit) => (init?.headers as Record<string, string> | undefined)?.Authorization

afterEach(() => { vi.restoreAllMocks() })

describe('parseCommand: argv, no shell', () => {
  it('splits on spaces and keeps quoted spaces', () => {
    expect(parseCommand('/usr/local/bin/helper credential --client-id ole', '/home/me')).toEqual(['/usr/local/bin/helper', 'credential', '--client-id', 'ole'])
    expect(parseCommand(`"/Applications/My Tool/helper" 'a b' "c \\"d\\""   e`, '/h')).toEqual(['/Applications/My Tool/helper', 'a b', 'c "d"', 'e'])
    expect(parseCommand('helper --name=a\\ b', '/h')).toEqual(['helper', '--name=a b'])
  })
  it('expands a leading ~ only when unquoted, at the start of a word', () => {
    expect(parseCommand('~/.local/bin/helper credential ~ ~/x a~b', '/Users/me')).toEqual(['/Users/me/.local/bin/helper', 'credential', '/Users/me', '/Users/me/x', 'a~b'])
    expect(parseCommand(`'~/x' "~/y" ~other`, '/Users/me')).toEqual(['~/x', '~/y', '~other'])
  })
  it('shell characters stay literal arguments: no injection', () => {
    expect(parseCommand('helper token ; rm -rf / && echo $HOME `id` | cat > out', '/h')).toEqual(['helper', 'token', ';', 'rm', '-rf', '/', '&&', 'echo', '$HOME', '`id`', '|', 'cat', '>', 'out'])
    expect(parseCommand(`helper '; rm -rf ~'`, '/h')).toEqual(['helper', '; rm -rf ~'])
  })
  it('keeps a Windows path and refuses an unclosed quote or an empty command', () => {
    expect(parseCommand('C:\\Tools\\helper.exe token', '/h')).toEqual(['C:\\Tools\\helper.exe', 'token'])
    expect(() => parseCommand(`helper 'oops`, '/h')).toThrow('not closed')
    expect(() => parseCommand('   ', '/h')).toThrow('empty')
    expect(cleanCommand(`helper "oops`)).toBeNull()
    expect(cleanCommand('a\nb')).toBeNull()
    expect(cleanCommand('  helper token  ')).toBe('helper token')
  })
  it('a real run gets the arguments as given: the shell text never runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ole-argv-'))
    const marker = join(dir, 'ran')
    const script = join(dir, 'args.cjs')
    writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const argv = parseCommand(`'${process.execPath}' '${script}' token ; touch '${marker}' '$(touch ${marker})'`, '/h')
    const r = await runCommand(argv, { timeoutMs: 10_000, maxBytes: 65536, env: commandEnv() })
    expect(JSON.parse(r.stdout)).toEqual(['token', ';', 'touch', marker, `$(touch ${marker})`])
    expect(() => readFileSync(marker)).toThrow()
  })
  it("the command's environment is the person's own, without the app's variables", () => {
    expect(commandEnv({ PATH: '/bin', HOME: '/h', ELECTRON_RUN_AS_NODE: '1', YOGURT_FAKE: '1', OLE_X: '1', NODE_OPTIONS: '--x' })).toEqual({ PATH: '/bin', HOME: '/h' })
  })
})

describe('running the command', () => {
  it('stops a command that hangs after the timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ole-hang-'))
    const script = join(dir, 'hang.cjs')
    writeFileSync(script, 'setTimeout(() => {}, 60000)')
    const logs: string[] = []
    const cmd = createKeyCommand({ timeoutMs: 300, log: l => logs.push(l) })
    const started = Date.now()
    await expect(cmd.get(`'${process.execPath}' '${script}'`)).rejects.toThrow(`${KEY_COMMAND_FAILED}: it timed out after 0 s`)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(cmd.status()).toMatchObject({ state: 'failed' })
    expect(logs[0]).toMatch(/^ole key command: failed, it timed out/)
  })
  it('a missing program, a non-zero exit, empty output and more than a key are failures with a clear reason', async () => {
    const fail = async (run: RunCommand) => { try { await createKeyCommand({ run, log: () => {} }).get('helper') } catch (e) { return (e as Error).message } }
    expect(await fail(async () => ({ stdout: '  \n', stderr: '' }))).toBe(`${KEY_COMMAND_FAILED}: it printed nothing`)
    expect(await fail(async () => ({ stdout: 'warning: x\ntoken', stderr: '' }))).toMatch(/printed more than a key/)
    expect(await new Promise<string>(r => createKeyCommand({ log: () => {} }).get('/no/such/helper-ole-test').catch((e: Error) => r(e.message)))).toBe(`${KEY_COMMAND_FAILED}: the program was not found`)
    const dir = mkdtempSync(join(tmpdir(), 'ole-exit-'))
    writeFileSync(join(dir, 'exit.cjs'), 'process.stderr.write("not signed in\\n"); process.exit(3)')
    const logs: string[] = []
    await expect(createKeyCommand({ log: l => logs.push(l) }).get(`'${process.execPath}' '${join(dir, 'exit.cjs')}'`)).rejects.toThrow(`${KEY_COMMAND_FAILED}: it exited with code 3`)
    expect(logs).toEqual(['ole key command: failed, it exited with code 3; stderr: not signed in'])
  })
  it('trims the output and caches the key until it is due', async () => {
    let now = 1_000_000, n = 0
    const run = vi.fn<RunCommand>(async () => ({ stdout: `tok-${++n}\n`, stderr: '' }))
    const cmd = createKeyCommand({ run, now: () => now, log: () => {} })
    expect(await cmd.get('helper', 60)).toBe('tok-1')
    now += 59_000
    expect(await cmd.get('helper', 60)).toBe('tok-1')
    now += 1_000
    expect(await cmd.get('helper', 60)).toBe('tok-2')
    expect(run).toHaveBeenCalledTimes(2)
    // a different command is a different key
    expect(await cmd.get('other', 60)).toBe('tok-3')
  })
  it('a JWT is fetched again 60 s before its exp, whatever the interval', async () => {
    let now = 1_700_000_000_000
    const exp = now / 1000 + 300
    const run = vi.fn<RunCommand>(async () => ({ stdout: jwt(exp), stderr: '' }))
    const cmd = createKeyCommand({ run, now: () => now, log: () => {} })
    expect(jwtExpMs(jwt(exp))).toBe(exp * 1000)
    expect(jwtExpMs('not.a-jwt')).toBeNull()
    expect(jwtExpMs('abc')).toBeNull()
    await cmd.get('helper', 10)
    now += 30_000 // past the 10 s interval: a JWT ignores it
    await cmd.get('helper', 10)
    expect(run).toHaveBeenCalledTimes(1)
    now += 209_000 // 239 s in: still more than 60 s left
    await cmd.get('helper', 10)
    expect(run).toHaveBeenCalledTimes(1)
    now += 1_000 // 240 s in: 60 s before exp
    await cmd.get('helper', 10)
    expect(run).toHaveBeenCalledTimes(2)
    expect(cmd.status()).toMatchObject({ state: 'ok', expiresAt: exp * 1000 })
  })
  it('one run at a time: concurrent callers share it', async () => {
    let release!: () => void
    const run = vi.fn<RunCommand>(() => new Promise(r => { release = () => r({ stdout: 'shared', stderr: '' }) }))
    const cmd = createKeyCommand({ run, log: () => {} })
    const all = Promise.all([cmd.get('helper'), cmd.get('helper'), cmd.refresh('helper'), cmd.get('helper')])
    await Promise.resolve()
    release()
    expect(await all).toEqual(['shared', 'shared', 'shared', 'shared'])
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('a failure is not run again for a few seconds; a refresh after it does run', async () => {
    let now = 0
    const run = vi.fn<RunCommand>(async () => { throw new Error('x') })
    const cmd = createKeyCommand({ run, now: () => now, log: () => {} })
    await expect(cmd.get('helper')).rejects.toThrow(KEY_COMMAND_FAILED)
    await expect(cmd.get('helper')).rejects.toThrow(KEY_COMMAND_FAILED)
    expect(run).toHaveBeenCalledTimes(1)
    now += 10_000
    await expect(cmd.get('helper')).rejects.toThrow(KEY_COMMAND_FAILED)
    expect(run).toHaveBeenCalledTimes(2)
  })
})

describe('the key never shows', () => {
  const TOKEN = 'sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  it('not in the log, the status, the Test result or an error line', async () => {
    const logs: string[] = []
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cmd = createKeyCommand({ run: async () => ({ stdout: TOKEN, stderr: `issued ${TOKEN} for ole\n` }), log: l => logs.push(l) })
    const t = await cmd.test('helper')
    expect(t).toEqual({ ok: true, length: TOKEN.length })
    expect(keyTestText(t)).toBe(`Got a key (${TOKEN.length} characters)`)
    const everything = JSON.stringify([logs, cmd.status(), t, info.mock.calls, warn.mock.calls, errorForLog(new KeyCommandError('it printed nothing'))])
    expect(everything).not.toContain(TOKEN)
    expect(everything).not.toContain('ABCDEFGHIJKLMNOP')
    expect(logs[0]).toMatch(/^ole key command: got a key \(44 chars\) in [\d.]+s, next run in 60s; stderr: issued \[key\] for ole$/)
    expect(stderrLine('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc printed')).toBe('token [redacted] printed')
  })
  it('not in the usage payload, which never names the command either', () => {
    const providers = providersOf({ oleAssistant: 'custom', oleCustomBaseUrl: BASE, oleCustomKeySource: 'command', oleCustomKeyCommand: '~/bin/helper credential --client-id ole' })
    const payload = JSON.stringify(callEnded({ durationMs: 60_000, bullets: [], timing: undefined, servers: 1, tools: 2, providers, firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'none' } as unknown as Parameters<typeof callEnded>[0]))
    expect(payload).not.toContain('helper')
    expect(payload).not.toContain('client-id')
    expect(payload).not.toContain(TOKEN)
  })
})

describe('requests carry the key and retry once', () => {
  it('a 401 gets a fresh key and exactly one retry; a second 401 is the server rejecting the key', async () => {
    let n = 0
    const run = vi.fn<RunCommand>(async () => ({ stdout: `tok-${++n}`, stderr: '' }))
    const keys = createProviderKeys({ settings: commandSettings(), secrets: noSecrets, command: createKeyCommand({ run, log: () => {} }) })
    const f = vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 }))
    await expect(openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: f })).rejects.toThrow(KEY_REFUSED_401)
    expect(f).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledTimes(2)
    expect(f.mock.calls.map(c => authOf(c[1]))).toEqual(['Bearer tok-1', 'Bearer tok-2'])
  })
  it('a 403 then a success: the retry carries the new key and Home has nothing to say', async () => {
    let n = 0
    const keys = createProviderKeys({ settings: commandSettings(), secrets: noSecrets, command: createKeyCommand({ run: async () => ({ stdout: `tok-${++n}`, stderr: '' }), log: () => {} }) })
    const f = vi.fn<typeof fetch>(async (_u, init) => authOf(init) === 'Bearer tok-2' ? ok() : new Response('{}', { status: 403 }))
    const m = await openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: f })
    expect(m.content).toBe('hi')
    expect(f).toHaveBeenCalledTimes(2)
    expect(keys.problem()).toBeNull()
  })
  it('a 403 that stays says the server refused the key and to check a VPN, on Home too', async () => {
    const keys = createProviderKeys({ settings: commandSettings(), secrets: noSecrets, command: createKeyCommand({ run: async () => ({ stdout: 'tok', stderr: '' }), log: () => {} }) })
    const seen: Array<string | null> = []
    keys.onChange(() => seen.push(keys.problem()))
    const f = vi.fn<typeof fetch>(async () => new Response('{}', { status: 403 }))
    await expect(openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: f })).rejects.toThrow(KEY_REFUSED_403)
    expect(KEY_REFUSED_403).toBe("The server refused the key (403). If it needs a VPN, check that you're connected.")
    expect(f).toHaveBeenCalledTimes(2)
    // Home adds its own full stop
    expect(keys.problem()).toBe(KEY_REFUSED_403.replace(/\.$/, ''))
    expect(keys.problemOf('prepare')).toBe(KEY_REFUSED_403)
    expect(seen).toContain(KEY_REFUSED_403.replace(/\.$/, ''))
    // the next success clears it
    await openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: async () => ok() })
    expect(keys.problem()).toBeNull()
  })
  it('a request with tools sends reasoning_effort none, on the retry too (gateways in front of these models require it with tools)', async () => {
    let n = 0
    const keys = createProviderKeys({ settings: commandSettings(), secrets: noSecrets, command: createKeyCommand({ run: async () => ({ stdout: `tok-${++n}`, stderr: '' }), log: () => {} }) })
    const bodies: Array<Record<string, unknown>> = []
    const f = vi.fn<typeof fetch>(async (_u, init) => { bodies.push(JSON.parse(String(init?.body))); return bodies.length === 1 ? new Response('{}', { status: 401 }) : ok() })
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }]
    await openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, tools, fetch: f })
    expect(bodies.map(b => b.reasoning_effort)).toEqual(['none', 'none'])
  })
  it('a saved key is never retried (asking again gives the same key)', async () => {
    const keys = createProviderKeys({ settings: memorySettings({ oleAssistant: 'custom', oleCustomBaseUrl: BASE }), secrets: { ...noSecrets, read: (n) => n === 'custom' ? 'saved-key' : null } })
    const f = vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 }))
    await expect(openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: f })).rejects.toThrow(KEY_REFUSED_401)
    expect(f).toHaveBeenCalledTimes(1)
    expect(authOf(f.mock.calls[0][1])).toBe('Bearer saved-key')
  })
  it('streamed text (the notes), the model list and Test use the same key and retry', async () => {
    let n = 0
    const keys = createProviderKeys({ settings: commandSettings(), secrets: noSecrets, command: createKeyCommand({ run: async () => ({ stdout: `tok-${++n}`, stderr: '' }), log: () => {} }) })
    const sse = () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'notes' } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const fresh = (good: () => Response) => vi.fn<typeof fetch>(async (_u, init) => authOf(init) === `Bearer tok-${n}` && n % 2 === 0 ? good() : new Response('{}', { status: 401 }))
    const t1 = fresh(sse)
    expect(await openaiText({ key: '', auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: t1, onToken: () => {} })).toBe('notes')
    expect(t1.mock.calls.map(c => authOf(c[1]))).toEqual(['Bearer tok-1', 'Bearer tok-2'])
    const list = () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 })
    keys.forget()
    const t2 = fresh(list)
    expect((await listOpenAIModels({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, fetch: t2 })).chat).toEqual(['m'])
    expect(t2).toHaveBeenCalledTimes(2)
    keys.forget()
    const t3 = fresh(list)
    expect((await testOpenAI({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, chatModel: 'm', transcribeModel: '', fetch: t3 })).ok).toBe(true)
    expect(t3).toHaveBeenCalledTimes(2)
  })
  it('a command that fails makes the provider unavailable with a clear status, in Settings, on Home and in Test', async () => {
    const keys = createProviderKeys({ settings: commandSettings(), secrets: noSecrets, command: createKeyCommand({ run: async () => ({ stdout: '', stderr: '' }), onStatus: () => {}, log: () => {} }) })
    const f = vi.fn<typeof fetch>()
    await expect(openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: f })).rejects.toThrow("Couldn't get a key from your command: it printed nothing")
    expect(f).not.toHaveBeenCalled()
    expect(keys.problem()).toBe("Couldn't get a key from your command: it printed nothing")
    expect(keyStatusLine({ ...keys.status('prepare'), problem: keys.problem() })).toBe("Couldn't get a key from your command: it printed nothing")
    expect(await testOpenAI({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, chatModel: '', transcribeModel: '', fetch: f })).toEqual({ ok: false, error: "Couldn't get a key from your command: it printed nothing" })
    // a connection with a saved key has nothing to say about a command
    expect(createProviderKeys({ settings: memorySettings({ oleAssistant: 'openai' }), secrets: noSecrets }).problem()).toBeNull()
    // Live and Notes are "Same as Prepare": their requests fail the same way, and Home says it once
    await expect(keys.auth('notes').get()).rejects.toThrow('it printed nothing')
  })
})

describe('a fake helper script', () => {
  it('each request carries the newest key the script printed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ole-helper-'))
    const counter = join(dir, 'n')
    const script = join(dir, 'helper.cjs')
    writeFileSync(script, `const fs = require('fs'); const f = process.argv[2]; let n = 0; try { n = Number(fs.readFileSync(f, 'utf8')) } catch {}; n++; fs.writeFileSync(f, String(n)); process.stdout.write('counter-token-' + n + '\\n')`)
    let now = 1_000_000
    const settings = commandSettings({ oleCustomKeyCommand: `'${process.execPath}' '${script}' '${counter}'`, oleCustomKeyRefreshSec: 30 })
    const keys = createProviderKeys({ settings, secrets: noSecrets, command: createKeyCommand({ now: () => now, log: () => {} }) })
    const seen: string[] = []
    const f = vi.fn<typeof fetch>(async (_u, init) => { seen.push(authOf(init) ?? ''); return seen.length === 4 ? new Response('{}', { status: 401 }) : ok() })
    const ask = () => openaiChat({ key: null, auth: keys.auth('prepare'), baseUrl: BASE, model: 'm', messages: msgs, fetch: f })
    await ask(); await ask()
    now += 30_000
    await ask()
    // the fourth request is refused: the fifth carries a key from a new run
    await ask()
    expect(seen).toEqual(['Bearer counter-token-1', 'Bearer counter-token-1', 'Bearer counter-token-2', 'Bearer counter-token-2', 'Bearer counter-token-3'])
    expect(readFileSync(counter, 'utf8')).toBe('3')
  })
})

describe('settings', () => {
  it('keep a command only when it splits into argv, and a refresh interval from 5 to 3600 seconds', () => {
    const store = memorySettings({ oleAssistant: 'custom', oleCustomBaseUrl: BASE })
    expect(providersOf(store.get()).sections.prepare).toMatchObject({ keySource: 'key', keyCommand: '', keyRefreshSec: 60 })
    setProviders(store, { sections: { prepare: { keySource: 'command', keyCommand: '  ~/.local/bin/helper credential --client-id ole ', keyRefreshSec: 120 } } })
    expect(providersOf(store.get()).sections.prepare).toMatchObject({ keySource: 'command', keyCommand: '~/.local/bin/helper credential --client-id ole', keyRefreshSec: 120 })
    setProviders(store, { sections: { prepare: { keyCommand: `helper 'unclosed`, keyRefreshSec: 2 } } })
    expect(providersOf(store.get()).sections.prepare).toMatchObject({ keyCommand: '~/.local/bin/helper credential --client-id ole', keyRefreshSec: 120 })
    setProviders(store, { sections: { prepare: { keySource: 'key', keyRefreshSec: 60 } } })
    expect(providersOf(store.get()).sections.prepare).toMatchObject({ keySource: 'key', keyRefreshSec: 60 })
    expect(providersOf({ oleAssistant: 'custom', oleCustomKeySource: 'shell' as 'command', oleCustomKeyRefreshSec: 1.5 }).sections.prepare).toMatchObject({ keySource: 'key', keyRefreshSec: 60 })
  })
  it("Settings' handlers: Test runs the command and shows only the length; switching the source forgets the key", async () => {
    const settings = commandSettings()
    let n = 0
    const keys = createProviderKeys({ settings, secrets: noSecrets, command: createKeyCommand({ run: async () => ({ stdout: `secret-token-${++n}`, stderr: '' }), log: () => {} }) })
    const h = providerHandlers({ settings, secrets: noSecrets, keys })
    const t = await h.sectionKeyTest('prepare')
    expect(t).toEqual({ ok: true, length: 'secret-token-1'.length })
    expect(JSON.stringify(h.sectionKeyStatus('live'))).not.toContain('secret-token')
    expect(h.sectionKeyStatus('live')).toMatchObject({ state: 'ok', problem: null })
    h.set({ sections: { prepare: { keySource: 'key' } } })
    expect(h.sectionKeyStatus('prepare')).toMatchObject({ state: 'idle' })
    expect(() => h.sectionKeyStatus('bogus')).toThrow('Invalid section')
  })
  it('Settings shows the source choice, the command, its Test and the refresh interval', () => {
    const html = renderToStaticMarkup(createElement(KeyCommandRows, { section: 'live', api: {}, config: { keyCommand: '~/.local/bin/helper credential --client-id ole', keyRefreshSec: 60 }, disabled: false, patch: () => {} }))
    expect(html).toContain('data-testid="ole-live-key-command"')
    expect(html).toContain('value="~/.local/bin/helper credential --client-id ole"')
    expect(html).toContain('data-testid="ole-live-key-test"')
    expect(html).toContain('data-testid="ole-live-key-refresh"')
    expect(keyTestText({ ok: true, length: 812, expiresInSec: 600 })).toBe('Got a key (812 characters, expires in 10 min)')
  })
})
