// Ole: the one chat box during a call (#185, after Ask #53, #122, #148). The person asks, takes notes and corrects
// Ole in one place; one model turn decides what a message is (core/chat.ts). The reply lists what was done, one line
// per action with Undo, then the answer, which names its source and links it when Ole has the link.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { X as PanelRightClose } from '../components/Icons'
import type { OleAnswer, OleChatAction } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { SourceName } from './OleBullets'
import { aboutPrefix, newAskRequestId, registerOleAskDock, shownAnswers, type ChatAbout } from './oleAskDock'
import { ASK_COLUMN_WIDTH, ASK_DOCK_MAX_HEIGHT, ASK_STRIP_WIDTH, readAskColumnCollapsed, writeAskColumnCollapsed } from './oleAskColumn'
import { appendQuickNote, withoutQuickNote } from './oleTabs'
import { scrollBehavior } from '../motion'

/** what the chat is for, under its heading (#185) */
export const OLE_ASK_LABEL = 'Ask, take notes, or correct Ole'
/** the chat box's placeholder and name (#185) */
export const OLE_CHAT_PLACEHOLDER = 'Chat with Ole about this call…'

/**
 * Where a note from the chat goes (#185): My notes, as `- [mm:ss] text`, the quick-note path. The note page passes its
 * own (the editor's save path and the recorder's clock); elsewhere storeNotes writes through the notes store with the
 * call time the session gave. add/remove say whether it worked.
 */
export type ChatNotes = { add(text: string, callMs: number): boolean | Promise<boolean>; remove(text: string): boolean | Promise<boolean> }

/** My notes through the notes store, for a chat shown away from the note page (Home's call panel) */
export function storeNotes(meetingId: string): ChatNotes {
  const write = async (change: (mine: string) => string | null) => {
    const notes = window.yogurt?.notes
    if (!notes) return false
    const v = await notes.get(meetingId)
    const md = v ? change(v.mine) : null
    if (md === null) return false
    return (await notes.setMine(meetingId, md, (v.saves?.mine?.revision ?? 0) + 1)).status === 'saved'
  }
  return {
    add: (text, callMs) => write(mine => appendQuickNote(mine, text, callMs)).catch(() => false),
    remove: text => write(mine => withoutQuickNote(mine, text)).catch(() => false),
  }
}

/** one action's line, with Undo while it can be taken back */
function ActionLine({ a, onUndo }: { a: OleChatAction; onUndo?: () => void }) {
  return <span data-testid="ole-chat-action" data-kind={a.kind} className="block text-[12px] leading-[17px]">
    {a.text}
    {a.undone ? <span data-testid="ole-chat-undone" className="text-muted"> · Undone</span>
      : onUndo && <> · <button data-testid="ole-chat-undo" className="text-action text-[12px]" onClick={onUndo}>Undo</button></>}
  </span>
}

function AnswerItem({ a, onUndo }: { a: OleAnswer; onUndo?: (a: OleAnswer, x: OleChatAction) => void }) {
  return <li data-testid="ole-answer" className="widget-preview-bubble text-[13px] leading-[18px]" dir="auto">
    <span className="block text-[11px] leading-[16px] text-[#B8B8C0]">{a.actions ? 'You' : 'Q'}: {a.question}</span>
    {a.actions?.map(x => <ActionLine key={x.id} a={x} onUndo={onUndo ? () => onUndo(a, x) : undefined} />)}
    {/* an answer's lines (talking points, a "Don't promise:" line, 0.1.8) keep their breaks */}
    {a.pending ? <span className="opacity-70">Looking…</span> : a.text && <span className="whitespace-pre-line">{a.text}</span>}
    {/* answered from local data while a source was slow (#198); answered again when it returns */}
    {a.slow && !a.pending && <span data-testid="ole-answer-slow" className="block text-[11px] leading-[16px] text-[#B8B8C0]">Source was slow: updating when it answers</span>}
    {a.source && <span className="block text-[11px] leading-[16px] text-[#B8B8C0]">
      <SourceName b={{ source: a.source, url: a.url }} /></span>}
  </li>
}

/** every answer, newest first: the Live tab and a saved meeting's Context */
export function OleAnswers({ answers }: { answers: OleAnswer[] }) {
  if (!answers.length) return null
  return <ul data-testid="ole-answers" role="list" className="mt-2 flex flex-col gap-1">
    {answers.map(a => <AnswerItem key={a.id} a={a} />)}
  </ul>
}

