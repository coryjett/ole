import { PreparedRecording, usePreCall } from '../components/PreparedRecording'
import { InlineError, ReadError } from '../components/InlineError'
import { noteTranscriptNotice, TranscriptionControl } from '../components/Transcription'
import { transcriptionBusy, type TranscriptionState } from '../../../shared/transcription'
import { OleCallSources, OleTabLabel, OleTabPanels, useOleNote } from '../ole/OleNoteTabs'
import { OleAskColumn, OleAskPanel } from '../ole/OleAsk'
import { OleCallInsights } from '../ole/OleCallPanel'
import { askColumnShown, useAskColumnWide } from '../ole/oleAskColumn'
import { appendQuickNote, callElapsedMs, fitTab, isOleTab, withoutQuickNote, type NoteTab, type OleTab } from '../ole/oleTabs'
import { citationTargetIndex } from '../../../shared/citations'
import { NoteReadingPane } from '../components/NoteReadingPane'
import type { LibrarySource } from '../../../shared/types'
import { createPortal, flushSync } from 'react-dom'
import { Loading } from '../components/Loading'
import { LoadingContent } from '../components/LoadingContent'
import { glide, motion, usePopoverPresence, useReducedMotion } from '../motion'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useBoundaryTime } from '../dates'
import { resumesNote } from '../../../shared/agendaNote'
import { forgetScroll, useScrollMemory } from '../useScrollMemory'
import { RotateCcw, Trash2, X, FileText } from '../components/Icons'
import { attendeeMembership } from '../../../shared/people'
import type { MeetingView, NoteSaveResult, NoteSide, NoteView, SetupState } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { osWords } from '../keys'
import { Modal, ModalClose } from '../components/Modal'
import { NotesModelWait } from '../components/NotesModelWait'
import { SummaryWaiting } from '../components/SummaryWaiting'
import { Editor } from '../components/Editor'
import { mergeNoteView } from '../noteMerge'
import { Transcript } from '../components/Transcript'
import { Ask } from '../components/Chat'
import { MicFeedback } from '../components/MicToggle'
import { useRecordingControls } from '../useRecordingControls'
import { RecorderContext } from '../recorder'
import { ShareMenu } from '../components/ShareMenu'
import { NoteMenu, summaryAction } from '../components/NoteMenu'
import { DeleteNote } from '../components/DeleteNote'
import { openAudioUpload } from '../components/AudioUpload'
import { moveToTrash, toasts } from '../components/TrashToast'
import { useSummaryPresentation } from '../summaryPresentation'
import { useSmoothText } from '../useSmoothText'
import { NoteAutosave, registerAutosave } from '../noteAutosave'
import { People } from '../components/People'
import { NoteDate } from '../components/NoteDate'
import { StartRecording } from '../components/StartRecording'
import { SpokenMenu } from '../components/SpokenMenu'
import { RecordingHint } from '../components/RecordingHint'
import { FolderChip, FolderPicker, type FolderSuggestion } from '../components/FolderPicker'
import { FolderName } from '../components/FolderDialogs'

/** A revision is dirty until main acknowledges it; failed text also remains there across navigation/reload. */
function useAutosave(id: string, side: NoteSide, text: string, saved?: NoteSaveResult) {
  const [, redraw] = useState(0)
  const saver = useMemo(() => new NoteAutosave(
    (edit) => side === 'mine' ? window.yogurt.notes.setMine(id, edit.text, edit.revision) : window.yogurt.notes.setEnhanced(id, edit.text, edit.revision),
    (edit) => window.yogurt.notes.flushSync(id, side, edit.text, edit.revision),
  ), [id, side])
  saver.seed(text, saved)
  useEffect(() => { saver.changed = () => redraw((n) => n + 1); return registerAutosave(saver) }, [saver])
  return { change: (md: string) => saver.change(md), flush: () => saver.flush(), status: saver.status, reason: saver.reason }
}

const readingViews = new Map<string, { primary: NoteTab; view: 'mine' | 'enhanced' }>()
/** meetings whose call has already opened on Ole's Live tab (#108), so a revisit keeps the tab picked since */
const liveOpened = new Set<string>()

