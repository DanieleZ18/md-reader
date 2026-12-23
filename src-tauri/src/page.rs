//! What happens when WebView2 loses the process behind the page.
//!
//! Low memory ends it. WebView2 then shows its own error page in our window: no
//! title bar and no close button (our page draws those), and a close request
//! waits for an answer from a page that is gone. So the page is loaded again.
//! The session brings the document back; edits that were not saved are lost,
//! and the new page says so. While there is no page that can answer, the window
//! closes without asking it.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Waits before each new try, for pages lost one after the other. When these
/// are used up, WebView2's error page stays, with the reload button on it.
const RETRY_AFTER_MS: [u64; 4] = [200, 2_000, 5_000, 15_000];
/// A page that ran this long was fine: the next loss starts the count anew.
const STEADY: Duration = Duration::from_secs(30);
/// Set for an app started to replace one that lost all of WebView2; the value
/// is how many tries were used up.
const REPLACES: &str = "MDR_REPLACES_LOST_APP";
/// Set as well when the user was busy elsewhere at that moment.
const IN_BACKGROUND: &str = "MDR_REPLACES_IN_BACKGROUND";
/// The session that the lost page saved last. A variable holds no more than
/// 32,767 characters; a longer session is read from localStorage, a bit old.
const SESSION: &str = "MDR_REPLACES_SESSION";
const SESSION_MAX: usize = 32_000;

/// What the app that this one replaces has left for it.
#[derive(Default)]
struct Left {
    tries: Option<usize>,
    in_background: bool,
    session: Option<String>,
}

static LEFT: OnceLock<Left> = OnceLock::new();

/// Takes it out of the environment, which every program inherits that is
/// started from here: a browser for example, and from that a later MD Reader.
/// To be called before there is a second thread.
pub fn take_over() {
    let take = |name: &str| {
        let value = std::env::var(name).ok();
        // SAFETY: nothing else reads or changes the environment yet
        unsafe { std::env::remove_var(name) };
        value
    };
    let _ = LEFT.set(Left {
        tries: take(REPLACES).and_then(|v| v.parse().ok()),
        in_background: take(IN_BACKGROUND).is_some(),
        session: take(SESSION),
    });
}

fn left() -> &'static Left {
    LEFT.get_or_init(Left::default)
}

/// Whether the window of this app may take the keyboard when it first shows.
pub fn may_take_focus() -> bool {
    !left().in_background
}

#[derive(Default)]
pub struct Page(Mutex<State>);

#[derive(Default)]
struct State {
    started: Option<Instant>,
    tries: usize,
    lost: bool,
    closing: bool,
    unsaved: bool,
    /// the page has said that it answers close requests
    answers: bool,
    /// what was open where, as the page saved it last
    session: Option<String>,
}

impl Page {
    pub fn new() -> Self {
        let left = left();
        Page(Mutex::new(State {
            tries: left.tries.unwrap_or(0),
            lost: left.tries.is_some(),
            session: left.session.clone(),
            ..State::default()
        }))
    }

    /// The page runs. True when it takes the place of one that was lost.
    pub fn start(&self, now: Instant) -> bool {
        let mut s = self.0.lock().unwrap();
        s.started = Some(now);
        s.unsaved = false;
        s.answers = false;
        std::mem::take(&mut s.lost)
    }

    /// The page has text that is not saved, or no longer has. It says so for
    /// the first time once it answers close requests.
    pub fn set_unsaved(&self, unsaved: bool) {
        let mut s = self.0.lock().unwrap();
        s.unsaved = unsaved;
        s.answers = true;
    }

    /// WebView2 keeps what the page stores in memory for up to a minute, and
    /// that is gone when WebView2 is.
    pub fn keep_session(&self, session: String) {
        self.0.lock().unwrap().session = Some(session);
    }

    pub fn session(&self) -> Option<String> {
        self.0.lock().unwrap().session.clone()
    }

    /// Whether a close request can be left to the page. One that is still
    /// starting may never get that far.
    fn answers(&self) -> bool {
        let s = self.0.lock().unwrap();
        s.answers && !s.lost
    }

    /// Something would be lost if the app ended now. What a lost page had is
    /// gone already.
    pub fn has_unsaved(&self) -> bool {
        self.0.lock().unwrap().unsaved
    }

