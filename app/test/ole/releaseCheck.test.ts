import { describe, expect, it } from 'vitest'
// @ts-expect-error a plain .mjs script, checked by its tests
import { compareVersions, feedProblems, parseLatestYml, signatureProblems, updatingFrom } from '../../scripts/release-check.mjs'

const yml = `version: 0.1.0-alpha.11
files:
  - url: Ole-mac-arm64.zip
    sha512: abc==
    size: 100
  - url: Ole-mac-arm64.dmg
    sha512: def==
    size: 200
path: Ole-mac-arm64.zip
sha512: abc==
releaseDate: '2026-11-20T01:00:00.000Z'
`
const assets = [{ name: 'Ole-mac-arm64.zip', size: 100 }, { name: 'Ole-mac-arm64.dmg', size: 200 }, { name: 'latest-mac.yml', size: 300 }]

describe('release checks (#26)', () => {
  it('orders versions the way the updater does, pre-releases included', () => {
    expect(compareVersions('0.1.0-alpha.10', '0.1.0-alpha.9')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0', '0.1.0-alpha.10')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0-beta.1', '0.1.0-alpha.12')).toBeGreaterThan(0)
    expect(compareVersions('v0.1.0-alpha.10', '0.1.0-alpha.10')).toBe(0)
    expect(compareVersions('0.1.1-alpha.1', '0.1.0')).toBeGreaterThan(0)
  })
  it('reads latest-mac.yml', () => {
    const y = parseLatestYml(yml)
    expect(y.version).toBe('0.1.0-alpha.11')
    expect(y.path).toBe('Ole-mac-arm64.zip')
    expect(y.files).toEqual([{ url: 'Ole-mac-arm64.zip', sha512: 'abc==', size: 100 }, { url: 'Ole-mac-arm64.dmg', sha512: 'def==', size: 200 }])
  })
  it('a complete release has no problems', () => {
    expect(feedProblems(parseLatestYml(yml), assets, 'v0.1.0-alpha.11')).toEqual([])
  })
  it('catches a missing upload, a wrong size, the wrong version and no zip', () => {
    expect(feedProblems(parseLatestYml(yml), assets.filter(a => !a.name.endsWith('.zip')), 'v0.1.0-alpha.11')).toContain('Ole-mac-arm64.zip is listed in latest-mac.yml but not uploaded')
    expect(feedProblems(parseLatestYml(yml), [{ name: 'Ole-mac-arm64.zip', size: 99 }, assets[1]], 'v0.1.0-alpha.11')[0]).toMatch(/99 bytes/)
    expect(feedProblems(parseLatestYml(yml), assets, 'v0.1.0-alpha.12')[0]).toMatch(/says 0.1.0-alpha.11/)
    expect(feedProblems(parseLatestYml(yml.replace(/Ole-mac-arm64\.zip/g, 'Ole.dmg2')), assets, 'v0.1.0-alpha.11')).toContain('latest-mac.yml lists no .zip (the Mac updater installs the zip)')
  })
})

describe('verify fails closed (#26)', () => {
  it('refuses to run without a 40-character signing identity', async () => {
    // @ts-expect-error a plain .mjs script
    const { verifyRelease } = await import('../../scripts/release-check.mjs')
    expect(() => verifyRelease('solo-io/ole', 'v0.1.0', '')).toThrow(/signing identity/)
    expect(() => verifyRelease('solo-io/ole', 'v0.1.0', 'abc')).toThrow(/signing identity/)
  })
})

describe('installed copies accept the build (signing bridge)', () => {
  const bridge = 'identifier "net.cjett.ole" and (certificate leaf = H"67687c2215d46786f3c86cb788fafe925f1480b2" or anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = HMW8588H8U)'
  const local = { designated: bridge, bridge, leaf: '67687c2215d46786f3c86cb788fafe925f1480b2', identity: '67687c2215d46786f3c86cb788fafe925f1480b2', satisfiesBridge: true, satisfiesLegacy: true }
  const devid = { designated: bridge, bridge, leaf: '55c631329c1ee8e069f43af6dc436a821d5c927b', identity: '55c631329c1ee8e069f43af6dc436a821d5c927b', team: 'HMW8588H8U', satisfiesBridge: true, satisfiesLegacy: false, notarized: true, stapled: true }
  it('an "Ole Local" bridge build passes; it must also satisfy the requirement of older copies', () => {
    expect(signatureProblems(local)).toEqual([])
    expect(signatureProblems({ ...local, satisfiesLegacy: false })[0]).toMatch(/older than 0.1.8-rc.3/)
  })
  it('a notarized Developer ID build passes without the "Ole Local" requirement', () => {
    expect(signatureProblems(devid)).toEqual([])
    expect(signatureProblems({ ...devid, notarized: false, stapled: false })).toHaveLength(2)
    expect(signatureProblems({ ...devid, team: 'OTHERTEAM1' })[0]).toMatch(/team is OTHERTEAM1/)
  })
  it('catches the wrong certificate, the old requirement and an ad-hoc signature', () => {
    expect(signatureProblems({ ...local, identity: '55c631329c1ee8e069f43af6dc436a821d5c927b' })[0]).toMatch(/expected certificate/)
    expect(signatureProblems({ ...local, designated: 'identifier "net.cjett.ole" and certificate leaf = H"67687c2215d46786f3c86cb788fafe925f1480b2"' })[0]).toMatch(/not the bridge one/)
    expect(signatureProblems({ ...local, designated: 'cdhash H"abc"' })[0]).toMatch(/ad-hoc/)
    expect(signatureProblems({ ...local, designated: null })[0]).toMatch(/no designated requirement/)
  })
  it('checks against the newest release and the newest full release', () => {
    const list = [
      { tagName: 'v0.1.8-rc.1', isDraft: false, isPrerelease: true },
      { tagName: 'v0.1.7', isDraft: false, isPrerelease: false },
      { tagName: 'v0.1.9', isDraft: true, isPrerelease: false },
      { tagName: 'v0.1.6', isDraft: false, isPrerelease: false },
    ]
    expect(updatingFrom(list)).toEqual(['v0.1.8-rc.1', 'v0.1.7'])
    expect(updatingFrom(list.filter(r => r.isPrerelease === false))).toEqual(['v0.1.7'])
    expect(updatingFrom([])).toEqual([])
  })
})
