import { expect, test, type Page } from '@playwright/test'
import { CARD_TEXT, CHAT, DEAL, docsServerSettings, fakeServerSettings, launchOle, NUTSHELL, record, startFakeServer, SUMMARY_TEXT } from './oleFakes'

// Ole (#180, #198): during a call the chat panel's Right now shows the cards the model returns for the fake call's
// lines (src/main/asr/fake.ts); after the call the notes come from the same fake model.
test('@everywhere a recording call shows Right now cards from the model, and its notes are written after Stop', async () => {
  const server = await startFakeServer()
  const { app, page } = await launchOle({ settings: fakeServerSettings(server), server })
  try {
    await record(page)
    const now = page.getByTestId('ole-now').first()
    await expect(now).toBeVisible({ timeout: 20_000 })
    await expect(now).toContainText('Right now')
    const card = page.getByTestId('ole-card').filter({ hasText: CARD_TEXT }).first()
    await expect(card).toBeVisible({ timeout: 30_000 })
    await expect(card).toHaveAttribute('data-kind', 'say')
    await expect(card.getByTestId('ole-card-kind')).toHaveText('Worth saying')
    await expect(card.getByTestId('ole-bullet-source')).toContainText('Fake CRM')
    // the live requests asked for JSON, and carried the call's own words
    const live = server.requests.find((r) => r.path === '/v1/chat/completions' && (r.body as { response_format?: { type?: string } })?.response_format?.type === 'json_object')
    expect(JSON.stringify(live?.body)).toContain('The site goes live on Tuesday')
    await page.getByTestId('note-stop').click()
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
    await expect(page.getByTestId('note-enhanced-editor')).toContainText(SUMMARY_TEXT.split(';')[0])
  } finally { await app.close(); await server.close() }
})

/** records, from now on, each element that shows a new-item mark: the dot (by its item's test id) and the fresh highlight */
const watchMarks = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __marks: string[] }
  w.__marks = []
  const note = (el: Element) => {
    const item = el.closest('[data-testid]:not([data-testid=ole-new-dot])')?.getAttribute('data-testid') ?? '?'
    if (el.getAttribute('data-testid') === 'ole-new-dot') w.__marks.push(`dot:${item}`)
    if (el.getAttribute('data-new-item') === 'fresh') w.__marks.push(`fresh:${el.getAttribute('data-testid')}`)
  }
  new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'attributes') note(m.target as Element)
      for (const n of m.addedNodes) if (n instanceof Element) { note(n); n.querySelectorAll('[data-testid=ole-new-dot],[data-new-item]').forEach(note) }
    }
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-new-item'] })
})
const marks = (page: Page) => page.evaluate(() => (window as unknown as { __marks: string[] }).__marks)

/**
 * Whether Ole's window counts as looked at: the test window may or may not have the OS focus, so the renderer's
 * document.hasFocus and visibilityState are set here and a focus or blur event tells the marks
 */
const setLooking = (page: Page, on: boolean) => page.evaluate(v => {
  Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => v })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  window.dispatchEvent(new Event(v ? 'focus' : 'blur'))
}, on)

/** the least time a new item keeps its dot here: MIN_UNSEEN_MS is 30 s, shortened in fake mode so the spec need not wait */
const MIN_UNSEEN_TEST_MS = 10_000

