import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Doc } from '../state/documents'
import { toggleSidebar, ui, useDocuments, useUi } from '../state/ui'
import { installDocScale } from './docScale'
import { Banner } from './Banner'
import { EmptyState } from './EmptyState'
import { FindBar } from './FindBar'
import { FrontMatterBlock } from './FrontMatterBlock'
import { Icon } from './Icon'
import { arrive, hideBlockHandles, Slide } from './motion'
import { QuickOpen } from './QuickOpen'
import { Settings } from './Settings'
import { Sidebar } from './Sidebar'
import { SourceView } from './SourceView'
import { CaptionButtons, useMaximized } from './TitleBar'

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

/** The dot of changes that are not saved. When they have just been, a tick in its place. */
function SaveMark({ doc: { saving, dirty, error } }: { doc: Doc }) {
  const [saved, setSaved] = useState(false)
  const wasSaving = useRef(saving)
  useEffect(() => {
    const done = wasSaving.current && !saving && !dirty && error === null
    wasSaving.current = saving
    setSaved(done)
    if (!done) return
    const timer = setTimeout(() => setSaved(false), 1100)
    return () => clearTimeout(timer)
  }, [saving, dirty, error])
  if (dirty) return <span className="mdr-dirty-dot" aria-hidden="true" />
  return saved ? <Icon name="check" className="mdr-saved" /> : null
}

export function AppShell() {
  const { sidebarCollapsed, quickOpen, settingsOpen, findOpen } = useUi()
  const { docs, currentId } = useDocuments()
  const store = ui.get().store
  const focused = useWindowFocused()
  const maximized = useMaximized()
  const current = currentId !== null ? (store?.get(currentId) ?? null) : null
  const showEmpty = docs.length === 0 || current === null
  const sourceMode = current?.mode === 'source'
  const shellRef = useRef<HTMLDivElement>(null)
  // layout effect: --mdr-scale is computed synchronously on mount so the
  // first painted frame already has the right size
  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    return installDocScale(shell)
  }, [])
  // from the side on which the document stands in the list
  const place = docs.findIndex((d) => d.id === currentId)
  const last = useRef({ id: currentId, place })
  useLayoutEffect(() => {
    const was = last.current
    last.current = { id: currentId, place }
    if (was.id === currentId || currentId === null) return
    arrive(shellRef.current, place < was.place ? -1 : 1)
  }, [currentId, place])
  useEffect(() => {
    window.addEventListener('resize', hideBlockHandles)
    return () => window.removeEventListener('resize', hideBlockHandles)
  }, [])
  const toggleLabel = sidebarCollapsed ? '显示侧栏（Ctrl+\\）' : '隐藏侧栏（Ctrl+\\）'
  return (
    <div
      ref={shellRef}
      className={`mdr-shell${focused ? '' : ' mdr-inactive'}${maximized ? ' mdr-maximized' : ''}`}
    >
      <Slide
        closed={sidebarCollapsed}
        shell={shellRef}
        onLayout={() => ui.editor()?.keepPlace()}
      />
      <button
        type="button"
        className="mdr-icon-btn mdr-sidebar-toggle"
        inert={settingsOpen}
        aria-expanded={!sidebarCollapsed}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={toggleSidebar}
      >
        <Icon name="sidebar" />
      </button>
      {/* inert while the settings are open: nothing behind them may take a key */}
      <aside
        className={sidebarCollapsed ? 'mdr-sidebar collapsed' : 'mdr-sidebar'}
        inert={sidebarCollapsed || settingsOpen}
      >
        <div className="mdr-sidebar-drag" data-tauri-drag-region onDoubleClick={toggleMaximize} />
        <Sidebar />
      </aside>
      <div className="mdr-sheet" aria-hidden="true">
        <div className="mdr-sheet-r" />
        <div className="mdr-sheet-l" />
      </div>
      <div
        className="mdr-pane"
        inert={settingsOpen}
        onPointerEnter={(e) => e.currentTarget.classList.add('mdr-thumb')}
        onPointerLeave={(e) => e.currentTarget.classList.remove('mdr-thumb')}
      >
        <div className="mdr-strip">
          <div className="mdr-strip-drag" data-tauri-drag-region onDoubleClick={toggleMaximize} />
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
            {current ? <SaveMark key={current.id} doc={current} /> : null}
          </div>
          <CaptionButtons maximized={maximized} />
        </div>
        <Banner />
        <div className="mdr-stage">
          <div className="mdr-view">
            <div
              className="mdr-scroll"
              onPointerMove={(e) => {
                const el = e.currentTarget
                el.classList.toggle('mdr-gutter', e.clientX >= el.getBoundingClientRect().right - 10)
              }}
              onPointerLeave={(e) => e.currentTarget.classList.remove('mdr-gutter')}
            >
              <div className="mdr-flow">
                {showEmpty ? <EmptyState /> : null}
                {sourceMode ? <SourceView /> : null}
                {!sourceMode && current ? <FrontMatterBlock /> : null}
                <div id="editor-host" hidden={showEmpty || sourceMode} />
              </div>
            </div>
          </div>
          <div className="mdr-edges" aria-hidden="true">
            <div className="mdr-edge" />
            <div className="mdr-edge" />
          </div>
          {findOpen && <FindBar />}
        </div>
      </div>
      {quickOpen && store ? <QuickOpen store={store} /> : null}
      {settingsOpen ? <Settings /> : null}
    </div>
  )
}