/** A meeting keeps its reading tab when revisited; an explicit source or recording action can still switch it. */
export function Note({ id, onTitleChange, at, folderSuggestion, onSource, onResumeRequested }: {
  onSource: (s: LibrarySource, match?: string) => void
  id: string; onTitleChange: (meeting: Pick<MeetingView, 'id' | 'title'>) => void
  /** A citation target: null ms selects notes; seq identifies each Open action. */
  at?: { ms: number | null; match?: string; seq: number }
  folderSuggestion?: FolderSuggestion
  onResumeRequested?: () => void
}) {
  const [meetingReadFailed, setMeetingReadFailed] = useState(false)
  const [notesReadFailed, setNotesReadFailed] = useState(false)
  const retryMeeting = useRef<() => void>(() => {})
  const retryNotes = useRef<() => void>(() => {})
  const retryRead = () => { if (meetingReadFailed) retryMeeting.current(); if (notesReadFailed) retryNotes.current() }
  const [m, setM] = useState<MeetingView>()
  useEffect(() => { if (m) onTitleChange({ id: m.id, title: m.title }) }, [m?.id, m?.title, onTitleChange])
  const [retryingStop, setRetryingStop] = useState(false)
  const [starting, setStarting] = useState(false)
  const [resumeQueued, setResumeQueued] = useState(false)
  const resuming = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const session = useContext(RecorderContext)
  const [pageActions, setPageActions] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setPageActions(document.getElementById('workspace-note-actions'))
  }, [])
  const preCall = usePreCall(id)
  const [stopRequested, setFinishing] = useState(false)
  const [startFailed, setStartFailed] = useState(false)
  const [resumeConfirm, setResumeConfirm] = useState(false)
  const [resumeFailed, setResumeFailed] = useState(false)
  const controls = useRecordingControls(id, m?.state === 'recording' && !stopRequested, !!m?.paused)
  const { pausing, pauseFailed } = controls
  const [notes, setNotes] = useState<NoteView>()
  const [hasTranscript, setHasTranscript] = useState(false)
  const [setup, setSetup] = useState<SetupState>()
  useEffect(() => {
    let active = true, revision = 0
    setHasTranscript(false)
    const load = () => {
      const request = ++revision
      void window.yogurt.transcript.get(id, { last: 1 }).then(lines => {
        if (active && request === revision) setHasTranscript(lines.some(line => !!line.text.trim()))
      })
    }
    const off = window.yogurt.transcript.onSegment(line => { if (line.meetingId === id && line.text.trim()) { revision++; setHasTranscript(true) } })
    const changed = window.yogurt.transcript.onSpeakers(meetingId => { if (meetingId === id) load() })
    const replaced=window.yogurt.transcript.onReplaced?.(meetingId=>{if(meetingId===id)load()})
    load()
    return () => { active = false; off(); changed();replaced?.() }
  }, [id])
  useEffect(() => {
    let active = true, received = false
    const off = window.yogurt.setup.onState(state => { received = true; setSetup(state) })
    void window.yogurt.setup.state().then(state => { if (active && !received) setSetup(state) })
    return () => { active = false; off() }
  }, [])
  const [viewState, setView] = useState<'mine' | 'enhanced'>(() => readingViews.get(id)?.view ?? 'mine')
  const [finishRequested, requestFinish] = useState(false)
  const reducedMotion = useReducedMotion()
  const waitingForTranscript = !!m?.transcriptionDeferred && !!m.transcriptionPending
  const manualSummary = !!m?.summaryManual && !m.transcriptionPending && (hasTranscript || !!notes?.mine.trim())
  const hasEnhanced = m?.id === id && m.state !== 'prepared' && m.state !== 'recording' && !!notes && (notes.status !== 'idle' || manualSummary)
  const finishing = stopRequested && !hasEnhanced
  const summaryPending = notes?.status === 'waiting' || notes?.status === 'writing'
  /**
   * after Stop, until the summary is queued: the transcript is finished and the speakers told apart (still busy). The
   * page has already moved to Summary at Stop; only the words say so, in place.
   */
  const finishingTranscript = notes?.status === 'waiting' && notes.step === 'transcribing'
  const summaryRunning = summaryPending && !finishingTranscript
  // Reduced motion selects Summary in the very render that first exposes its tab.
  const instantSummary = finishRequested && hasEnhanced && !waitingForTranscript && reducedMotion
  const view = instantSummary ? 'enhanced' : viewState
  /** the person picked a side themselves: it is never switched for them after that */
  const picked = useRef(readingViews.has(id))
  const typing = useRef(false)
  const [primaryState, setPrimary] = useState<NoteTab>(() => readingViews.get(id)?.primary ?? 'notes')
  const recordingHere = m?.id === id && m.state === 'recording'
  const ole = useOleNote(id, recordingHere, primaryState === 'live')
  // a wide note during its call shows Ask as a column on the right instead of the bottom dock (#148)
  const askWide = useAskColumnWide()
  const askColumn = askColumnShown({ wide: askWide.wide, recording: recordingHere, meetingId: id, state: ole.state })
  // If recording removes the selected Summary tab, show Transcript in that same render.
  const primary = instantSummary ? 'notes' : primaryState === 'notes' && view === 'enhanced' && !hasEnhanced ? 'transcript' : fitTab(primaryState, ole.tabs)
  const readingScroll = useScrollMemory<HTMLDivElement>(`note/${id}/${view}`, !!m && !!notes && primary === 'notes')
  // kept as chosen, so a Context tab that loads a moment later is still the one shown (#108)
  useEffect(() => { if (m && notes) readingViews.set(id, { primary: instantSummary ? 'notes' : primaryState, view }) }, [id, m, notes, primaryState, instantSummary, view])
  // a call opens on Ole's Live tab (#108)
  useEffect(() => {
    if (m?.id !== id) return
    if (m.state !== 'recording') { liveOpened.delete(id); return }
    if (!liveOpened.has(id)) { liveOpened.add(id); setPrimary('live') }
  }, [id, m?.id, m?.state])
  const [transcriptVisited, setTranscriptVisited] = useState(primary === 'transcript')
  useEffect(() => { if (primary === 'transcript') setTranscriptVisited(true) }, [primary])
  const [tabPointer, setTabPointer] = useState(false)
  const panels = useRef<HTMLDivElement & { startViewTransition?: (update: () => void) => ViewTransition }>(null)
  const panelTransition = useRef<ViewTransition | null>(null)
  const tabRequest = useRef(0), tabScroll = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => { tabRequest.current++; tabScroll.current?.(); panelTransition.current?.skipTransition() }, [id])
  const primaryTabs = useRef<HTMLDivElement>(null)
  const transcriptButton = useRef<HTMLButtonElement>(null)
  const notesButton = useRef<HTMLButtonElement>(null)
  const summaryButton = useRef<HTMLButtonElement>(null)
  const oleButtons = useRef<Partial<Record<OleTab, HTMLButtonElement | null>>>({})
  const [rewriteOpen, setRewriteOpen] = useState(false)
  const [editedHere, setEditedHere] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [namingFolder, setNamingFolder] = useState(false)
  /** the bounded reading area holds the chat beside the current view */
  const [transcriptToolbar, setTranscriptToolbar] = useState<HTMLDivElement | null>(null)
  const readingArea = useRef<HTMLDivElement>(null)
  const [chatAnchor, setChatAnchor] = useState<HTMLDivElement | null>(null)
  const [floating, setFloating] = useState<HTMLElement | null>(null)
  /** the notes as shown, for merging a new view from the app outside a state update */
  const current = useRef<NoteView | undefined>(undefined)
  const changeMine = useRef<(md: string) => void>(() => {})
  /** what the recorder has to say right now (a hint, a hiccup), shown under the note too */
  const recorder = session?.view?.meetingId === id ? session.view : null
  const hint = recorder?.note
  const sourceDone = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!at || !notes || !m || sourceDone.current === at.seq) return
    sourceDone.current = at.seq
    picked.current = true
    setPrimary(at.ms === null ? 'notes' : 'transcript')
    if (at.ms === null) {
      const inSummary = at.match && citationTargetIndex([notes.enhanced ?? ''], at.match) >= 0
      setView(hasEnhanced && (inSummary || !at.match) ? 'enhanced' : 'mine')
    }
  }, [at?.seq, notes, m, hasEnhanced])

  const togglePause = async () => {
    const next = await controls.togglePause()
    if (next) setM(next)
  }
  const stopRecording = (pointer: boolean) => {
    session?.stop(id, pointer)
  }
  useEffect(() => {
    if (session?.stopped?.id !== id) return
    requestFinish(true); picked.current = true; setView('mine'); setFinishing(true); setTabPointer(session.stopped.pointer)
  }, [id, session?.stopped])

  useEffect(() => {
    let version = 0
    const load = () => {
      const request = ++version
      void window.yogurt.meetings.get(id).then(value => {
        if (request !== version) return
        setMeetingReadFailed(!value)
        if (value) setM(value)
      }, () => { if (request === version) setMeetingReadFailed(true) })
    }
    setMeetingReadFailed(false); retryMeeting.current = load; load()
    const off = window.yogurt.meetings.onChange(load)
    return () => { version++; off() }
  }, [id])

  useEffect(() => {
    requestFinish(false)
    setTabPointer(false); setNotes(undefined); current.current = undefined; setView(readingViews.get(id)?.view ?? 'mine'); picked.current = readingViews.has(id); typing.current = false; setEditedHere(false); setRewriteOpen(false); setRenaming(false); setDeleting(false); setResumeConfirm(false); setResumeFailed(false)
    const show = (v: NoteView) => {
      const first = !current.current
      // what they typed here is newer than any copy from the app; notes written again for new people replace it unless edited (noteMerge.ts)
      const { view, keptEdits, resaveMine } = mergeNoteView(current.current, v)
      if (keptEdits) window.yogurt.notes.keptEdits(id)
      current.current = view
      setNotes(view)
      // typed here while the phone changed My notes: both texts, saved as a new edit
      if (resaveMine) changeMine.current(view.mine)
      // A reopened failed draft is the useful place to resume, including Settings' Open note action.
      const failedSide = v.saves?.mine?.status === 'failed' ? 'mine' : v.saves?.enhanced?.status === 'failed' ? 'enhanced' : undefined
      if (first && failedSide) { picked.current = true; setView(failedSide); setPrimary('notes') }
      // Enhanced once there is something to show there, unless they chose, or are typing in their own notes
      if (v.status !== 'idle' && !picked.current && !typing.current) setView('enhanced')
    }
    let version = 0
    const off = window.yogurt.notes.onChange(v => { if (v.meetingId === id) { version++; setNotesReadFailed(false); show(v) } })
    const load = () => {
      const request = ++version
      void window.yogurt.notes.get(id).then(v => { if (request === version) { setNotesReadFailed(false); show(v) } },
        () => { if (request === version) setNotesReadFailed(true) })
    }
    setNotesReadFailed(false); retryNotes.current = load; load()
    return () => { version++; off() }
  }, [id])

  useEffect(() => { current.current = notes }, [notes])
  useEffect(() => {
    if (m?.state !== 'recording' && (m?.stopSavePending || m?.summaryManual || waitingForTranscript || notes?.status !== 'idle')) setFinishing(false)
  }, [m?.state, m?.stopSavePending, m?.summaryManual, waitingForTranscript, notes?.status])
  useEffect(() => {
    if (!finishRequested || !hasEnhanced || waitingForTranscript) return
    const enter = () => {
      pickTab('notes', 'enhanced', true)
      // A delayed summary must leave an open menu or another control's focus alone.
      const active = document.activeElement
      if (active === document.body || active?.closest('#workspace-actions') || primaryTabs.current?.contains(active)) summaryButton.current?.focus({ preventScroll: true })
    }
    if (reducedMotion) { enter(); return }
    const timer = setTimeout(enter, motion.micro)
    return () => clearTimeout(timer)
  }, [id, finishRequested, hasEnhanced, waitingForTranscript, reducedMotion])
  const mineSave = useAutosave(id, 'mine', notes?.mine ?? '', notes?.saves?.mine)
  changeMine.current = mineSave.change
  const enhancedSave = useAutosave(id, 'enhanced', notes?.enhanced ?? '', notes?.saves?.enhanced)

  useLayoutEffect(() => {
    const tabs = primaryTabs.current
    if (!tabs) return
    const position = () => {
      tabs.style.setProperty('--note-tools-width', `${tabs.clientWidth}px`)
      const heading = readingScroll.current?.querySelector<HTMLElement>('.note-header')
      if (heading) {
        readingScroll.current!.style.setProperty('--note-heading-height', `${heading.offsetHeight}px`)
        readingScroll.current!.style.setProperty('--note-tabs-height', `${tabs.offsetHeight}px`)
      }
      const active = isOleTab(primary) ? oleButtons.current[primary] : (primary === 'transcript' ? transcriptButton : view === 'enhanced' && summaryButton.current ? summaryButton : notesButton).current
      if (!active) return
      const tab = active.getBoundingClientRect(), row = tabs.getBoundingClientRect()
      const x = getComputedStyle(tabs).direction === 'rtl' ? tab.right - row.right : tab.left - row.left
      tabs.style.setProperty('--tab-x', `${x}px`)
      tabs.style.setProperty('--tab-width', `${tab.width}px`)
    }
    position()
    const resize = new ResizeObserver(position)
    resize.observe(tabs)
    const heading = readingScroll.current?.querySelector('.note-header')
    if (heading) resize.observe(heading)
    for (const button of [...ole.tabs.map(tab => oleButtons.current[tab]), transcriptButton.current, notesButton.current, summaryButton.current]) if (button) resize.observe(button)
    return () => resize.disconnect()
  }, [primary, view, m?.state, notes?.status, ole.tabs.join()])

  const summarizing = finishing || summaryPending
  const resumeHandled = useRef(false)
  useEffect(() => {
    if (!onResumeRequested) { resumeHandled.current = false; return }
    if (resumeHandled.current || !m || !notes || starting || m.stopSavePending) return
    resumeHandled.current = true
    onResumeRequested()
    if (m.trashedAt == null && !m.stopSavePending && (m.state === 'stopped' || m.state === 'done')) void resumeRecording()
  }, [onResumeRequested, m, notes, starting])
  useEffect(() => {
    if (!resumeQueued || resuming.current || !m || m.state === 'recording' || transcriptionBusy(m.transcriptionState)) return
    if (m.stopSavePending || m.trashedAt != null || !resumesNote(m)) {
      setResumeQueued(false); setStarting(false); setResumeFailed(true); return
    }
    resuming.current = true
    void window.yogurt.meetings.resume(id).then(result => {
      if (!mounted.current) return
      if ('error' in result) setResumeFailed(true)
      else { requestFinish(false); setEditedHere(false) }
    }).catch(() => { if (mounted.current) setResumeFailed(true) }).finally(() => {
      resuming.current = false
      if (mounted.current) { setResumeQueued(false); setStarting(false) }
    })
  }, [id, resumeQueued, m])

  const [hasAudio,setHasAudio]=useState(false)
  useEffect(()=>{let active=true;const load=()=>void window.yogurt.audio.tracks(id).then(tracks=>{if(active)setHasAudio(!!tracks.length)});load();const off=window.yogurt.meetings.onChange(load);return()=>{active=false;off()}},[id])
  const openedTranscription=useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (m?.id !== id) return
    const stage = waitingForTranscript ? id + '/' + m.state : id
    if (openedTranscription.current === stage) return
    openedTranscription.current = stage
    if (waitingForTranscript || transcriptionBusy(m.transcriptionState)) setPrimary('transcript')
  }, [m, id, waitingForTranscript])
  const resumeUntil = Math.max(m?.eventEndedAt ?? 0, m?.endedAt == null ? 0 : m.endedAt + 10 * 60_000)
  const recent = useBoundaryTime(resumeUntil) < resumeUntil
  const stoppedHere = session?.stopped?.id === id
  const finished = !!m && (m.state === 'stopped' || m.state === 'done' || stoppedHere) && m.trashedAt == null
  const resumable = finished && m?.source !== 'audio-file'
  const headerResume = resumable && !session?.recording && (recent || stoppedHere && (m?.state === 'recording' || m?.stopSavePending))
  const resumeBusy = starting || !!m?.stopSavePending
  const recording = m?.state === 'recording'
  const transcribing = transcriptionBusy(m?.transcriptionState)
  const processing: TranscriptionState | 'summarizing' | null = m?.trashedAt == null && (transcribing || finishingTranscript || finishing || stoppedHere && (recording || m?.stopSavePending) || summaryRunning)
    ? transcribing ? m!.transcriptionState! : !finishingTranscript && !finishing && !recording && summaryRunning ? 'summarizing' : 'transcribing' : null
  const summaryState = useSummaryPresentation(notes, reducedMotion, !!processing && processing !== 'summarizing')
  const status = usePopoverPresence(processing, !reducedMotion, motion.surface)
  const statusShown = useRef<boolean>(undefined), statusArrived = useRef(false)
  if (m && notes) {
    if (statusShown.current === false && processing) statusArrived.current = true
    statusShown.current = !!processing
  }
  const readFailed = meetingReadFailed || notesReadFailed
  if (!m || !notes) return readFailed ? <><StartRecording newNote /><ReadError testId="note-read-error" retry={retryRead} /></> : <LoadingContent pending skeleton={<Loading layout="note" />} className="loading-note-frame" />
  /** in the Trash: it can be read and restored, not recorded into */
  const trashed = m.trashedAt != null
  const shown = hasEnhanced ? view : 'mine'

  const pick = (v: 'mine' | 'enhanced') => { picked.current = true; setView(v); mineSave.flush(); enhancedSave.flush() }
  const pickPrimary = (next: NoteTab, pointer = false) => {
    setTabPointer(pointer)
    if (next === primaryState) return
    setPrimary(next)
    if (next === 'transcript') setRewriteOpen(false)
    void mineSave.flush(); void enhancedSave.flush()
  }
  const pickTab = (next: NoteTab, side?: 'mine' | 'enhanced', pointer = false) => {
    requestFinish(false)
    const request = ++tabRequest.current
    tabScroll.current?.()
    panelTransition.current?.skipTransition()
    const switching = next !== primary || !!side && side !== shown
    const deep = switching && panels.current && primaryTabs.current && panels.current.getBoundingClientRect().top < primaryTabs.current.getBoundingClientRect().bottom - 1
    const show = () => {
      if (request !== tabRequest.current) return
      if (deep) forgetScroll(next === 'transcript' ? `transcript/${id}` : `note/${id}/${side ?? shown}`)
      const update = () => {
        if (request !== tabRequest.current) return
        pickPrimary(next, pointer)
        if (side) pick(side)
      }
      const root = panels.current
      if (!switching || !root?.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        update()
        return
      }
      // Snapshot just the reading panels; the live editor, header and Ask keep their own state.
      panelTransition.current = root.startViewTransition(() => flushSync(update))
      void panelTransition.current.ready.catch(() => {}) // A newer click or navigation skips this snapshot.
    }
    const scroll = readingScroll.current
    if (!deep || !scroll) { show(); return }
    // Scroll before replacing a long panel; a shorter one would clamp the viewport immediately.
    const listeners = new AbortController()
    const stop = glide(scroll, 0, () => { listeners.abort(); tabScroll.current = undefined; show() })
    const cancel = () => { listeners.abort(); stop() }
    tabScroll.current = cancel
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) scroll.addEventListener(event, cancel, { passive: true, signal: listeners.signal })
  }

  const primaryKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const buttons = [...ole.tabs.map(tab => oleButtons.current[tab]), transcriptButton.current, notesButton.current, ...(hasEnhanced ? [summaryButton.current] : [])]
    const direction = getComputedStyle(e.currentTarget).direction === 'rtl' ? -1 : 1
    const step = e.key === 'ArrowRight' ? direction : -direction
    const index = buttons.indexOf(e.currentTarget)
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (index + step + buttons.length) % buttons.length
    buttons[next]?.click()
    buttons[next]?.focus({ preventScroll: true })
  }
  const saveAll = async () => (await Promise.all([mineSave.flush(), enhancedSave.flush()])).every(Boolean)
  /** Ole's chat adds a note (#108, #185): a line at the end of My notes, through the same save path as typing there; Undo takes it out */
  const changeOleMine = (change: (mine: string) => string | null) => {
    const base = current.current
    const md = base ? change(base.mine) : null
    if (!base || md === null) return false
    const next = { ...base, mine: md }; current.current = next; setNotes(next); mineSave.change(md); void mineSave.flush()
    return true
  }
  const oleNotes = { add: (text: string) => changeOleMine(mine => appendQuickNote(mine, text, callElapsedMs(recorder, Date.now()))), remove: (text: string) => changeOleMine(mine => withoutQuickNote(mine, text)) }
  const startPrepared = async () => {
    if (starting) return
    setStarting(true); setStartFailed(false)
    try {
      if (!await saveAll()) return
      const result = await window.yogurt.meetings.startPrepared(id)
      setStartFailed('error' in result)
      if (!('error' in result)) { setPrimary('live'); setView('mine') }
    } catch { setStartFailed(true) }
    finally { setStarting(false) }
  }
  const resumeRecording = async (confirmed = false) => {
    if (resumeBusy) return
    if ((notes.edited || editedHere) && !confirmed) { setResumeConfirm(true); return }
    setResumeConfirm(false); setStarting(true); setResumeFailed(false)
    try {
      if (!await saveAll()) { setStarting(false); return }
      if (mounted.current) setResumeQueued(true)
    } catch { setResumeFailed(true); setStarting(false) }
  }
  const saveStatus = mineSave.status === 'failed' || enhancedSave.status === 'failed' ? 'failed'
    : mineSave.status === 'saving' || enhancedSave.status === 'saving' ? 'saving' : 'saved'
  const writeAgain = async (note?: string) => {
    if (!await saveAll()) return
    setEditedHere(false)
    void window.yogurt.notes.writeAgain(id, note)
  }
  const hasSummary = !!notes.enhanced?.trim()
  const runTranscript=async(again=false)=>{if(!await saveAll())return;try{const started=await window.yogurt.transcript.run(id,again);if(started)setPrimary('transcript')}catch{toasts.add({title:t("Yogurt couldn't transcribe this file.")})}}
  const transcriptReason=recording||m.stopSavePending?t('Available after recording'):transcribing||finishingTranscript?t('Transcribing…'):summarizing?t('Summarizing…'):!hasAudio?t('Audio is unavailable.'):undefined
  const generation = summaryAction({ hasSummary, hasContent: hasTranscript || !!notes.mine.trim(), recording, busy: summarizing, downloading: !!(setup?.notesDownloading || setup?.notesError), trashed })
  if(generation&&(transcribing||finishingTranscript))generation.reason=t('Transcribing…')
  const requestRewrite = () => {
    if (!generation || generation.reason) return
    if (hasSummary) setRewriteOpen(true)
    else void writeAgain()
  }

  return (
    <LoadingContent onReady={() => {
      // A keyboard request can open Ask while the loading frame still hides the note.
      setChatAnchor(readingArea.current)
      document.dispatchEvent(new CustomEvent('audio-upload-note-ready', { detail: id }))
    }} pending={false} skeleton={<Loading layout="note" />} className="loading-note-frame"><div data-testid="note" className="document-main relative flex h-full bg-bg">
      {resumeConfirm && <Modal testId="resume-confirm" role="alertdialog" title={t('Record more in this note?')}
        description={t('Your notes, transcript, and previous audio are kept. Your edited summary will be replaced when you stop recording.')}
        onCancel={() => setResumeConfirm(false)}>
        <div className="modal-actions">
          <button data-testid="resume-yes" onClick={() => void resumeRecording(true)} className="modal-button primary">{t('Resume recording')}</button>
          <ModalClose data-dialog-cancel data-testid="resume-cancel" className="workspace-button">{t('Cancel')}</ModalClose>
        </div>
      </Modal>}
      {pageActions && createPortal(<div data-testid="note-topbar" className="note-header-actions">
        {status.value && <TranscriptionControl
          state={status.value === 'summarizing' ? undefined : status.value} summarizing={status.value === 'summarizing'}
          arriving={statusArrived.current && !reducedMotion} leaving={!processing}
          onStop={() => void (transcribing ? window.yogurt.transcript.stop(id) : window.yogurt.notes.stop(id)).catch(() => toasts.add({ title: t("Yogurt couldn't make that change. Try again.") }))} />}
        <ShareMenu id={id} shown={shown} status={notes.status} hasEnhanced={notes.enhanced != null} beforeUse={saveAll} />
          <NoteMenu key={id} recordingActions={recording && !stoppedHere && !session?.recording ? { paused: !!m.paused, busy: pausing, pause: () => { void togglePause() }, stop: stopRecording } : undefined} onResume={resumable && !headerResume && !m.stopSavePending ? () => void resumeRecording() : undefined} resumeDisabled={resumeBusy}
            transcription={{reason:transcriptReason,run:()=>void runTranscript(true)}} generation={generation} hasSummary={hasSummary} edited={notes.edited || editedHere} rewriteOpen={rewriteOpen} setRewriteOpen={setRewriteOpen}
            onWriteAgain={(note) => { if (!generation || generation.reason) return; pickPrimary('notes'); pick('enhanced'); void writeAgain(note) }} recording={recording} savePending={m.stopSavePending} trashed={trashed} onRename={() => setRenaming(true)} onDelete={() => { void saveAll().then((saved) => { if (!saved) return; if (trashed) setDeleting(true); else void moveToTrash(id, `/note/${id}`) }) }}
            folders={(close) => <FolderPicker testId="note-menu-folders" meetingId={id} onNew={() => { close(); setNamingFolder(true) }} />} />
      </div>, pageActions)}
      {headerResume ? <StartRecording testId="note-resume" primaryBusy={resumeBusy} primaryLabel={t('Resume recording')}
        primaryTitle={t('Resume recording in this note')} onPrimary={() => { void resumeRecording() }} />
        : m.state === 'prepared' && !trashed ? <PreparedRecording state={preCall} starting={starting} onStart={() => { void startPrepared() }}
        onCancel={() => { void window.yogurt.preCall.cancel(id).then(() => toasts.add({ title: t('Recording won’t start automatically.'), data: { testId: 'pre-call-cancelled' } })).catch(() => toasts.add({ title: t("Yogurt couldn't make that change. Try again.") })) }} />
        : <StartRecording newNote />}
      <div ref={askWide.ref} data-testid="note-state" data-state={m.state} data-paused={!!m.paused} className="note-layout relative flex min-w-0 flex-1 flex-col" data-tab-pointer={tabPointer}>
        <div ref={readingArea} className="note-reading-area">
        <div ref={readingScroll} className="note-page-scroll" data-testid="note-page-scroll">
        <header className="note-header note-page-width">
          <Title id={id} title={m.title} editing={renaming} onEdit={setRenaming} />
        </header>
        <div className="note-details note-page-width">
          {/* Ole: while this note records, the rows sit on one compact line so the Live tab keeps the height */}
          <dl className="note-properties" data-testid="note-metadata" data-compact={recordingHere || undefined}>
            <div><dt>{t('Meeting')}</dt><dd><NoteDate m={m} /></dd></div>
            <div><dt>{t('People')}</dt><dd><People m={m} /></dd></div>
            <div><dt>{t('Folder')}</dt><dd><FolderChip meetingId={id} onNew={() => setNamingFolder(true)} suggestion={folderSuggestion} /></dd></div>
          </dl>
            {trashed && (
              <div data-testid="note-trashed" role="status" className="mt-5 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card px-4 py-3 text-[13px] leading-relaxed">
                <Trash2 size={16} aria-hidden="true" className="shrink-0 text-muted" />
                <p className="min-w-48 flex-1">{t('This note is in the Trash.')}</p>
                <button data-testid="note-restore" onClick={() => void window.yogurt.meetings.restore(id)} className="workspace-button"><RotateCcw size={13} aria-hidden="true" />{t('Restore')}</button>
              </div>
            )}

        </div>
        <div className="note-tabs-header note-page-width">
          <div ref={primaryTabs} className="note-primary-tabs" data-summary-arriving={finishRequested && hasEnhanced && !reducedMotion}>
            <div role="tablist" aria-label={t('Meeting view')} className="contents">
            {ole.tabs.map(tab => <button key={tab} ref={el => { oleButtons.current[tab] = el }} id={`note-ole-${tab}-tab`} data-testid={`note-ole-${tab}-tab`} role="tab" aria-selected={primary === tab} aria-controls="note-ole-panel"
              tabIndex={primary === tab ? 0 : -1} onKeyDown={primaryKey} onClick={(e) => pickTab(tab, undefined, e.detail > 0)}>
              <OleTabLabel tab={tab} unseen={tab === 'live' ? ole.unseen : 0} count={tab === 'commitments' ? ole.openCommitments : undefined} />
            </button>)}
            <button ref={transcriptButton} id="note-transcript-tab" data-testid="note-transcript-toggle" role="tab" aria-selected={primary === 'transcript'} aria-controls="note-transcript-panel"
              tabIndex={primary === 'transcript' ? 0 : -1} onKeyDown={primaryKey} onClick={(e) => pickTab('transcript', undefined, e.detail > 0)}>
              {t('Transcript')}
            </button>
            <button ref={notesButton} id="note-notes-tab" data-testid="note-notes-tab" role="tab" aria-selected={primary === 'notes' && shown === 'mine'} aria-controls="note-notes-panel"
              data-version={shown} tabIndex={primary === 'notes' && shown === 'mine' ? 0 : -1} onKeyDown={primaryKey}
              onClick={(e) => pickTab('notes', 'mine', e.detail > 0)}>
              {t('My notes')}
            </button>
            {hasEnhanced && <button ref={summaryButton} id="note-summary-tab" data-testid="note-summary-tab" role="tab" aria-selected={primary === 'notes' && shown === 'enhanced'} aria-controls="note-notes-panel"
              aria-describedby={processing ? 'note-summary-phase' : undefined}
              tabIndex={primary === 'notes' && shown === 'enhanced' ? 0 : -1} onKeyDown={primaryKey}
              onClick={(e) => pickTab('notes', 'enhanced', e.detail > 0)}>
              {t('Summary')}{processing === 'summarizing' && <span className="summary-writing-mark" aria-hidden="true" />}
            </button>}
            </div>
            {hasEnhanced && processing && <span id="note-summary-phase" hidden>{processing === 'summarizing' ? t('Summarizing…') : t('Transcribing…')}</span>}
            {primary === 'transcript' && <div className="note-primary-tools">{!trashed && <SpokenMenu />}<div ref={setTranscriptToolbar} className="note-transcript-tools" /></div>}
            <span data-testid="note-tab-indicator" className="note-tab-indicator" aria-hidden="true" />
          </div>
        </div>
        {readFailed && <InlineError testId="note-read-error" retry={retryRead} />}
          <div ref={panels} className="note-panels">
          <NoteReadingPane active={primary === 'notes'} summary={shown === 'enhanced'} generating={shown === 'enhanced' && ['waiting', 'rewriting', 'handoff', 'reset', 'streaming'].includes(summaryState)} resetting={shown === 'enhanced' && summaryState === 'reset'} writing={shown === 'enhanced' && summaryState === 'streaming'} scroll={readingScroll} floating={floating}>
                {shown === 'mine' ? <Editor
                  focus={primary === 'notes' && at?.ms === null ? at : undefined} testId="note-mine" label={t('My notes')} className="min-h-[40vh]" markdown={notes.mine} placeholder={t('Add notes to guide the summary')}
                  onChange={(md) => { typing.current = true; const next = { ...current.current!, mine: md }; current.current = next; setNotes(next); mineSave.change(md) }}
                  onBlur={() => { typing.current = false; mineSave.flush() }}
                /> : manualSummary && notes.status === 'idle' ? <ManualSummary disabled={!generation || !!generation.reason} onGenerate={requestRewrite} /> : <Enhanced key={id} presentation={summaryState} focus={primary === 'notes' && at?.ms === null ? at : undefined} notes={notes} disabled={starting} onChange={(md) => { setEditedHere(true); const next = { ...current.current!, enhanced: md }; current.current = next; setNotes(next); enhancedSave.change(md) }} onBlur={enhancedSave.flush} onRetry={requestRewrite} />}
                {/* Ole: after the call, what it kept and its sources sit under the summary (#170) */}
                {shown === 'enhanced' && !recording && <OleCallSources meetingId={id} ole={ole} />}
          </NoteReadingPane>
          {(primary === 'transcript' || transcriptVisited) && <section hidden={primary !== 'transcript'} id="note-transcript-panel" role="tabpanel" aria-labelledby="note-transcript-tab" className="note-content note-transcript-pane">
            <Transcript notice={noteTranscriptNotice(m, { recording, hasAudio, hasTranscript, run: () => void runTranscript(), upload: () => void openAudioUpload() })} id={id} processing={transcribing || finishingTranscript} replacing={!!m.transcriptionAgain} recording={recording} active={primary === 'transcript'} inline scroll={readingScroll} floating={floating} toolbar={transcriptToolbar} focus={at?.ms != null ? { ...at, ms: at.ms } : undefined} />
          </section>}
          {ole.tabs.length > 0 && <OleTabPanels tab={isOleTab(primary) ? primary : null} meetingId={id} recording={recording} ole={ole} askColumn={askColumn} />}
          </div>
        </div>
          {askColumn && ole.state && <OleAskColumn meetingId={id} state={ole.state} notes={oleNotes} above={<OleCallInsights meetingId={id} state={ole.state} />} />}
        </div>
        <footer ref={setFloating} className="note-footer">
          {recording && ole.state && !askColumn && <OleAskPanel docked meetingId={id} state={ole.state} notes={oleNotes} above={<OleCallInsights compact meetingId={id} state={ole.state} />} />}
            {m.stopSavePending && (
              <InlineError testId="note-stop-unsaved" className="mt-5">
                <span>{t("Recording stopped. Yogurt couldn't save when it ended. Keep Yogurt open and try again.")}</span>
                <button data-testid="note-stop-retry" disabled={retryingStop} className="workspace-button" onClick={() => {
                  setRetryingStop(true)
                  void window.yogurt.meetings.retryStopSave(id).then((saved) => {
                    if (saved) transcriptButton.current?.focus({ preventScroll: true })
                  }).catch(() => {}).finally(() => setRetryingStop(false))
                }}>{retryingStop ? t('Saving…') : t('Try again')}</button>
              </InlineError>
            )}
          {primary === 'notes' && shown === 'enhanced' && notes.status === 'done' && notes.peopleChanged && !rewriteOpen && (
            <div data-testid="note-people-changed" className="pointer-events-auto mx-auto mt-3 flex w-fit max-w-[calc(100%-32px)] items-center gap-3 rounded-xl border border-line bg-float ps-4 pe-2.5 py-2 text-[13px] shadow-[var(--shadow)]">
              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <span>{t('The attendee list has changed.')}</span>
                <button data-testid="note-people-write-again" onClick={requestRewrite} className="workspace-button primary">{t('Regenerate summary')}</button>
              </div>
              <button type="button" className="ghost-btn workspace-icon shrink-0" aria-label={t('Close')} title={t('Close')} onClick={() => {
                void window.yogurt.notes.dismissPeopleChange(id, attendeeMembership(m.attendees)).catch(() => {
                  toasts.add({ title: t("Yogurt couldn't make that change. Try again.") })
                })
              }}><X size={14} aria-hidden="true" /></button>
            </div>
          )}
          {saveStatus === 'failed' && (
            <InlineError testId="note-save-status" className="pointer-events-auto mx-auto mt-3 w-fit max-w-[calc(100%-32px)]">
              <span data-testid="note-save-warning">{mineSave.reason === 'too-long' || enhancedSave.reason === 'too-long' ? t('This note is too long to save. Shorten it and try again.') : t("Couldn't save your changes")}</span>
              <button data-testid="note-save-retry" className="workspace-button" onClick={() => { void saveAll() }}>{t('Try again')}</button>
            </InlineError>
          )}
          {saveStatus !== 'failed' && <p data-testid="note-save-status" data-state={saveStatus} role="status" className="sr-only">
            {saveStatus === 'saving' ? t('Saving…') : osWords({ mac: t('Saved on this Mac'), other: t('Saved on this computer') })}
          </p>}
          {startFailed && <p role="alert" className="pointer-events-auto mx-auto mt-3 w-fit text-[13px] text-danger">{t("Yogurt couldn't start the notes. Try again in a moment.")}</p>}
          {resumeFailed && <p data-testid="note-resume-failed" role="alert" className="pointer-events-auto mx-auto mt-3 w-fit max-w-[calc(100%-32px)] text-[13px] text-danger">{t("Couldn't resume recording. Your existing note and audio are kept. Try again.")}</p>}
          {pauseFailed && recording && <p role="alert" className="pointer-events-auto mx-auto mt-3 w-fit text-[13px] text-danger">{pauseFailed === 'pause' ? t("Couldn't pause the recording. Try again.") : t("Couldn't resume the recording. Try again.")}</p>}
          {recording && recorder?.meetingId === id && <MicFeedback state={recorder.micState} paused={!!m.paused} />}
          {!recording && recorder?.meetingId === id && recorder.micState === 'unconfirmed' && <MicFeedback state="unconfirmed" />}
          {recording && hint && <RecordingHint hint={hint} />}
          {createPortal(<div className="note-floating-ask"><Ask id={id} recording={recording} anchor={chatAnchor} onSource={onSource} /></div>, document.body)}
        </footer>
      </div>
      {deleting && <DeleteNote id={id} title={m.title} onDone={() => setDeleting(false)} />}
      {namingFolder && <FolderName onDone={(made) => { setNamingFolder(false); if (made) void window.yogurt.folders.add(made.id, id) }} />}
    </div></LoadingContent>
  )
}

