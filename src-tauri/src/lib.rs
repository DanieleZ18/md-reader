mod files;
mod page;
#[cfg(windows)]
mod stuck;
mod themes;
mod watch;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State};

struct WatchState(Mutex<Option<watch::FileWatcher>>);
struct ThemesWatchState(Mutex<Option<themes::ThemeWatcher>>);
/// Paths waiting for the frontend: the ones on the command line, then any
/// forwarded by later launches. The frontend takes them when it is ready, so
/// a launch that arrives while the first one is still booting is not lost.
struct PendingPaths(Mutex<Vec<String>>);
struct PerfStart(Instant);

/// How long one of WebView2's processes may stay frozen before it is replaced.
const FROZEN_PATIENCE: Duration = Duration::from_secs(5);
/// How long the process may take to end once its window goes away.
const CLOSING_LIMIT: Duration = Duration::from_secs(5);
/// How long a running instance may take to answer a new launch. Longer than
/// CLOSING_LIMIT, so that one that is closing gets out of the way by itself.
const ANSWER_PATIENCE: Duration = Duration::from_secs(7);

/// Runs disk work off the main thread. A command without `async` runs on the
/// main thread and holds up the window and every other command for as long
/// as the disk takes; walking a large folder takes seconds.
async fn off_main<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_file(path: String) -> Result<Response, String> {
    off_main(move || files::read_file_stamped(Path::new(&path)))
        .await?
        .map(Response::new)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn stat_file(path: String) -> Result<Option<files::FileStat>, String> {
    off_main(move || files::stat_file(Path::new(&path)))
        .await?
        .map_err(|e| e.to_string())
}

/// `x-mdr-expect: <mtime ms>:<size>` — the version of the file the caller has.
fn parse_expect(header: &str) -> Result<files::FileStat, String> {
    let bad = || format!("bad x-mdr-expect header: {header}");
    let (mtime, size) = header.split_once(':').ok_or_else(bad)?;
    let mtime_ms: f64 = mtime.parse().map_err(|_| bad())?;
    let size: u64 = size.parse().map_err(|_| bad())?;
    if !mtime_ms.is_finite() {
        return Err(bad());
    }
    Ok(files::FileStat { mtime_ms, size })
}

#[tauri::command]
async fn write_file_atomic(request: Request<'_>) -> Result<files::WriteOutcome, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected a raw request body".to_string());
    };
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    let path = header("x-mdr-path").ok_or_else(|| "missing x-mdr-path header".to_string())?;
    let path = percent_decode(path).map_err(|e| format!("bad x-mdr-path header: {e}"))?;
    let bytes = bytes.clone();
    let expected = header("x-mdr-expect");
    if expected == Some("missing") {
        return off_main(move || files::create_file_atomic(Path::new(&path), &bytes))
            .await?
            .map_err(|e| e.to_string());
    }
    let expect = expected.map(parse_expect).transpose()?;
    off_main(move || files::write_file_atomic(Path::new(&path), &bytes, expect))
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_markdown_dir(path: String) -> Result<Vec<files::DirEntry>, String> {
    off_main(move || files::list_markdown_dir(Path::new(&path)))
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn path_kind(path: String) -> Result<Option<String>, String> {
    off_main(move || files::path_kind(Path::new(&path)).map(|s| s.to_string())).await
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let lower = url.trim().to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(format!("refusing non-http(s) url: {url}"));
    }
    tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_markdown_tree(
    path: String,
    max_files: usize,
    max_depth: usize,
    max_dirs: usize,
) -> Result<Vec<files::TreeFile>, String> {
    off_main(move || files::list_markdown_tree(Path::new(&path), max_files, max_depth, max_dirs))
        .await
}

// watch_file and unwatch_file stay on the main thread on purpose: they are
// quick, and running in arrival order is what makes "close, then reopen the
// same file" end with the file watched.
#[tauri::command]
fn watch_file(app: AppHandle, state: State<'_, WatchState>, path: String) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        let app2 = app.clone();
        let watcher = watch::FileWatcher::new(move |p, kind| {
            let _ = app2.emit(
                "file-changed",
                serde_json::json!({
                    "path": p.to_string_lossy(),
                    "kind": match kind {
                        watch::ChangeKind::Modified => "modified",
                        watch::ChangeKind::Removed => "removed",
                    },
                }),
            );
        })
        .map_err(|e| e.to_string())?;
        *guard = Some(watcher);
    }
    guard
        .as_mut()
        .unwrap()
        .watch(Path::new(&path))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn unwatch_file(state: State<'_, WatchState>, path: String) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    match guard.as_mut() {
        Some(w) => w.unwatch(Path::new(&path)).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
async fn list_themes(app: AppHandle) -> Result<Vec<themes::ThemeFile>, String> {
    let dir = themes::themes_dir(&app);
    off_main(move || themes::list(&dir)).await?
}

#[tauri::command]
async fn read_theme(app: AppHandle, file: String) -> Result<themes::ThemeFile, String> {
    let dir = themes::themes_dir(&app);
    off_main(move || themes::read_one(&dir, &file)).await?
}

#[tauri::command]
async fn write_theme(app: AppHandle, name: String, css: String) -> Result<String, String> {
    let dir = themes::themes_dir(&app);
    off_main(move || themes::write_new(&dir, &name, &css)).await?
}

#[tauri::command]
fn open_themes_dir(app: AppHandle) -> Result<(), String> {
    let dir = themes::themes_dir(&app);
    themes::ensure_dir(&dir)?;
    std::process::Command::new("explorer")
        .arg(&dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn watch_themes(app: AppHandle, state: State<'_, ThemesWatchState>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.is_some() {
        return Ok(());
    }
    let dir = themes::themes_dir(&app);
    themes::ensure_dir(&dir)?;
    let app2 = app.clone();
    let watcher = themes::ThemeWatcher::new(&dir, move || {
        let _ = app2.emit("themes-changed", ());
    })
    .map_err(|e| e.to_string())?;
    *guard = Some(watcher);
    Ok(())
}

#[tauri::command]
fn take_startup_paths(state: State<'_, PendingPaths>) -> Vec<String> {
    state
        .0
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default()
}

#[tauri::command]
fn perf_mark(state: State<'_, PerfStart>, name: String) {
    write_perf_mark(&name, state.0);
    if (name == "doc" || name == "empty") && std::env::var("MDR_PERF_EXIT").as_deref() == Ok("1") {
        std::process::exit(0);
    }
}

#[tauri::command]
fn selftest_path() -> Option<String> {
    std::env::var("MDR_SELFTEST").ok().filter(|s| !s.is_empty())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UiOverrides {
    theme: Option<String>,
    sidebar: Option<String>,
    session_key: Option<String>,
    recovered: bool,
}

/// The first thing a page asks for, which also tells that it runs.
#[tauri::command]
fn ui_overrides(page: State<'_, page::Page>) -> UiOverrides {
    let read = |key: &str, valid: &[&str]| {
        std::env::var(key)
            .ok()
            .filter(|v| valid.contains(&v.as_str()))
    };
    UiOverrides {
        theme: std::env::var("MDR_THEME")
            .ok()
            .filter(|v| v == "light" || v == "dark" || v.starts_with("file:")),
        sidebar: read("MDR_SIDEBAR", &["open", "collapsed"]),
        // Any name switches the session to `mdr.session.<name>`; "off"
        // disables session read and write entirely (used by test harnesses).
        session_key: std::env::var("MDR_SESSION_KEY").ok().filter(|s| !s.is_empty()),
        // this page takes the place of one whose process ended
        recovered: page.start(Instant::now()),
    }
}

#[tauri::command]
fn selftest_report(json: String) -> Result<(), String> {
    let path =
        std::env::var("MDR_SELFTEST").map_err(|_| "MDR_SELFTEST is not set".to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    std::process::exit(0);
}

/// Appends `<name>\t<ms>` to $MDR_PERF_LOG. `<ms>` is unix-ms minus
/// $MDR_PERF_T0 when that is set, otherwise ms since `start`.
pub fn write_perf_mark(name: &str, start: Instant) {
    let Ok(log) = std::env::var("MDR_PERF_LOG") else {
        return;
    };
    let ms: u64 = match std::env::var("MDR_PERF_T0")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    {
        Some(t0) => unix_ms().saturating_sub(t0),
        None => start.elapsed().as_millis() as u64,
    };
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log)
    {
        use std::io::Write;
        let _ = writeln!(f, "{}\t{}", name, ms);
    }
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn percent_decode(s: &str) -> Result<String, &'static str> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let hex = |b: u8| -> Result<u8, &'static str> {
        match b {
            b'0'..=b'9' => Ok(b - b'0'),
            b'a'..=b'f' => Ok(b - b'a' + 10),
            b'A'..=b'F' => Ok(b - b'A' + 10),
            _ => Err("invalid percent encoding"),
        }
    };
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                out.push(hex(bytes[i + 1])? * 16 + hex(bytes[i + 2])?);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| "path is not valid UTF-8")
}

fn markdown_arg_paths(args: impl Iterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.filter_map(|arg| {
        let p = PathBuf::from(&arg);
        let p = if p.is_absolute() { p } else { cwd.join(p) };
        if p.is_file() && files::is_markdown_path(&p) {
            Some(p.to_string_lossy().into_owned())
        } else {
            None
        }
    })
    .collect()
}

fn collect_startup_paths() -> Vec<String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    markdown_arg_paths(std::env::args().skip(1), &cwd)
}

// Switch off WebView2 browser accelerator keys at the host, so a stray
// F5 / Ctrl+R can never reload the page and throw away unsaved edits,
// and Ctrl+P can't reach the print path. Tauri 2.12 does not expose
// wry's `with_browser_accelerator_keys`, so set the flag on the live
// webview instead. `with_webview` only posts a closure to the main
// thread, which is why the read-back below goes through a channel.
#[cfg(windows)]
fn with_settings3<
    F: FnOnce(&webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3)
        + Send
        + 'static,
>(
    win: &tauri::WebviewWindow,
    f: F,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;

    let _ = win.with_webview(move |webview| unsafe {
        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(settings) = core.Settings() {
                if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                    f(&s3);
                }
            }
        }
    });
}

#[tauri::command]
fn disable_browser_accelerator_keys(app: tauri::AppHandle) {
    #[cfg(windows)]
    if let Some(win) = app.get_webview_window("main") {
        with_settings3(&win, |s3| unsafe {
            let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

// The window is created hidden (visible: false) but then shown with a 0%
// layered alpha during setup: to the OS it is a normal visible window, so the
// WebView2 compositor keeps producing frames — hidden windows get none. When
// the frontend has the first content frame committed it calls reveal_window,
// which restores the original extended style; the first frame the user sees
// is already painted.
#[cfg(windows)]
static ORIG_EXSTYLE: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(i32::MIN);

#[cfg(windows)]
fn restore_window_style(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            let h = hwnd.0 as _;
            let orig = ORIG_EXSTYLE.load(std::sync::atomic::Ordering::Relaxed);
            let ex = GetWindowLongW(h, GWL_EXSTYLE);
            let target = if orig != i32::MIN {
                orig
            } else {
                ex & !((WS_EX_LAYERED | WS_EX_TRANSPARENT) as i32)
            };
            if ex != target {
                SetWindowLongW(h, GWL_EXSTYLE, target);
                SetWindowPos(
                    h,
                    std::ptr::null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

// The window is OS-visible during boot but layered at 0% alpha; from the
// user's point of view that is still hidden.
#[cfg(windows)]
fn window_user_invisible(win: &tauri::WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    if matches!(win.is_visible(), Ok(false)) {
        return true;
    }
    let Ok(hwnd) = win.hwnd() else {
        return false;
    };
    let mut color = 0u32;
    let mut alpha = 0u8;
    let mut flags = 0u32;
    unsafe {
        if GetLayeredWindowAttributes(hwnd.0 as _, &mut color, &mut alpha, &mut flags) == 0 {
            return false;
        }
        (flags & LWA_ALPHA) != 0 && alpha == 0
    }
}

/// True from window creation until the frontend (or the safety net) has
/// shown the window to the user.
fn awaiting_first_reveal(win: &tauri::WebviewWindow) -> bool {
    #[cfg(windows)]
    {
        window_user_invisible(win)
    }
    #[cfg(not(windows))]
    {
        matches!(win.is_visible(), Ok(false))
    }
}

/// The main webview may only ever show the app's own page: the bundled one,
/// or the dev server's while developing. The match is exact — no port, no
/// credentials, no query, no fragment. Tauri decides "local page, may call
/// commands" by scheme and host alone, so `http://tauri.localhost:8080/`,
/// a server on this machine, would otherwise load here with the file
/// commands at its disposal.
fn navigation_allowed(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let bundled = url.port().is_none()
        && match url.scheme() {
            "tauri" => url.host_str() == Some("localhost"),
            "http" | "https" => url.host_str() == Some("tauri.localhost"),
            _ => false,
        };
    let dev = dev_url.is_some_and(|d| d.origin() == url.origin());
    (bundled || dev) && matches!(url.path(), "/" | "/index.html")
}

/// Cancels every navigation away from the app page — a link followed inside
/// a document, a redirect — whatever the page itself did or did not prevent.
/// The page would otherwise be replaced, and unsaved edits with it.
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            let config = webview.app_handle().config();
            let dev_url = if tauri::is_dev() {
                config.build.dev_url.as_ref()
            } else {
                None
            };
            navigation_allowed(url, dev_url)
        })
        .build()
}

// MDR_NO_FOCUS=1 makes every reveal path show the window without activating
// it, so automated runs (screenshots, startup-frame captures) can never steal
// the user's foreground window.
fn reveal_main(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    #[cfg(windows)]
    {
        restore_window_style(&win);
        if std::env::var("MDR_NO_FOCUS").as_deref() == Ok("1") {
            use windows_sys::Win32::UI::WindowsAndMessaging::*;
            if let Ok(hwnd) = win.hwnd() {
                unsafe {
                    // A deferred maximize needs SW_SHOWMAXIMIZED; it activates
                    // the window, which MDR_NO_FOCUS cannot avoid here.
                    ShowWindow(
                        hwnd.0 as _,
                        if win.is_maximized().unwrap_or(false) {
                            SW_SHOWMAXIMIZED
                        } else {
                            SW_SHOWNA
                        },
                    );
                }
            }
            return;
        }
    }
    let _ = win.show();
    let _ = win.set_focus();
}

#[tauri::command]
fn reveal_window(app: tauri::AppHandle) {
    reveal_main(&app);
}

#[tauri::command]
async fn browser_accelerators_enabled(app: tauri::AppHandle) -> Option<bool> {
    #[cfg(not(windows))]
    {
        let _ = app;
        None
    }
    #[cfg(windows)]
    {
        let win = app.get_webview_window("main")?;
        let (tx, rx) = std::sync::mpsc::channel();
        with_settings3(&win, move |s3| unsafe {
            let mut enabled = windows_core::BOOL::default();
            let _ = tx.send(
                s3.AreBrowserAcceleratorKeysEnabled(&mut enabled)
                    .ok()
                    .map(|_| enabled.as_bool()),
            );
        });
        rx.recv_timeout(Duration::from_secs(2)).ok().flatten()
    }
}

/// Everything but VISIBLE, so that restoring never calls `show` itself.
fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    use tauri_plugin_window_state::StateFlags;
    StateFlags::all() & !StateFlags::VISIBLE
}

#[cfg(windows)]
fn ask_to_end_stuck_instance() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let text = wide(
        "MD Reader 已经在运行，但一直没有响应。\n\n要结束它并重新打开吗？它里面没保存的修改会丢失。",
    );
    let title = wide("MD Reader");
    let style = MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND;
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), style) == IDYES }
}

