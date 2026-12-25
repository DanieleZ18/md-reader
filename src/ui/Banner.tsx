import { useRef } from 'react'
import { ui, useDocuments, useUi } from '../state/ui'
import { saveDocElsewhere } from './actions'
import { Icon } from './Icon'
import { useRoom } from './motion'

export function Banner() {
  const { message, messageBad } = useUi()
  const { currentId } = useDocuments()
  const box = useRef<HTMLDivElement>(null)
  // the document makes room
  useRoom(() => [box.current?.nextElementSibling])
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null

  const rows: {
    key: string
    text: string
    /** the text on screen is not in the file */
    bad?: boolean
    actions?: { label: string; primary?: boolean; onClick: () => void }[]
  }[] = []
  if (doc?.external === 'modified') {
    rows.push({
      key: 'modified',
      text: '文件已被其他程序修改',
      actions: [
        {
          label: '载入磁盘版本',
          primary: true,
          onClick: () => void store?.reloadFromDisk(doc.id),
        },
        { label: '保留我的修改', onClick: () => store?.keepMine(doc.id) },
      ],
    })
  }
  if (doc?.external === 'removed') {
    rows.push({
      key: 'removed',
      bad: true,
      text: doc.readOnly ? '文件已被删除或移动' : '文件已被删除或移动，按 Ctrl+S 可重新保存',
    })
  }
  if (doc?.error) {
    rows.push({
      key: 'error',
      bad: true,
      text: doc.error,
      actions:
        doc.errorFrom === 'place'
          ? [{ label: '另存为…', onClick: () => void saveDocElsewhere(doc) }]
          : undefined,
    })
  }
  if (doc?.readOnly === 'not-utf8') {
    rows.push({ key: 'utf8', text: '这个文件不是 UTF-8 编码，只能查看' })
  } else if (doc?.mode === 'source') {
    rows.push({
      key: 'source',
      text: '这个文件里有编辑器无法原样保留的写法，已改为源码方式打开，保存时只改动你编辑过的地方',
    })
  }
  if (message) {
    rows.push({
      key: 'message',
      bad: messageBad,
      text: message,
      actions: [{ label: '关闭', onClick: () => ui.set({ message: '' }) }],
    })
  }
  return (
    <div className="mdr-banners" ref={box}>
      {rows.map((r) => (
        <div key={r.key} className={r.bad ? 'mdr-banner bad' : 'mdr-banner'}>
          <Icon name="notice" />
          <span className="mdr-banner-text">{r.text}</span>
          {r.actions?.map((a) => (
            <button
              key={a.label}
              type="button"
              className={a.primary ? 'mdr-banner-btn primary' : 'mdr-banner-btn'}
              // a click leaves the keyboard in the document
              onMouseDown={(e) => e.preventDefault()}
              onClick={a.onClick}
            >
              {a.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
