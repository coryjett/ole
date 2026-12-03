// Ole: the transcript in the call's side panel (#184), below Right now, Main topics and open questions. The pure
// parts are here; the components are in OleCallPanel.tsx.

/** where the panel's collapsed transcript is remembered on this Mac (as the Ask column's choice is, ASK_COLUMN_KEY) */
export const PANEL_TRANSCRIPT_KEY = 'ole:panel-transcript-collapsed'
/** transcript lines the panel keeps, newest last */
export const PANEL_TRANSCRIPT_LINES = 12

type Store = Pick<Storage, 'getItem' | 'setItem'>
const store = (): Store | undefined => {
  try { return globalThis.localStorage ?? undefined } catch { return undefined }
}

/** the remembered choice, read synchronously so the first paint is right; open unless collapsed was saved */
export function readPanelTranscriptCollapsed(s: Store | undefined = store()): boolean {
  try { return s?.getItem(PANEL_TRANSCRIPT_KEY) === '1' } catch { return false }
}

/** remembers the choice; a storage that throws (private mode, full) just doesn't remember */
export function writePanelTranscriptCollapsed(collapsed: boolean, s: Store | undefined = store()): void {
  try { s?.setItem(PANEL_TRANSCRIPT_KEY, collapsed ? '1' : '0') } catch { /* not remembered */ }
}

export type PanelLine = { track: 'me' | 'them'; speaker: string | null; text: string; startMs: number }

/** the lines with a new one added in call-time order, the newest PANEL_TRANSCRIPT_LINES kept; an empty line is ignored */
export function withLine(lines: readonly PanelLine[], line: PanelLine): PanelLine[] {
  if (!line.text.trim()) return [...lines]
  return [...lines, line].sort((a, b) => a.startMs - b.startMs).slice(-PANEL_TRANSCRIPT_LINES)
}

/** who said a line: You on the mic, else the name the call showed, else Them */
export const lineWho = (l: Pick<PanelLine, 'track' | 'speaker'>) => l.track === 'me' ? 'You' : l.speaker?.trim() || 'Them'
