import { useLayoutEffect, useRef } from 'react'
import { ui, useDocuments } from '../state/ui'
import type { Doc, DocumentStore } from '../state/documents'

interface Place {
  top: number
  left: number
  start: number
  end: number
  direction: HTMLTextAreaElement['selectionDirection']
  focused: boolean
}

/** doc id → where its reader was, for when its text area is built again */
const places = new Map<string, Place>()

function SourceText({ doc, store }: { doc: Doc; store: DocumentStore }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    const place = places.get(doc.id)
    if (place) {
      el.setSelectionRange(place.start, place.end, place.direction)
      if (place.focused && document.activeElement === document.body) {
        el.focus({ preventScroll: true })
      }
      el.scrollTop = place.top
      el.scrollLeft = place.left
    }
    return () => {
      // React runs this before it takes the text area out of the page. That
      // holds only while the component goes with it, hence the key below.
      if (el.isConnected) {
        places.set(doc.id, {
          top: el.scrollTop,
          left: el.scrollLeft,
          start: el.selectionStart,
          end: el.selectionEnd,
          direction: el.selectionDirection,
          focused: document.activeElement === el,
        })
      }
      for (const id of places.keys()) if (!store.get(id)) places.delete(id)
    }
  }, [doc.id, store])
  return (
    <textarea
      ref={ref}
      className="mdr-source"
      defaultValue={store.sourceText(doc.id) ?? ''}
      spellCheck={false}
      readOnly={doc.readOnly !== null}
      onInput={(e) => store.setSourceText(doc.id, e.currentTarget.value)}
    />
  )
}

export function SourceView() {
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null
  if (!store || !doc || doc.mode !== 'source') return null
  return <SourceText key={`${doc.id}:${doc.loadVersion}`} doc={doc} store={store} />
}
