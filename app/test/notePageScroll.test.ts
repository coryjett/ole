import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
it('pins the meeting title and tabs only in windows at least 480px tall, with the shared page ground and cover', () => {
  const pinned = css.slice(css.indexOf('@media (min-height:30rem) {'), css.indexOf('@media (forced-colors:active) { .note-primary-tabs'))
  expect(pinned).toContain('.note-header,.note-tabs-header { position:sticky;background:var(--bg);box-shadow:-1.25rem 0 var(--bg),1.25rem 0 var(--bg); }')
  expect(pinned).toContain('.note-header { inset-block-start:0;z-index:6; }')
  expect(pinned).toContain('.note-tabs-header { inset-block-start:calc(var(--note-heading-height) + var(--note-property-gap) - var(--note-tab-gap));z-index:2; }')
  expect(pinned).not.toMatch(/animation:|transition:/)
  expect(css).toContain('@media (forced-colors:active) { .note-primary-tabs::after { display:none; } }')
})
it('uses one page viewport and leaves the floating player outside it', () => {
  expect(css).toMatch(/\.note-page-scroll \{[^}]*overflow-y:auto;[^}]*scrollbar-gutter:stable both-edges;/)
  expect(css).toContain('.note-page-scroll .transcript-inline [data-testid="transcript"] { overflow:visible; }')
  expect(css).toContain('.main-window .note-notes-pane { overflow:visible; }')
  expect(css).toContain('.note-footer>.transcript-player-dock { bottom:64px;background:transparent; }')
})

it('keeps long folder suggestions within their existing limit inside the labeled property row', () => {
  expect(css).toMatch(/\.note-properties \.note-folder-proposal \{[^}]*max-width:min\(256px,100%\)/)
})
