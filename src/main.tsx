import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import '@fontsource-variable/inter'
import { AppShell } from './ui/AppShell'
import { tauriFiles } from './platform/files'
import {
  showFilesSidebar,
  toggleFind,
  toggleQuickOpen,
  toggleSettings,
  toggleSidebar,
  ui,
} from './state/ui'
import { applyTheme, initThemes } from './state/themes'
import { tauriThemes } from './platform/themes'
import { createDocumentStore, type DocumentStore } from './state/documents'
import { createWorkspace, localStorageSession, nullSession } from './state/workspace'
import { workerSourceMap } from './lib/sourceMapService'
import type { EditorHandle } from './editor/createEditor'
import { confirmDialog } from './ui/Dialog'
import {
  openFolderViaDialog,
  openViaDialog,
  reportOpenResult,
  saveAllDocs,
  saveCurrentDoc,
} from './ui/actions'
import { diffBlocksSelftest, insertMarkerSelftest } from './selftest'
import { classifyImage, classifyLink, remoteImagePlaceholder } from './lib/mediaUrl'
import './ui/base.css'

const cspViolations: { blockedURI: string; violatedDirective: string }[] = []
document.addEventListener('securitypolicyviolation', (e) => {
  cspViolations.push({ blockedURI: e.blockedURI, violatedDirective: e.violatedDirective })
})

applyTheme()

const nextFrame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => {
      void document.body.offsetHeight
      resolve()
    }),
  )

const mark = (name: string) => invoke('perf_mark', { name }).catch(() => {})

function showMessage(text: string) {
  ui.set({ message: text })
}

function loadImg(src: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    const timer = setTimeout(() => resolve('timeout'), 10_000)
    img.onload = () => {
      clearTimeout(timer)
      resolve('load')
    }
    img.onerror = () => {
      clearTimeout(timer)
      resolve('error')
    }
    img.src = src
  })
}

