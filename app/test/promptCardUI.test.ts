import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { PromptCard, reminderTime } from '../src/renderer/src/windows/Prompt'
import { LOCALES, setLanguage, t } from '../src/shared/i18n'
import { eventTimeRange } from '../src/shared/dates'

const view = { kind: 'reminder' as const, key: 'fixture', title: 'Standup', start: 180_000, end: 3_180_000 }
afterEach(() => { setLanguage('en'); vi.useRealTimers() })
it.each(LOCALES.map(l => l.id))('renders the real reminder and its localized actions and time in %s', locale => {
  vi.useFakeTimers(); vi.setSystemTime(0); setLanguage(locale)
  const html = renderToStaticMarkup(createElement(PromptCard, { view, onAction() {} }))
  expect(html).toContain('Standup')
  expect(html).toContain(t('in {count}m', { count: 3 }))
  expect(html).toContain(eventTimeRange(view.start, view.end))
  expect(html).toContain(t('Join and record'))
  expect(html).toContain(t('Not now'))
  expect(html).toContain('role="timer" aria-live="off"')
  expect(html).not.toContain('{count}')
  expect(html).not.toContain('prompt-countdown')
  if (locale !== 'en') expect(t('in {count}m', { count: 3 })).not.toBe('in 3m')
})

it('fades only opacity for 150ms ease-out and keeps the existing reduced-motion treatment', () => {
  const css = readFileSync(new URL('../src/renderer/src/setup.css', import.meta.url), 'utf8')
  expect(css).toMatch(/\.call-prompt-countdown\s*\{[^}]*transition:opacity 150ms ease-out;/)
  expect(css).toMatch(/\[data-paused=true\] \.call-prompt-countdown\s*\{[^}]*animation-play-state:paused;opacity:0;/)
  expect(css).toMatch(/prefers-reduced-motion:reduce\)\s*\{\s*\.call-prompt-countdown\s*\{[^}]*display:none;/)
})

it.each(LOCALES.map(l => l.id))('says Now for the first three minutes, then how long ago, in %s', locale => {
  setLanguage(locale)
  expect(reminderTime(600_000, 420_000)).toBe(t('in {count}m', { count: 3 }))
  expect(reminderTime(600_000, 600_000)).toBe(t('Now'))
  expect(reminderTime(600_000, 779_999)).toBe(t('Now'))
  expect(reminderTime(600_000, 780_000)).toBe(t('{count}m ago', { count: 3 }))
  expect(reminderTime(600_000, 1_139_999)).toBe(t('{count}m ago', { count: 8 }))
  expect(t('{count}m ago', { count: 3 })).not.toContain('{count}')
  if (locale === 'en') expect(reminderTime(600_000, 780_000)).toBe('3m ago')
})
