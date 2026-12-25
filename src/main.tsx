import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import '@fontsource-variable/inter'
import { AppShell } from './ui/AppShell'
import { tauriFiles } from './platform/files'
import { bindSidebarStorage, ui } from './state/ui'
import { applyTheme, initThemes } from './state/themes'
import { tauriThemes } from './platform/themes'
import type { DocumentStore } from './state/documents'
import { localStorageSession, nullSession, type Workspace } from './state/workspace'
import { workerSourceMap } from './lib/sourceMapService'
import type { EditorHandle } from './editor/createEditor'
import { askBeforeClose, openDropped, unsavedDocs, wireApp, type AppHost } from './app/wire'
import { openFiles } from './ui/actions'
import { diffBlocksSelftest, endSessionSelftest, insertMarkerSelftest } from './selftest'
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

/**
 * Resolves when the title of the first document has been presented on screen,
 * and with it the document, which is drawn in the same frame. Counting animation
 * frames only tells when a frame was begun.
 */
const documentPresented = new Promise<void>((resolve) => {
  const observer = new PerformanceObserver(() => {
    observer.disconnect()
    resolve()
  })
  observer.observe({ type: 'element', buffered: true })
})

const mark = (name: string) => invoke('perf_mark', { name }).catch(() => {})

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
  let copyPath: string | null = null
  try {
    const selftestPath = await invoke<string | null>('selftest_path')
    const srcPath = startupDoc?.path
    if (selftestPath && srcPath) {
      const dir = selftestPath.replace(/[\\/][^\\/]*$/, '')
      copyPath = `${dir}\\selftest-save.md`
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

  // Pictures come from this computer. A path to another one is refused before
  // Windows goes there, which would take it seconds.
  let near = 'skipped'
  let far = 'skipped'
  let farMs = 0
  if (copyPath) {
    const picture = copyPath.replace(/[^\\]*$/, 'selftest picture #1.png')
    const bytes = Uint8Array.from(atob(dataPng.split(',')[1]), (c) => c.charCodeAt(0))
    await tauriFiles.writeFileAtomic(picture, bytes)
    near = await loadImg(convertFileSrc(picture))
    const t0 = performance.now()
    far = await loadImg(convertFileSrc('\\\\mdr-selftest.invalid\\share\\x.png'))
    farMs = performance.now() - t0
  }
  results.push({
    name: 'pictures-from-here-only',
    pass: near === 'load' && far === 'error' && farMs < 300,
    detail: `near=${near} far=${far} after ${farMs.toFixed(0)} ms`,
  })

  // a read carries the stamp of what was read; a write with a stale stamp is
  // refused by the backend and leaves the file alone
  let guardOk = false
  let guardDetail = 'skipped'
  try {
    if (copyPath) {
      const before = await tauriFiles.readFile(copyPath)
      const stat = await tauriFiles.statFile(copyPath)
      const stampOk =
        stat !== null &&
        before.mtimeMs === stat.mtimeMs &&
        before.size === stat.size &&
        before.bytes.length === stat.size
      const noReplace = await tauriFiles.writeFileIfUnchanged(copyPath, before.bytes, null)
      const protectedPath =
        'conflict' in noReplace &&
        noReplace.conflict === 'modified' &&
        noReplace.current.mtimeMs === before.mtimeMs &&
        noReplace.current.size === before.size
      const stale = await tauriFiles.writeFileIfUnchanged(
        copyPath,
        new TextEncoder().encode('overwritten'),
        { mtimeMs: before.mtimeMs - 1000, size: before.size },
      )
      const after = await tauriFiles.readFile(copyPath)
      const refused =
        'conflict' in stale &&
        stale.conflict === 'modified' &&
        after.bytes.length === before.bytes.length
      const fresh = await tauriFiles.writeFileIfUnchanged(copyPath, before.bytes, {
        mtimeMs: before.mtimeMs,
        size: before.size,
      })
      const accepted = !('conflict' in fresh)
      guardOk = stampOk && protectedPath && refused && accepted
      guardDetail = `stampOk=${stampOk} protectedPath=${protectedPath} refused=${refused} accepted=${accepted}`
    }
  } catch (e) {
    guardDetail = String(e instanceof Error ? e.message : e)
  }
  results.push({ name: 'guarded-write', pass: guardOk, detail: guardDetail })

  // disk work must not hold up other commands: a quick stat answers while a
  // long folder walk is still running
  let walkDetail = 'skipped'
  let walkOk = false
  try {
    if (copyPath) {
      const t0 = performance.now()
      let walkMs = -1
      const walk = invoke('list_markdown_tree', {
        path: 'C:\\Windows',
        maxFiles: 5000,
        maxDepth: 8,
        maxDirs: 20000,
      }).then(() => {
        walkMs = performance.now() - t0
      })
      await tauriFiles.statFile(copyPath)
      const statMs = performance.now() - t0
      const walkRunning = walkMs < 0
      await walk
      walkOk = statMs < 200
      walkDetail = `statMs=${statMs.toFixed(1)} walkMs=${walkMs.toFixed(1)} walkStillRunning=${walkRunning}`
    }
  } catch (e) {
    walkDetail = String(e instanceof Error ? e.message : e)
  }
  results.push({ name: 'commands-not-blocked', pass: walkOk, detail: walkDetail })

  const endSession = await endSessionSelftest(store, editor).catch((e) => ({
    pass: false,
    detail: String(e instanceof Error ? e.message : e),
  }))
  results.push({ name: 'end-session', ...endSession })

  results.push({
    name: 'csp-violations',
    pass: true,
    detail: JSON.stringify(cspViolations),
  })

  // Last, because a failure here takes the page (and this report) away: the
  // host must cancel every navigation off the app page.
  const here = location.href
  location.href = 'https://mdr-selftest.invalid/'
  await new Promise((r) => setTimeout(r, 400))
  location.href = `${location.origin}/selftest-other-page.md`
  await new Promise((r) => setTimeout(r, 400))
  results.push({
    name: 'navigation-blocked',
    pass: location.href === here,
    detail: location.href,
  })

  await invoke('selftest_report', { json: JSON.stringify(results) })
}

const tauriHost: AppHost = {
  openExternal: (url) => void invoke('open_external', { url }).catch(() => {}),
  assetUrl: convertFileSrc,
  setTitle: (title) =>
    void getCurrentWindow()
      .setTitle(title)
      .catch(() => {}),
}

function installDragDrop(workspace: Workspace) {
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
        void openDropped(payload.paths ?? [], { files: tauriFiles, workspace })
      }
    })
    .catch(() => {})
}

