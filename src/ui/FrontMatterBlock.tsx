import { useState } from 'react'
import { ui, useDocuments } from '../state/ui'

export function FrontMatterBlock() {
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null
  const [collapsed, setCollapsed] = useState(false)
  if (!doc || doc.mode === 'source' || !doc.hasFrontMatter) return null
  const text = store?.frontMatterText(doc.id) ?? ''
  return (
    <div className="mdr-frontmatter">
      <div className="mdr-fm-box">
        <button
          type="button"
          className="mdr-fm-header"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
        >
          <span className={collapsed ? 'mdr-fm-chev collapsed' : 'mdr-fm-chev'}>▾</span>
          属性
        </button>
        {!collapsed && (
          <textarea
            key={`${doc.id}:${doc.loadVersion}`}
            className="mdr-fm-text"
            defaultValue={text}
            spellCheck={false}
            readOnly={doc.mode !== 'rich' || doc.readOnly !== null}
            rows={Math.max(1, text.split('\n').length)}
            onInput={(e) => {
              const el = e.currentTarget
              el.style.height = 'auto'
              el.style.height = `${el.scrollHeight}px`
              store?.setFrontMatter(doc.id, el.value)
            }}
            ref={(el) => {
              if (el) el.style.height = `${el.scrollHeight}px`
            }}
          />
        )}
      </div>
    </div>
  )
}
