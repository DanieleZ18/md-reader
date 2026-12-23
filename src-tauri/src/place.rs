//! Where the window comes back.
//!
//! tauri-plugin-window-state writes the place of the window to a file and puts
//! the next window there. It does not notice when that place is off every screen,
//! or when a maximized window is closed while minimized, and it forgets where a
//! maximized window came from once that was minimized. All this is put right in
//! its file: before the plugin reads it, and after the plugin has written it.

use serde_json::Value;
use std::sync::Mutex;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, PhysicalPosition, Runtime};
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::*,
    UI::WindowsAndMessaging::*,
};

/// The three buttons at the top right (`.mdr-cap` in base.css), in CSS pixels.
const BUTTONS: (f64, f64) = (138.0, 40.0);
/// So many pixels of the close button may be cut off: a window that sits right at
/// the edge of its screen must not move because of a rounding error.
const SLACK: i32 = 4;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Rect {
    fn contains(&self, (x, y): (i32, i32)) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }

    /// Size of the area that both have in common.
    fn shared(&self, other: &Rect) -> i64 {
        let side = |a: i32, a_len: i32, b: i32, b_len: i32| {
            i64::from(((a + a_len).min(b + b_len) - a.max(b)).max(0))
        };
        side(self.x, self.width, other.x, other.width)
            * side(self.y, self.height, other.y, other.height)
    }
}

struct Screen {
    /// without the taskbar
    work: Rect,
    scale: f64,
}

/// Moves `saved` onto a screen, and makes it small enough, if the buttons of the
/// window would not be on one. `saved` is what the plugin keeps: the corner with
/// the invisible border that our window has on every side but the top, and the
/// size without it. `screens`: the main one first.
fn fit(saved: Rect, screens: &[Screen]) -> Rect {
    let border = |s: &Screen| (8.0 * s.scale).round() as i32;
    let seen_on = |s: &Screen| Rect {
        x: saved.x + border(s),
        ..saved
    };
    // reversed, because max_by_key takes the last of equals
    let shared = |s: &&Screen| seen_on(s).shared(&s.work);
    let Some(screen) = screens.iter().rev().max_by_key(shared) else {
        return saved;
    };
    let seen = seen_on(screen);
    let work = screen.work;

    let right = seen.x + seen.width - SLACK;
    let left = seen.x + seen.width - (BUTTONS.0 * screen.scale) as i32;
    let bottom = seen.y + (BUTTONS.1 * screen.scale) as i32;
    let corners = [
        (left, seen.y),
        (right, seen.y),
        (left, bottom),
        (right, bottom),
    ];
    if corners
        .iter()
        .all(|c| screens.iter().any(|s| s.work.contains(*c)))
    {
        return saved;
    }

    let width = seen.width.min(work.width);
    let height = seen.height.min(work.height);
    let (x, y) = if shared(&screen) == 0 {
        // its screen is gone
        (
            work.x + (work.width - width) / 2,
            work.y + (work.height - height) / 2,
        )
    } else {
        (
            seen.x.clamp(work.x, work.x + work.width - width),
            seen.y.clamp(work.y, work.y + work.height - height),
        )
    };
    Rect {
        x: x - border(screen),
        y,
        width,
        height,
    }
}

/// What the plugin should read instead of `text`, if anything.
fn repaired(text: &str, screens: &[Screen]) -> Option<String> {
    let mut all: Value = serde_json::from_str(text).ok()?;
    let main = all.get_mut("main")?;
    let read = |x: &str, y: &str| {
        let number = |key: &str| i32::try_from(main.get(key)?.as_i64()?).ok();
        Some(Rect {
            x: number(x)?,
            y: number(y)?,
            width: number("width")?,
            height: number("height")?,
        })
    };
    let written = read("x", "y")?;
    // x and y of a maximized window are the corner of its screen; the place it
    // returns to is kept apart
    let maximized = main.get("maximized")? == true;
    let saved = if maximized {
        read("prev_x", "prev_y")?
    } else {
        written
    };
    if saved.width <= 0 || saved.height <= 0 {
        return None;
    }
    let fitted = fit(saved, screens);
    if fitted == written {
        return None;
    }
    for (key, value) in [
        ("x", fitted.x),
        ("y", fitted.y),
        ("prev_x", fitted.x),
        ("prev_y", fitted.y),
        ("width", fitted.width),
        ("height", fitted.height),
    ] {
        main[key] = value.into();
    }
    serde_json::to_string_pretty(&all).ok()
}

