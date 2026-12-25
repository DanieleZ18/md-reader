import { useRef } from 'react'
import { tellingFolder, tellingName } from '../lib/paths'
import { ui, useDocuments } from '../state/ui'
import { closeDoc } from './actions'
import { FileName } from './FileName'
import { focusOnceReady } from './focusDocument'
import { Icon } from './Icon'
import { useGlide, useRoom } from './motion'

export function OpenedList() {
  const { docs, currentId } = useDocuments()
  const store = ui.get().store
  const box = useRef<HTMLDivElement>(null)
  useGlide(box, '.mdr-row.current')
  // the folder tree comes after the list
  useRoom(() => [...(box.current?.children ?? []), box.current?.nextElementSibling])
  return (
    <>
      <div className="mdr-sec-label">已打开</div>
      {docs.length === 0 ? <div className="mdr-opened-empty">还没有打开的文件</div> : null}
      <div className="mdr-opened" ref={box}>
        {docs.map((d) => {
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
              <Icon name="file" />
              <FileName name={d.name} />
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
                <Icon name="close" />
              </button>
            </div>
          )
        })}
      </div>
    </>
  )
}
