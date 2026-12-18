#!/usr/bin/env node
// Ole: release and update-feed checks (#26). Installed copies update from the newest release on solo-io/ole by
// reading its latest-mac.yml; a release must be complete, match what was built, be signed so the installed copies
// accept it (scripts/designated-requirement.cjs), point its feed at solo-io/ole, and be a higher version than the last one.
//
//   node scripts/release-check.mjs newer <version> [repo]        exit 1 unless <version> is above every published release
//   node scripts/release-check.mjs verify <tag> <identity-sha1> [repo]   download a (draft) release and check everything
//   node scripts/release-check.mjs accepted <app> [repo]           exit 1 unless the copies on the newest release and on
//                                                                  the newest full release would take <app> as an update
//   node scripts/release-check.mjs feed [repo]                     read-only health check of what installed copies see
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = 'solo-io/ole'
const DR = createRequire(import.meta.url)('./designated-requirement.cjs')

/** semver order, pre-releases included: 0.1.0-alpha.9 < 0.1.0-alpha.10 < 0.1.0 */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = String(v).replace(/^v/, '').split('-', 2)
    return { nums: core.split('.').map(Number), pre: pre ? pre.split('.') : [] }
  }
  const x = parse(a), y = parse(b)
  for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
  if (!x.pre.length || !y.pre.length) return x.pre.length ? -1 : y.pre.length ? 1 : 0
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q)
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q)
    if (pn !== qn) return pn ? -1 : 1
    if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

/** the fields of electron-builder's latest-mac.yml that installed copies use */
export function parseLatestYml(text) {
  const out = { version: null, path: null, sha512: null, files: [] }
  let file = null
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\s+$/, '')
    let m
    if ((m = line.match(/^version:\s*['"]?([^'"]+)['"]?$/))) out.version = m[1]
    else if ((m = line.match(/^path:\s*(.+)$/))) out.path = m[1].trim()
    else if ((m = line.match(/^sha512:\s*(.+)$/))) out.sha512 = m[1].trim()
    else if ((m = line.match(/^\s+-\s+url:\s*(.+)$/))) { file = { url: m[1].trim(), sha512: null, size: null }; out.files.push(file) }
    else if (file && (m = line.match(/^\s+sha512:\s*(.+)$/))) file.sha512 = m[1].trim()
    else if (file && (m = line.match(/^\s+size:\s*(\d+)$/))) file.size = Number(m[1])
  }
  return out
}

/** what's wrong with a release's update files, given its asset names and sizes; [] when installable */
export function feedProblems(yml, assets, tag) {
  const problems = []
  if (!yml.version) problems.push('latest-mac.yml has no version')
  else if (tag && `v${yml.version}` !== tag) problems.push(`latest-mac.yml says ${yml.version}, the release is ${tag}`)
  if (!yml.files.some(f => f.url.endsWith('.zip'))) problems.push('latest-mac.yml lists no .zip (the Mac updater installs the zip)')
  if (yml.path && !yml.files.some(f => f.url === yml.path)) problems.push(`latest-mac.yml path ${yml.path} is not in its files`)
  for (const f of yml.files) {
    const asset = assets.find(a => a.name === f.url)
    if (!asset) problems.push(`${f.url} is listed in latest-mac.yml but not uploaded`)
    else if (f.size != null && asset.size !== f.size) problems.push(`${f.url} is ${asset.size} bytes, latest-mac.yml says ${f.size}`)
    if (!f.sha512) problems.push(`${f.url} has no sha512 in latest-mac.yml`)
  }
  return problems
}

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })
const sha512 = (path) => createHash('sha512').update(readFileSync(path)).digest('base64')

/** every release, drafts left out, newest version first */
function releaseList(repo) {
  const list = JSON.parse(sh('gh', ['release', 'list', '--repo', repo, '--limit', '100', '--json', 'tagName,isDraft,isPrerelease']))
  return list.filter(r => !r.isDraft).sort((a, b) => compareVersions(b.tagName, a.tagName))
}
const releases = (repo) => releaseList(repo).map(r => r.tagName)

/**
 * The releases whose installed copies a new build must satisfy: the newest one (copies taking pre-releases) and the
 * newest full release (everyone else); one tag when they are the same. Drafts are left out.
 */
export function updatingFrom(list) {
  const published = list.filter(r => !r.isDraft).sort((a, b) => compareVersions(b.tagName, a.tagName))
  const newest = published[0]?.tagName
  const full = published.find(r => !r.isPrerelease)?.tagName
  return [...new Set([newest, full].filter(Boolean))]
}

/**
 * What's wrong with an app's signature for Ole's feed; [] when every installed copy that should take it would.
 * s.designated: the app's designated requirement (codesign's canonical text); s.bridge: BRIDGE in that form (csreq -t);
 * s.leaf: SHA-1 of the signing certificate; s.identity: the expected one; s.team: its TeamIdentifier; satisfiesBridge /
 * satisfiesLegacy: codesign --verify -R against each; notarized / stapled: Gatekeeper and the stapled ticket (Developer ID).
 */