async function runSelftest(
  store: DocumentStore,
  editor: EditorHandle,
  sm: ReturnType<typeof workerSourceMap>,
) {
  const results: { name: string; pass: boolean; detail: string }[] = []

  try {
    await fetch('https://example.com')
    results.push({ name: 'fetch-https-blocked', pass: false, detail: 'fetch resolved' })
  } catch (e) {
    results.push({ name: 'fetch-https-blocked', pass: true, detail: String(e) })
  }

  const imgBlocked = await loadImg('https://example.com/x.png')
  results.push({
    name: 'img-https-blocked',
    pass: imgBlocked === 'error',
    detail: imgBlocked,
  })

  const dataPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const imgData = await loadImg(dataPng)
  results.push({ name: 'img-data-allowed', pass: imgData === 'load', detail: imgData })

  // themes are user-supplied CSS: checkTheme is only a friendly gate, CSP is
  // the real boundary. A remote @font-face and an escaped \75 rl(...) must
  // both be blocked and reported as CSP violations.
  const cspBefore = cspViolations.length
  const remoteStyle = document.createElement('style')
  remoteStyle.textContent =
    '@font-face{font-family:mdr-st;src:url(https://example.com/x.woff2)}' +
    '.mdr-st-fetch{width:1px;height:1px;background:\\75 rl(https://example.com/y.png)}'
  document.head.appendChild(remoteStyle)
  const probe = document.createElement('div')
  probe.className = 'mdr-st-fetch'
  document.body.appendChild(probe)
  let fontBlocked = false
  try {
    await new FontFace('mdr-st', 'url(https://example.com/x.woff2)').load()
  } catch {
    fontBlocked = true
  }
  await new Promise((r) => setTimeout(r, 500))
  remoteStyle.remove()
  probe.remove()
  results.push({
    name: 'remote-font-blocked',
    pass: fontBlocked && cspViolations.length > cspBefore,
    detail: `fontBlocked=${fontBlocked} violations+${cspViolations.length - cspBefore}`,
  })

  const pm = document.querySelector('.mdr-editor-slot:not([hidden]) .ProseMirror')
  const style = document.createElement('style')
  style.textContent = ':root{--mdr-selftest: 42px}'
  document.head.appendChild(style)
  const injected = getComputedStyle(document.documentElement)
    .getPropertyValue('--mdr-selftest')
    .trim()
  style.remove()
  results.push({
    name: 'dom-and-runtime-style',
    pass: pm !== null && injected === '42px',
    detail: `proseMirror=${pm !== null} injectedVar=${JSON.stringify(injected)}`,
  })

  const milkdown = document.querySelector('.mdr-editor-slot:not([hidden]) .milkdown')
  const cs = milkdown ? getComputedStyle(milkdown) : null
  const bgVar = cs ? cs.getPropertyValue('--crepe-color-background').trim() : ''
  const padLeft = pm ? getComputedStyle(pm).paddingLeft : ''
  results.push({
    name: 'crepe-stylesheet',
    pass: bgVar !== '' && padLeft === '56px',
    detail: `bgVar=${JSON.stringify(bgVar)} proseMirrorPaddingLeft=${JSON.stringify(padLeft)}`,
  })

  await document.fonts.ready
  const interOk = document.fonts.check('16px "Inter Variable"')
  results.push({
    name: 'inter-loaded',
    pass: interOk,
    detail: `interVariable=${interOk}`,
  })

  const startupDoc = store.snapshot().docs[0] ?? null
  if (startupDoc) await store.ready(startupDoc.id)
  const startupDocReady = startupDoc ? store.get(startupDoc.id) : null
  const smStats = sm.stats()
  const workerOk =
    startupDocReady !== null &&
    startupDocReady.mode === 'rich' &&
    smStats.worker > 0 &&
    smStats.fallback === 0
  results.push({
    name: 'worker-ok',
    pass: workerOk,
    detail: `mode=${startupDocReady?.mode ?? 'none'} worker=${smStats.worker} fallback=${smStats.fallback}`,
  })

  const acc = await invoke<boolean | null>('browser_accelerators_enabled').catch(
    () => 'invoke-error' as const,
  )
  results.push({
    name: 'accelerators-off',
    pass: acc === false,
    detail: `enabled=${JSON.stringify(acc)}`,
  })

  let saveOk = false
  let saveDetail = 'skipped'
  try {
    const selftestPath = await invoke<string | null>('selftest_path')
    const srcPath = startupDoc?.path
    if (selftestPath && srcPath) {
      const dir = selftestPath.replace(/[\\/][^\\/]*$/, '')
      const copyPath = `${dir}\\selftest-save.md`
      const src = await tauriFiles.readFile(srcPath)
      await tauriFiles.writeFileAtomic(copyPath, src.bytes)
      const opened = await store.open(copyPath)
      if ('id' in opened) {
        await store.ready(opened.id)
        const stat0 = await tauriFiles.statFile(copyPath)
        const clean = await store.save(opened.id)
        const stat1 = await tauriFiles.statFile(copyPath)
        const cleanOk = clean && stat0?.mtimeMs === stat1?.mtimeMs
        insertMarkerSelftest(editor)
        store.noteEdit(opened.id)
        const saved = await store.save(opened.id)
        const back = await tauriFiles.readFile(copyPath)
        const diff = diffBlocksSelftest(src.bytes, back.bytes)
        saveOk =
          cleanOk &&
          saved &&
          diff.changed === 1 &&
          diff.marker &&
          back.mtimeMs !== stat0!.mtimeMs
        saveDetail = `cleanOk=${cleanOk} saved=${saved} changed=${diff.changed} marker=${diff.marker}`
      } else {
        saveDetail = `open failed: ${JSON.stringify(opened)}`
      }
    }
  } catch (e) {
    saveDetail = String(e instanceof Error ? e.message : e)
  }
  results.push({ name: 'save-roundtrip', pass: saveOk, detail: saveDetail })

  results.push({
    name: 'csp-violations',
    pass: true,
    detail: JSON.stringify(cspViolations),
  })

  await invoke('selftest_report', { json: JSON.stringify(results) })
}

function installKeys(store: DocumentStore) {
  window.addEventListener(
    'keydown',
    (e) => {
      const mod = e.ctrlKey || e.metaKey
      if (e.repeat) return
      if (e.code === 'F5' || (mod && e.code === 'KeyR')) {
        e.preventDefault()
        return
      }
      if (!mod || e.altKey) return
      if (e.code === 'KeyP' && !e.shiftKey) {
        e.preventDefault()
        toggleQuickOpen()
      } else if (e.code === 'KeyO' && e.shiftKey) {
        e.preventDefault()
        void openFolderViaDialog()
      } else if (e.code === 'KeyO' && !e.shiftKey) {
        e.preventDefault()
        void openViaDialog()
      } else if (e.code === 'KeyS') {
        e.preventDefault()
        void saveCurrentDoc()
      } else if (e.code === 'KeyN' && !e.shiftKey) {
        e.preventDefault()
        store.newUntitled()
      } else if (!e.shiftKey && e.code === 'Backslash') {
        e.preventDefault()
        toggleSidebar()
      } else if (e.code === 'Comma') {
        e.preventDefault()
        toggleSettings()
      } else if (e.code === 'KeyF') {
        e.preventDefault()
        toggleFind()
      }
    },
    true,
  )
}

