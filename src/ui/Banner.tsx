import { ui, useDocuments, useUi } from '../state/ui'

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

export function Banner() {
  const { message } = useUi()
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null

  const rows: { key: string; text: string; actions?: { label: string; primary?: boolean; onClick: () => void }[] }[] = []
  if (doc?.external === 'modified') {
    rows.push({
      key: 'modified',
      text: '文件已被其他程序修改',
      actions: [
        {
          label: '载入磁盘版本',
          primary: true,
          onClick: () => {
            const scroller = document.querySelector('.mdr-scroll')
            const top = scroller?.scrollTop ?? 0
            void store?.reloadFromDisk(doc.id).then(async () => {
              await nextFrame()
              const el = document.querySelector('.mdr-scroll')
              if (el) el.scrollTop = top
            })
          },
        },
        { label: '保留我的修改', onClick: () => store?.keepMine(doc.id) },
      ],
    })
  }
  if (doc?.external === 'removed') {
    rows.push({ key: 'removed', text: '文件已被删除或移动，按 Ctrl+S 可重新保存' })
  }
  if (doc?.error) {
    rows.push({ key: 'error', text: doc.error })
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
    rows.push({ key: 'message', text: message })
  }
  if (rows.length === 0) return null
  return (
    <div className="mdr-banners">
      {rows.map((r) => (
        <div key={r.key} className="mdr-banner">
          <span className="mdr-banner-text">{r.text}</span>
          {r.actions?.map((a) => (
            <button
              key={a.label}
              type="button"
              className={a.primary ? 'mdr-banner-btn primary' : 'mdr-banner-btn'}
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
