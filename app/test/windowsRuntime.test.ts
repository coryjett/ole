import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { addWindowsRuntime, RUNTIME_FILES } = createRequire(import.meta.url)('../scripts/windows-runtime.cjs') as {
  addWindowsRuntime: (appOutDir: string, from: string) => string[]
  RUNTIME_FILES: string[]
}

/** an unpacked Windows app with the notes engine's builds in it, and a folder standing in for System32 */
function app(builds = ['win-x64', 'win-x64-vulkan', 'win-x64-cuda']) {
  const out = mkdtempSync(join(tmpdir(), 'yogurt-win-'))
  const engine = join(out, 'resources', 'app.asar.unpacked', 'node_modules', '@node-llama-cpp')
  for (const b of builds) {
    mkdirSync(join(engine, b, 'bins', b), { recursive: true })
    writeFileSync(join(engine, b, 'bins', b, 'llama-addon.node'), 'addon')
  }
  const system = mkdtempSync(join(tmpdir(), 'yogurt-sys-'))
  for (const f of RUNTIME_FILES) writeFileSync(join(system, f), `runtime ${f}`)
  return { out, engine, system }
}

// A fresh Windows has no Visual C++ runtime, and node-llama-cpp's prebuilt engine needs it: on such a PC the engine
// did not load ("The specified module could not be found") and no notes were written.
describe("the notes engine's C++ runtime on Windows", () => {
  it('goes beside every build of the engine, where Windows looks first', () => {
    const { out, engine, system } = app()
    const dirs = addWindowsRuntime(out, system)
    expect(dirs).toHaveLength(3)
    expect(RUNTIME_FILES).toEqual(['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'])
    for (const b of ['win-x64', 'win-x64-vulkan', 'win-x64-cuda']) {
      const dir = join(engine, b, 'bins', b)
      expect(readdirSync(dir).sort()).toEqual(['llama-addon.node', ...RUNTIME_FILES].sort())
      expect(readFileSync(join(dir, 'vcruntime140.dll'), 'utf8')).toBe('runtime vcruntime140.dll')
    }
  })
  it('stops the build when the engine is not where it is expected, so an app without the runtime never ships', () => {
    const { out, system } = app([])
    expect(() => addWindowsRuntime(out, system)).toThrow(/notes engine/)
  })
  it('stops the build when the computer building it has no runtime to copy', () => {
    const { out } = app()
    expect(() => addWindowsRuntime(out, mkdtempSync(join(tmpdir(), 'yogurt-empty-')))).toThrow(/msvcp140\.dll/)
  })
})
