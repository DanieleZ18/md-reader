export function EmptyState() {
  return (
    <div className="mdr-empty">
      <svg
        viewBox="0 0 40 40"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      >
        <path d="M11 5h12l8 8v20a2 2 0 0 1-2 2H11a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
        <path d="M23 5v8h8" />
      </svg>
      <div className="t">打开一个 Markdown 文件</div>
      <div className="s">把 .md 文件拖进窗口，或按 Ctrl+O 打开</div>
      <div className="s muted">Ctrl+O 打开 · Ctrl+N 新建</div>
    </div>
  )
}