function installCloseGuard(store: DocumentStore, workspace: Workspace) {
  // Windows asks at shutdown and wants the answer at once, without the page
  let told = false
  const tell = () => void invoke('set_unsaved', { unsaved: told }).catch(() => {})
  store.subscribe(() => {
    const unsaved = unsavedDocs(store).length > 0
    if (unsaved === told) return
    told = unsaved
    tell()
  })

  void getCurrentWindow()
    .onCloseRequested(async (e) => {
      if (unsavedDocs(store).length === 0) {
        workspace.saveSessionNow()
        return
      }
      // must be called before the first await, or the window just closes
      e.preventDefault()
      // The question is part of the page: in a window that is minimized or
      // behind others nobody would see it.
      void invoke('come_forward').catch(() => {})
      if (await askBeforeClose(store)) {
        workspace.saveSessionNow()
        void getCurrentWindow().destroy()
      }
    })
    // The first word of this page says that it answers from now on. Before
    // that, page.rs closes the window without it.
    .then(tell)
    .catch(() => {})
}

/** Waits for `work`, but no longer than `ms`. */
const atMost = (ms: number, work: Promise<unknown>) =>
  Promise.race([work, new Promise((r) => setTimeout(r, ms))])

async function boot() {
  // The window stays hidden until the first content frame is committed, so
  // mark('shell') now means "shell committed to the DOM", not "first painted
  // frame". While hidden the page behaves like a background tab: rAF may not
  // fire and timers are throttled, so nothing before reveal() may await them.
  let revealPromise: Promise<void> | null = null
  const reveal = () => {
    revealPromise ??= invoke('reveal_window')
      .catch(() => {})
      .then(() => {
        // state restored before this point was applied without animation
        document.documentElement.classList.remove('mdr-booting')
      })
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
    interface Overrides {
      theme?: string | null
      sidebar?: string | null
      sessionKey?: string | null
      /** this page takes the place of one whose process ended */
      recovered?: boolean
      /** what that one saved last */
      session?: string | null
    }
    const overridesPromise = invoke<Overrides>('ui_overrides').catch((): Overrides => ({}))

    const { createEditor } = await import('./editor/createEditor')
    const editor = await createEditor(document.getElementById('editor-host')!)
    void mark('editor')

    const overrides = await overridesPromise
    const session =
      overrides.sessionKey === 'off'
        ? nullSession
        : localStorageSession(
            overrides.sessionKey ? `mdr.session.${overrides.sessionKey}` : 'mdr.session',
            {
              // WebView2 can take a minute to write localStorage to the disk, and
              // loses the latest if it ends before. The host does not.
              getItem: (key) => overrides.session ?? localStorage.getItem(key),
              setItem(key, session) {
                void invoke('keep_session', { session }).catch(() => {})
                localStorage.setItem(key, session)
              },
            },
          )
    // a named session keeps its own sidebar state too
    if (overrides.sessionKey) bindSidebarStorage(overrides.sessionKey)
    const sourceMap = workerSourceMap()
    const { store, workspace } = wireApp({
      editor,
      files: tauriFiles,
      sourceMap,
      session,
      host: tauriHost,
    })
    const savedSession = workspace.loadSession()

    // From here on the window can be used, and lib.rs shows it after 3 s even
    // if the rest takes longer.
    installDragDrop(workspace)
    installCloseGuard(store, workspace)

    // The saved folder may be on a drive that takes long to answer, or never
    // does. So it is asked for now, while there is other work to do, and
    // nothing below waits long for it.
    let listed: Promise<unknown> = Promise.resolve()
    const folder = (async () => {
      const root = savedSession?.root
      if (!root || (await tauriFiles.pathKind(root.path).catch(() => null)) !== 'dir') return
      // a single-level root only came with a file; any other the user has chosen
      const now = workspace.snapshot().root
      if (now !== null && !now.single) return
      void workspace.openFolder(root.path, { single: root.single, expanded: savedSession.expanded })
      const restored = [root.path, ...savedSession.expanded]
      listed = Promise.allSettled(restored.map((d) => workspace.children(d)))
    })()

    // resolves the configured theme; a user theme is read via IPC here so it
    // is applied before reveal() below and never flashes the builtin theme,
    // unless it is slow: then it applies itself when it has been read
    await atMost(
      1000,
      initThemes({
        sessionKey: overrides.sessionKey,
        themeOverride: overrides.theme,
        backend: tauriThemes,
      }),
    )
    if (overrides.sidebar === 'open' || overrides.sidebar === 'collapsed') {
      ui.set({ sidebarCollapsed: overrides.sidebar === 'collapsed' })
    }

    const selftest = await invoke<string | null>('selftest_path').catch(() => null)
    const paths = await tauriFiles.takeStartupPaths().catch(() => [] as string[])

    // Keep the staged full load out of the way until the window is revealed;
    // the ~400 ms parse of a 200 KB doc would otherwise delay the first frame.
    releaseFullLoads = editor.holdFullLoads()
    // One that comes late stays behind whatever was opened since, see
    // DocumentStore.open.
    const opened = (async () => {
      const requested = paths.length > 0 ? await openFiles(paths) : []
      const last = savedSession?.current
      // not over what the user has begun; a missing file must fail silently
      if (last && !requested.some(Boolean) && !store.current()) await store.open(last)
    })().catch(() => {})
    // at once: should this page die, only the session knows what was requested
    void opened.then(() => workspace.saveSessionNow())
    void Promise.allSettled([folder, opened]).then(() => workspace.restored())
    // a disk that works needs a few milliseconds
    await atMost(1000, opened)
    const markName = store.snapshot().docs.length > 0 ? 'doc' : 'empty'
    // The tree is part of the first frame if it is there within 150 ms;
    // otherwise it follows.
    await atMost(150, folder.then(() => listed))

    // The editor content is committed imperatively, but React may still hold
    // pending store updates (opened list, hiding the empty state). Flush them
    // so the first visible frame already shows the document. The composited
    // surface trails the DOM by a few frames; the window is OS-visible at 0%
    // alpha, so frames are produced and presented as usual.
    flushSync(() => {})
    await nextFrame()
    await nextFrame()
    if (markName === 'doc') await atMost(200, documentPresented)
    await reveal()
    await nextFrame()
    releaseFullLoads()
    if (overrides.recovered) {
      const told = ui.get().message // about a file that could not be opened
      const lost = '页面刚才意外中断，已自动恢复。中断前没保存的修改没能保留下来。'
      ui.set({ message: lost + told, messageBad: true })
    }
    await mark(markName)

    // Post-reveal housekeeping: drop recents whose files are gone.
    void workspace.validateRecents()

    let lastRefresh = 0
    window.addEventListener('focus', () => {
      const now = Date.now()
      if (now - lastRefresh < 5000) return
      lastRefresh = now
      void workspace.refresh()
      store.recheck()
    })

    // files forwarded by later launches, including any that arrived while
    // this one was still booting
    tauriFiles.onOpenPaths((ps) => void openFiles(ps))

    if (selftest) await runSelftest(store, editor, sourceMap)
  } finally {
    // Errors and refused or failed opens must still reveal the window.
    await reveal()
    releaseFullLoads()
  }
}

void boot()
