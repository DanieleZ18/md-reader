import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  DOC_WIDTH_RANGE,
  FONT_SIZE_RANGE,
  refreshThemes,
  setSettings,
  themeCheckReason,
  themes,
  type Appearance,
  type ThemeEntry,
} from '../state/themes'
import { toggleSettings, ui } from '../state/ui'
import { focusBack } from './focusDocument'

const cssVar = (css: string, name: string): string => {
  const m = css.match(new RegExp(`${name}\\s*:\\s*([^;]+)`))
  return m ? m[1].trim() : ''
}

const appearances: { id: Appearance; label: string }[] = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
]

function ThemeRow(props: {
  entry: ThemeEntry
  selected: boolean
  onPick: () => void
}) {
  const { entry } = props
  const ok = entry.check.ok
  const swatches = ['--mdr-doc-bg', '--mdr-text', '--mdr-accent'].map((v) => cssVar(entry.css, v))
  return (
    <button
      type="button"
      className={`mdr-theme-row${props.selected ? ' on' : ''}${ok ? '' : ' disabled'}`}
      disabled={!ok}
      onClick={props.onPick}
      title={ok ? entry.name : themeCheckReason(entry)}
    >
      <span className="mdr-theme-row-name">{entry.name}</span>
      {entry.author ? <span className="mdr-theme-row-author">{entry.author}</span> : null}
      <span className="mdr-icon mdr-theme-check" aria-hidden="true">
        {'\uE73E'}
      </span>
      <span className="mdr-theme-row-swatches" aria-hidden="true">
        {swatches.map((c, i) => (
          <span key={i} className="mdr-theme-swatch" style={{ background: c || 'transparent' }} />
        ))}
      </span>
      {!ok ? <span className="mdr-theme-row-reason">{themeCheckReason(entry)}</span> : null}
    </button>
  )
}

function ThemeList(props: { mode: 'light' | 'dark'; label: string }) {
  const snap = useSyncExternalStore(themes.subscribe, themes.get)
  const key = props.mode === 'light' ? 'lightTheme' : 'darkTheme'
  const selectedId = snap.settings[key]
  const list = snap.entries.filter((e) => (e.check.ok ? e.mode === props.mode : true))
  return (
    <div className="mdr-settings-group">
      <div className="mdr-settings-label">{props.label}</div>
      <div className="mdr-theme-list">
        {list.map((e) => (
          <ThemeRow
            key={e.id}
            entry={e}
            selected={e.id === selectedId}
            onPick={() => setSettings({ [key]: e.id })}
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
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      <span className="mdr-settings-row-value">
        {`${current} px`}
        {value === null ? (
          <span className="mdr-settings-row-note"> · 跟随主题</span>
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
  const panelRef = useRef<HTMLDivElement>(null)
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
        <div className="mdr-dialog-title">设置</div>
        <div className="mdr-settings-group">
          <div className="mdr-settings-label">外观</div>
          <div className="mdr-seg">
            {appearances.map((a) => (
              <button
                key={a.id}
                type="button"
                className={snap.settings.appearance === a.id ? 'on' : ''}
                onClick={() => setSettings({ appearance: a.id })}
              >
                {a.label}
              </button>
            ))}
          </div>
        </div>
        <ThemeList mode="light" label="浅色主题" />
        <ThemeList mode="dark" label="深色主题" />
        <div className="mdr-settings-group">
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
          <label className="mdr-settings-check">
            <input
              type="checkbox"
              checked={snap.settings.scaleWithWindow}
              onChange={(e) => setSettings({ scaleWithWindow: e.target.checked })}
            />
            随窗口放大
          </label>
        </div>
        <div className="mdr-dialog-buttons">
          <button
            type="button"
            className="mdr-dialog-btn secondary"
            onClick={() => attempt('打开主题文件夹', themes.openDir)}
          >
            打开主题文件夹
          </button>
          <button
            type="button"
            className="mdr-dialog-btn secondary"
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
