import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import {
  DOC_WIDTH_RANGE,
  FONT_SIZE_RANGE,
  refreshThemes,
  resolveThemeId,
  setSettings,
  themeCheckReason,
  themes,
  type Appearance,
  type ThemeEntry,
} from '../state/themes'
import { toggleSettings, ui } from '../state/ui'
import { focusBack } from './focusDocument'
import { spread, useFadeOut, useGlide } from './motion'

const cssVar = (css: string, name: string): string => {
  const m = css.match(new RegExp(`${name}\\s*:\\s*([^;]+)`))
  return m ? m[1].trim() : ''
}

/** the parts of the small picture of a theme, and the variable that colours each */
const picture: [part: string, variable: string][] = [
  ['side', '--mdr-sidebar-bg'],
  ['mark', '--mdr-active'],
  ['row', '--mdr-muted'],
  ['sheet', '--mdr-doc-bg'],
  ['title', '--mdr-heading'],
  ['line', '--mdr-text'],
  ['line short', '--mdr-text'],
  ['link', '--mdr-accent'],
]

/**
 * The theme for the other mode changes nothing that could be seen. Neither does
 * 跟随系统, as far as anyone can tell here: the web view knows the mode of the
 * app. If Windows has the other one the theme follows a moment later, at once.
 */
function pick(patch: Parameters<typeof setSettings>[0], from: Element) {
  const { settings, currentId } = themes.get()
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
  if (resolveThemeId({ ...settings, ...patch }, dark) === currentId) void setSettings(patch)
  else spread(() => setSettings(patch), from)
}

const appearances: { id: Appearance; label: string }[] = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
]

function ThemeRow(props: {
  entry: ThemeEntry
  selected: boolean
  onPick: (from: Element) => void
}) {
  const { entry } = props
  const ok = entry.check.ok
  return (
    <button
      type="button"
      className={`mdr-theme-row${props.selected ? ' on' : ''}${ok ? '' : ' disabled'}`}
      disabled={!ok}
      aria-pressed={props.selected}
      onClick={(e) => props.onPick(e.currentTarget)}
      title={ok ? entry.name : themeCheckReason(entry)}
    >
      <span className={`mdr-theme-pic ${entry.mode}`} aria-hidden="true">
        {picture.map(([part, variable]) => {
          const value = cssVar(entry.css, variable) || 'transparent'
          // the rows below the first are its shadows
          const style = { background: value, color: value }
          return <span key={part} className={`mdr-theme-swatch ${part}`} style={style} />
        })}
      </span>
      <span className="mdr-theme-row-name">{entry.name}</span>
      {entry.author && entry.file ? (
        <span className="mdr-theme-row-author">{entry.author}</span>
      ) : null}
      {!ok ? <span className="mdr-theme-row-reason">{themeCheckReason(entry)}</span> : null}
    </button>
  )
}

function ThemeList(props: { mode: 'light' | 'dark'; label: string }) {
  const snap = useSyncExternalStore(themes.subscribe, themes.get)
  const key = props.mode === 'light' ? 'lightTheme' : 'darkTheme'
  const selectedId = snap.settings[key]
  // the template lies in the folder to be copied; it is a theme once it has a name
  const template = (e: ThemeEntry) => e.file === 'template.css' && e.name === '模板主题' && e.id !== selectedId
  const list = snap.entries.filter((e) => (e.check.ok ? e.mode === props.mode && !template(e) : true))
  return (
    <div className="mdr-settings-group">
      <div className="mdr-settings-label">{props.label}</div>
      <div className="mdr-theme-list">
        {list.map((e) => (
          <ThemeRow
            key={e.id}
            entry={e}
            selected={e.id === selectedId}
            onPick={(from) => pick({ [key]: e.id }, from)}
          />
        ))}
        {list.length === 0 ? <div className="mdr-theme-empty">没有可用主题</div> : null}
      </div>
      {snap.fallbackReason && snap.mode === props.mode ? (
        <div className="mdr-theme-fallback">当前主题不可用：{snap.fallbackReason}，已退回内置主题</div>
      ) : null}
    </div>
  )
}

