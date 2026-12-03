// Before any worker starts: make sure the Electron binary is on disk (#183). Electron 44 downloads it the first time
// its path is asked for, so two workers launching at once raced the download and one hit a half-written file
// (spawn ETXTBSY in backup.spec on CI). Asking once here downloads it, if it is missing, before the specs run.
import { createRequire } from 'node:module'

export default function globalSetup(): void {
  const electronPath = createRequire(import.meta.url)('electron') as string
  if (!electronPath) throw new Error('Electron binary missing')
}
