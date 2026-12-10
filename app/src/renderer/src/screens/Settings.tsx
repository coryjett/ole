import { LoadingContent } from '../components/LoadingContent'
import { OleSettings } from '../ole/OleSettings'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, Download, ExternalLink, Globe, Lock, Upload, FileText } from 'lucide-react'
import type { Access, AppVisibility, McpStatus, PermissionKind, PermissionStatus, SetupState, Theme, UpdateStatus } from '../../../shared/types'
import { notesDownloadText, notesUpgradeSize } from '../notesSetup'
import { permissionCopy } from '../permissionCopy'
import { LOCALES, t } from '../../../shared/i18n'
import { onMac, osWords } from '../keys'
import { applyLanguage } from '../i18n'
import { flushOpenNotes } from '../noteAutosave'
import { Jargon } from '../components/Jargon'
import { SpokenSetting } from '../components/SpokenSetting'
import { useScrollMemory } from '../useScrollMemory'
import { appShortcuts } from '../components/Shortcuts'
import { CalendarSettings } from '../components/CalendarSettings'
import { supportedKinds, settingsPage } from '../../../shared/platform'
import { Swap, SwapText } from '../components/Swap'

const THEMES = () => [['system', osWords({ mac: t('Match my Mac'), windows: t('Match Windows'), linux: t('Match my system') })], ['light', t('Light')], ['dark', t('Dark')]] as const
// each computer's own words for starting at login and its icon's place: the menu bar, the notification area, the tray
const loginLabel = () => osWords({ mac: t('Open Yogurt when your Mac starts'), windows: t('Open Yogurt when Windows starts'), linux: t('Open Yogurt when you log in') })
const trayLabel = () => window.yogurt.os === 'win32' ? t('Show Yogurt in the notification area') : t('Show Yogurt in the tray')

