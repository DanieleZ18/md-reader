import { useSyncExternalStore } from 'react'
import type { EditorHandle } from '../editor/createEditor'
import type { DocumentStore, DocsSnapshot } from './documents'
import type { Workspace, WorkspaceSnapshot } from './workspace'

export type SidebarView = 'files' | 'outline'

export interface UiState {
  headings: { level: number; text: string; pos: number }[]
  message: string
  /** it tells of text that is lost or not in its file; the next message starts without */
  messageBad: boolean
  sidebarView: SidebarView
  sidebarCollapsed: boolean
  store: DocumentStore | null
  workspace: Workspace | null
  quickOpen: boolean
  settingsOpen: boolean
  findOpen: boolean
}

// Where the collapsed state is kept. The user's own key is read right away
// so the first frame is already right; a named session (MDR_SESSION_KEY)
// switches to its own key once the name is known, see bindSidebarStorage.
const SIDEBAR_KEY = 'mdr.sidebarCollapsed'
let sidebarKey: string | null = SIDEBAR_KEY

let state: UiState = {
  headings: [],
  message: '',
  messageBad: false,
  sidebarView: 'files',
  sidebarCollapsed: localStorage.getItem(SIDEBAR_KEY) === '1',
  store: null,
  workspace: null,
  quickOpen: false,
  settingsOpen: false,
  findOpen: false,
}

const listeners = new Set<() => void>()
let editor: EditorHandle | null = null

function emit() {
  listeners.forEach((l) => l())
}

export const ui = {
  get(): UiState {
    return state
  },
  set(patch: Partial<UiState>) {
    state = { ...state, ...('message' in patch ? { messageBad: false } : {}), ...patch }
    emit()
  },
  subscribe(cb: () => void) {
    listeners.add(cb)
    return () => {
      listeners.delete(cb)
    }
  },
  registerEditor(handle: EditorHandle | null) {
    editor = handle
  },
  editor(): EditorHandle | null {
    return editor
  },
  registerStore(store: DocumentStore) {
    ui.set({ store })
  },
  registerWorkspace(workspace: Workspace) {
    ui.set({ workspace })
  },
}

export function toggleSidebar() {
  const next = !state.sidebarCollapsed
  ui.set({ sidebarCollapsed: next })
  if (sidebarKey !== null) localStorage.setItem(sidebarKey, next ? '1' : '0')
}

/**
 * Picks the storage key for the session: none keeps the user's own key, a
 * name uses `mdr.sidebarCollapsed.<name>`, "off" reads and writes nothing.
 * Automated runs name their session, so they never touch the user's state.
 */
export function bindSidebarStorage(sessionKey: string | null | undefined) {
  sidebarKey = !sessionKey ? SIDEBAR_KEY : sessionKey === 'off' ? null : `${SIDEBAR_KEY}.${sessionKey}`
  ui.set({
    sidebarCollapsed: sidebarKey !== null && localStorage.getItem(sidebarKey) === '1',
  })
}

export function showFilesSidebar() {
  ui.set({ sidebarView: 'files' })
  if (state.sidebarCollapsed) toggleSidebar()
}

export function toggleQuickOpen() {
  ui.set(state.quickOpen ? { quickOpen: false } : { quickOpen: true, findOpen: false })
}

export function toggleFind() {
  ui.set(state.findOpen ? { findOpen: false } : { findOpen: true, quickOpen: false })
}

export function toggleSettings() {
  // quick open lies below the settings and would hold on to the keyboard
  ui.set(state.settingsOpen ? { settingsOpen: false } : { settingsOpen: true, quickOpen: false })
}

export function useUi(): UiState {
  return useSyncExternalStore(ui.subscribe, ui.get)
}

const EMPTY_SNAPSHOT: DocsSnapshot = { docs: [], currentId: null }

export function useDocuments(): DocsSnapshot {
  const { store } = useUi()
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => {}),
    () => store?.snapshot() ?? EMPTY_SNAPSHOT,
  )
}

const EMPTY_WS: WorkspaceSnapshot = {
  root: null,
  expanded: new Map(),
  dirs: new Map(),
  recents: [],
  scanned: [],
}

export function useWorkspace(): WorkspaceSnapshot {
  const { workspace } = useUi()
  return useSyncExternalStore(
    (cb) => workspace?.subscribe(cb) ?? (() => {}),
    () => workspace?.snapshot() ?? EMPTY_WS,
  )
}
