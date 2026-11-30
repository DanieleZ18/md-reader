import { useSyncExternalStore } from 'react'
import type { EditorHandle } from '../editor/createEditor'
import type { DocumentStore, DocsSnapshot } from './documents'
import type { Workspace, WorkspaceSnapshot } from './workspace'

export type SidebarView = 'files' | 'outline'

export interface UiState {
  headings: { level: number; text: string; pos: number }[]
  message: string
  sidebarView: SidebarView
  sidebarCollapsed: boolean
  store: DocumentStore | null
  workspace: Workspace | null
  quickOpen: boolean
  settingsOpen: boolean
  findOpen: boolean
}

let state: UiState = {
  headings: [],
  message: '',
  sidebarView: 'files',
  sidebarCollapsed: localStorage.getItem('mdr.sidebarCollapsed') === '1',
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
    state = { ...state, ...patch }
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
  localStorage.setItem('mdr.sidebarCollapsed', next ? '1' : '0')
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
  ui.set({ settingsOpen: !state.settingsOpen })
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
