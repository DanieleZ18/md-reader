//! What happens when WebView2 loses the process behind the page.
//!
//! Low memory ends it. WebView2 then shows its own error page in our window: no
//! title bar and no close button (our page draws those), and a close request
//! waits for an answer from a page that is gone. So the page is loaded again.
//! The session brings the document back; edits that were not saved are lost,
//! and the new page says so. While there is no page, the window closes without
//! asking it.

use std::sync::Mutex;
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

#[derive(Default)]
pub struct Page(Mutex<State>);

#[derive(Default)]
struct State {
    started: Option<Instant>,
    tries: usize,
    lost: bool,
    closing: bool,
}

impl Page {
    pub fn new() -> Self {
        let tries = std::env::var(REPLACES).ok().and_then(|v| v.parse().ok());
        Page(Mutex::new(State {
            tries: tries.unwrap_or(0),
            lost: tries.is_some(),
            ..State::default()
        }))
    }

    /// The page runs. True when it takes the place of one that was lost.
    pub fn start(&self, now: Instant) -> bool {
        let mut s = self.0.lock().unwrap();
        s.started = Some(now);
        std::mem::take(&mut s.lost)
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
        if s.closing {
            return None;
        }
        let wait = RETRY_AFTER_MS.get(s.tries)?;
        s.tries += 1;
        Some(Duration::from_millis(*wait))
    }

    /// There is no page that could answer.
    pub fn is_lost(&self) -> bool {
        self.0.lock().unwrap().lost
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
                if let Some(wait) = app.state::<Page>().lose(Instant::now()) {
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
/// Without a page nobody would, so then the window just closes.
pub fn close_requested(window: &tauri::Window) {
    if window.state::<Page>().is_lost() {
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
                if window.state::<Page>().is_lost() {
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
            let _ = window.with_webview(|webview| unsafe {
                if let Ok(core) = webview.controller().CoreWebView2() {
                    let _ = core.Reload();
                }
            });
        }
    });
}

/// All of WebView2 is gone, and only a new app gets a new one. Started without
/// arguments, it opens what the session says was open last.
#[cfg(windows)]
fn replace_app(app: &AppHandle) {
    use tauri_plugin_window_state::AppHandleExt;

    let page = app.state::<Page>();
    let again = page.lose(Instant::now()).is_some();
    let tries = page.0.lock().unwrap().tries;
    if page.0.lock().unwrap().closing {
        return;
    }
    let _ = app.save_window_state(crate::window_state_flags());
    // gives up the single-instance lock, which the new app needs
    app.cleanup_before_exit();
    if again && let Ok(exe) = std::env::current_exe() {
        let _ = std::process::Command::new(exe)
            .env(REPLACES, tries.to_string())
            .spawn();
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