function SliderRow(props: {
  label: string
  var_: '--mdr-font-size' | '--mdr-doc-width'
  value: number | null
  range: { min: number; max: number }
  onChange: (v: number | null) => void
}) {
  const { label, value, range } = props
  // the effective value: the override, or whatever the theme currently sets
  const themeValue =
    Number.parseInt(
      getComputedStyle(document.documentElement).getPropertyValue(props.var_),
      10,
    ) || (props.var_ === '--mdr-font-size' ? 16 : 720)
  const current = value ?? themeValue
  const part = (current - range.min) / (range.max - range.min)
  return (
    <div className="mdr-settings-row">
      <span className="mdr-settings-row-label">{label}</span>
      <input
        type="range"
        className="mdr-slider"
        min={range.min}
        max={range.max}
        step={props.var_ === '--mdr-font-size' ? 1 : 10}
        value={current}
        aria-label={label}
        style={{ '--part': part } as CSSProperties}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      <span className="mdr-settings-row-value">
        {`${current} px`}
        {value === null ? (
          <span className="mdr-settings-row-note">，跟随主题</span>
        ) : (
          <button type="button" className="mdr-dialog-btn" onClick={() => props.onChange(null)}>
            重置
          </button>
        )}
      </span>
    </div>
  )
}

const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' })

export function Settings() {
  const snap = useSyncExternalStore(themes.subscribe, themes.get)
  const backdropRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const modes = useRef<HTMLDivElement>(null)
  useFadeOut(backdropRef)
  useGlide(modes, '.on')
  // read while rendering: once this is on screen the page behind is inert and
  // has already lost the focus
  const [before] = useState(() => document.activeElement)
  useEffect(() => {
    void refreshThemes()
    const panel = panelRef.current
    if (!panel) return
    panel.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      // a question on top of the panel gets the keys
      if (panel.closest('[inert]')) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        toggleSettings()
      } else if (e.key === 'Tab') {
        const stops = [...panel.querySelectorAll<HTMLElement>('button:enabled, input:enabled')]
        const at = stops.indexOf(document.activeElement as HTMLElement)
        if (at === -1 || at === (e.shiftKey ? 0 : stops.length - 1)) {
          e.preventDefault()
          stops[e.shiftKey ? stops.length - 1 : 0].focus()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      // back to the field that was being typed in, otherwise to the document
      focusBack(before)
    }
  }, [before])

  // told inside the panel, which covers the banner of a small window
  const [error, setError] = useState('')
  const attempt = (what: string, run: () => Promise<void>) => {
    setError('')
    run().catch((e) => setError(`${what}失败：${e instanceof Error ? e.message : e}`))
  }
  const duplicate = async () => {
    const file = await themes.duplicateCurrent()
    if (file) ui.set({ message: `已复制为新主题：${file}` })
  }

  return (
    <div
      ref={backdropRef}
      className="mdr-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) toggleSettings()
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="mdr-dialog mdr-settings"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
      >
        <div className="mdr-settings-head">
          <div className="mdr-dialog-title">设置</div>
          <div className="mdr-seg" ref={modes} role="group" aria-label="外观">
            {appearances.map((a) => (
              <button
                key={a.id}
                type="button"
                className={snap.settings.appearance === a.id ? 'on' : ''}
                aria-pressed={snap.settings.appearance === a.id}
                onClick={(e) => pick({ appearance: a.id }, e.currentTarget)}
              >
                {a.label}
              </button>
            ))}
          </div>
        </div>
        <ThemeList mode="light" label="浅色主题" />
        <ThemeList mode="dark" label="深色主题" />
        <div className="mdr-settings-card">
          <SliderRow
            label="字号"
            var_="--mdr-font-size"
            value={snap.settings.fontSize}
            range={FONT_SIZE_RANGE}
            onChange={(v) => setSettings({ fontSize: v })}
          />
          <SliderRow
            label="行宽"
            var_="--mdr-doc-width"
            value={snap.settings.docWidth}
            range={DOC_WIDTH_RANGE}
            onChange={(v) => setSettings({ docWidth: v })}
          />
          <label className="mdr-settings-row">
            <span className="mdr-settings-row-label">随窗口放大</span>
            <input
              type="checkbox"
              role="switch"
              className="mdr-switch"
              checked={snap.settings.scaleWithWindow}
              onChange={(e) => setSettings({ scaleWithWindow: e.target.checked })}
            />
          </label>
        </div>
        <div className="mdr-dialog-buttons">
          <button
            type="button"
            className="mdr-dialog-btn"
            onClick={() => attempt('打开主题文件夹', themes.openDir)}
          >
            打开主题文件夹
          </button>
          <button
            type="button"
            className="mdr-dialog-btn"
            onClick={() => attempt('复制主题', duplicate)}
          >
            复制为新主题
          </button>
        </div>
        {error ? (
          <div className="mdr-settings-error" role="alert" ref={intoView}>
            {error}
          </div>
        ) : null}
      </div>
    </div>
  )
}
