import { useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { focusShownDocument } from './focusDocument'
import { useFadeOut } from './motion'

export type DialogChoice = 'primary' | 'secondary' | 'cancel'

export interface ConfirmOptions {
  title: string
  text: string
  primary: string
  secondary: string
}

interface OpenDialog {
  host: HTMLElement
  cancel(): void
}

/** the topmost one last */
const open: OpenDialog[] = []

export const confirmDialogOpen = () => open.length > 0

/** only the top dialog can be reached; the page is released with the last one */
function updateInert() {
  document.querySelectorAll<HTMLElement>('.mdr-shell').forEach((shell) => {
    shell.inert = open.length > 0
  })
  open.forEach((d, i) => {
    d.host.inert = i < open.length - 1
  })
}

// Added when the page loads and so ahead of the listeners of the find bar and
// the settings, which must not act on these keys behind a dialog.
window.addEventListener(
  'keydown',
  (e) => {
    if (open.length === 0 || (e.key !== 'Escape' && e.key !== 'F3')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (e.key === 'Escape') open[open.length - 1].cancel()
  },
  true,
)

function Sheet(props: ConfirmOptions & { done: (c: DialogChoice) => void }) {
  const backdropRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  useFadeOut(backdropRef)
  useEffect(() => {
    primaryRef.current?.focus()
  }, [])
  return (
    <div className="mdr-dialog-backdrop" ref={backdropRef}>
      <div className="mdr-dialog" role="alertdialog" aria-modal="true" aria-label={props.title}>
        <div className="mdr-dialog-title">{props.title}</div>
        <div className="mdr-dialog-text">{props.text}</div>
        <div className="mdr-dialog-buttons">
          <button
            type="button"
            className="mdr-dialog-btn drop"
            onClick={() => props.done('secondary')}
          >
            {props.secondary}
          </button>
          <button
            type="button"
            className="mdr-dialog-btn cancel"
            onClick={() => props.done('cancel')}
          >
            取消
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
    // inert takes the keyboard away from whatever has it now
    const back = document.activeElement
    let finished = false
    const done = (choice: DialogChoice) => {
      if (finished) return
      finished = true
      open.splice(open.indexOf(self), 1)
      root.unmount()
      host.remove()
      updateInert()
      // the editor puts its own caret back, a plain focus() may lose it
      if (back instanceof HTMLElement && !back.matches('.ProseMirror')) {
        back.focus({ preventScroll: true })
      }
      focusShownDocument()
      resolve(choice)
    }
    const self: OpenDialog = { host, cancel: () => done('cancel') }
    open.push(self)
    updateInert()
    root.render(<Sheet {...opts} done={done} />)
  })
}
