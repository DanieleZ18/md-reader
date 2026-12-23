import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toggleSidebar, ui, useDocuments, useUi } from '../state/ui'
import { installDocScale } from './docScale'
import { Banner } from './Banner'
import { EmptyState } from './EmptyState'
import { FindBar } from './FindBar'
import { FrontMatterBlock } from './FrontMatterBlock'
import { QuickOpen } from './QuickOpen'
import { Settings } from './Settings'
import { Sidebar } from './Sidebar'
import { SourceView } from './SourceView'
import { CaptionButtons } from './TitleBar'

const toggleMaximize = () => {
  void getCurrentWindow()
    .toggleMaximize()
    .catch(() => {})
}

function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus())
  useEffect(() => {
    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])
  return focused
}

export function AppShell() {
  const { sidebarCollapsed, quickOpen, settingsOpen, findOpen } = useUi()
  const { docs, currentId } = useDocuments()
  const store = ui.get().store
  const focused = useWindowFocused()
  const current = currentId !== null ? (store?.get(currentId) ?? null) : null
  const showEmpty = docs.length === 0 || current === null
  const sourceMode = current?.mode === 'source'
  const scrollRef = useRef<HTMLDivElement>(null)
  // layout effect: --mdr-scale is computed synchronously on mount so the
  // first painted frame already has the right size
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    return installDocScale(el)
  }, [])
  return (
    <div className={focused ? 'mdr-shell' : 'mdr-shell mdr-inactive'}>
      <button
        type="button"
        className="mdr-sidebar-toggle"
        inert={settingsOpen}
        aria-expanded={!sidebarCollapsed}
        aria-label={sidebarCollapsed ? '显示侧栏（Ctrl+\\）' : '隐藏侧栏（Ctrl+\\）'}
        title={sidebarCollapsed ? '显示侧栏（Ctrl+\\）' : '隐藏侧栏（Ctrl+\\）'}
        onClick={toggleSidebar}
      >
        <span className="mdr-icon" aria-hidden="true">
          {'\uE90C'}
        </span>
      </button>
      {/* inert while the settings are open: nothing behind them may take a key */}
      <aside
        className={sidebarCollapsed ? 'mdr-sidebar collapsed' : 'mdr-sidebar'}
        inert={sidebarCollapsed || settingsOpen}
      >
        <div className="mdr-sidebar-inner">
          <div className="mdr-sidebar-drag" data-tauri-drag-region onDoubleClick={toggleMaximize} />
          <Sidebar />
        </div>
      </aside>
      <div
        className="mdr-pane"
        inert={settingsOpen}
        onPointerEnter={(e) => e.currentTarget.classList.add('mdr-thumb')}
        onPointerLeave={(e) => e.currentTarget.classList.remove('mdr-thumb')}
      >
        <div className="mdr-strip">
          <div
            className="mdr-strip-drag"
            data-tauri-drag-region
            style={sidebarCollapsed ? { paddingLeft: 8 } : undefined}
            onDoubleClick={toggleMaximize}
          />
          <div className="mdr-doc-title">
            {/* elementtiming: main.tsx shows the window once this is on screen */}
            <span
              className="name"
              title={current?.path ?? undefined}
              data-tauri-drag-region
              onDoubleClick={toggleMaximize}
              {...{ elementtiming: 'document' }}
            >
              {current?.name ?? ''}
            </span>
            {current?.dirty ? <span className="mdr-dirty-dot" aria-hidden="true" /> : null}
          </div>
          <CaptionButtons />
        </div>
        <Banner />
        <div className="mdr-stage">
          <div
            className="mdr-scroll"
            ref={scrollRef}
            onPointerMove={(e) => {
              const el = e.currentTarget
              el.classList.toggle('mdr-gutter', e.clientX >= window.innerWidth - 12)
            }}
            onPointerLeave={(e) => e.currentTarget.classList.remove('mdr-gutter')}
          >
            {showEmpty ? <EmptyState /> : null}
            {sourceMode ? <SourceView /> : null}
            {!sourceMode && current ? <FrontMatterBlock /> : null}
            <div id="editor-host" hidden={showEmpty || sourceMode} />
          </div>
          {findOpen && <FindBar />}
        </div>
      </div>
      {quickOpen && store ? <QuickOpen store={store} /> : null}
      {settingsOpen ? <Settings /> : null}
    </div>
  )
}