    /// The page was lost: how long to wait before loading it again, or None to
    /// stop trying.
    pub fn lose(&self, now: Instant) -> Option<Duration> {
        let mut s = self.0.lock().unwrap();
        let ran = s.started.take().map(|t| now.duration_since(t));
        if ran.is_some_and(|d| d >= STEADY) {
            s.tries = 0;
        }
        s.lost = true;
        s.unsaved = false;
        if s.closing {
            return None;
        }
        let wait = RETRY_AFTER_MS.get(s.tries)?;
        s.tries += 1;
        Some(Duration::from_millis(*wait))
    }

    fn is_lost(&self) -> bool {
        self.0.lock().unwrap().lost
    }

    /// The time to try again has come. By now a page may run: the user has
    /// pressed the reload button, or another try was faster. Loading that one
    /// again would throw away what was typed in it.
    fn bring_back(&self, reload: impl FnOnce()) {
        if self.is_lost() {
            reload();
        }
    }

    /// The window goes away: from now on nothing is brought back.
    pub fn close(&self) {
        self.0.lock().unwrap().closing = true;
    }
}

/// Brings the page back whenever WebView2 reports that its process ended.
#[cfg(windows)]
pub fn watch(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::ProcessFailedEventHandler;

    let app = window.app_handle().clone();
    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            // The rest needs nothing from us: WebView2 replaces its GPU and
            // utility processes itself, and there are no frames in the page.
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                let wait = app.state::<Page>().lose(Instant::now());
                crate::shutdown::settled(&app);
                if let Some(wait) = wait {
                    reload_after(app.clone(), wait);
                }
            } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
                // busy, or frozen for good; ending a frozen one brings us back
                // here with RENDER_PROCESS_EXITED
                std::thread::spawn(crate::stuck::end_frozen_helpers);
            } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                replace_app(&app);
            }
            Ok(())
        }));
        let mut token = 0;
        let _ = core.add_ProcessFailed(&handler, &mut token);
    });
}

