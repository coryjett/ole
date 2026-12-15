// Ole's key command e2e (oleKeyCommand.spec.ts): a stand-in for a helper that prints a fresh bearer key each run.
// Each run adds one to the counter in the file named by its first argument and prints `e2e-key-<n>`.
const fs = require('node:fs')
const file = process.argv[2]
let n = 0
try { n = Number(fs.readFileSync(file, 'utf8')) || 0 } catch { /* the first run */ }
n++
fs.writeFileSync(file, String(n))
process.stdout.write(`e2e-key-${n}\n`)
