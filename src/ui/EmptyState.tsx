import { newDocument, openFolderViaDialog, openViaDialog } from './actions'
import { Icon, type IconName } from './Icon'

const actions: { icon: IconName; label: string; keys: string; run: () => unknown }[] = [
  { icon: 'file', label: '打开文件', keys: 'Ctrl+O', run: openViaDialog },
  { icon: 'folder', label: '打开文件夹', keys: 'Ctrl+Shift+O', run: openFolderViaDialog },
  { icon: 'plus', label: '新建', keys: 'Ctrl+N', run: newDocument },
]

export function EmptyState() {
  return (
    <div className="mdr-empty">
      {/* the sheet from the icon of the app, with its M and arrow */}
      <svg className="mdr-empty-mark" viewBox="0 0 56 56" fill="none" aria-hidden="true">
        <path
          d="M34 5H16a5 5 0 0 0-5 5v36a5 5 0 0 0 5 5h24a5 5 0 0 0 5-5V16z"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        <path d="M34 5v8a3 3 0 0 0 3 3h8" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" />
        <path
          d="M18 39V27.5l5 6 5-6V39M36.5 27.5V38m-3.75-3.5 3.75 4 3.75-4"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <div className="t">打开一个 Markdown 文件</div>
      <div className="s">也可以把文件或文件夹拖进窗口</div>
      <div className="mdr-empty-actions">
        {actions.map((a) => (
          <button key={a.label} type="button" className="mdr-empty-action" onClick={() => void a.run()}>
            <Icon name={a.icon} />
            {a.label}
            <span className="mdr-kbd">{a.keys}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
