import { useLayoutEffect, useRef, useState } from 'react'
import { ui, useDocuments } from '../state/ui'
import { Icon } from './Icon'

export function FrontMatterBlock() {
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null
  const [collapsed, setCollapsed] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const text = (doc && store?.frontMatterText(doc.id)) ?? ''
  // Another version of the file goes into the same field: a new one would not
  // have the keyboard and the caret.
  useLayoutEffect(() => {
    const el = area.current
    if (!el || el.value === text) return
    const { selectionStart, selectionEnd } = el
    el.value = text
    el.setSelectionRange(selectionStart, selectionEnd)
  }, [doc?.loadVersion, text])
  if (!doc || doc.mode === 'source' || !doc.hasFrontMatter) return null
  return (
    <div className="mdr-frontmatter">
      <div className="mdr-fm-box">
        <button
          type="button"
          className="mdr-fm-header"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
        >
          <Icon name="chevron" className={collapsed ? 'mdr-chevron' : 'mdr-chevron open'} />
          属性
        </button>
        {!collapsed && (
          <textarea
            key={doc.id}
            ref={area}
            className="mdr-fm-text"
            defaultValue={text}
            spellCheck={false}
            readOnly={doc.mode !== 'rich' || doc.readOnly !== null}
            onInput={(e) => store?.setFrontMatter(doc.id, e.currentTarget.value)}
          />
        )}
      </div>
    </div>
  )
}
