mod files;
mod images;
mod page;
mod place;
#[cfg(windows)]
mod shutdown;
#[cfg(windows)]
mod stuck;
mod themes;
mod watch;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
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
/// Up to this age a running instance without a window is taken to be starting:
/// with the memory used up, WebView2 takes many seconds to come up.
const STARTING_LIMIT: Duration = Duration::from_secs(30);
/// How long an app and its WebView2 may take to close;
/// normally it is a quarter of a second.
const LEFTOVER_PATIENCE: Duration = Duration::from_secs(4);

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
async fn read_file(hosts: State<'_, images::Hosts>, path: String) -> Result<Response, String> {
    hosts.note(Path::new(&path));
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
async fn write_file_atomic(
    hosts: State<'_, images::Hosts>,
    request: Request<'_>,
) -> Result<files::WriteOutcome, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected a raw request body".to_string());
    };
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    let path = header("x-mdr-path").ok_or_else(|| "missing x-mdr-path header".to_string())?;
    let path = percent_decode(path).map_err(|e| format!("bad x-mdr-path header: {e}"))?;
    hosts.note(Path::new(&path));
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

// watch_file and unwatch_file stay on the main thread on purpose: running in
// arrival order is what makes "close, then reopen the same file" end with the
// file watched. They only queue the work, and the watcher's own thread does it,
// because that can wait for a drive.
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
    if let Some(watcher) = &*guard {
        watcher.watch(Path::new(&path));
    }
    Ok(())
}

#[tauri::command]
fn unwatch_file(state: State<'_, WatchState>, path: String) -> Result<(), String> {
    if let Some(watcher) = &*state.0.lock().map_err(|e| e.to_string())? {
        watcher.unwatch(Path::new(&path));
    }
    Ok(())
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
    session: Option<String>,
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
        session: page.session(),
    }
}

#[tauri::command]
fn keep_session(page: State<'_, page::Page>, session: String) {
    page.keep_session(session);
}

