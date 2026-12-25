import { useEffect, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'

export function useMaximized(): boolean {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    const win = getCurrentWindow()
    const refresh = () => {
      win.isMaximized().then(setMaximized).catch(() => {})
    }
    refresh()
    const un = win.onResized(refresh).catch(() => () => {})
    return () => {
      void un.then((f) => f())
    }
  }, [])
  return maximized
}

export function CaptionButtons({ maximized }: { maximized: boolean }) {
  const win = getCurrentWindow()
  return (
    <>
      <button
        type="button"
        className="mdr-cap"
        aria-label="最小化"
        title="最小化"
        onClick={() => void win.minimize()}
      >
        <span className="mdr-icon mdr-cap-glyph" aria-hidden="true">
          {'\uE921'}
        </span>
      </button>
      <button
        type="button"
        className="mdr-cap"
        aria-label={maximized ? '向下还原' : '最大化'}
        title={maximized ? '向下还原' : '最大化'}
        onClick={() => void win.toggleMaximize()}
      >
        <span className="mdr-icon mdr-cap-glyph" aria-hidden="true">
          {maximized ? '\uE923' : '\uE922'}
        </span>
      </button>
      <button
        type="button"
        className="mdr-cap close"
        aria-label="关闭"
        title="关闭"
        onClick={() => void win.close()}
      >
        <span className="mdr-icon mdr-cap-glyph" aria-hidden="true">
          {'\uE8BB'}
        </span>
      </button>
    </>
  )
}