/// The page answers close requests, once it has asked about unsaved edits.
/// Without one that can, nobody would, so then the window just closes. Tauri
/// does not do that by itself: the listeners of a page that is gone still count.
pub fn close_requested(window: &tauri::Window) {
    if !window.state::<Page>().answers() {
        let _ = window.destroy();
        return;
    }
    #[cfg(windows)]
    {
        let window = window.clone();
        std::thread::spawn(move || {
            // any page that still runs has reacted by then
            std::thread::sleep(Duration::from_secs(3));
            if !crate::stuck::end_frozen_helpers() {
                return;
            }
            // WebView2 reports the end of the page within moments
            for _ in 0..50 {
                if !window.state::<Page>().answers() {
                    let _ = window.destroy();
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });
    }
}

#[cfg(windows)]
fn reload_after(app: AppHandle, wait: Duration) {
    std::thread::spawn(move || {
        std::thread::sleep(wait);
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.with_webview(move |webview| {
                app.state::<Page>().bring_back(|| unsafe {
                    if let Ok(core) = webview.controller().CoreWebView2() {
                        let _ = core.Reload();
                    }
                });
            });
        }
    });
}

/// All of WebView2 is gone, and only a new app gets a new one. Started without
/// arguments, it opens what the session says was open last, so it gets that.
#[cfg(windows)]
fn replace_app(app: &AppHandle) {
    use tauri_plugin_window_state::AppHandleExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let page = app.state::<Page>();
    let again = page.lose(Instant::now()).is_some();
    let tries = page.0.lock().unwrap().tries;
    if page.0.lock().unwrap().closing {
        return;
    }
    let _ = app.save_window_state(crate::window_state_flags());
    crate::place::saved(app);
    let in_front = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .is_some_and(|h| h.0 as isize == unsafe { GetForegroundWindow() } as isize);
    // gives up the single-instance lock, which the new app needs
    app.cleanup_before_exit();
    if again && let Ok(exe) = std::env::current_exe() {
        let mut next = std::process::Command::new(exe);
        next.env(REPLACES, tries.to_string());
        if !in_front {
            next.env(IN_BACKGROUND, "1");
        }
        if let Some(session) = page.session().filter(|s| s.len() <= SESSION_MAX) {
            next.env(SESSION, session);
        }
        let _ = next.spawn();
    }
    std::process::exit(if again { 0 } else { 1 });
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    #[test]
    fn a_page_is_lost_until_the_next_one_runs() {
        let page = Page::default();
        let t = Instant::now();
        assert!(!page.is_lost(), "still booting, nothing was lost");
        assert!(!page.start(t), "the first page replaces nothing");
        page.lose(t + MINUTE);
        assert!(page.is_lost());
        assert!(page.start(t + MINUTE), "this one replaces the lost page");
        assert!(!page.is_lost());
        assert!(!page.start(t + 2 * MINUTE), "said once");
    }

    #[test]
    #[cfg(windows)]
    fn programs_started_from_here_do_not_inherit_what_a_replaced_app_left() {
        use std::process::Command;
        const NAME: &str = "programs_started_from_here_do_not_inherit_what_a_replaced_app_left";
        // in a process of its own: all tests here share one environment
        if std::env::var_os("MDR_PAGE_HELPER").is_none() {
            let out = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &format!("page::tests::{NAME}")])
                .env("MDR_PAGE_HELPER", "1")
                .env(REPLACES, "2")
                .env(IN_BACKGROUND, "1")
                .env(SESSION, "{}")
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success() && said.contains("1 passed"), "{said}");
            return;
        }
        take_over();
        assert!(!may_take_focus());
        assert_eq!(Page::new().session().as_deref(), Some("{}"));
        assert!(Page::new().is_lost());
        let left = Command::new("cmd").args(["/c", "set", "MDR_REPLACES"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&left.stdout), "");
    }

    #[test]
    fn closing_is_left_to_the_page_only_once_it_answers() {
        let page = Page::default();
        let t = Instant::now();
        page.start(t);
        assert!(!page.answers(), "still starting");
        page.set_unsaved(false);
        assert!(page.answers());
        page.lose(t);
        assert!(!page.answers());
        page.start(t);
        assert!(!page.answers(), "the next page may fail before it can");
        page.set_unsaved(true);
        assert!(page.answers(), "unsaved text would be gone without a question");
    }

    #[test]
    fn a_try_that_comes_late_leaves_a_running_page_alone() {
        let page = Page::default();
        let t = Instant::now();
        page.start(t);
        page.lose(t);
        let mut reloads = 0;
        page.bring_back(|| reloads += 1);
        assert_eq!(reloads, 1);
        // the user was faster
        page.start(t);
        page.bring_back(|| reloads += 1);
        assert_eq!(reloads, 1, "what was typed since is gone");
    }

    #[test]
    fn a_lost_or_reloaded_page_has_nothing_unsaved() {
        let page = Page::default();
        let t = Instant::now();
        page.start(t);
        page.set_unsaved(true);
        assert!(page.has_unsaved());
        page.lose(t);
        assert!(!page.has_unsaved());
        page.set_unsaved(true);
        page.start(t);
        assert!(!page.has_unsaved());
    }

    #[test]
    fn a_page_lost_again_and_again_is_retried_ever_later_then_left() {
        let page = Page::default();
        let t = Instant::now();
        page.start(t);
        let mut last = Duration::ZERO;
        let mut tries = 0;
        while let Some(wait) = page.lose(t + MINUTE) {
            assert!(wait > last, "waits longer each time");
            last = wait;
            tries += 1;
            assert!(tries < 10, "never gives up");
            // comes up, but does not last
            page.start(t + MINUTE);
        }
        assert!(tries >= 3, "gave up after {tries}");
    }

    #[test]
    fn nothing_is_brought_back_once_the_window_closes() {
        let page = Page::default();
        let t = Instant::now();
        page.start(t);
        page.close();
        assert_eq!(page.lose(t + MINUTE), None);
    }

    #[test]
    fn a_page_that_ran_well_starts_the_count_anew() {
        let page = Page::default();
        let t = Instant::now();
        page.start(t);
        let first = page.lose(t + MINUTE);
        page.start(t + MINUTE);
        page.lose(t + MINUTE);
        page.start(t + MINUTE);
        assert_eq!(page.lose(t + 3 * MINUTE), first);
    }
}