pub fn run(start: Instant) {
    let context = tauri::generate_context!();
    // before anything else: the single-instance plugin would hand our files to
    // an instance that no longer answers, and quit without a word
    #[cfg(windows)]
    {
        let id = &context.config().identifier;
        let launch = stuck::clear_stuck_instance(id, ANSWER_PATIENCE, ask_to_end_stuck_instance);
        if launch == stuck::Launch::Stop {
            return;
        }
    }
    let startup = collect_startup_paths();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let paths = markdown_arg_paths(argv.into_iter().skip(1), Path::new(&cwd));
            if !paths.is_empty() {
                // queue first, then notify: the event carries nothing, so a
                // frontend that is not listening yet loses nothing
                if let Some(pending) = app.try_state::<PendingPaths>() {
                    if let Ok(mut queue) = pending.0.lock() {
                        queue.extend(paths);
                    }
                }
                let _ = app.emit("open-paths", ());
            }
            // A window that is still booting shows itself once its first
            // frame is painted; bringing it forward now would flash it empty.
            if let Some(win) = app.get_webview_window("main") {
                if !awaiting_first_reveal(&win) {
                    reveal_main(app);
                    let _ = win.unminimize();
                }
            }
        }))
        .plugin(navigation_guard())
        // The window starts hidden (tauri.conf.json `visible: false`) and the
        // frontend shows it once the first content frame is committed. VISIBLE
        // is dropped from the saved flags so restore_state never calls `show`
        // itself; a stale `visible: true` from an older state file is ignored.
        .plugin({
            // Test harnesses must never read or clobber the user's window
            // state: MDR_SESSION_KEY=<name> switches to a per-name file
            // (including "off").
            let filename = match std::env::var("MDR_SESSION_KEY") {
                Ok(key) if !key.is_empty() => {
                    let safe: String = key
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                                c
                            } else {
                                '_'
                            }
                        })
                        .collect();
                    format!(".window-state.{}.json", safe)
                }
                _ => tauri_plugin_window_state::DEFAULT_FILENAME.to_string(),
            };
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .with_filename(filename)
                .build()
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(PerfStart(start))
        .manage(PendingPaths(Mutex::new(startup)))
        .manage(WatchState(Mutex::new(None)))
        .manage(ThemesWatchState(Mutex::new(None)))
        .manage(page::Page::new())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { .. } => page::close_requested(window),
            // comes before WebView2 is closed, which is where it can hang
            tauri::WindowEvent::Destroyed => {
                window.state::<page::Page>().close();
                #[cfg(windows)]
                if let Some(guard) = window.try_state::<stuck::Guard>() {
                    guard.closing(CLOSING_LIMIT);
                }
            }
            _ => {}
        })
        .setup(move |app| {
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                page::watch(&win);
                if let Ok(hwnd) = win.hwnd() {
                    app.manage(stuck::Guard::new(hwnd.0 as _, FROZEN_PATIENCE));
                }
            }
            // Show the window at 0% alpha so the compositor paints while the
            // frontend boots. A restore to "maximized" only flags the window:
            // tao defers the actual ShowWindow(SW_MAXIMIZE) until the window is
            // shown, so SW_SHOWNA alone would display it at the restored
            // (normal) size while the webview keeps the maximized layout.
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                use windows_sys::Win32::UI::WindowsAndMessaging::*;
                if let Ok(hwnd) = win.hwnd() {
                    unsafe {
                        let h = hwnd.0 as _;
                        let ex = GetWindowLongW(h, GWL_EXSTYLE);
                        ORIG_EXSTYLE.store(ex, std::sync::atomic::Ordering::Relaxed);
                        SetWindowLongW(
                            h,
                            GWL_EXSTYLE,
                            ex | (WS_EX_LAYERED | WS_EX_TRANSPARENT) as i32,
                        );
                        SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA);
                        // SW_SHOWMAXIMIZED activates the window — acceptable
                        // here because the window is still fully transparent.
                        let cmd = if win.is_maximized().unwrap_or(false) {
                            SW_SHOWMAXIMIZED
                        } else {
                            SW_SHOWNA
                        };
                        ShowWindow(h, cmd);
                    }
                }
            }
            // The WebView2 controller latched IsVisible=false when the window
            // was created hidden: the renderer would run deprioritized like a
            // background tab. Window show() never touches the controller, so
            // flip it here, while the window is still at 0% alpha.
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.with_webview(move |webview| unsafe {
                    let _ = webview.controller().SetIsVisible(true);
                    write_perf_mark("controller-visible", start);
                });
            }
            // Safety net: the frontend reveals the window after the first
            // content frame; a broken boot must not leave an invisible app.
            let app = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(3));
                if let Some(win) = app.get_webview_window("main") {
                    if awaiting_first_reveal(&win) {
                        reveal_main(&app);
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_file,
            stat_file,
            write_file_atomic,
            list_markdown_dir,
            path_kind,
            list_markdown_tree,
            watch_file,
            unwatch_file,
            list_themes,
            read_theme,
            write_theme,
            open_themes_dir,
            watch_themes,
            open_external,
            take_startup_paths,
            perf_mark,
            selftest_path,
            selftest_report,
            ui_overrides,
            disable_browser_accelerator_keys,
            browser_accelerators_enabled,
            reveal_window,
        ])
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> tauri::Url {
        s.parse().unwrap()
    }

    #[test]
    fn only_the_app_page_may_load() {
        for ok in [
            "http://tauri.localhost/",
            "https://tauri.localhost/",
            "http://tauri.localhost/index.html",
            "tauri://localhost/",
        ] {
            assert!(navigation_allowed(&url(ok), None), "{ok}");
        }
        for bad in [
            "https://example.com/",
            "http://tauri.localhost/other.md",
            "http://tauri.localhost.example.com/",
            "http://x.tauri.localhost/",
            "http://localhost:5173/",
            "file:///C:/x.html",
            "about:blank",
            // Tauri treats any port on tauri.localhost as the app itself and
            // would give such a page the file commands: only the bundled
            // page, on its own port, may load
            "http://tauri.localhost:8080/",
            "https://tauri.localhost:8443/index.html",
            "tauri://localhost:1234/",
            "http://user@tauri.localhost/",
            "http://user:pw@tauri.localhost/",
            "http://tauri.localhost/?x=1",
            "http://tauri.localhost/#frag",
        ] {
            assert!(!navigation_allowed(&url(bad), None), "{bad}");
        }
    }

    #[test]
    fn the_dev_server_page_may_load_when_developing() {
        let dev = url("http://localhost:5173/");
        assert!(navigation_allowed(&url("http://localhost:5173/"), Some(&dev)));
        assert!(!navigation_allowed(&url("http://localhost:5173/other.md"), Some(&dev)));
        assert!(!navigation_allowed(&url("http://localhost:9999/"), Some(&dev)));
        assert!(!navigation_allowed(&url("https://example.com/"), Some(&dev)));
        assert!(!navigation_allowed(&url("http://localhost:5173/?x=1"), Some(&dev)));
        assert!(!navigation_allowed(&url("http://user@localhost:5173/"), Some(&dev)));
    }

    #[test]
    fn expected_stamp_header_is_parsed_or_refused() {
        assert_eq!(
            parse_expect("1764892800123.5:42"),
            Ok(files::FileStat {
                mtime_ms: 1764892800123.5,
                size: 42
            })
        );
        // a header that cannot be read must not turn into "write regardless"
        for bad in ["", "garbage", "1:", ":2", "a:b", "1:2:3", "NaN:1"] {
            assert!(parse_expect(bad).is_err(), "{bad}");
        }
    }
}
