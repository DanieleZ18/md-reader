import { useEffect } from 'react'
import { ui, useDocuments, useWorkspace } from '../state/ui'
import { baseName, pathKey } from '../lib/paths'
import type { WorkspaceSnapshot } from '../state/workspace'
import { openFiles, openFolderViaDialog } from './actions'
import { focusOnceReady, inputsSoFar } from './focusDocument'
import { DocIcon } from './OpenedList'

function DirRows(props: {
  dir: string
  depth: number
  snap: WorkspaceSnapshot
  currentKey: string | null
}) {
  const ws = ui.get().workspace
  const slot = props.snap.dirs.get(pathKey(props.dir))

  useEffect(() => {
    if (!slot) void ws?.children(props.dir)
  }, [ws, slot, props.dir])

  if (!slot || slot.state === 'loading') return null
  const indent = 8 + props.depth * 14
  if (slot.state === 'error') {
    return (
      <div className="mdr-tree-note" style={{ paddingLeft: indent }}>
        无法读取
      </div>
    )
  }
  const entries = slot.state
  if (entries.length === 0) {
    return (
      <div className="mdr-tree-note" style={{ paddingLeft: indent }}>
        没有 Markdown 文件
      </div>
    )
  }
  return (
    <>
      {entries.map((e) => {
        if (e.isDir) {
          const open = props.snap.expanded.has(pathKey(e.path))
          return (
            <div key={e.path}>
              <div
                className="mdr-row"
                style={{ paddingLeft: indent }}
                onClick={() => ws?.toggle(e.path)}
              >
                <span
                  className={`mdr-icon mdr-chevron${open ? ' open' : ''}`}
                  aria-hidden="true"
                >
                  {'\uE76C'}
                </span>
                <span className="name">{e.name}</span>
              </div>
              {open ? (
                <DirRows
                  dir={e.path}
                  depth={props.depth + 1}
                  snap={props.snap}
                  currentKey={props.currentKey}
                />
              ) : null}
            </div>
          )
        }
        const current =
          props.currentKey !== null && pathKey(e.path) === props.currentKey
        return (
          <div
            key={e.path}
            className={current ? 'mdr-row current' : 'mdr-row'}
            style={{ paddingLeft: indent }}
            onClick={() => void openRow(e.path)}
          >
            <DocIcon />
            <span className="name">{e.name}</span>
          </div>
        )
      })}
    </>
  )
}

async function openRow(path: string) {
  const since = inputsSoFar()
  const [doc] = await openFiles([path])
  if (doc) void focusOnceReady(doc.id, since)
}

export function FileTree() {
  const snap = useWorkspace()
  const ws = ui.get().workspace
  const { docs, currentId } = useDocuments()
  const currentPath = docs.find((d) => d.id === currentId)?.path ?? null
  const currentKey = currentPath ? pathKey(currentPath) : null

  if (!snap.root) {
    return (
      <div className="mdr-tree-open">
        <button
          type="button"
          className="mdr-tree-open-btn"
          onClick={() => void openFolderViaDialog()}
        >
          打开文件夹…<span className="mdr-kbd">Ctrl+Shift+O</span>
        </button>
      </div>
    )
  }
  return (
    <>
      <div className="mdr-sec-label mdr-tree-head">
        <span className="mdr-tree-root">{baseName(snap.root.path) || snap.root.path}</span>
        <button
          type="button"
          className="mdr-tree-folder-btn"
          aria-label="打开文件夹"
          title="打开文件夹（Ctrl+Shift+O）"
          onClick={() => void openFolderViaDialog()}
        >
          <span className="mdr-icon" aria-hidden="true">
            {'\uE838'}
          </span>
        </button>
      </div>
      {snap.root.single ? (
        <div className="mdr-tree-note">
          只显示这一层 ·{' '}
          <button
            type="button"
            className="mdr-link"
            onClick={() => void ws?.openFolder(snap.root!.path, { single: false })}
          >
            打开整个文件夹
          </button>
        </div>
      ) : null}
      <DirRows dir={snap.root.path} depth={0} snap={snap} currentKey={currentKey} />
    </>
  )
}
