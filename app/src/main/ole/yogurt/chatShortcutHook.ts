// Ole: the chat shortcut's Electron side (#178). The key goes to globalShortcut and the chat claims a press through
// `ole:chat:focus:take`; what a press does is chatShortcut.ts. index.ts calls setActive as calls start and stop.
import { globalShortcut, ipcMain } from 'electron'
import { createChatShortcut, type ChatShortcutDeps } from './chatShortcut'

export function hookChatShortcut(d: Omit<ChatShortcutDeps, 'shortcuts' | 'now'>) {
  const shortcut = createChatShortcut({ ...d, shortcuts: globalShortcut })
  ipcMain.handle('ole:chat:focus:take', (_e, meetingId: unknown) => shortcut.take(meetingId))
  return shortcut
}