export function signatureProblems(s) {
  const problems = []
  const leaf = String(s.leaf ?? '').toLowerCase()
  if (leaf !== String(s.identity ?? '').toLowerCase()) problems.push('the app is not signed by the expected certificate (installed copies would refuse the update)')
  if (!s.designated) problems.push('the app has no designated requirement')
  else if (/cdhash/.test(s.designated)) problems.push('the app has an ad-hoc signature (installed copies would refuse the update)')
  else if (!DR.sameRequirement(s.designated, s.bridge)) problems.push(`the app's designated requirement is not the bridge one (scripts/designated-requirement.cjs): ${s.designated}`)
  if (!s.satisfiesBridge) problems.push('the app does not satisfy the bridge requirement (copies on 0.1.8-rc.3 or later would refuse it)')
  if (leaf === DR.OLE_LOCAL_LEAF) {
    if (!s.satisfiesLegacy) problems.push('the app does not satisfy the "Ole Local" requirement (copies older than 0.1.8-rc.3 would refuse it)')
  } else {
    if (s.team !== DR.TEAM_ID) problems.push(`the app's team is ${s.team || 'none'}, not ${DR.TEAM_ID}`)
    if (!s.notarized) problems.push('Gatekeeper does not accept the app as notarized Developer ID software (spctl)')
    if (!s.stapled) problems.push('the app has no stapled notarization ticket (stapler validate)')
  }
  return problems
}

const ok = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).status === 0
/** codesign's text for an app's signature: both streams, as codesign splits them */
const codesignText = (args) => { const r = spawnSync('codesign', args, { encoding: 'utf8' }); return `${r.stdout ?? ''}${r.stderr ?? ''}` }

/** read an app's signature for signatureProblems */
export function readSignature(appPath, identity) {
  const designated = DR.designatedOf(codesignText(['-d', '-r-', appPath]))
  const certDir = mkdtempSync(join(tmpdir(), 'ole-cert-'))
  let leaf = null
  try {
    spawnSync('codesign', ['-d', `--extract-certificates=${join(certDir, 'cert')}`, appPath], { encoding: 'utf8' })
    try { leaf = createHash('sha1').update(readFileSync(join(certDir, 'cert0'))).digest('hex') } catch { /* unsigned: no certificate */ }
  } finally { rmSync(certDir, { recursive: true, force: true }) }
  const team = (codesignText(['-dv', appPath]).match(/^TeamIdentifier=(.+)$/m) ?? [])[1]?.trim()
  const developerId = leaf !== DR.OLE_LOCAL_LEAF
  return {
    designated, leaf, identity, team: team === 'not set' ? undefined : team,
    bridge: sh('csreq', ['-r', `=${DR.BRIDGE}`, '-t']).trim(),
    satisfiesBridge: ok('codesign', ['--verify', '--deep', '--strict', `-R=${DR.BRIDGE}`, appPath]),
    satisfiesLegacy: ok('codesign', ['--verify', '--deep', '--strict', `-R=${DR.LEGACY}`, appPath]),
    notarized: developerId && ok('spctl', ['-a', '-t', 'exec', '-vv', appPath]),
    stapled: developerId && ok('xcrun', ['stapler', 'validate', appPath]),
  }
}