type AskBox = {
  q: string; setQ: (q: string) => void; running: string | null; blocked: boolean
  input: RefObject<HTMLInputElement | null>; ask: () => void; stop: () => void
  /** 📝 on a bullet (#185): the box prefilled with it, focused */
  aboutBullet: (about: ChatAbout) => void
  undo: (a: OleAnswer, x: OleChatAction) => void
}

/**
 * The chat box both shapes share (#185): the text, the message in flight (its id, for Stop), Send and Stop. Notes the
 * message took go to My notes here, once, through `notes`; Undo takes one back there and asks the session to undo
 * the rest.
 */
export function useAskBox(state: OleLiveState, meetingId: string | undefined, notes?: ChatNotes): AskBox {
  const [q, setQ] = useState('')
  const [running, setRunning] = useState<string | null>(null)
  const [about, setAbout] = useState<{ id: string; prefix: string } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  /** notes this box added to My notes, by `${entry}/${action}`, so Undo knows to take them out */
  const added = useRef(new Set<string>())
  const blocked = !!state.blocked
  const call = meetingId ?? state.meetingId ?? undefined
  const where = () => notes ?? (call ? storeNotes(call) : null)
  const ask = () => {
    const text = q.trim()
    if (!text || running || blocked) return
    const rid = newAskRequestId()
    // the bullet goes along only while the message still starts with its prefill
    const bullet = about && q.startsWith(about.prefix) ? about.id : undefined
    setRunning(rid); setQ(''); setAbout(null)
    const done = () => setRunning(r => r === rid ? null : r)
    try {
      void window.yogurt.ole.chat(text, rid, call, bullet).then(async result => {
        const entry = result?.entry
        for (const x of entry?.actions ?? []) {
          if (x.kind !== 'note' || !x.note) continue
          const target = where()
          if (target && await target.add(x.note, x.callMs ?? 0)) added.current.add(`${entry!.id}/${x.id}`)
        }
      }).then(done, done)
    } catch { done() }
  }
  const stop = () => {
    if (!running) return
    try { void window.yogurt.ole.cancelAsk(running).catch(() => {}) } catch { /* the answer is dropped when it comes */ }
    setRunning(null)
    input.current?.focus()
  }
  const aboutBullet = (b: ChatAbout) => {
    const prefix = aboutPrefix(b.text)
    setAbout({ id: b.id, prefix }); setQ(prefix)
    input.current?.focus()
  }
  const undo = (a: OleAnswer, x: OleChatAction) => {
    const key = `${a.id}/${x.id}`
    const target = where()
    if (x.kind === 'note' && x.note && added.current.has(key) && target) { added.current.delete(key); void Promise.resolve(target.remove(x.note)).catch(() => {}) }
    try { void window.yogurt.ole.undoChat(a.id, x.id, call).catch(() => {}) } catch { /* nothing changed */ }
  }
  return { q, setQ, running, blocked, input, ask, stop, aboutBullet, undo }
}

/** the input with Clear, and Send or (while answering) Stop */
function askRow(box: AskBox) {
  const { q, setQ, running, blocked, input, ask, stop } = box
  return <div className="flex items-center gap-1">
    <input ref={input} data-testid="ole-ask-input" className="settings-input w-full" aria-label="Chat with Ole about this call" placeholder={OLE_CHAT_PLACEHOLDER}
      value={q} maxLength={500} disabled={blocked} onChange={e => setQ(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); ask() } }} />
    {q && <button data-testid="ole-ask-clear" aria-label="Clear" className="workspace-button" onClick={() => { setQ(''); input.current?.focus() }}>×</button>}
    {running
      ? <button data-testid="ole-ask-stop" className="workspace-button" onClick={stop}>Stop</button>
      : <button data-testid="ole-ask-send" className="workspace-button" disabled={blocked || !q.trim()} onClick={ask}>Send</button>}
  </div>
}

/**
 * The call's chat (#185; Ask before, #122): the messages and replies above the chat box, newest nearest the box, only the latest
 * unless "Show N earlier" is open; Stop while answering. docked: fixed at the bottom of the call's note page, where
 * the host's Ask button and ⌘J focus it (oleAskTakesOver); not shown while live context is blocked, so the host's
 * Ask answers then. Home's call panel shows it undocked. A wide note shows OleAskColumn instead of the dock (#148).
 */