/** Settings, kept small: what Yogurt may use, your name, open at login, stop when the call ends, light or dark, a backup and updates. Nothing technical. */
/** focus: the setting a toast's Settings button opens, recordings or notes-model */
export function Settings({ revision = 0, focus }: { revision?: number; focus?: string }) {
  const [perms, setPerms] = useState<PermissionStatus>()
  const [prefs, setPrefs] = useState<{ theme: Theme; openAtLogin: boolean; showInMenuBar: boolean; appVisibility: AppVisibility; myName: string; macName: string; stopWhenCallEnds: boolean; recordingReminder: boolean; keepRecordings: boolean }>()
  const [name, setName] = useState('')
  const [generalReady, setGeneralReady] = useState(false)
  const scroll = useScrollMemory<HTMLDivElement>('settings', !!prefs && !!perms)
  useEffect(() => { void window.yogurt.settings.get().then(setPrefs) }, [revision])
  const reload = useCallback(() => { void window.yogurt.permissions.status().then(setPerms) }, [])
  useEffect(() => {
    reload()
    void window.yogurt.settings.get().then((p) => { setPrefs(p); setName(p.myName) })
    // back from System Settings: show what changed there
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [reload])
  const theme = (v: Theme) => { setPrefs((p) => p && { ...p, theme: v }); void window.yogurt.settings.setTheme(v) }
  /** saved when they leave the field or press Return; blank goes back to the Mac's name */
  const saveName = () => {
    if (!prefs) return
    const clean = name.replace(/\s+/g, ' ').trim()
    const next = clean || prefs.macName
    setName(next); setPrefs({ ...prefs, myName: next })
    void window.yogurt.settings.setName(clean)
  }
  const login = () => {
    if (!prefs) return
    const on = !prefs.openAtLogin
    setPrefs({ ...prefs, openAtLogin: on }); void window.yogurt.settings.setOpenAtLogin(on)
  }
  const autoStop = () => {
    if (!prefs) return
    const on = !prefs.stopWhenCallEnds
    setPrefs({ ...prefs, stopWhenCallEnds: on }); void window.yogurt.settings.setStopWhenCallEnds(on)
  }
  const menuBar = async () => {
    if (!prefs) return
    await window.yogurt.settings.setShowInMenuBar(!prefs.showInMenuBar)
    setPrefs(await window.yogurt.settings.get())
  }
  const visibility = async (choice: AppVisibility) => {
    await window.yogurt.settings.setAppVisibility(choice)
    setPrefs(await window.yogurt.settings.get())
  }

  return (
    <div data-testid="settings" className="settings-screen">
      <div className="settings-titlebar-space" />
      <div className="settings-scroll" ref={scroll}>
        <div className="settings-content">
          <h1 data-testid="settings-heading" className="settings-heading">{t('Settings')}</h1>

          <h2 className="settings-section-heading">{t('General')}</h2>
          <div className="settings-group"><LoadingContent pending={!prefs} testId="settings-loading" onReady={() => setGeneralReady(true)}>
            <div className="settings-row">
              <label htmlFor="settings-theme" className="settings-label settings-row-copy">{t('Appearance')}</label>
              <span className="settings-select-wrap">
                <select id="settings-theme" data-testid="settings-theme" value={prefs?.theme ?? 'system'} disabled={!prefs}
                  onChange={(e) => theme(e.target.value as Theme)} className="settings-select">
                  {THEMES().map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
                <ChevronDown size={14} aria-hidden="true" />
              </span>
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <label htmlFor="settings-name" className="settings-label">{t('Your name')}</label>
                <p className="settings-description">{t('Yogurt uses your name to identify you in calls.')}</p>
              </div>
              <input id="settings-name" data-testid="settings-name" value={name} maxLength={80} autoComplete="name" spellCheck={false}
                onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                className="settings-name-field" />
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <p className="settings-label">{loginLabel()}</p>
                <p className="settings-description">{t('It runs in the background, ready for your first call.')}</p>
              </div>
              <button data-testid="login-toggle" role="switch" aria-checked={!!prefs?.openAtLogin} aria-label={loginLabel()} onClick={login}
                className="settings-toggle">
                <span className="settings-toggle-knob" />
              </button>
            </div>
            {onMac() ? <div className="settings-row">
              <label htmlFor="settings-visibility" className="settings-label settings-row-copy truncate">{t('Show Yogurt in')}</label>
              <span className="settings-select-wrap">
                <select id="settings-visibility" data-testid="settings-visibility" value={prefs?.appVisibility ?? 'both'} disabled={!prefs}
                  onChange={(e) => void visibility(e.target.value as AppVisibility)} className="settings-select">
                  <option value="both">{t('Menu bar and Dock')}</option>
                  <option value="menu-bar">{t('Menu bar only')}</option>
                  <option value="dock">{t('Dock only')}</option>
                </select>
                <ChevronDown size={14} aria-hidden="true" />
              </span>
            </div> : <div className="settings-row">
              <p className="settings-label settings-row-copy truncate">{trayLabel()}</p>
              <button data-testid="menu-bar-toggle" role="switch" aria-checked={!!prefs?.showInMenuBar} aria-label={trayLabel()} onClick={menuBar}
                className="settings-toggle"><span className="settings-toggle-knob" /></button>
            </div>}
            <div className="settings-row">
              <div className="settings-row-copy">
                <p className="settings-label">{t('Finish recording when the call ends')}</p>
                <p className="settings-description">{t('Automatically end the recording a few seconds after you hang up.')}</p>
              </div>
              <button data-testid="autostop-toggle" role="switch" aria-checked={!!prefs?.stopWhenCallEnds} aria-label={t('Finish recording when the call ends')} onClick={autoStop}
                className="settings-toggle">
                <span className="settings-toggle-knob" />
              </button>
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <p className="settings-label">{t('Recording reminder')}</p>
                <p className="settings-description">{t('Show a brief reminder when recording starts.')}</p>
              </div>
              <button data-testid="recording-reminder-toggle" role="switch" aria-checked={!!prefs?.recordingReminder} aria-label={t('Recording reminder')}
                onClick={() => { if (!prefs) return; const on = !prefs.recordingReminder; setPrefs({ ...prefs, recordingReminder: on }); void window.yogurt.settings.setRecordingReminder(on) }}
                className="settings-toggle"><span className="settings-toggle-knob" /></button>
            </div>
            <RecordingSetting reveal={focus === 'recordings' && generalReady && !!perms} on={prefs?.keepRecordings ?? true} disabled={!prefs} onChange={async on => {
              await window.yogurt.settings.setKeepRecordings(on)
              setPrefs(p => p && { ...p, keepRecordings: on })
            }} />
            <NotesModel reveal={focus === 'notes-model'} />
          </LoadingContent></div>

          <h2 className="settings-section-heading">{t('What Yogurt can use')}</h2>
          <LoadingContent pending={!perms}><ul className="settings-group">
            {supportedKinds(window.yogurt.capabilities).map((k) => <PermissionRow key={k} kind={k} status={perms?.[k]} onAsk={() => void window.yogurt.permissions.request(k).then(reload)} />)}
          </ul></LoadingContent>

          {window.yogurt.capabilities.calendar && <CalendarSettings />}

          <h2 className="settings-section-heading">{t('Language')}</h2>
          <div data-testid="settings-language" className="settings-group">
            <AppLanguage />
            <SummaryLanguage />
            <SpokenSetting />
            <Jargon />
          </div>

          <Backup />

          <OleSettings api={window.yogurt.ole} />

          <AiApps />

          <Updates />

          <h2 className="settings-section-heading">{t('Keyboard shortcuts')}</h2>
          <dl data-testid="settings-shortcuts" className="settings-group settings-shortcuts">
            {appShortcuts().map(([label, keys]) =>
              <div className="settings-row" key={keys}><dt>{label}</dt><dd><kbd>{keys}</kbd></dd></div>)}
          </dl>

          <p className="settings-privacy"><Lock size={12} aria-hidden="true" />{t('Yogurt stores your meetings, notes and audio on this computer.')}</p>
        </div>
      </div>
    </div>
  )
}

function NotesModel({ reveal = false }: { reveal?: boolean }) {
  const [setup, setSetup] = useState<SetupState>()
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => { if (reveal && setup?.notesUpgradeBytes) row.current?.scrollIntoView({ block: 'center', behavior: 'instant' }) }, [reveal, setup?.notesUpgradeBytes])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current = false, active = true
    const off = window.yogurt.setup.onState(state => { current = true; setSetup(state) })
    void window.yogurt.setup.state().then(state => { if (active && !current) setSetup(state) })
    return () => { active = false; off() }
  }, [])
  if (!setup?.notesUpgradeBytes) return null
  const downloading = setup.notesUpgradePending || setup.notesUpgradeDownloading
  const act = async () => {
    setBusy(true); setFailed(false)
    try {
      if (setup.notesUpgradeInstalled) await window.yogurt.setup.removeUpgrade()
      else if (downloading) await window.yogurt.setup.skipUpgrade()
      else await window.yogurt.setup.downloadUpgrade()
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  return <div ref={row} className={`settings-row${reveal ? ' settings-reveal' : ''}`} data-testid="settings-notes-model">
    <div className="settings-row-copy">
      <p className="settings-label">{t('Better notes model')}</p>
      <p className="settings-description">{setup.notesRestoreFraction !== undefined
        ? t('Getting the smaller model · {progress}', { progress: notesDownloadText(setup).detail })
        : downloading ? notesDownloadText(setup).detail : setup.notesUpgradeInstalled
        ? t('Removing this model restores the smaller one.')
        : t("More detailed, accurate notes. Replaces the current model, so you don't keep both.")}</p>
      {setup.notesRestoreFraction !== undefined && <p className="settings-description">{t('The larger model keeps running summaries and Ask until then, and is removed after.')}</p>}
      {setup.notesUpgradeError && <p className="settings-description">{setup.notesUpgradeError}</p>}
      {failed && <p role="alert" className="settings-description">{t("Yogurt couldn't change the notes model.")}</p>}
    </div>
    <button data-testid="settings-notes-model-action" className="workspace-button settings-action" aria-busy={busy || setup.notesUpgradeChanging} disabled={busy || setup.notesUpgradeChanging} onClick={() => void act()}>
      {setup.notesUpgradeInstalled ? (busy || setup.notesUpgradeChanging ? t('Removing…') : t('Remove')) : downloading ? t('Skip') : t('Download ({size} GB)', { size: notesUpgradeSize(setup.notesUpgradeBytes) })}
    </button>
  </div>
}

/** Settings → Language: the interface's language, the Mac's unless one is picked. It changes at once, in every window */
function AppLanguage() {
  const [s, setS] = useState<{ language: string; systemLocale: string }>()
  useEffect(() => { void window.yogurt.settings.get().then(setS) }, [])
  const pick = (language: string) => {
    setS((p) => p && { ...p, language })
    void window.yogurt.settings.setLanguage(language).then(applyLanguage)
  }
  const system = LOCALES.find((l) => l.id === s?.systemLocale)?.name ?? 'English'
  return (
    <LoadingContent pending={!s} testId="language-loading"><div className="settings-row">
      <span className="settings-permission-icon"><Globe size={17} strokeWidth={1.75} aria-hidden="true" /></span>
      <div className="settings-row-copy">
        <label htmlFor="settings-app-language" className="settings-label">{t('App language')}</label>
        <p className="settings-description">{t("This changes the language of Yogurt's menus and buttons.")}</p>
      </div>
      <span className="settings-select-wrap">
      <select id="settings-app-language" data-testid="settings-app-language" value={s?.language ?? ''} disabled={!s} onChange={(e) => pick(e.target.value)} className="settings-select">
        <option value="">{t('System language ({name})', { name: system })}</option>
        {/* each in its own name, so anyone can find theirs */}
        {LOCALES.map((l) => <option key={l.id} value={l.id} lang={l.id}>{l.name}</option>)}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
      </span>
    </div></LoadingContent>
  )
}

function SummaryLanguage() {
  const [language, setLanguage] = useState<string>()
  useEffect(() => { void window.yogurt.settings.get().then((s) => setLanguage(s.summaryLanguage)) }, [])
  const pick = (value: string) => {
    setLanguage(value)
    void window.yogurt.settings.setSummaryLanguage(value)
  }
  return (
    <LoadingContent pending={language === undefined}><div className="settings-row">
      <span className="settings-permission-icon"><FileText size={17} strokeWidth={1.75} aria-hidden="true" /></span>
      <div className="settings-row-copy">
        <label htmlFor="settings-summary-language" className="settings-label">{t('Summary language')}</label>
        <p id="settings-summary-language-description" className="settings-description">{t('Used for new summaries and when you write them again.')}</p>
      </div>
      <span className="settings-select-wrap">
        <select id="settings-summary-language" data-testid="settings-summary-language" aria-describedby="settings-summary-language-description" value={language ?? ''} disabled={language === undefined} onChange={(e) => pick(e.target.value)} className="settings-select">
          <option value="">{t('Same as the meeting')}</option>
          {LOCALES.map((l) => <option key={l.id} value={l.id} lang={l.id}>{l.name}</option>)}
        </select>
        <ChevronDown size={14} aria-hidden="true" />
      </span>
    </div></LoadingContent>
  )
}

export function PermissionRow({ kind, status, onAsk }: { kind: PermissionKind; status?: Access; onAsk(): void }) {
  const c = permissionCopy(kind)
  const Icon = c.icon
  const ask = status === 'unknown' && kind !== 'accessibility'
  const turnOn = ask || status === 'denied' && kind !== 'accessibility' && kind !== 'notifications'
  const granted = status === 'granted'
  return (
    <li data-testid="permission-row" data-kind={kind} data-status={status ?? ''} className="settings-row">
      <span className="settings-permission-icon"><Icon size={17} strokeWidth={1.75} aria-hidden="true" /></span>
      <div className="settings-row-copy">
        <p className="settings-permission-label">
          {c.name}
          {status && !(status === 'unknown' && turnOn) && <span data-testid="permission-status" className="settings-permission-status">
            {status === 'granted' ? t('On') : status === 'denied' ? t('Off') : status === 'unknown' ? t('Not set up')
              : status === 'asked' ? t('Check in Settings') : t('Managed by your organization')}
          </span>}
        </p>
        <p className="settings-description">{c.reason}</p>
      </div>
      {status !== 'restricted' && (ask || settingsPage(globalThis.window?.yogurt?.os ?? 'darwin', kind)) ? (
        <button data-testid={ask ? 'permission-ask' : 'permission-open'} onClick={ask ? onAsk : () => void window.yogurt.permissions.open(kind)}
          className={`workspace-button settings-action${granted ? '' : ' primary'}`}>
          <span>{!status || granted ? t('Manage') : turnOn ? t('Turn on') : osWords({ mac: t('Open System Settings'), other: t('Open Settings') })}</span>
          {!ask && <ExternalLink size={13} aria-hidden="true" className="shrink-0 rtl:-scale-x-100" />}
        </button>
      ) : null}
    </li>
  )
}

type Said = { kind: 'exported'; count: number } | { kind: 'imported'; added: number; skipped: number } | { kind: 'error'; text: string; meetingId?: string }

/** Ole (#201): the shortest passphrase a sealed backup takes (backupIpc.ts MIN_PASSPHRASE) */
const MIN_PASSPHRASE = 8

/** every meeting to one file, and back: for a new Mac or after reinstalling. Ole (#201): sealed with a passphrase */
function Backup() {
  const [recording, setRecording] = useState(false)
  const [busy, setBusy] = useState<'export' | 'import' | null>(null)
  const [said, setSaid] = useState<Said | null>(null)
  /** the passphrase form: for a backup to export, or for the sealed backup picked to import */
  const [form, setForm] = useState<'export' | 'import' | null>(null)
  const [pass, setPass] = useState('')
  const [again, setAgain] = useState('')
  useEffect(() => {
    const check = () => void window.yogurt.backup.status().then((s) => setRecording(s.recording))
    check()
    return window.yogurt.meetings.onChange(check)
  }, [])
  const closeForm = () => { setForm(null); setPass(''); setAgain('') }
  const exportAll = async (choice: { passphrase: string } | { unencrypted: true }) => {
    setBusy('export'); setSaid(null)
    // A failed navigation handoff may still be retained by the renderer rather than main.
    if (!await flushOpenNotes().catch(() => false)) {
      setBusy(null); setSaid({ kind: 'error', text: t("Couldn't save your latest changes. Return to your note and try again.") }); return
    }
    const r = await window.yogurt.backup.export(choice).catch(() => ({ ok: false, error: 'failed' } as const)).finally(() => setBusy(null))
    if (r.ok) { closeForm(); setSaid({ kind: 'exported', count: r.meetings }) }
    else if (r.error === 'failed') setSaid({ kind: 'error', text: t("Couldn't save the backup. Try again, or pick another place.") })
    else if (r.error === 'unsaved') setSaid({ kind: 'error', text: t("Save your latest note changes before exporting a backup."), meetingId: r.meetingId })
  }
  const exportSealed = () => {
    if (pass.length < MIN_PASSPHRASE) { setSaid({ kind: 'error', text: t('Use a passphrase of at least 8 characters.') }); return }
    if (pass !== again) { setSaid({ kind: 'error', text: t("The passphrases don't match.") }); return }
    void exportAll({ passphrase: pass })
  }
  const importAll = async (passphrase?: string) => {
    setBusy('import'); setSaid(null)
    const r = await window.yogurt.backup.import(passphrase ? { passphrase } : undefined).catch(() => ({ ok: false, error: 'failed' } as const)).finally(() => setBusy(null))
    if (r.ok) { closeForm(); setSaid({ kind: 'imported', added: r.added, skipped: r.skipped }); return }
    if (r.error === 'passphrase') { setForm('import'); setPass(''); setSaid(null); return }
    const text = {
      cancelled: '', recording: t('You can import once the recording stops.'),
      newer: t('This backup is from a newer Yogurt. Update Yogurt, then try again.'),
      invalid: t("That file isn't an Ole backup."),
      failed: t("Couldn't import that backup. Try again."),
      passphrase: '',
      'wrong-passphrase': t("That passphrase doesn't open this backup."),
    }[r.error]
    if (r.error !== 'wrong-passphrase') closeForm()
    if (text) setSaid({ kind: 'error', text })
  }
  const pill = 'workspace-button'
  return (
    <>
      <h2 className="settings-section-heading">{t('Backup')}</h2>
      <div data-testid="backup" className="settings-group settings-backup">
        <p className="settings-description">{t('You can back up meetings, notes, transcripts and saved audio in one file.')}</p>
        <div className="settings-backup-actions">
          <button data-testid="backup-export" disabled={!!busy} onClick={() => { setSaid(null); setForm('export'); setPass(''); setAgain('') }} className={pill}>
            <Download size={14} aria-hidden="true" className="text-muted" />{busy === 'export' ? t('Exporting…') : t('Export backup')}
          </button>
          <button data-testid="backup-import" disabled={!!busy || recording} onClick={() => { closeForm(); void importAll() }} className={pill}>
            <Upload size={14} aria-hidden="true" className="text-muted" />{busy === 'import' ? t('Importing…') : t('Import notes')}
          </button>
          {recording && <span data-testid="backup-wait" className="settings-description">{t('You can import once the recording stops.')}</span>}
        </div>
        {form && (
          <form data-testid="backup-passphrase-form" className="settings-backup-actions" onSubmit={(e) => { e.preventDefault(); if (form === 'export') exportSealed(); else void importAll(pass) }}>
            <p className="settings-description">{form === 'export'
              ? t('The backup is encrypted with a passphrase. You need it to import the backup; Yogurt can\'t recover it.')
              : t('This backup is encrypted. Enter its passphrase.')}</p>
            <input data-testid="backup-passphrase" type="password" autoComplete="new-password" spellCheck={false} aria-label={t('Passphrase')} placeholder={t('Passphrase')}
              value={pass} onChange={(e) => setPass(e.target.value)} className="settings-name-field" autoFocus />
            {form === 'export' && <input data-testid="backup-passphrase-again" type="password" autoComplete="new-password" spellCheck={false} aria-label={t('Passphrase again')} placeholder={t('Passphrase again')}
              value={again} onChange={(e) => setAgain(e.target.value)} className="settings-name-field" />}
            <button data-testid="backup-passphrase-go" type="submit" disabled={!!busy || !pass} className={pill}>{form === 'export' ? t('Export backup') : t('Import notes')}</button>
            <button data-testid="backup-passphrase-cancel" type="button" disabled={!!busy} onClick={closeForm} className="ghost-btn">{t('Cancel')}</button>
            {form === 'export' && <button data-testid="backup-export-unencrypted" type="button" disabled={!!busy} onClick={() => void exportAll({ unencrypted: true })} className="ghost-btn">{t('Export without a passphrase…')}</button>}
          </form>
        )}
        <div aria-live="polite">
          {said && (
            <p data-testid="backup-said" data-kind={said.kind} className={`settings-backup-status ${said.kind === 'error' ? 'text-danger' : 'text-ink'}`}>
              {said.kind === 'exported' && <>
                <span className="flex items-center gap-1.5"><Check size={14} aria-hidden="true" className="text-muted" />{t('Exported {count} meetings', { count: said.count })}</span>
                <button data-testid="backup-show" onClick={() => window.yogurt.backup.show()} className="ghost-btn">{osWords({ mac: t('Show in Finder'), windows: t('Show in File Explorer'), linux: t('Show in Files') })}</button>
              </>}
              {said.kind === 'imported' && <span className="flex items-center gap-1.5"><Check size={14} aria-hidden="true" className="text-muted" />
                {said.added ? t('Added {count} meetings.', { count: said.added }) : t('Nothing new in this backup.')}
                {said.skipped > 0 && ' ' + t('{count} were already here.', { count: said.skipped })}</span>}
              {said.kind === 'error' && <>{said.text}{said.meetingId && <button data-testid="backup-open-note" className="ghost-btn" onClick={() => window.yogurt.nav.go(`/note/${said.meetingId}`)}>{t('Open note')}</button>}</>}
            </p>
          )}
        </div>
      </div>
    </>
  )
}

/** AI apps on this Mac reading meetings through MCP: off until turned on, with what that means */
function AiApps() {
  const [status, setStatus] = useState<McpStatus>()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    void window.yogurt.mcp.status().then(setStatus)
    return window.yogurt.mcp.onClients((clients) => setStatus((s) => s && { ...s, clients }))
  }, [])
  const toggle = () => { if (status) { setStatus({ ...status, enabled: !status.enabled }); void window.yogurt.mcp.set(!status.enabled).then(setStatus) } }
  const copy = () => { if (status) void navigator.clipboard.writeText(status.command).then(() => setCopied(true)) }
  const on = !!status?.enabled
  return (
    <>
      <h2 className="settings-section-heading">{t('AI apps')}</h2>
      <LoadingContent pending={!status} testId="ai-apps-loading"><div data-testid="ai-apps" className="settings-group">
        <div className="settings-row">
          <div className="settings-row-copy">
            <p className="settings-label">{t('Let AI apps read your meetings')}</p>
            <p className="settings-description">{osWords({ mac: t('Apps on this Mac can read your meetings, notes, transcripts and recordings. If an app uses an online AI, what it reads goes to that AI.'), other: t('Apps on this computer can read your meetings, notes, transcripts and recordings. If an app uses an online AI, what it reads goes to that AI.') })}</p>
          </div>
          <button data-testid="ai-apps-toggle" role="switch" aria-checked={on} aria-label={t('Let AI apps read your meetings')} onClick={toggle} className="settings-toggle">
            <span className="settings-toggle-knob" />
          </button>
        </div>
        {on && status &&
          <div className="settings-row">
            <div className="settings-row-copy">
              <p className="settings-description">{t('Copy this command and add it as a local MCP server in your AI app.')}</p>
              <div className="mt-3 flex min-w-0 items-center gap-2 rounded-md border border-line bg-bg p-1.5">
                <input data-testid="ai-apps-command" aria-label={t('MCP command')} dir="ltr" readOnly value={status.command} className="min-w-0 flex-1 bg-transparent px-2 font-mono text-[12px] text-muted" />
                <button data-testid="ai-apps-copy" onClick={copy} className="workspace-button shrink-0">
                  <Swap show={copied ? 'done' : 'copy'} options={{ copy: <Copy size={14} className="text-muted" />, done: <Check size={14} className="text-muted" /> }} /><SwapText text={copied ? t('Copied') : t('Copy')} widest={t('Copied')} />
                </button>
              </div>
              {status.clients.length > 0 && <p data-testid="ai-apps-clients" aria-live="polite" className="mt-3 text-[12px] leading-[18px] text-muted">
                {t('Connected apps · {apps}', { apps: [...new Set(status.clients)].join(', ') })}
              </p>}
            </div>
          </div>
        }
      </div></LoadingContent>
    </>
  )
}

