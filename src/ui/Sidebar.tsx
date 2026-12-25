import { useRef } from 'react'
import { toggleSettings, ui, useUi, type SidebarView } from '../state/ui'
import { FileTree } from './FileTree'
import { Icon } from './Icon'
import { useGlide } from './motion'
import { OpenedList } from './OpenedList'
import { Outline } from './Outline'

const views: { id: SidebarView; label: string }[] = [
  { id: 'files', label: '文件' },
  { id: 'outline', label: '大纲' },
]

export function Sidebar() {
  const { sidebarView } = useUi()
  const tabs = useRef<HTMLDivElement>(null)
  useGlide(tabs, '.on')
  return (
    <>
      <div className="mdr-seg" ref={tabs}>
        {views.map((v) => (
          <button
            key={v.id}
            type="button"
            className={sidebarView === v.id ? 'on' : ''}
            aria-pressed={sidebarView === v.id}
            onClick={() => ui.set({ sidebarView: v.id })}
          >
            {v.label}
          </button>
        ))}
      </div>
      {sidebarView === 'files' ? (
        <div className="mdr-list">
          <OpenedList />
          <FileTree />
        </div>
      ) : (
        <Outline />
      )}
      <div className="mdr-sidebar-footer">
        <button
          type="button"
          className="mdr-icon-btn mdr-gear"
          aria-label="设置（Ctrl+,）"
          title="设置（Ctrl+,）"
          onClick={toggleSettings}
        >
          <Icon name="sliders" />
        </button>
      </div>
    </>
  )
}
