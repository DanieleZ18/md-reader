import { useEffect, type CSSProperties } from 'react'
import { ui, useDocuments, useWorkspace } from '../state/ui'
import { baseName, pathKey } from '../lib/paths'
import type { WorkspaceSnapshot } from '../state/workspace'
import { openFiles, openFolderViaDialog } from './actions'
import { FileName } from './FileName'
import { focusOnceReady, inputsSoFar } from './focusDocument'
import { Icon } from './Icon'
import { useLinger } from './motion'

interface Level {
  dir: string
  depth: number
  snap: WorkspaceSnapshot
  currentKey: string | null
}

const indentOf = (depth: number) => ({ paddingLeft: 8 + depth * 14 })

function DirRows(props: Level) {
  const ws = ui.get().workspace
  const slot = props.snap.dirs.get(pathKey(props.dir))

  useEffect(() => {
    if (!slot) void ws?.children(props.dir)
  }, [ws, slot, props.dir])

  if (!slot || slot.state === 'loading') return null
  const indent = indentOf(props.depth)
  if (slot.state === 'error') {
    return (
      <div className="mdr-tree-note" style={indent}>
        无法读取
      </div>
    )
  }
  const entries = slot.state
  if (entries.length === 0) {
    return (
      <div className="mdr-tree-note" style={indent}>
        没有 Markdown 文件
      </div>
    )
  }
  return (
    <>
      {entries.map((e) =>
        e.isDir ? (
          <Dir key={e.path} {...props} dir={e.path} name={e.name} />
        ) : (
          <div
            key={e.path}
            className={
              props.currentKey !== null && pathKey(e.path) === props.currentKey
                ? 'mdr-row current'
                : 'mdr-row'
            }
            style={indent}
            onClick={() => void openRow(e.path)}
          >
            <Icon name="file" />
            <FileName name={e.name} />
          </div>
        ),
      )}
    </>
  )
}

function Dir({ name, ...level }: Level & { name: string }) {
  const { dir, depth, snap } = level
  const open = snap.expanded.has(pathKey(dir))
  // the rows stay until the folder has closed over them
  const shown = useLinger(open, 200)
  return (
    <div>
      <div
        className="mdr-row"
        style={indentOf(depth)}
        onClick={() => ui.get().workspace?.toggle(dir)}
      >
        <Icon name="chevron" className={open ? 'mdr-chevron open' : 'mdr-chevron'} />
        <span className="name">{name}</span>
      </div>
      {shown ? (
        <div
          className={open ? 'mdr-branch' : 'mdr-branch closing'}
          style={{ '--depth': depth + 1 } as CSSProperties}
          inert={!open}
        >
          <DirRows {...level} depth={depth + 1} />
        </div>
      ) : null}
    </div>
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
          <Icon name="folder" />
          打开文件夹…<span className="mdr-kbd">Ctrl+Shift+O</span>
        </button>
      </div>
    )
  }
  return (
    <div className="mdr-tree">
      <div className="mdr-sec-label mdr-tree-head">
        <span className="mdr-tree-root">{baseName(snap.root.path) || snap.root.path}</span>
        <button
          type="button"
          className="mdr-icon-btn mdr-tree-folder-btn"
          aria-label="打开文件夹"
          title="打开文件夹（Ctrl+Shift+O）"
          onClick={() => void openFolderViaDialog()}
        >
          <Icon name="folder" />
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
    </div>
  )
}