/** the version, and in a build that updates itself: the switch, what it's doing, Check now, and Restart Yogurt once a new version is ready */
function Updates() {
  const [status, setStatus] = useState<UpdateStatus>()
  const [blocked, setBlocked] = useState(false)
  useEffect(() => {
    void window.yogurt.updates.status().then(setStatus)
    return window.yogurt.updates.onStatus(setStatus)
  }, [])
  const toggle = () => { if (status) { setStatus({ ...status, on: !status.on }); void window.yogurt.updates.set(!status.on).then(setStatus) } }
  const restart = () => void window.yogurt.updates.restart().then((ok) => setBlocked(!ok))
  const togglePreview = (on: boolean) => { if (status) { setStatus({ ...status, preview: on }); void window.yogurt.updates.setPreview(on).then(setStatus) } }
  const said = status?.available ? {
    idle: '', latest: t('Up to date'), checking: t('Checking for updates…'), error: t("Couldn't check for updates."),
    downloading: t('Downloading version {version}…', { version: status.next ?? '' }), ready: t('Yogurt {version} is ready', { version: status.next ?? '' }),
  }[status.state] : ''
  return (
    <>
      <h2 className="settings-section-heading">{t('Updates')}</h2>
      <LoadingContent pending={!status} testId="updates-loading"><div data-testid="updates" className="settings-group">
        {status?.available &&
          <div className="settings-row">
            <div className="settings-row-copy">
              <p className="settings-label">{t('Update Yogurt automatically')}</p>
              <p className="settings-description">{t('New versions download in the background and install when you quit.')}</p>
            </div>
            <button data-testid="updates-toggle" role="switch" aria-checked={status.on} aria-label={t('Update Yogurt automatically')} onClick={toggle} className="settings-toggle">
              <span className="settings-toggle-knob" />
            </button>
          </div>}
        {status?.available && <PreviewBuildsSetting status={status} onChange={togglePreview} />}
        <div className="settings-row">
          <div className="settings-row-copy" aria-live="polite">
            <p data-testid="updates-version" className="settings-label">{t('Version {version}', { version: status?.version ?? '' })}</p>
            {said && <p data-testid="updates-state" data-state={status?.state} className="settings-description">{said}</p>}
            {blocked && <p className="settings-description">{t('You can restart once the recording stops.')}</p>}
          </div>
          {status?.state === 'ready' &&
            <button data-testid="updates-restart" onClick={restart} className="workspace-button settings-action primary">{t('Restart Yogurt')}</button>}
          {status?.available && status.on && (status.state === 'idle' || status.state === 'latest' || status.state === 'error') &&
            <button data-testid="updates-check" onClick={() => void window.yogurt.updates.check()} className="workspace-button settings-action">{status.state === 'error' ? t('Try again') : t('Check now')}</button>}
        </div>
      </div></LoadingContent>
    </>
  )
}