/// `corner`: where the window goes back to when it is no longer maximized. The
/// size of that place is right in the file already.
fn as_maximized(text: &str, corner: (i32, i32)) -> Option<String> {
    let mut all: Value = serde_json::from_str(text).ok()?;
    let main = all.get_mut("main")?;
    *main.get_mut("maximized")? = true.into();
    main["prev_x"] = corner.0.into();
    main["prev_y"] = corner.1.into();
    serde_json::to_string_pretty(&all).ok()
}

fn edit<R: Runtime>(app: &AppHandle<R>, file: &str, change: impl FnOnce(&str) -> Option<String>) {
    let Ok(dir) = app.path().app_config_dir() else {
        return;
    };
    let path = dir.join(file);
    let new = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| change(&text));
    if let Some(new) = new {
        let _ = std::fs::write(path, new);
    }
}

/// The normal corner of a window that was maximized when it was asked to close,
/// also of one that was minimized then. None for any other.
#[derive(Default)]
struct Maximized(Mutex<Option<(i32, i32)>>);

/// Has to come before the window-state plugin, which reads `file` when it is
/// set up. `file`: the name of its file.
pub fn plugin<R: Runtime>(file: String) -> TauriPlugin<R> {
    tauri::plugin::Builder::new("window-place")
        .setup(move |app, _| {
            app.manage(Maximized::default());
            let mut monitors = app.available_monitors().unwrap_or_default();
            // the main one is where the coordinates start
            monitors.sort_by_key(|m| *m.position() != PhysicalPosition::new(0, 0));
            let screens: Vec<Screen> = monitors
                .iter()
                .map(|m| Screen {
                    work: Rect {
                        x: m.work_area().position.x,
                        y: m.work_area().position.y,
                        width: m.work_area().size.width as i32,
                        height: m.work_area().size.height as i32,
                    },
                    scale: m.scale_factor(),
                })
                .collect();
            edit(app, &file, |text| repaired(text, &screens));
            Ok(())
        })
        .build()
}

/// Every close request comes through here, so one that the user took back does
/// not count.
#[cfg(windows)]
pub fn close_requested(window: &tauri::Window) {
    if let Ok(hwnd) = window.hwnd() {
        *window.state::<Maximized>().0.lock().unwrap() = normal_corner(hwnd.0 as _);
    }
}

/// The corner that a maximized window goes back to, None if `window` is neither
/// maximized nor hides that in the taskbar.
#[cfg(windows)]
fn normal_corner(window: HWND) -> Option<(i32, i32)> {
    let place = placement(window)?;
    let maximized = match place.showCmd as SHOW_WINDOW_CMD {
        SW_SHOWMAXIMIZED => true,
        SW_SHOWMINIMIZED => place.flags & WPF_RESTORETOMAXIMIZED != 0,
        _ => false,
    };
    let normal = place.rcNormalPosition;
    let (x, y) = work_area_offset(&normal);
    maximized.then_some((normal.left + x, normal.top + y))
}

/// To be called before a window that is to come back maximized is shown for the
/// first time. It has its normal place then, but Windows has noted the size it
/// was created with, and would go back to that.
#[cfg(windows)]
pub fn note_normal_place(window: HWND) {
    let Some(mut place) = placement(window) else {
        return;
    };
    unsafe {
        let normal = &mut place.rcNormalPosition;
        GetWindowRect(window, normal);
        let (x, y) = work_area_offset(normal);
        OffsetRect(normal, -x, -y);
        place.showCmd = SW_HIDE as u32;
        SetWindowPlacement(window, &place);
    }
}

#[cfg(windows)]
fn placement(window: HWND) -> Option<WINDOWPLACEMENT> {
    unsafe {
        let mut place: WINDOWPLACEMENT = std::mem::zeroed();
        place.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
        (GetWindowPlacement(window, &mut place) != 0).then_some(place)
    }
}

/// A placement counts from the corner of the work area, not of the screen.
#[cfg(windows)]
fn work_area_offset(near: &RECT) -> (i32, i32) {
    unsafe {
        let mut screen: MONITORINFO = std::mem::zeroed();
        screen.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        GetMonitorInfoW(MonitorFromRect(near, MONITOR_DEFAULTTONEAREST), &mut screen);
        let (work, whole) = (screen.rcWork, screen.rcMonitor);
        (work.left - whole.left, work.top - whole.top)
    }
}