/** The note's title: click it to rename; Return or clicking away saves, Escape keeps the old one */
function Title({ id, title, editing, onEdit }: { id: string; title: string; editing: boolean; onEdit: (on: boolean) => void }) {
  const [draft, setDraft] = useState(title)
  const cancelled = useRef(false)
  useEffect(() => { if (editing) { setDraft(title); cancelled.current = false } }, [editing, title])
  const cls = 'note-title-type w-full font-sans'
  if (!editing) {
    return (
      <h1 data-testid="note-title" className={cls}>
        <button onClick={() => onEdit(true)} title={t('Rename')} className="note-title-btn -mx-1 rounded-lg px-1 text-start">{title}</button>
      </h1>
    )
  }
  const done = () => {
    onEdit(false)
    if (!cancelled.current && draft.trim() && draft.trim() !== title) void window.yogurt.meetings.rename(id, draft)
  }
  return (
    <input data-testid="note-title-input" aria-label={t('Title')} autoFocus value={draft} maxLength={200}
      onFocus={(e) => e.currentTarget.select()} onChange={(e) => setDraft(e.target.value)} onBlur={done}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') { cancelled.current = true; e.currentTarget.blur() } }}
      className={`${cls} -mx-1 rounded-lg bg-transparent px-1 outline-none ring-1 ring-line focus-visible:ring-accent`} />
  )
}