/**
 * Ole: Settings > Updates > Get preview builds. Pre-releases are offered too; turning it off keeps the version that's
 * installed until the next release. Says so when the running version is itself a preview (a version like 0.1.3-rc.1).
 */
export function PreviewBuildsSetting({ status, onChange }: { status: UpdateStatus; onChange(on: boolean): void }) {
  const on = !!status.preview
  return <div data-testid="updates-preview" className="settings-row">
    <div className="settings-row-copy">
      <p className="settings-label">{t('Get preview builds')}</p>
      <p className="settings-description">{t('Preview builds are for testing. They may have bugs, and going back to a released version needs a reinstall. Export a backup first.')}</p>
      {on && /-/.test(status.version) &&
        <p data-testid="updates-preview-running" className="settings-description">{t('Running preview build {version}', { version: status.version })}</p>}
    </div>
    <button data-testid="updates-preview-toggle" role="switch" aria-checked={on} aria-label={t('Get preview builds')} onClick={() => onChange(!on)} className="settings-toggle">
      <span className="settings-toggle-knob" />
    </button>
  </div>
}

/** The recording preference uses the same switch row as the other meeting settings. */
export function RecordingSetting({ on, disabled, onChange, reveal = false }: { on: boolean; disabled?: boolean; onChange: (on: boolean) => Promise<void>; reveal?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!reveal || disabled) return
    row.current?.scrollIntoView({ block: 'center', behavior: 'instant' })
    row.current?.querySelector<HTMLButtonElement>('[role="switch"]')?.focus({ preventScroll: true })
  }, [reveal, disabled])
  return <div ref={row} data-testid="recording-setting" className={`settings-row${reveal && !disabled ? ' settings-reveal' : ''}`}>
    <div className="settings-row-copy">
      <p className="settings-label">{t('Keep audio recordings after meetings')}</p>
      <p className="settings-description">{t("When off, new meetings' audio is deleted once the summary is saved.")}</p>
      {failed && <p role="alert" className="text-danger text-xs">{t("Couldn't save your changes")}</p>}
    </div>
    <button data-testid="keep-recordings-toggle" role="switch" aria-checked={on} aria-label={t('Keep audio recordings after meetings')}
      disabled={disabled || busy} onClick={async () => {
        setBusy(true); setFailed(false)
        try { await onChange(!on) } catch { setFailed(true) } finally { setBusy(false) }
      }} className="settings-toggle"><span className="settings-toggle-knob" /></button>
  </div>
}
