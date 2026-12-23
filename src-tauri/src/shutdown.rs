//! Shutdown, restart and sign-out with unsaved text.
//!
//! Windows asks every window whether the session may end and then ends the
//! process. That is not a close request, so nobody would ask about unsaved text.
//! With unsaved text we say no and bring up the question that closing brings up.
//! Windows shows that this app is in the way, and lets the user go back to it or
//! shut down regardless. The answer is due at once, so the page is not asked: it
//! says beforehand whether something is unsaved.

use tauri::Manager;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::Shutdown::*;
use windows_sys::Win32::System::Threading::SetProcessShutdownParameters;
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// Shown by Windows below the name of the app.
const REASON: &str = "有修改还没保存";
/// Windows starts with the processes of the highest level. The default is 0x280,
/// also for WebView2, and without WebView2 there would be no question.
const LEVEL: u32 = 0x300;
const SUBCLASS: usize = 1;

type Unsaved = Box<dyn Fn() -> bool>;

/// Answers for `window` from now on. Call it on the thread of the window.
pub fn watch(window: HWND, unsaved: impl Fn() -> bool + 'static) {
    let unsaved: Box<Unsaved> = Box::new(Box::new(unsaved));
    unsafe {
        SetProcessShutdownParameters(LEVEL, 0);
        SetWindowSubclass(
            window,
            Some(answer),
            SUBCLASS,
            Box::into_raw(unsaved) as usize,
        );
    }
}

/// Nothing is unsaved any more. Call it on the main thread.
pub fn settled(app: &tauri::AppHandle) {
    if let Some(Ok(window)) = app.get_webview_window("main").map(|w| w.hwnd()) {
        unsafe { ShutdownBlockReasonDestroy(window.0 as _) };
    }
}

/// Whether to say no. `flags`: the lParam of the question. A critical shutdown
/// does not wait for anybody.
fn holds_up(flags: LPARAM, unsaved: bool) -> bool {
    unsaved && flags as u32 & ENDSESSION_CRITICAL == 0
}

unsafe extern "system" fn answer(
    window: HWND,
    message: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    unsaved: usize,
) -> LRESULT {
    unsafe {
        if message == WM_QUERYENDSESSION && holds_up(l, (*(unsaved as *const Unsaved))()) {
            ShutdownBlockReasonCreate(window, wide(REASON).as_ptr());
            PostMessageW(window, WM_CLOSE, 0, 0);
            return 0;
        }
        if message == WM_NCDESTROY {
            RemoveWindowSubclass(window, Some(answer), id);
            drop(Box::from_raw(unsaved as *mut Unsaved));
        }
        DefSubclassProc(window, message, w, l)
    }
}

/// What Windows would learn from `ask`.
#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Reply {
    agrees: bool,
    reason: String,
}

/// For tests: asks `window` what Windows asks at sign-out. Nothing ends.
pub fn ask(window: isize) -> Option<Reply> {
    let window = window as HWND;
    let mut agrees = 0;
    let mut reason = [0u16; 64];
    let mut len = reason.len() as u32;
    unsafe {
        let flags = ENDSESSION_LOGOFF as LPARAM;
        let (wait, limit) = (SMTO_NORMAL, 5000);
        if SendMessageTimeoutW(
            window,
            WM_QUERYENDSESSION,
            0,
            flags,
            wait,
            limit,
            &mut agrees,
        ) == 0
        {
            return None;
        }
        ShutdownBlockReasonQuery(window, reason.as_mut_ptr(), &mut len);
    }
    let end = reason.iter().position(|c| *c == 0).unwrap_or(reason.len());
    Some(Reply {
        agrees: agrees != 0,
        reason: String::from_utf16_lossy(&reason[..end]),
    })
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    /// A window that is never shown.
    fn hidden_window() -> HWND {
        let none = std::ptr::null_mut();
        let class = wide("STATIC");
        unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                WS_POPUP,
                0,
                0,
                1,
                1,
                none,
                none,
                none,
                std::ptr::null(),
            )
        }
    }

    /// Asks from outside, as Windows does, while the thread of the window works.
    fn asked(window: HWND) -> Option<Reply> {
        let window = window as isize;
        let asking = std::thread::spawn(move || ask(window));
        while !asking.is_finished() {
            unsafe {
                let mut m: MSG = std::mem::zeroed();
                PeekMessageW(&mut m, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        asking.join().unwrap()
    }

    fn close_requested(window: HWND) -> bool {
        unsafe {
            let mut m: MSG = std::mem::zeroed();
            PeekMessageW(&mut m, window, WM_CLOSE, WM_CLOSE, PM_REMOVE) != 0
        }
    }

    #[test]
    fn windows_has_to_wait_only_while_something_is_unsaved() {
        let window = hidden_window();
        assert!(!window.is_null());
        let unsaved = Rc::new(Cell::new(false));
        let shared = unsaved.clone();
        watch(window, move || shared.get());

        let yes = Reply {
            agrees: true,
            reason: String::new(),
        };
        assert_eq!(asked(window), Some(yes));
        assert!(!close_requested(window));

        unsaved.set(true);
        let no = Reply {
            agrees: false,
            reason: REASON.to_string(),
        };
        assert_eq!(asked(window), Some(no));
        assert!(close_requested(window), "the question does not come up");

        unsafe { DestroyWindow(window) };
        assert_eq!(
            Rc::strong_count(&unsaved),
            1,
            "still held after the window is gone"
        );
    }

    #[test]
    fn a_critical_shutdown_is_never_held_up() {
        assert!(holds_up(ENDSESSION_LOGOFF as LPARAM, true));
        assert!(holds_up(0, true));
        assert!(!holds_up(ENDSESSION_CRITICAL as LPARAM, true));
        assert!(!holds_up(
            (ENDSESSION_CRITICAL | ENDSESSION_LOGOFF) as LPARAM,
            true
        ));
    }
}