export function OleAskPanel({ state, docked = false, meetingId, defaultExpanded = false, notes, above }: { state: OleLiveState; docked?: boolean; meetingId?: string; defaultExpanded?: boolean
  /** where the chat's notes go (#185); the note page passes its editor's, elsewhere the notes store */
  notes?: ChatNotes
  /** shown first, above the answers: Right now and Main topics on a narrow call note (#184) */
  above?: ReactNode }) {
  const box = useAskBox(state, meetingId, notes)
  const [expanded, setExpanded] = useState(defaultExpanded)
  const { input, blocked } = box
  // docked on a note, the panel belongs to that note's live call only (#125)
  const mine = !docked || (!!meetingId && state.meetingId === meetingId)
  useEffect(() => {
    if (!docked || !meetingId || blocked || !mine) return
    return registerOleAskDock(meetingId, about => { if (about) box.aboutBullet(about); input.current?.focus(); input.current?.scrollIntoView?.({ block: 'nearest' }) })
  }, [docked, meetingId, blocked, mine])
  if (docked && (blocked || !mine)) return null
  const answers = state.answers ?? []
  const shown = shownAnswers(answers, expanded)
  const earlier = answers.length - 1
  // docked: never taller than ASK_DOCK_MAX_HEIGHT, so the page above it (the Live tab) always shows; the cards and
  // the answers scroll inside it and the chat box keeps its place
  return <section data-testid={docked ? 'ole-ask-dock' : 'ole-ask'} aria-label="Chat with Ole" className={docked ? 'note-page-width flex flex-col' : 'mt-2'}
    style={docked ? { paddingTop: 8, maxHeight: ASK_DOCK_MAX_HEIGHT } : undefined}>
    {above && <div data-testid="ole-ask-above" className="mb-2" style={docked
      ? { flex: '0 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }
      : { maxHeight: '35vh', overflowY: 'auto', overscrollBehavior: 'contain' }}>{above}</div>}
    {earlier > 0 && <button data-testid="ole-ask-earlier" className="text-action text-[12px]" aria-expanded={expanded} onClick={() => setExpanded(e => !e)}>
      {expanded ? 'Show only the latest' : `Show ${earlier} earlier`}</button>}
    {shown.length > 0 && <ul data-testid="ole-ask-answers" role="list" className="mb-1 flex flex-col gap-1"
      style={docked ? { flex: '0 1 auto', minHeight: '3em', overflowY: 'auto', overscrollBehavior: 'contain' }
        : expanded ? { maxHeight: '30vh', overflowY: 'auto', overscrollBehavior: 'contain' } : undefined}>
      {shown.map(a => <AnswerItem key={a.id} a={a} onUndo={box.undo} />)}
    </ul>}
    <p data-testid="ole-ask-label" className="text-[11px] leading-[16px] text-muted">{OLE_ASK_LABEL}</p>
    {askRow(box)}
  </section>
}

/** in the side column, the replies under the cards take at most this much of its height */
export const ANSWERS_COLUMN_MAX = '45%'

/**
 * The chat (#185; Ask before) as a column on the right of a wide call note (#148), on every tab: every message, oldest at the top and
 * newest at the bottom next to the box, scrolled to the newest as replies come. Collapses to a slim "Chat" strip with
 * the count of answers; the choice is remembered on this Mac (open by default). The host's Ask button and ⌘J
 * (oleAskTakesOver) open it when collapsed and focus the box. Same rules as the dock: this note's call only, and
 * not while live context is blocked.
 */
export function OleAskColumn({ state, meetingId, notes, above }: { state: OleLiveState; meetingId: string; notes?: ChatNotes
  /** the call's side panel above the answers (#184): Right now, Main topics, open questions, the transcript */
  above?: ReactNode }) {
  const box = useAskBox(state, meetingId, notes)
  const [collapsed, setCollapsed] = useState(() => readAskColumnCollapsed())
  const list = useRef<HTMLUListElement>(null)
  const strip = useRef<HTMLButtonElement>(null)
  /** what gets focus after the next render: the box once the column opens, the strip once it collapses */
  const focusNext = useRef<'input' | 'strip' | null>(null)
  const isCollapsed = useRef(collapsed)
  isCollapsed.current = collapsed
  const { input, blocked } = box
  const mine = state.meetingId === meetingId
  const open = (about?: ChatAbout) => {
    if (about) box.aboutBullet(about)
    focusNext.current = 'input'
    if (isCollapsed.current) { isCollapsed.current = false; writeAskColumnCollapsed(false); setCollapsed(false) }
    input.current?.focus()
  }
  const collapse = () => { focusNext.current = 'strip'; isCollapsed.current = true; writeAskColumnCollapsed(true); setCollapsed(true) }
  useEffect(() => {
    if (blocked || !mine) return
    return registerOleAskDock(meetingId, open)
  }, [meetingId, blocked, mine])
  useEffect(() => {
    const next = focusNext.current === 'input' ? input.current : focusNext.current === 'strip' ? strip.current : null
    if (next) { focusNext.current = null; next.focus() }
  })
  const answers = state.answers ?? []
  const newest = answers[0]
  useEffect(() => {
    const el = list.current
    if (!el) return
    let behavior: ScrollBehavior = 'auto'
    try { behavior = scrollBehavior() } catch { /* no matchMedia: jump */ }
    el.scrollTo?.({ top: el.scrollHeight, behavior })
  }, [answers.length, newest?.id, newest?.pending, collapsed])
  if (blocked || !mine) return null
  if (collapsed) return <aside data-testid="ole-ask-strip" aria-label="Chat with Ole" className="flex shrink-0 flex-col items-center border-s border-line bg-bg pt-3" style={{ width: ASK_STRIP_WIDTH }}>
    <button ref={strip} data-testid="ole-ask-expand" aria-expanded={false} title="Open Chat"
      aria-label={answers.length ? `Open Chat, ${answers.length} ${answers.length === 1 ? 'message' : 'messages'}` : 'Open Chat'}
      className="flex flex-col items-center gap-2 rounded-md px-1 py-2 text-[12px] font-medium text-muted hover:text-ink" onClick={() => open()}>
      <span style={{ writingMode: 'vertical-rl' }}>Chat</span>
      {answers.length > 0 && <span data-testid="ole-ask-strip-count" aria-hidden="true" className="rounded-full px-1.5 text-[10px] leading-[16px] font-semibold"
        style={{ minWidth: 16, textAlign: 'center', background: 'var(--accent)', color: 'var(--bg)' }}>{answers.length > 99 ? '99+' : answers.length}</span>}
    </button>
  </aside>
  return <aside data-testid="ole-ask-column" aria-label="Chat with Ole" className="flex min-h-0 shrink-0 flex-col border-s border-line bg-bg" style={{ width: ASK_COLUMN_WIDTH }}>
    <div className="flex items-start justify-between gap-2 px-3 pt-3 pb-2">
      <div className="min-w-0">
        <h2 className="text-[13px] leading-[18px] font-semibold">Chat</h2>
        <p data-testid="ole-ask-label" className="text-[11px] leading-[16px] text-muted">{OLE_ASK_LABEL}</p>
      </div>
      <button data-testid="ole-ask-collapse" aria-expanded={true} aria-label="Collapse Chat" title="Collapse Chat" className="workspace-button shrink-0" onClick={collapse}>
        <PanelRightClose size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
    {/* the cards fill the column down to the chat box and scroll inside it; the replies under them take what they need,
        at most ANSWERS_COLUMN_MAX of the column, and scroll too */}
    {above && <div data-testid="ole-ask-above" className="mb-2 min-h-0 overflow-y-auto border-b border-line px-3 pb-3" style={{ flex: '1 1 0%', overscrollBehavior: 'contain' }}>{above}</div>}
    <ul ref={list} data-testid="ole-ask-answers" role="list" className="flex min-h-0 flex-col gap-1 overflow-y-auto px-3 pb-2"
      style={above ? { flex: '0 1 auto', maxHeight: ANSWERS_COLUMN_MAX, overscrollBehavior: 'contain' } : { flex: '1 1 0%', overscrollBehavior: 'contain' }}>
      {shownAnswers(answers, true).map(a => <AnswerItem key={a.id} a={a} onUndo={box.undo} />)}
    </ul>
    <div className="border-t border-line px-3 py-2">{askRow(box)}</div>
  </aside>
}