/** download a release's zip and return the designated requirement of the app in it (what its installed copies check) */
function releasedRequirement(repo, tag) {
  const dir = mkdtempSync(join(tmpdir(), 'ole-accepts-'))
  try {
    sh('gh', ['release', 'download', tag, '--repo', repo, '--pattern', '*.zip', '--dir', dir])
    const zip = readdirSync(dir).find(n => n.endsWith('.zip'))
    if (!zip) throw new Error(`${tag} has no .zip`)
    sh('ditto', ['-x', '-k', join(dir, zip), join(dir, 'unzipped')])
    const app = readdirSync(join(dir, 'unzipped')).find(n => n.endsWith('.app'))
    if (!app) throw new Error(`${tag}'s zip has no .app`)
    const req = DR.designatedOf(codesignText(['-d', '-r-', join(dir, 'unzipped', app)]))
    if (!req) throw new Error(`${tag}'s app has no designated requirement`)
    return req
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Whether the installed copies would take appPath as an update: Squirrel.Mac installs an update only when it satisfies
 * the running copy's designated requirement, the same check as codesign --verify -R. Returns the problems found.
 */
export function acceptedBy(repo, appPath) {
  const problems = []
  for (const tag of updatingFrom(releaseList(repo))) {
    const req = releasedRequirement(repo, tag)
    if (!ok('codesign', ['--verify', '--deep', '--strict', `-R=${req}`, appPath])) problems.push(`copies on ${tag} would refuse it: it does not satisfy ${req}`)
  }
  return problems
}

function assetsOf(repo, tag) {
  return JSON.parse(sh('gh', ['release', 'view', tag, '--repo', repo, '--json', 'assets'])).assets.map(a => ({ name: a.name, size: a.size }))
}

/** download the release into a temp folder and check it end to end; returns the problems found */
export function verifyRelease(repo, tag, identitySha1) {
  // fail closed: the certificate check is the point, so a missing or malformed identity is an error, never "no constraint"
  if (!/^[0-9a-f]{40}$/i.test(String(identitySha1 ?? ''))) throw new Error('verify needs the 40-character SHA-1 of the signing identity ("Ole Local" or the Developer ID)')
  const dir = mkdtempSync(join(tmpdir(), 'ole-verify-'))
  try {
    sh('gh', ['release', 'download', tag, '--repo', repo, '--dir', dir])
    const yml = parseLatestYml(readFileSync(join(dir, 'latest-mac.yml'), 'utf8'))
    const problems = feedProblems(yml, assetsOf(repo, tag), tag)
    for (const f of yml.files) {
      const p = join(dir, f.url)
      try { if (sha512(p) !== f.sha512) problems.push(`${f.url} does not match its sha512 in latest-mac.yml`) } catch { /* reported above as missing */ }
    }
    const zip = yml.files.find(f => f.url.endsWith('.zip'))
    if (zip) {
      const out = join(dir, 'unzipped')
      sh('ditto', ['-x', '-k', join(dir, zip.url), out])
      const app = readdirSync(out).find(n => n.endsWith('.app'))
      if (!app) problems.push('the zip has no .app')
      else {
        const appPath = join(out, app)
        try { sh('codesign', ['--verify', '--deep', '--strict', appPath]) } catch (e) { problems.push(`codesign --verify failed: ${String(e.stderr || e.message).trim()}`) }
        // the signing certificate, the bridge requirement, and what each generation of installed copies checks
        problems.push(...signatureProblems(readSignature(appPath, identitySha1.toLowerCase())))
        const feed = readFileSync(join(appPath, 'Contents/Resources/app-update.yml'), 'utf8')
        if (!/^\s*owner:\s*['"]?solo-io['"]?\s*$/m.test(feed) || !/^\s*repo:\s*['"]?ole['"]?\s*$/m.test(feed) || /frigade|yogurt/i.test(feed)) problems.push('the app\'s update feed is not solo-io/ole')
        const v = sh('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(appPath, 'Contents/Info.plist')]).trim()
        if (`v${v}` !== tag) problems.push(`the app says version ${v}, the release is ${tag}`)
      }
    }
    return problems
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** what installed copies see now: the newest release and whether its update files are installable */
export function feedHealth(repo) {
  const tag = releases(repo)[0]
  if (!tag) return { tag: null, problems: ['no published release'] }
  const yml = parseLatestYml(sh('gh', ['release', 'download', tag, '--repo', repo, '--pattern', 'latest-mac.yml', '--output', '-']))
  return { tag, problems: feedProblems(yml, assetsOf(repo, tag), tag) }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, a, b, c] = process.argv.slice(2)
  if (cmd === 'newer') {
    const newest = releases(b || REPO)[0]
    if (newest && compareVersions(a, newest) <= 0) { console.error(`${a} is not above the newest release ${newest}; installed copies would never update to it`); process.exit(1) }
    console.log(`${a} is above ${newest ?? 'nothing yet'}`)
  } else if (cmd === 'newest') {
    console.log(releases(a || REPO)[0] ?? '')
  } else if (cmd === 'verify') {
    const problems = verifyRelease(c || REPO, a, b)
    if (problems.length) { console.error(`${a} failed verification:\n- ${problems.join('\n- ')}`); process.exit(1) }
    console.log(`${a} verified: complete, matches its checksums, signed by the expected certificate with the bridge requirement, feed solo-io/ole`)
  } else if (cmd === 'accepted') {
    if (!a) { console.error('usage: release-check.mjs accepted <app> [repo]'); process.exit(2) }
    const problems = acceptedBy(b || REPO, a)
    if (problems.length) { console.error(`${a} would not install as an update:\n- ${problems.join('\n- ')}`); process.exit(1) }
    console.log(`${a} satisfies the designated requirement of the copies on ${updatingFrom(releaseList(b || REPO)).join(' and ')}`)
  } else if (cmd === 'feed') {
    const { tag, problems } = feedHealth(a || REPO)
    if (problems.length) { console.error(`update feed (${tag}) has problems:\n- ${problems.join('\n- ')}`); process.exit(1) }
    console.log(`update feed healthy: installed copies will update to ${tag}`)
  } else {
    console.error('usage: release-check.mjs newer <version> | verify <tag> <identity-sha1> | accepted <app> | feed')
    process.exit(2)
  }
}
