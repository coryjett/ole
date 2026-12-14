import { settingsSections } from '../../shared/routes'
import { t } from '../../shared/i18n'
import { AudioLines, Bell, Download, FlaskConical, Lightbulb, Link, Mic, SlidersHorizontal } from './components/Icons'
import { PRODUCT_NAME } from '../../shared/brand'

export const sections = {
  general: { label: () => t('General'), icon: SlidersHorizontal },
  notifications: { label: () => t('Notifications'), icon: Bell },
  recording: { label: () => t('Recording & notes'), icon: AudioLines },
  dictation: { label: () => t('Dictation'), icon: Mic },
  connections: { label: () => t('Connections'), icon: Link },
  storage: { label: () => t('Storage & backup'), icon: Download },
  // Ole: its keys, providers, MCP servers, Google Calendar, terms and local data (ole/OleSettings.tsx)
  ole: { label: () => PRODUCT_NAME, icon: Lightbulb },
  // things still being worked on, each a switch (shared/beta.ts)
  beta: { label: () => t('Beta'), icon: FlaskConical },
}

export function sectionFor(focus?: string) {
  if (focus === 'calendar') return 'connections'
  if (focus === 'recordings' || focus === 'import') return 'storage'
  if (focus === 'notes-model') return 'recording'
  return settingsSections.find(id => id === focus) ?? 'general'
}