// Ole 0.1.6: a card or a Live tab item that arrives during the call gets a fading highlight and a dot. Beside the call,
// the window visible but not focused, the dots stay and the headers count them; once Ole has focus the items on
// screen are seen about a second after their minimum (MIN_UNSEEN_MS, shortened here); a focused window keeps a new
// card's dot until then; scrolled down, Right now says how many new cards wait above.
test('@everywhere new cards and new Live tab items are marked, kept while Ole is not focused, and clear once it is', async () => {
  test.setTimeout(150_000)
  const server = await startFakeServer({ manyCards: true, nutshell: true })
  server.cardTurns = 1
  // the running record and the topics update every 2 s, so the 15 s fake call fills the Live tab
  const { app, page } = await launchOle({ settings: fakeServerSettings(server), server, env: { OLE_FAKE_RECORD_EVERY_MS: '2000' } })
  try {
    const win = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.id)
    await app.evaluate(({ BrowserWindow }, i) => { BrowserWindow.fromId(i)?.setSize(900, 760) }, win)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(900)
    const toggle = page.locator('#home-agenda-toggle')
    if (await toggle.count() && (await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click()
    // the window sits beside the call: on screen, not focused
    await setLooking(page, false)
    await page.evaluate(ms => { (window as unknown as { __oleMinUnseenMs: number }).__oleMinUnseenMs = ms }, MIN_UNSEEN_TEST_MS)
    await record(page)
    // the pointer off the items, so no hover marks one seen
    await page.mouse.move(1, 1)
    await expect(page.getByTestId('ole-nutshell')).toBeVisible({ timeout: 20_000 })
    await watchMarks(page)
    expect(await page.evaluate(() => document.hasFocus())).toBe(false)
    // a narrow note: the cards sit in the dock under the Live tab, which scrolls after three of them
    const column = page.getByTestId('ole-ask-dock')
    await expect(column).toBeVisible({ timeout: 20_000 })

    // the first cards arrive after the panel rendered: each is new and marked (the next turn waits)
    await expect.poll(() => column.getByTestId('ole-card').count(), { timeout: 60_000 }).toBeGreaterThanOrEqual(3)
    await expect.poll(async () => (await marks(page)).filter(m => m === 'dot:ole-card').length).toBeGreaterThanOrEqual(1)
    expect(await marks(page)).toContain('fresh:ole-card')
    const top = column.getByTestId('ole-card').first()
    await expect(top.getByTestId('ole-new-dot')).toHaveCount(1)

    // a new topic and record items on the Live tab: marked the same way, the tile's header counts them
    const topic = page.getByTestId('ole-nutshell-topic').filter({ hasText: NUTSHELL.topic })
    await expect(topic).toBeVisible({ timeout: 60_000 })
    await expect(page.getByTestId('ole-nutshell-statement').filter({ hasText: NUTSHELL.statement })).toBeVisible({ timeout: 30_000 })
    await expect.poll(async () => (await marks(page)).filter(m => m === 'dot:ole-nutshell-topic').length).toBeGreaterThanOrEqual(1)
    expect(await marks(page)).toEqual(expect.arrayContaining(['fresh:ole-nutshell-topic', 'fresh:ole-nutshell-statement', 'dot:ole-nutshell-statement']))
    // seconds on screen in a window that is not focused: every dot is still there, and the headers count them
    await topic.scrollIntoViewIfNeeded()
    await expect(page.getByTestId('ole-nutshell-topics-new')).toHaveText(/^\d+ new$/)
    await expect(topic.getByTestId('ole-new-dot')).toHaveCount(1)
    await expect(top.getByTestId('ole-new-dot')).toHaveCount(1)

    // the person comes back to Ole: what is on screen is seen about a second after its minimum
    await setLooking(page, true)
    await expect(topic.getByTestId('ole-new-dot')).toHaveCount(0, { timeout: MIN_UNSEEN_TEST_MS + 10_000 })
    await expect(page.getByTestId('ole-nutshell-topics-new')).toHaveCount(0)
    await expect(top.getByTestId('ole-new-dot')).toHaveCount(0, { timeout: MIN_UNSEEN_TEST_MS + 10_000 })
    await expect(page.getByTestId('ole-now-new')).toHaveCount(0)

    // Right now (the dock) scrolled down: new cards land above, the header says so, and clicking it goes back to the top
    const list = page.getByTestId('ole-ask-above')
    await expect.poll(() => list.evaluate(el => el.scrollHeight > el.clientHeight + 1)).toBe(true)
    await list.evaluate(el => el.scrollTo(0, el.scrollHeight))
    const before = await column.getByTestId('ole-card').count()
    server.releaseCards()
    await expect.poll(() => column.getByTestId('ole-card').count(), { timeout: 60_000 }).toBeGreaterThan(before)
    const chip = page.getByTestId('ole-now-new')
    await expect(chip).toBeVisible()
    await expect(chip).toHaveText(/^\d+ new$/)
    await chip.click()
    await expect.poll(() => list.evaluate(el => el.scrollTop), { timeout: 5_000 }).toBeLessThan(5)
    await expect(chip).toHaveCount(0, { timeout: 10_000 })
    // on screen in a focused window, the new card keeps its dot for its minimum, then it clears
    const newest = column.getByTestId('ole-card').first().getByTestId('ole-new-dot')
    await expect(newest).toHaveCount(1)
    await page.waitForTimeout(1_500)
    await expect(newest).toHaveCount(1)
    await expect(newest).toHaveCount(0, { timeout: MIN_UNSEEN_TEST_MS + 10_000 })
  } finally { await app.close(); await server.close() }
})

type Sent = { method?: string; params?: { name?: string; arguments?: { query?: string } }; messages?: Array<{ role: string; content?: unknown }> }

// Ole 0.1.8: the call's chat is one conversation. A follow-up that leans on the first answer ("does the gateway support
// that?") is rewritten from the chat before any lookup, so the docs search asks for what it means, and the model gets
// the first question and its answer as chat turns before the new question.
test('@everywhere a follow-up in the chat carries the conversation: its docs search uses what the first answer said', async () => {
  const server = await startFakeServer({ chat: true })
  const { app, page } = await launchOle({ settings: docsServerSettings(server), server })
  try {
    await record(page)
    const mcp = () => server.requests.filter((r) => r.path === '/docs-mcp').map((r) => r.body as Sent)
    // the docs server's tools are loaded, so the chat can look things up
    await expect.poll(() => mcp().some((b) => b?.method === 'tools/list'), { timeout: 30_000 }).toBe(true)
    const input = page.getByTestId('ole-ask-input').first()
    await expect(input).toBeEnabled({ timeout: 20_000 })
    await input.fill(CHAT.first)
    await input.press('Enter')
    await expect(page.getByTestId('ole-answer').filter({ hasText: CHAT.firstAnswer }).first()).toBeVisible({ timeout: 30_000 })
    const searches = () => mcp().filter((b) => b?.method === 'tools/call' && b.params?.name === 'search_docs').map((b) => b.params?.arguments?.query ?? '')
    expect(searches()).toEqual([])

    await input.fill(CHAT.second)
    await input.press('Enter')
    await expect(page.getByTestId('ole-answer').filter({ hasText: CHAT.secondAnswer }).first()).toBeVisible({ timeout: 30_000 })
    // the docs were searched for budgets and managed API access, not for "that"
    expect(searches()).toHaveLength(1)
    expect(searches()[0]).toContain('budget')
    expect(searches()[0]).toContain('API access')
    // the second answer's request: the first question and its answer as turns, then the question as asked
    const chats = server.requests.filter((r) => r.path === '/v1/chat/completions').map((r) => r.body as Sent)
    const system = (b: Sent) => String(b.messages?.[0]?.content ?? '')
    expect(chats.filter((b) => system(b).startsWith('You rewrite the latest question'))).toHaveLength(1)
    const asks = chats.filter((b) => system(b).startsWith('You answer a question the user typed'))
    const second = asks.at(-1)!
    expect(second.messages?.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(second.messages?.[1]?.content).toBe(CHAT.first)
    expect(String(second.messages?.[2]?.content)).toContain(CHAT.firstAnswer)
    expect(String(second.messages?.[3]?.content)).toContain(`Question: ${CHAT.second}`)
    expect(String(second.messages?.[3]?.content)).toContain(CHAT.docs)
  } finally { await app.close(); await server.close() }
})

// Ole (0.1.8): Ask outside calls follows Live to the Custom server and runs the tool-calling agent there, with the
// MCP servers beside the meetings: a deal size the meetings never mention comes from the fake CRM, with its source
test('@everywhere Ask outside calls looks up the MCP server: the deal size comes back with the amount and its source', async () => {
  const server = await startFakeServer({ deal: true })
  const { app, page } = await launchOle({ settings: fakeServerSettings(server), server })
  try {
    await page.getByTestId('nav-chat').click()
    const input = page.getByTestId('chat-page-input')
    await input.fill(DEAL.question)
    await input.press('Enter')
    const turn = page.getByTestId('chat-page-turn')
    await expect(turn).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
    const answer = page.getByTestId('chat-page-answer')
    await expect(answer).toContainText(DEAL.amount)
    await expect(answer).toContainText('Source: get opportunities from Fake CRM')
    await expect(answer).toContainText(DEAL.link)
    await expect(answer).not.toContainText("couldn't find")
    await expect(answer).not.toContainText('[S1]')
    // the footer says what was searched: the meetings and the server that answered
    await expect(page.getByTestId('chat-answer-scope')).toHaveText('Searched meetings and Fake CRM')
    // the CRM was asked through MCP, for the account the agent named
    const calls = server.requests.filter((r) => r.path === '/mcp').map((r) => r.body as Sent).filter((b) => b?.method === 'tools/call' && b.params?.name === 'get_opportunities')
    expect(calls).toHaveLength(1)
    expect(calls[0].params?.arguments).toEqual({ account: 'Example Corp' })
    // the agent's requests offered the meetings search and the CRM together, with reasoning off as with any tools
    const agent = server.requests.filter((r) => r.path === '/v1/chat/completions').map((r) => r.body as { tools?: Array<{ function: { name: string } }>; reasoning_effort?: string; messages?: Array<{ content?: unknown }> })
      .filter((b) => String(b.messages?.[0]?.content ?? '').includes('server_result'))
    expect(agent.length).toBeGreaterThanOrEqual(2)
    expect(agent[0].tools?.map((t) => t.function.name)).toEqual(expect.arrayContaining(['search_words', DEAL.tool]))
    expect(agent[0].reasoning_effort).toBe('none')
  } finally { await app.close(); await server.close() }
})