function installContextMenu() {
  window.addEventListener(
    'contextmenu',
    (e) => {
      const t = e.target as HTMLElement | null
      if (t?.closest('[contenteditable], textarea, input')) return
      e.preventDefault()
    },
    true,
  )
}

function installDragDrop(store: DocumentStore) {
  void getCurrentWebview()
    .onDragDropEvent((e) => {
      const shell = document.querySelector('.mdr-shell')
      const payload = e.payload as { type: string; paths?: string[] }
      if (payload.type === 'over' || payload.type === 'enter') {
        shell?.classList.add('mdr-dropping')
      } else if (payload.type === 'leave' || payload.type === 'drop') {
        shell?.classList.remove('mdr-dropping')
      }
      if (payload.type === 'drop') {
        const paths = payload.paths ?? []
        const docs = paths.filter((p) => /\.(md|markdown)$/i.test(p))
        const others = paths.filter((p) => !/\.(md|markdown)$/i.test(p))
        void (async () => {
          let dir: string | null = null
          for (const p of others) {
            if ((await tauriFiles.pathKind(p).catch(() => null)) === 'dir') {
              dir = p
              break
            }
          }
          if (docs.length === 0 && dir === null) {
            showMessage('只能打开 .md、.markdown 文件或文件夹')
            return
          }
          showMessage('')
          docs.forEach((p) => void store.open(p).then(reportOpenResult))
          if (dir !== null) {
            void ui.get().workspace?.openFolder(dir)
            showFilesSidebar()
          }
        })()
      }
    })
    .catch(() => {})
}

function installCloseGuard(store: DocumentStore) {
  void getCurrentWindow()
    .onCloseRequested(async (e) => {
      const persist = () => ui.get().workspace?.saveSessionNow()
      const dirty = store.snapshot().docs.filter((d) => d.dirty)
      if (dirty.length === 0) {
        persist()
        return
      }
      e.preventDefault()
      const choice = await confirmDialog({
        title:
          dirty.length === 1 ? `“${dirty[0].name}”还没保存` : `有 ${dirty.length} 个文件还没保存`,
        text: '关闭前要保存吗？',
        primary: '保存全部',
        secondary: '不保存',
      })
      if (choice === 'primary') {
        if (await saveAllDocs()) {
          persist()
          void getCurrentWindow().destroy()
        }
      } else if (choice === 'secondary') {
        persist()
        void getCurrentWindow().destroy()
      }
    })
    .catch(() => {})
}

