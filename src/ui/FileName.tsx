/** The name of a file. All of them end in .md, so that part steps back. */
export function FileName({ name }: { name: string }) {
  const at = /\.(md|markdown)$/i.exec(name)?.index ?? name.length
  return (
    <span className="name">
      {name.slice(0, at)}
      {at < name.length ? <span className="mdr-ext">{name.slice(at)}</span> : null}
    </span>
  )
}
