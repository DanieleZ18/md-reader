import { useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'

export type DialogChoice = 'primary' | 'secondary' | 'cancel'

export interface ConfirmOptions {
  title: string
  text: string
  primary: string
  secondary: string
}

function Sheet(props: ConfirmOptions & { done: (c: DialogChoice) => void }) {
  const primaryRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    primaryRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.done('cancel')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [props])
  return (
    <div className="mdr-dialog-backdrop">
      <div className="mdr-dialog" role="alertdialog" aria-modal="true" aria-label={props.title}>
        <div className="mdr-dialog-title">{props.title}</div>
        <div className="mdr-dialog-text">{props.text}</div>
        <div className="mdr-dialog-buttons">
          <button type="button" className="mdr-dialog-btn" onClick={() => props.done('cancel')}>
            取消
          </button>
          <button type="button" className="mdr-dialog-btn" onClick={() => props.done('secondary')}>
            {props.secondary}
          </button>
          <button
            type="button"
            ref={primaryRef}
            className="mdr-dialog-btn primary"
            onClick={() => props.done('primary')}
          >
            {props.primary}
          </button>
        </div>
      </div>
    </div>
  )
}

export function confirmDialog(opts: ConfirmOptions): Promise<DialogChoice> {
  return new Promise((resolve) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const shell = document.querySelector('.mdr-shell')
    if (shell instanceof HTMLElement) shell.inert = true
    let finished = false
    const done = (choice: DialogChoice) => {
      if (finished) return
      finished = true
      if (shell instanceof HTMLElement) shell.inert = false
      root.unmount()
      host.remove()
      resolve(choice)
    }
    root.render(<Sheet {...opts} done={done} />)
  })
}
