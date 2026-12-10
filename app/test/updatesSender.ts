import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The packaged page as updates.ts sees it from src/main (tests have no ELECTRON_RENDERER_URL) */
export const OWN_PAGE = pathToFileURL(join(__dirname, '../src/renderer/index.html')).toString()

/** An IPC event from a frame: the main frame of an app window (ours) on the given page unless told otherwise */
export function ipcEvent(o: { url?: string; ours?: boolean; subframe?: boolean } = {}) {
  const frame = { url: o.url ?? OWN_PAGE }
  return { sender: { ours: o.ours ?? true, mainFrame: o.subframe ? { url: frame.url } : frame }, senderFrame: frame }
}
/** The event the app's own Settings page sends */
export const own = ipcEvent()
