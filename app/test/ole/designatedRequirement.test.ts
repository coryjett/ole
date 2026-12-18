import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const DR = require('../../scripts/designated-requirement.cjs')

describe('the bridge designated requirement', () => {
  it('keeps the identifier and the "Ole Local" certificate copies before 0.1.8-rc.3 check', () => {
    expect(DR.LEGACY).toBe('identifier "net.cjett.ole" and certificate leaf = H"67687c2215d46786f3c86cb788fafe925f1480b2"')
    expect(DR.BRIDGE.startsWith('identifier "net.cjett.ole" and (certificate leaf = H"67687c2215d46786f3c86cb788fafe925f1480b2" or (')).toBe(true)
  })
  it("accepts a Developer ID of team HMW8588H8U only on Apple's Developer ID terms", () => {
    for (const term of ['anchor apple generic', 'certificate 1[field.1.2.840.113635.100.6.2.6]', 'certificate leaf[field.1.2.840.113635.100.6.1.13]', 'certificate leaf[subject.OU] = "HMW8588H8U"']) {
      expect(DR.BRIDGE).toContain(term)
    }
  })
  it('goes on the app bundle only', () => {
    expect(DR.requirementsFor('/d/Ole.app', '/d/Ole.app')).toBe(`=designated => ${DR.BRIDGE}`)
    expect(DR.requirementsFor('/d/Ole.app/Contents/Frameworks/Ole Helper.app', '/d/Ole.app')).toBeUndefined()
  })
  it("reads the designated requirement out of codesign's output", () => {
    expect(DR.designatedOf('Executable=/x\ndesignated => identifier "a" and anchor apple\n')).toBe('identifier "a" and anchor apple')
    expect(DR.designatedOf('no requirement')).toBeNull()
    expect(DR.sameRequirement('a  and\nb', 'a and b')).toBe(true)
    expect(DR.sameRequirement('', '')).toBe(false)
  })
  it.runIf(process.platform === 'darwin')('compiles, in the form codesign prints', () => {
    const canonical = execFileSync('csreq', ['-r', `=${DR.BRIDGE}`, '-t'], { encoding: 'utf8' }).trim()
    expect(canonical).toBe('identifier "net.cjett.ole" and (certificate leaf = H"67687c2215d46786f3c86cb788fafe925f1480b2" or anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = HMW8588H8U)')
  })
})