async function boot() {
  // The window stays hidden until the first content frame is committed, so
  // mark('shell') now means "shell committed to the DOM", not "first painted
  // frame". While hidden the page behaves like a background tab: rAF may not
  // fire and timers are throttled, so nothing before reveal() may await them.
  let revealPromise: Promise<void> | null = null
  const reveal = () => {
    revealPromise ??= invoke('reveal_window')
      .then(() => undefined)
      .catch(() => {})
    return revealPromise
  }
  let releaseFullLoads = () => {}

  flushSync(() => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <AppShell />
      </StrictMode>,
    )
  })
  void mark('shell')
  void invoke('disable_browser_accelerator_keys').catch(() => {})

  try {
    const overridesPromise = invoke<{
      theme?: string | null
      sidebar?: string | null
      sessionKey?: string | null
    }>('ui_overrides').catch(
      () => ({}) as { theme?: string | null; sidebar?: string | null; sessionKey?: string | null },
    )

    const { createEditor } = await import('./editor/createEditor')
    const editor = await createEditor(document.getElementById('editor-host')!)
    ui.registerEditor(editor)
    const sourceMap = workerSourceMap()
    const store = createDocumentStore(tauriFiles, editor, sourceMap)
    ui.registerStore(store)
    void mark('editor')

    const overrides = await overridesPromise
    const session =
      overrides.sessionKey === 'off'
        ? nullSession
        : localStorageSession(
            overrides.sessionKey ? `mdr.session.${overrides.sessionKey}` : 'mdr.session',
          )
    const workspace = createWorkspace(
      tauriFiles,
      session,
      () => store.current()?.path ?? null,
    )
    ui.registerWorkspace(workspace)
    const savedSession = workspace.loadSession()

    let lastViewed: string | null = null
    store.subscribe(() => {
      const p = store.current()?.path ?? null
      if (p !== null && p !== lastViewed) {
        lastViewed = p
        workspace.noteFileViewed(p)
      }
    })

    // link clicks and image display URLs resolve against the doc's directory
    editor.setLinkHandler((docId, href) => {
      const t = classifyLink(docId !== null ? store.get(docId)?.path : null, href)
      if (t.kind === 'http') {
        void invoke('open_external', { url: t.url }).catch(() => {})
      } else if (t.kind === 'local') {
        void store.open(t.path).then(reportOpenResult)
      }
    })
    editor.setResolver((docId, url) => {
      const t = classifyImage(docId !== null ? store.get(docId)?.path : null, url)
      if (t.kind === 'remote') return remoteImagePlaceholder(url)
      if (t.kind === 'local') return convertFileSrc(t.path)
      return url
    })

    let outlineTimer: ReturnType<typeof setTimeout> | undefined
    editor.onChange((id) => {
      store.noteEdit(id)
      clearTimeout(outlineTimer)
      outlineTimer = setTimeout(() => {
        ui.set({ headings: editor.headings() })
      }, 200)
    })

    let lastTitle = ''
    let lastDocKey = ''
    store.subscribe(() => {
      const doc = store.current()
      const title = doc ? `${doc.dirty ? '● ' : ''}${doc.name} - MD Reader` : 'MD Reader'
      if (title !== lastTitle) {
        lastTitle = title
        void getCurrentWindow()
          .setTitle(title)
          .catch(() => {})
      }
      const key = doc ? `${doc.id}:${doc.mode}:${doc.loadVersion}` : ''
      if (key !== lastDocKey) {
        lastDocKey = key
        ui.set({ headings: doc && doc.mode !== 'source' ? editor.headings() : [] })
      }
    })

    // resolves the configured theme; a user theme is read via IPC here so it
    // is applied before reveal() below and never flashes the builtin theme
    await initThemes({
      sessionKey: overrides.sessionKey,
      themeOverride: overrides.theme,
      backend: tauriThemes,
    })
    if (overrides.sidebar === 'open' || overrides.sidebar === 'collapsed') {
      ui.set({ sidebarCollapsed: overrides.sidebar === 'collapsed' })
    }

    const selftest = await invoke<string | null>('selftest_path').catch(() => null)
    const paths = await tauriFiles.takeStartupPaths().catch(() => [] as string[])

    // Restore the saved folder root in parallel with opening the startup doc.
    // The tree listing finishes in the background; we give it at most 150 ms
    // before revealing the window (rAF/timer timing is unreliable pre-reveal,
    // so the wait is a best-effort race, not a hard deadline).
    let treeWait: Promise<unknown> | null = null
    if (savedSession?.root) {
      const root = savedSession.root
      const kind = await tauriFiles.pathKind(root.path).catch(() => null)
      if (kind === 'dir') {
        void workspace.openFolder(root.path, {
          single: root.single,
          expanded: savedSession.expanded,
        })
        const restored = [root.path, ...savedSession.expanded]
        treeWait = Promise.allSettled(restored.map((d) => workspace.children(d)))
      }
    }

    // Keep the staged full load out of the way until the window is revealed;
    // the ~400 ms parse of a 200 KB doc would otherwise delay the first frame.
    releaseFullLoads = editor.holdFullLoads()
    let markName = 'empty'
    if (paths.length > 0) {
      for (const p of paths) {
        reportOpenResult(await store.open(p))
      }
    } else if (savedSession?.current) {
      // A missing session file must fail silently — no toast, no error.
      await store.open(savedSession.current).catch(() => {})
    }
    if (store.snapshot().docs.length > 0) markName = 'doc'
    if (treeWait !== null) {
      await Promise.race([treeWait, new Promise((r) => setTimeout(r, 150))])
    }

    // The editor content is committed imperatively, but React may still hold
    // pending store updates (opened list, hiding the empty state). Flush them
    // so the first visible frame already shows the document. The composited
    // surface trails the DOM by a frame or two — the window is OS-visible at
    // 0% alpha, so rAF runs normally and two frames is enough to catch up.
    flushSync(() => {})
    await nextFrame()
    await nextFrame()
    await reveal()
    await nextFrame()
    releaseFullLoads()
    await mark(markName)

    // Post-reveal housekeeping: drop recents whose files are gone.
    void workspace.validateRecents()

    let lastRefresh = 0
    window.addEventListener('focus', () => {
      const now = Date.now()
      if (now - lastRefresh < 5000) return
      lastRefresh = now
      void workspace.refresh()
    })

    tauriFiles.onOpenPaths((ps) => {
      ps.forEach((p) => void store.open(p).then(reportOpenResult))
    })

    installKeys(store)
    installContextMenu()
    installDragDrop(store)
    installCloseGuard(store)

    if (selftest) await runSelftest(store, editor, sourceMap)
  } finally {
    // Errors and refused or failed opens must still reveal the window.
    await reveal()
    releaseFullLoads()
  }
}

void boot()
