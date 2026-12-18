// Ole: the designated requirement Ole's Mac app is signed with, and the checks on it.
//
// An installed copy accepts an update only when the new app satisfies the RUNNING copy's designated requirement
// (Squirrel.Mac checks it before installing). Copies up to 0.1.8-rc.2 carry codesign's default for the "Ole Local"
// certificate, LEGACY below: only that certificate. From 0.1.8-rc.3 every build is signed with BRIDGE, which accepts
// either the "Ole Local" certificate or a Developer ID certificate of team HMW8588H8U (the same terms as Apple's own
// Developer ID requirement), so a copy on rc.3 or later takes an update signed with either one, both ways.
const IDENTIFIER = 'net.cjett.ole'
const OLE_LOCAL_LEAF = '67687c2215d46786f3c86cb788fafe925f1480b2'
const TEAM_ID = 'HMW8588H8U'

const LEGACY = `identifier "${IDENTIFIER}" and certificate leaf = H"${OLE_LOCAL_LEAF}"`
// 1.2.840.113635.100.6.2.6: the Developer ID intermediate; 1.2.840.113635.100.6.1.13: a Developer ID Application leaf
const DEVELOPER_ID = `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${TEAM_ID}"`
const BRIDGE = `identifier "${IDENTIFIER}" and (certificate leaf = H"${OLE_LOCAL_LEAF}" or (${DEVELOPER_ID}))`

/**
 * The per-file signing option for @electron/osx-sign (scripts/sign.cjs): BRIDGE on the app bundle itself, nothing on
 * the code inside it. Each nested helper keeps its own identifier and codesign's default requirement; giving them
 * BRIDGE would name the wrong identifier and break their signatures. Squirrel checks the app's own requirement.
 */
function requirementsFor(file, app) {
  return file === app ? `=designated => ${BRIDGE}` : undefined
}

/** the text after "designated =>" in `codesign -d -r-` output (codesign splits it across stdout and stderr); null without one */
function designatedOf(codesignOutput) {
  const m = String(codesignOutput ?? '').match(/^designated => (.+)$/m)
  return m ? m[1].trim() : null
}

/** whitespace-insensitive comparison of two requirements in codesign's canonical form (`csreq -t` prints it) */
const sameRequirement = (a, b) => !!a && !!b && a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

module.exports = { IDENTIFIER, OLE_LOCAL_LEAF, TEAM_ID, LEGACY, BRIDGE, requirementsFor, designatedOf, sameRequirement }

// `node scripts/designated-requirement.cjs bridge|legacy` prints one, for the shell scripts
if (require.main === module) {
  const which = process.argv[2]
  if (which === 'bridge') console.log(BRIDGE)
  else if (which === 'legacy') console.log(LEGACY)
  else { console.error('usage: designated-requirement.cjs bridge|legacy'); process.exit(2) }
}
