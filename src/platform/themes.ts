import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { ThemesBackend } from '../state/themes'

export const tauriThemes: ThemesBackend = {
  listThemes: () => invoke<{ file: string; css: string }[]>('list_themes'),
  readTheme: (file) =>
    invoke<{ file: string; css: string }>('read_theme', { file }).then((t) => t.css),
  writeTheme: (name, css) => invoke<string>('write_theme', { name, css }),
  openThemesDir: () => invoke<void>('open_themes_dir'),
  watchThemes: () => invoke<void>('watch_themes'),
  onThemesChanged: (cb) => {
    const un = listen('themes-changed', () => cb())
    return () => {
      void un.then((f) => f())
    }
  },
}
