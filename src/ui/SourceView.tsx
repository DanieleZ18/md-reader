import { ui, useDocuments } from '../state/ui'

export function SourceView() {
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null
  if (!doc || doc.mode !== 'source') return null
  const text = store?.sourceText(doc.id) ?? ''
  return (
    <textarea
      key={`${doc.id}:${doc.loadVersion}`}
      className="mdr-source"
      defaultValue={text}
      spellCheck={false}
      readOnly={doc.readOnly !== null}
      onInput={(e) => store?.setSourceText(doc.id, e.currentTarget.value)}
    />
  )
}
