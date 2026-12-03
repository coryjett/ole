// Ole: the quick-note window and its wiring (#178). The window is one input, top center of the screen the pointer is
// on, over full-screen call apps; Enter sends, Esc or clicking elsewhere closes. What the text does is quickNote.ts.
import { BrowserWindow, globalShortcut, ipcMain, nativeTheme, screen } from 'electron'
import { join } from 'node:path'
import { floatingType, floatOverFullScreen } from '../../float'
import { createQuickNote, type QuickNoteDeps } from './quickNote'

const WIDTH = 480, HEIGHT = 56

function createWindow(os: string): BrowserWindow {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  // a plain floating window, not a Mac panel: it must take the keyboard
  const type = floatingType(os)
  const w = new BrowserWindow({
    ...(type ? { type } : {}),
    width: WIDTH, height: HEIGHT, x: Math.round(workArea.x + (workArea.width - WIDTH) / 2), y: workArea.y + 80,
    frame: false, resizable: false, movable: true, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: true, show: false, hasShadow: true, roundedCorners: true, alwaysOnTop: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#29292B' : '#FFFFFF',
    webPreferences: { preload: join(__dirname, '../preload/index.cjs'), sandbox: false },
  })
  floatOverFullScreen(w)
  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(`${process.env.ELECTRON_RENDERER_URL}#quicknote`)
  else void w.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'quicknote' })
  return w
}

/**
 * The shortcut, the window and the two IPC calls the window makes. index.ts calls setActive as calls start and stop.
 * os: the computer (a Mac's floating panel; a toolbar window elsewhere).
 */
export function hookQuickNote(d: Omit<QuickNoteDeps, 'shortcuts' | 'window'> & { os: string }) {
  let w: BrowserWindow | null = null
  const qn = createQuickNote({
    ...d,
    shortcuts: globalShortcut,
    window: () => {
      if (!w || w.isDestroyed()) {
        w = createWindow(d.os)
        // clicking elsewhere closes it, as a spotlight-style input does
        w.on('blur', () => w?.hide())
      }
      const win = w
      return {
        isVisible: () => !win.isDestroyed() && win.isVisible(),
        hide: () => { if (!win.isDestroyed()) win.hide() },
        // each time it opens: empty, focused (the renderer clears and focuses on 'ole:quick-note:shown')
        show: () => { if (win.isDestroyed()) return; win.show(); win.focus(); win.webContents.send('ole:quick-note:shown') },
      }
    },
  })
  ipcMain.handle('ole:quick-note:send', (_e, text: unknown) => qn.submit(text))
  ipcMain.handle('ole:quick-note:close', () => { qn.close() })
  return qn
}