/// The page tells it beforehand: at shutdown there is no time to ask.
#[tauri::command]
fn set_unsaved(app: AppHandle, page: State<'_, page::Page>, unsaved: bool) {
    page.set_unsaved(unsaved);
    #[cfg(windows)]
    if !unsaved {
        shutdown::settled(&app);
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// Asks our own window what Windows asks at sign-out, minimized if so wished.
#[cfg(windows)]
#[tauri::command]
async fn selftest_end_session(
    app: AppHandle,
    minimize: bool,
) -> Result<Option<shutdown::Reply>, String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    selftest_path().ok_or("MDR_SELFTEST is not set")?;
    let window = app.get_webview_window("main").ok_or("no window")?;
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    off_main(move || {
        if minimize {
            unsafe { ShowWindow(hwnd as _, SW_SHOWMINNOACTIVE) };
        }
        shutdown::ask(hwnd)
    })
    .await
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

/// The files that the user asked for, going by their names alone. The disk is not
/// asked: a drive that is gone takes many seconds to say so, and nothing may wait
/// for it here. The page tells which ones cannot be opened.
fn markdown_arg_paths(args: impl Iterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.map(|arg| cwd.join(arg)) // an absolute path stays as it is
        .filter(|p| files::is_markdown_path(p))
        .map(|p| p.to_string_lossy().into_owned())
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
fn no_focus() -> bool {
    std::env::var("MDR_NO_FOCUS").as_deref() == Ok("1")
}

/// Whether the user has asked for the window while it was still starting.
static ASKED_FOR: AtomicBool = AtomicBool::new(false);

/// Whether the window becomes the active one when it first shows. Otherwise it
/// must not be that even for a moment: what the user types elsewhere would get
/// lost, and an input method would drop the word it is composing.
fn may_come_forward() -> bool {
    !no_focus() && (page::may_take_focus() || ASKED_FOR.load(Ordering::Relaxed))
}

#[cfg(windows)]
fn is_in_front(win: &tauri::WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    win.hwnd()
        .is_ok_and(|h| h.0 as isize == unsafe { GetForegroundWindow() } as isize)
}

/// Shows the window for the first time. Once it is shown this does nothing: a
/// page that is loaded again, or a start that takes longer than the safety net
/// waits, must not take the keyboard from what the user does meanwhile.
fn reveal_main(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if !awaiting_first_reveal(&win) {
        return;
    }
    #[cfg(windows)]
    {
        restore_window_style(&win);
        if !may_come_forward() && !is_in_front(&win) {
            // On the screen since `setup`, only transparent until now. tao can
            // show a window in no other way than by making it the active one,
            // so it hears of this one later, see `turned_to`.
            return;
        }
    }
    let _ = win.show();
    let _ = win.set_focus();
}

/// The user has turned to the window. If it was shown behind others, tao still
/// takes it for hidden, and would hide it when it is maximized for example.
fn turned_to(window: &tauri::Window) {
    let revealed = window
        .get_webview_window(window.label())
        .is_some_and(|win| !awaiting_first_reveal(&win));
    if revealed {
        let _ = window.show();
    }
}

/// Shows a window maximized without making it the active one. To maximize it
/// always does that; to bring back one that was maximized before it was
/// minimized does not.
#[cfg(windows)]
unsafe fn show_maximized_behind(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    unsafe {
        let mut place: WINDOWPLACEMENT = std::mem::zeroed();
        place.length = size_of::<WINDOWPLACEMENT>() as u32;
        GetWindowPlacement(hwnd, &mut place);
        place.showCmd = SW_SHOWMINNOACTIVE as u32;
        place.flags = WPF_RESTORETOMAXIMIZED;
        SetWindowPlacement(hwnd, &place);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
}

#[tauri::command]
fn reveal_window(app: tauri::AppHandle) {
    reveal_main(&app);
}

/// Puts the window in front of the user, out of the taskbar if need be. One
/// that is still booting shows itself once its first frame is painted; bringing
/// it forward now would flash it empty.
#[tauri::command]
fn come_forward(app: tauri::AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if awaiting_first_reveal(&win) {
        ASKED_FOR.store(true, Ordering::Relaxed);
        return;
    }
    #[cfg(windows)]
    if no_focus() {
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                if IsIconic(hwnd.0 as _) != 0 {
                    ShowWindow(hwnd.0 as _, SW_SHOWNOACTIVATE);
                }
            }
        }
        return;
    }
    // in this order: the first hides a window that tao takes for hidden, see
    // `turned_to`; shown while minimized, that one would never come back; and a
    // minimized one does not take the focus
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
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

/// Test harnesses must never read or clobber the user's window state:
/// MDR_SESSION_KEY=<name> switches to a per-name file (including "off").
fn window_state_file() -> String {
    match std::env::var("MDR_SESSION_KEY") {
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
    }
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
    page::take_over();
    let mut context = tauri::generate_context!();
    if !may_come_forward() {
        // WebView2 would take the keyboard as soon as it exists, while the
        // window cannot even be seen yet
        for window in &mut context.config_mut().app.windows {
            window.focus = false;
        }
    }
    // before anything else: the single-instance plugin would hand our files to
    // an instance that no longer answers, and quit without a word
    #[cfg(windows)]
    {
        let id = &context.config().identifier;
        let launch = stuck::clear_stuck_instance(
            id,
            ANSWER_PATIENCE,
            STARTING_LIMIT,
            ask_to_end_stuck_instance,
        );
        if launch == stuck::Launch::Stop {
            return;
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            // where Tauri and wry put WebView2's data
            let folder = Path::new(&local).join(id).join("EBWebView");
            stuck::clear_leftover_webview(id, &folder, LEFTOVER_PATIENCE);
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
            come_forward(app.clone());
        }))
        .manage(images::Hosts::default())
        .register_asynchronous_uri_scheme_protocol("asset", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(images::answer(request.uri().path(), &app.state::<images::Hosts>()));
            });
        })
        .plugin(navigation_guard())
        .plugin(place::plugin(window_state_file()))
        // The window starts hidden (tauri.conf.json `visible: false`) and the
        // frontend shows it once the first content frame is committed. VISIBLE
        // is dropped from the saved flags so restore_state never calls `show`
        // itself; a stale `visible: true` from an older state file is ignored.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .with_filename(window_state_file())
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .manage(PerfStart(start))
        .manage(PendingPaths(Mutex::new(startup)))
        .manage(WatchState(Mutex::new(None)))
        .manage(ThemesWatchState(Mutex::new(None)))
        .manage(page::Page::new())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { .. } => {
                #[cfg(windows)]
                place::close_requested(window);
                page::close_requested(window);
            }
            // comes before WebView2 is closed, which is where it can hang
            tauri::WindowEvent::Destroyed => {
                window.state::<page::Page>().close();
                #[cfg(windows)]
                if let Some(guard) = window.try_state::<stuck::Guard>() {
                    guard.closing(CLOSING_LIMIT);
                }
            }
            tauri::WindowEvent::Focused(true) => turned_to(window),
            _ => {}
        })
        .setup(move |app| {
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                page::watch(&win);
                if let Ok(hwnd) = win.hwnd() {
                    app.manage(stuck::Guard::new(hwnd.0 as _, FROZEN_PATIENCE));
                    let handle = app.handle().clone();
                    shutdown::watch(hwnd.0 as _, move || {
                        handle.state::<page::Page>().has_unsaved()
                    });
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
                        if !win.is_maximized().unwrap_or(false) {
                            ShowWindow(h, SW_SHOWNA);
                        } else {
                            place::note_normal_place(h);
                            if may_come_forward() {
                                ShowWindow(h, SW_SHOWMAXIMIZED);
                            } else {
                                show_maximized_behind(h);
                            }
                        }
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
                reveal_main(&app);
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
            #[cfg(windows)]
            selftest_end_session,
            selftest_report,
            ui_overrides,
            set_unsaved,
            keep_session,
            disable_browser_accelerator_keys,
            browser_accelerators_enabled,
            reveal_window,
            come_forward,
        ])
        .build(context)
        .expect("error while running tauri application")
        .run(|_app, event| {
            // the window-state plugin has written its file just before
            #[cfg(windows)]
            if let tauri::RunEvent::Exit = event {
                place::saved(_app);
            }
        });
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

    /// One that is not there is passed on too, so that the user is told.
    #[test]
    fn arguments_count_by_their_name_only() {
        let args = [
            r"Z:\gone\today.md",
            "note.MARKDOWN",
            r"\\nas\docs\n.md",
            "--flag",
            "picture.png",
        ];
        assert_eq!(
            markdown_arg_paths(args.map(String::from).into_iter(), Path::new(r"C:\notes")),
            [r"Z:\gone\today.md", r"C:\notes\note.MARKDOWN", r"\\nas\docs\n.md"]
        );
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
