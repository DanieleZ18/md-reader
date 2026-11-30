import { useEffect, useSyncExternalStore } from 'react'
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

export function Settings() {
  const snap = useSyncExternalStore(themes.subscribe, themes.get)
  useEffect(() => {
    void refreshThemes()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        toggleSettings()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const duplicate = () => {
    void themes.duplicateCurrent().then((file) => {
      if (file) ui.set({ message: `已复制为新主题：${file}` })
    })
  }

  return (
    <div
      className="mdr-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) toggleSettings()
      }}
    >
      <div className="mdr-dialog mdr-settings" role="dialog" aria-modal="true" aria-label="设置">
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
            onClick={() => void themes.openDir()}
          >
            打开主题文件夹
          </button>
          <button type="button" className="mdr-dialog-btn secondary" onClick={duplicate}>
            复制为新主题
          </button>
        </div>
      </div>
    </div>
  )
}