/** The enhanced side: waiting, the draft as it is written, the saved notes (editable), or what went wrong */
export function ManualSummary({ disabled, onGenerate }: { disabled: boolean; onGenerate: () => void }) {
  return <div className="note-empty empty-state" data-testid="summary-manual">
    <div className="empty-state-content">
      <div className="empty-tile"><FileText size={28} aria-hidden="true" /></div>
      <div className="transcript-empty-notice">
        <p>{t('You can generate a summary when you are ready.')}</p>
        <button type="button" className="workspace-button primary" disabled={disabled} onClick={onGenerate}>{t('Generate summary')}</button>
      </div>
    </div>
  </div>
}

function Enhanced({ notes, presentation, disabled, onChange, onBlur, onRetry, focus }: { presentation: ReturnType<typeof useSummaryPresentation>; focus?: { match?: string; seq: number }; notes: NoteView; disabled?: boolean; onChange: (md: string) => void; onBlur: () => void; onRetry: () => void }) {
  const { status } = notes
  const handoff = presentation === 'handoff' || presentation === 'reset'
  const writing = presentation === 'waiting' || presentation === 'streaming' || handoff
  const rewriting = presentation === 'rewriting'
  const surface = useRef<HTMLDivElement>(null), height = useRef(0)
  const previous = useRef(presentation)
  useLayoutEffect(() => {
    const pane = surface.current?.closest<HTMLElement>('.note-page-scroll')
    if (status === 'failed' && previous.current === 'streaming' && pane) pane.scrollTop = 0
    previous.current = presentation
  }, [presentation, status])
  useLayoutEffect(() => { if (!handoff) height.current = surface.current?.offsetHeight ?? 0 }, [handoff, rewriting, notes.enhanced])
  // Warm the normal unroll and ink during the fade, so the first words are ready at the handoff.
  const draft = useSmoothText(writing ? notes.draft : '', writing, { minCommitMs: 32 })
  if (presentation === 'transcribing') return <SummaryWaiting transcribing />
  if (presentation === 'failed') {
    return (
      <InlineError testId="note-enhanced-failed">
        <span>{t("Yogurt couldn't generate this summary.")}</span>
        <button onClick={onRetry} className="workspace-button">{t('Try again')}</button>
      </InlineError>
    )
  }
  if (presentation === 'stopped') return <div className="note-empty empty-state" data-testid="note-enhanced-stopped">
    <div className="empty-state-content">
      <div className="empty-tile"><FileText size={28} aria-hidden="true" /></div>
      <div className="transcript-empty-notice">
        <p>{t('No summary yet.')}</p>
        <button type="button" onClick={onRetry} className="summary-generate workspace-button">{t('Generate summary')}</button>
      </div>
    </div>
  </div>
  if (presentation === 'empty') return <p data-testid="note-enhanced-empty" className="text-[15px] text-muted">{t('There is no transcript or typed note to summarize.')}</p>
  if (presentation === 'waiting') {
    return (
      <NotesModelWait downloading={(percent) => (
        <p data-testid="note-enhanced-model-download" role="status" className="text-[15px] text-muted">{t("Your summary is waiting for Yogurt's AI to download.")} {percent && <span className="whitespace-nowrap">{percent}</span>}</p>
      )}>
        <SummaryWaiting part={status === 'writing' ? notes.part : undefined} />
      </NotesModelWait>
    )
  }
  return (
    <div data-testid="note-enhanced" data-status={status} className={presentation === 'streaming' ? 'streaming' : ''}>
      {status === 'failed' && <InlineError testId="note-enhanced-rewrite-failed" className="mb-6">
        <span>{t("Yogurt couldn't regenerate the summary, so your previous version is still shown.")}</span>
        <button onClick={onRetry} className="workspace-button">{t('Try again')}</button>
      </InlineError>}
      {rewriting && <SummaryWaiting outline={false} part={status === 'writing' ? notes.part : undefined} />}
      <div ref={surface} className="summary-rewrite" data-rewriting={rewriting} data-handoff={handoff} data-resetting={presentation === 'reset'} style={handoff ? { minHeight: height.current } : undefined}>
        <div className="summary-result">
          <Editor focus={focus} testId="note-enhanced-editor" label={t('Summary')} className="enhanced" markdown={handoff ? notes.enhanced ?? '' : writing ? draft : notes.enhanced ?? ''} streaming={writing && !handoff} editable={!writing && !rewriting && !disabled} onChange={onChange} onBlur={onBlur} />
        </div>
      </div>
      {/* the caret dot and the Summarizing pill show progress; a visible label here would ride the end of the text up and down */}
      {writing && <p className="sr-only" aria-live="polite">{t('Generating notes…')}</p>}
    </div>
  )
}
