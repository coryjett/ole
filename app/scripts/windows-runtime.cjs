// electron-builder afterPack: on Windows, the notes engine's prebuilt files (node-llama-cpp) need Microsoft's Visual
// C++ runtime, and a fresh Windows does not have it. Without it the engine did not load ("The specified module could
// not be found") and no notes were written. The runtime's files go beside each build of the engine, where Windows
// looks first; Yogurt's own helpers already carry theirs inside (whisper-build.mjs, the native-* workflows).
const { copyFileSync, existsSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

/** what llama-addon.node and the libraries next to it ask for (their import tables) */
const RUNTIME_FILES = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']

/** from: where the computer building the app keeps the runtime. Returns the folders the files went into. */
function addWindowsRuntime(appOutDir, from = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')) {
  const engine = join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', '@node-llama-cpp')
  const dirs = (existsSync(engine) ? readdirSync(engine) : [])
    .map((build) => join(engine, build, 'bins', build))
    .filter((dir) => existsSync(join(dir, 'llama-addon.node')))
  if (!dirs.length) throw new Error(`the notes engine is not in ${engine}: its C++ runtime has nowhere to go`)
  for (const file of RUNTIME_FILES) {
    if (!existsSync(join(from, file))) throw new Error(`${file} is not in ${from}: the notes engine would not load on a fresh Windows`)
    for (const dir of dirs) copyFileSync(join(from, file), join(dir, file))
  }
  return dirs
}

module.exports = async (context) => { if (context.electronPlatformName === 'win32') addWindowsRuntime(context.appOutDir) }
module.exports.addWindowsRuntime = addWindowsRuntime
module.exports.RUNTIME_FILES = RUNTIME_FILES