/// To be called when the window-state plugin has written its file.
#[cfg(windows)]
pub fn saved(app: &AppHandle) {
    use tauri_plugin_window_state::AppHandleExt;
    // at shutdown the window is still there, and nobody has asked to close it
    if let Some(window) = app.get_webview_window("main") {
        close_requested(&window.as_ref().window());
    }
    let maximized = *app.state::<Maximized>().0.lock().unwrap();
    if let Some(corner) = maximized {
        edit(app, &app.filename(), |text| as_maximized(text, corner));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    const MAIN: Screen = Screen {
        work: rect(0, 0, 1920, 1040),
        scale: 1.0,
    };
    const RIGHT: Screen = Screen {
        work: rect(1920, 0, 2560, 1400),
        scale: 1.0,
    };
    const LEFT: Screen = Screen {
        work: rect(-2880, 200, 2880, 1740),
        scale: 1.5,
    };

    #[test]
    fn a_window_whose_buttons_can_be_reached_stays_where_it_was() {
        for (what, saved, screens) in [
            ("somewhere", rect(300, 100, 1000, 700), &[MAIN][..]),
            ("snapped to the right", rect(952, 0, 960, 1040), &[MAIN]),
            ("snapped to the left", rect(-8, 0, 960, 1040), &[MAIN]),
            (
                "hanging out at the bottom",
                rect(300, 900, 1000, 700),
                &[MAIN],
            ),
            (
                "across two screens",
                rect(1500, 100, 1000, 700),
                &[MAIN, RIGHT],
            ),
            (
                "buttons across two screens",
                rect(980, 100, 1000, 700),
                &[MAIN, RIGHT],
            ),
            (
                "snapped on a scaled screen",
                rect(-1452, 200, 1440, 1740),
                &[MAIN, LEFT],
            ),
            (
                "larger than any screen",
                rect(-600, 100, 2400, 1400),
                &[MAIN],
            ),
        ] {
            assert_eq!(fit(saved, screens), saved, "{what}");
        }
    }

    #[test]
    fn a_window_whose_screen_is_gone_comes_back_on_the_main_one() {
        // small enough: centred
        assert_eq!(
            fit(rect(2500, 100, 1000, 700), &[MAIN]),
            rect(452, 170, 1000, 700)
        );
        // too large: made to fit
        assert_eq!(
            fit(rect(2100, 50, 2400, 1400), &[MAIN]),
            rect(-8, 0, 1920, 1040)
        );
        assert_eq!(
            fit(rect(2500, 3000, 1000, 700), &[MAIN, LEFT]),
            rect(452, 170, 1000, 700)
        );
    }

    #[test]
    fn a_window_that_sticks_out_is_moved_only_as_far_as_needed() {
        assert_eq!(
            fit(rect(1500, 100, 1000, 700), &[MAIN]),
            rect(912, 100, 1000, 700)
        );
        assert_eq!(
            fit(rect(300, -300, 1000, 700), &[MAIN]),
            rect(300, 0, 1000, 700)
        );
        assert_eq!(
            fit(rect(300, 1030, 1000, 700), &[MAIN]),
            rect(300, 340, 1000, 700)
        );
        // what is moved stays there the next time
        for saved in [rect(1500, 100, 1000, 700), rect(2100, 50, 2400, 1400)] {
            let once = fit(saved, &[MAIN]);
            assert_eq!(fit(once, &[MAIN]), once);
        }
    }

    fn file(x: i32, y: i32, prev: (i32, i32), size: (i32, i32), maximized: bool) -> String {
        serde_json::json!({ "main": {
            "x": x, "y": y, "prev_x": prev.0, "prev_y": prev.1,
            "width": size.0, "height": size.1, "maximized": maximized,
            "visible": true, "decorated": false, "fullscreen": false,
        }})
        .to_string()
    }

    fn numbers(text: &str) -> (Rect, (i64, i64), bool) {
        let all: Value = serde_json::from_str(text).unwrap();
        let n = |key: &str| all["main"][key].as_i64().unwrap();
        let size = (n("width") as i32, n("height") as i32);
        assert_eq!(all["main"]["decorated"], false, "the rest is kept");
        (
            rect(n("x") as i32, n("y") as i32, size.0, size.1),
            (n("prev_x"), n("prev_y")),
            all["main"]["maximized"] == true,
        )
    }

    #[test]
    fn the_file_is_only_touched_when_something_is_wrong() {
        assert_eq!(
            repaired(&file(300, 100, (0, 0), (1000, 700), false), &[MAIN]),
            None
        );
        for broken in ["", "{", "{}", r#"{"main":{}}"#, r#"{"main":{"x":1}}"#] {
            assert_eq!(repaired(broken, &[MAIN]), None);
        }
        assert_eq!(
            repaired(&file(5000, 100, (0, 0), (0, 0), false), &[MAIN]),
            None
        );

        let moved = repaired(&file(2100, 50, (0, 0), (2400, 1400), false), &[MAIN]).unwrap();
        assert_eq!(numbers(&moved).0, rect(-8, 0, 1920, 1040));
    }

    #[test]
    fn a_maximized_window_keeps_a_place_to_return_to() {
        // the plugin looks for a screen at x and y, which are on one that is gone
        let text = file(1912, -8, (2500, 100), (1000, 700), true);
        let new = repaired(&text, &[MAIN]).unwrap();
        assert_eq!(numbers(&new), (rect(452, 170, 1000, 700), (452, 170), true));
        // both screens are there
        let new = repaired(&text, &[MAIN, RIGHT]).unwrap();
        assert_eq!(
            numbers(&new),
            (rect(2500, 100, 1000, 700), (2500, 100), true)
        );
    }

    #[test]
    fn a_maximized_window_is_saved_with_the_place_it_came_from() {
        // closed while minimized, after it had been minimized once before
        let text = file(-8, -8, (-8, -8), (1000, 700), false);
        let new = as_maximized(&text, (300, 100)).unwrap();
        let (place, prev, maximized) = numbers(&new);
        assert!(maximized);
        assert_eq!(prev, (300, 100));
        assert_eq!((place.width, place.height), (1000, 700));
        assert_eq!(as_maximized("{}", (0, 0)), None);
    }

    /// A window that is never shown, at 200, 150 and 900 x 600 large.
    #[cfg(windows)]
    fn hidden_window(style: WINDOW_STYLE) -> HWND {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let style = style | WS_POPUP | WS_THICKFRAME;
        let (class, title, none) = (class.as_ptr(), std::ptr::null(), std::ptr::null_mut());
        unsafe {
            CreateWindowExW(
                0, class, title, style, 200, 150, 900, 600, none, none, none, std::ptr::null(),
            )
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_maximized_window_knows_the_place_it_came_from() {
        let normal = hidden_window(0);
        assert_eq!(normal_corner(normal), None);

        let maximized = hidden_window(WS_MAXIMIZE);
        assert_eq!(normal_corner(maximized), Some((200, 150)));

        // minimized from normal, and from maximized
        let minimized = hidden_window(WS_MINIMIZE);
        assert_eq!(normal_corner(minimized), None);
        let mut place = placement(minimized).unwrap();
        place.flags = WPF_RESTORETOMAXIMIZED;
        place.showCmd = SW_HIDE as u32;
        unsafe { SetWindowPlacement(minimized, &place) };
        assert_eq!(normal_corner(minimized), Some((200, 150)));
        for window in [normal, maximized, minimized] {
            unsafe { DestroyWindow(window) };
        }
    }

    /// What the plugin does to the window before it is shown, by way of tao.
    #[cfg(windows)]
    #[test]
    fn a_window_that_comes_back_maximized_returns_to_its_saved_size() {
        let window = hidden_window(0);
        placement(window); // tao asks early, which makes Windows note the size
        unsafe {
            let flags = SWP_NOZORDER | SWP_NOACTIVATE;
            SetWindowPos(window, std::ptr::null_mut(), 300, 250, 1300, 800, flags);
            let style = GetWindowLongW(window, GWL_STYLE) as u32 | WS_MAXIMIZE;
            SetWindowLongW(window, GWL_STYLE, style as i32);
        }
        note_normal_place(window);
        assert_eq!(normal_corner(window), Some((300, 250)));
        let normal = placement(window).unwrap().rcNormalPosition;
        let size = (normal.right - normal.left, normal.bottom - normal.top);
        assert_eq!(size, (1300, 800));
        assert_eq!(unsafe { IsWindowVisible(window) }, 0);
        unsafe { DestroyWindow(window) };
    }
}
