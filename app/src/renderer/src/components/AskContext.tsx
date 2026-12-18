import { useContext } from 'react'
import { WorkspaceFolders } from '../folders'
import { ChevronDown, FileText } from './Icons'
import type { ContextTarget } from '../../../shared/askContext'
import { DEFAULT_FOLDER_APPEARANCE } from '../../../shared/folderAppearance'
import { FolderGlyph } from './FolderAppearance'
import { compactCount, tx } from '../i18n'
import { language, moreItems, t } from '../../../shared/i18n'
import type { AgentStep } from '../../../shared/askAgent'

export const chipTitle = (c: ContextTarget) => c.title.trim() || (c.kind === 'meeting' ? t('Untitled meeting') : t('Folder'))
export const scopeLabel = (chips: ContextTarget[]) => ({
  name: chips.length ? chipTitle(chips[0]) : t('All meetings'),
  others: chips.length > 1 ? moreItems(chips.length - 1) : '',
})

export function ContextIcon({ target }: { target: ContextTarget }) {
  const folders = useContext(WorkspaceFolders)
  if (target.kind === 'meeting') return <FileText size={14} aria-hidden="true" />
  const folder = folders?.find(item => item.id === target.id)
  return <FolderGlyph appearance={folder ?? DEFAULT_FOLDER_APPEARANCE} size={14} />
}

export function AskContext({ chips }: { chips: ContextTarget[] }) {
  const name = chips.length ? chipTitle(chips[0]) : t('All meetings')
  return <>{chips[0] && <ContextIcon target={chips[0]} />}<span className="ask-scope-label"><span className="ask-scope-name">{name}</span>
    {chips.length > 1 && <span className="ask-scope-others"> {compactCount(chips.length - 1)}</span>}</span><ChevronDown size={12} aria-hidden="true" /></>
}


/** Ole (0.1.8): the person's own sources (MCP servers) an answer looked up and heard back from, each once */
export const searchedServers = (steps: AgentStep[] | undefined): string[] =>
  [...new Set((steps ?? []).flatMap(s => s.kind === 'server' && s.call?.status === 'done' && s.server ? [s.server] : []))]

export function AnswerScope({ chips, servers = [] }: { chips: ContextTarget[]; servers?: string[] }) {
  const label = scopeLabel(chips)
  // Ole (0.1.8): what was actually searched: the meetings, and the sources that answered ("Searched meetings and Example CRM");
  // Ole's words are English, like the rest of Ole's text
  const sources = servers.length ? new Intl.ListFormat(language(), { type: 'conjunction' }).format(servers) : ''
  return <>
    <span aria-hidden="true">·</span>
    <span className="chat-answer-scope" data-testid="chat-answer-scope" title={[...(chips.length ? chips.map(chipTitle) : [label.name]), ...servers].join('\n')}>
      {chips.length ? <>{tx('Searched {name}', { name: <span className="ask-scope-label"><bdi className="ask-scope-name">{label.name}</bdi>
        {label.others && <span className="ask-scope-others">{` ${label.others}`}</span>}</span> })}{sources && <> and <bdi className="ask-scope-sources">{sources}</bdi></>}</>
        : sources ? <span className="ask-scope-name">Searched meetings and <bdi>{sources}</bdi></span> : <span className="ask-scope-name">{t('Searched all meetings')}</span>}
    </span>
  </>
}
