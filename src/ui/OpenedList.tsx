import { tellingFolder, tellingName } from '../lib/paths'
import { ui, useDocuments } from '../state/ui'
import { closeDoc } from './actions'
import { focusOnceReady } from './focusDocument'

export function DocIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    >
      <path d="M4.5 1.5h4.5l3.5 3.5v9.5h-8z" />
      <path d="M9 1.5V5h3.5" />
    </svg>
  )
}

export function OpenedList() {
  const { docs, currentId } = useDocuments()
  const store = ui.get().store
  return (
    <>
      <div className="mdr-sec-label">已打开</div>
      {docs.length === 0 ? (
        <div className="mdr-opened-empty">还没有打开的文件</div>
      ) : (
        docs.map((d) => {
          const folder = tellingFolder(d, docs)
          return (
            <div
              key={d.id}
              className={d.id === currentId ? 'mdr-row current' : 'mdr-row'}
              title={d.path ?? undefined}
              onClick={() => {
                store?.activate(d.id)
                void focusOnceReady(d.id)
              }}
            >
              <DocIcon />
              <span className="name">{d.name}</span>
              {folder ? <span className="mdr-row-dir">{folder}</span> : null}
              <span className={d.dirty ? 'mdr-row-dot' : 'mdr-row-dot hidden'} aria-hidden="true" />
              <button
                type="button"
                className="mdr-row-close"
                aria-label={`关闭 ${tellingName(d, docs)}`}
                onClick={(e) => {
                  e.stopPropagation()
                  void closeDoc(d)
                }}
              >
                <span className="mdr-icon" aria-hidden="true">
                  {'\uE8BB'}
                </span>
              </button>
            </div>
          )
        })
      )}
    </>
  )
}
