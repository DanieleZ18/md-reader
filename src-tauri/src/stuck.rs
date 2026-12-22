//! Keeps the app from hanging on, or behind, a process that stopped answering.
//!
//! WebView2 draws through a chain of windows owned by three processes: ours,
//! its browser process and its GPU process. To take a crash snapshot, WebView2's
//! crash handler suspends every thread of the process it looks at. If the handler
//! itself dies half way (seen on 2026-12-22, when the machine had run out of
//! memory), that process stays frozen for good. The picture stops, and destroying
//! our window waits forever for the window the frozen process owns inside it: the
//! app neither shows anything nor exits, and its single-instance lock swallows
//! every later launch.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Wdk::System::Threading::{NtQueryInformationThread, ThreadSuspendCount};
use windows_sys::Win32::Foundation::{
    CloseHandle, FILETIME, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// Watches the main window `root` until the process ends.
pub struct Guard {
    deadline: Arc<Mutex<Option<Instant>>>,
    thread: std::thread::Thread,
}

impl Guard {
    /// `patience`: how long a process may stay frozen before it is ended. A
    /// crash snapshot that works takes well under a second. WebView2 replaces
    /// an ended GPU process at once, and the picture is back; the page never
    /// notices.
    pub fn new(root: HWND, patience: Duration) -> Self {
        let deadline = Arc::new(Mutex::new(None));
        let shared = deadline.clone();
        let root = root as isize;
        let watch = std::thread::spawn(move || watch(root as HWND, patience, &shared));
        Guard {
            deadline,
            thread: watch.thread().clone(),
        }
    }

    /// The window is about to be destroyed: the process has `limit` to end.
    pub fn closing(&self, limit: Duration) {
        *self.deadline.lock().unwrap() = Some(Instant::now() + limit);
        self.thread.unpark();
    }
}

fn watch(root: HWND, patience: Duration, deadline: &Mutex<Option<Instant>>) {
    let mut frozen: Option<(u32, Instant)> = None;
    loop {
        let closing = *deadline.lock().unwrap();
        if closing.is_some_and(|d| Instant::now() >= d) {
            // Something else blocks the way out. A hidden process that never
            // ends is worse than an abrupt end: everything worth keeping was
            // written before the window closed.
            for pid in webview_processes(std::process::id()) {
                end(pid);
            }
            unsafe { TerminateProcess(GetCurrentProcess(), 1) };
        }
        frozen = frozen_child_process(root).map(|pid| match frozen {
            Some((same, since)) if same == pid => (pid, since),
            _ => (pid, Instant::now()),
        });
        // a window that is closing needs no picture, so nothing to wait for
        if let Some((pid, since)) = frozen
            && (closing.is_some() || since.elapsed() >= patience)
        {
            end(pid);
            frozen = None;
        }
        std::thread::park_timeout(match closing {
            Some(_) => Duration::from_millis(50),
            None => patience / 5,
        });
    }
}

/// What a launch should do after `clear_stuck_instance`.
#[derive(Debug, PartialEq)]
pub enum Launch {
    /// start as usual: nothing is in the way, or the running instance answers
    Go,
    /// the user chose to keep the instance that does not answer
    Stop,
}

/// Makes room when an instance is already running but no longer answers: the
/// single-instance plugin would hand it our files, get no reply, and quit
/// without a word. `patience`: how long it gets to answer or to finish closing.
/// `end_it` is asked only while that instance still shows a window, since
/// ending it then loses what was not saved.
pub fn clear_stuck_instance(
    identifier: &str,
    patience: Duration,
    end_it: impl FnOnce() -> bool,
) -> Launch {
    // The names tauri-plugin-single-instance gives its hidden window. With our
    // identifier in them, whoever owns that window is this app.
    let class = wide(&format!("{identifier}-sic"));
    let title = wide(&format!("{identifier}-siw"));
    let window = unsafe { FindWindowW(class.as_ptr(), title.as_ptr()) };
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    if window.is_null() || pid == 0 {
        return Launch::Go;
    }
    let Some(process) = Owned::process(pid) else {
        return Launch::Go;
    };
    // That it answers is not enough. A thread that waits for its window to be
    // destroyed still does, so an instance that closed its window but never
    // ended would take our files and do nothing with them. One that shows no
    // window is starting or closing, and gets the time for either.
    let until = Instant::now() + patience;
    loop {
        if shows_main_window(pid) && answers(window) {
            return Launch::Go;
        }
        if process.ends_within(Duration::from_millis(100)) {
            return Launch::Go;
        }
        if Instant::now() >= until {
            break;
        }
    }
    if shows_main_window(pid) && !end_it() {
        return Launch::Stop;
    }
    // The app before its helpers: it must not see them go and act on that. The
    // helpers too, or our WebView2 would try to share theirs.
    let mut all = vec![pid];
    all.extend(webview_processes(pid));
    end_and_wait(all);
    Launch::Go
}

/// Ends those of WebView2's processes behind this app that are frozen, whatever
/// they do, and tells whether there were any. The page process owns no window,
/// so `Guard` cannot see it. This looks through every thread on the machine:
/// only for when something is known to be wrong.
pub fn end_frozen_helpers() -> bool {
    end_frozen(&webview_processes(std::process::id()))
}

fn end_frozen(pids: &[u32]) -> bool {
    let suspects = frozen(pids);
    if suspects.is_empty() {
        return false;
    }
    // a crash snapshot that works is over by the second look
    std::thread::sleep(Duration::from_secs(1));
    let frozen = frozen(&suspects);
    for pid in &frozen {
        end(*pid);
    }
    !frozen.is_empty()
}

/// Those of `pids` that have every thread suspended.
fn frozen(pids: &[u32]) -> Vec<u32> {
    let all = threads();
    let is_frozen = |pid: &u32| {
        let mut own = all.iter().filter(|(_, owner)| owner == pid).peekable();
        own.peek().is_some() && own.all(|(thread, _)| is_suspended(*thread))
    };
    pids.iter().copied().filter(is_frozen).collect()
}

/// A process started by ours that owns a window inside `root` and has the
/// thread behind that window suspended.
fn frozen_child_process(root: HWND) -> Option<u32> {
    let us = std::process::id();
    let mut owner = 0;
    unsafe { GetWindowThreadProcessId(root, &mut owner) };
    if owner != us {
        // our window is gone, and its handle may name someone else's by now
        return None;
    }
    let mut inside: Vec<HWND> = Vec::new();
    unsafe { EnumChildWindows(root, Some(collect), &raw mut inside as LPARAM) };
    inside.into_iter().find_map(|window| {
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(window, &mut pid) };
        let frozen = pid != 0 && pid != us && is_suspended(thread);
        (frozen && descendants(us, |_| true).contains(&pid)).then_some(pid)
    })
}

unsafe extern "system" fn collect(window: HWND, list: LPARAM) -> windows_sys::core::BOOL {
    unsafe { (*(list as *mut Vec<HWND>)).push(window) };
    1
}

fn is_suspended(thread: u32) -> bool {
    let Some(thread) = Owned::new(unsafe { OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, thread) })
    else {
        return false;
    };
    let mut count = 0u32;
    let status = unsafe {
        let size = std::mem::size_of::<u32>() as u32;
        let out = &raw mut count as *mut _;
        NtQueryInformationThread(thread.0, ThreadSuspendCount, out, size, std::ptr::null_mut())
    };
    status >= 0 && count > 0
}

/// Whether the thread behind `window` works through its messages.
fn answers(window: HWND) -> bool {
    let mut result = 0;
    unsafe {
        SendMessageTimeoutW(window, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, 500, &mut result) != 0
            && IsHungAppWindow(window) == 0
    }
}

fn shows_main_window(pid: u32) -> bool {
    let mut all: Vec<HWND> = Vec::new();
    unsafe { EnumWindows(Some(collect), &raw mut all as LPARAM) };
    all.into_iter().any(|window| {
        let mut owner = 0;
        let mut class = [0u16; 32];
        unsafe {
            GetWindowThreadProcessId(window, &mut owner);
            let n = GetClassNameW(window, class.as_mut_ptr(), class.len() as i32);
            owner == pid
                && IsWindowVisible(window) != 0
                && String::from_utf16_lossy(&class[..n.max(0) as usize]) == "Tauri Window"
        }
    })
}

/// WebView2's processes behind the app `root`. Only those: the browser that a
/// link was opened in may be a child of the app too.
fn webview_processes(root: u32) -> Vec<u32> {
    descendants(root, |name| name.eq_ignore_ascii_case("msedgewebview2.exe"))
}

/// Processes started by `root`, directly or through each other, as long as
/// `accept` takes each of them by its file name.
fn descendants(root: u32, accept: impl Fn(&str) -> bool) -> Vec<u32> {
    let all = processes();
    let mut found = vec![root];
    let mut next = 0;
    while next < found.len() {
        let parent = found[next];
        for (pid, started_by, name) in &all {
            // an id can be used again, but a child is never older than its parent
            if *started_by == parent
                && !found.contains(pid)
                && accept(name)
                && start_time(*pid) >= start_time(parent)
            {
                found.push(*pid);
            }
        }
        next += 1;
    }
    found.split_off(1)
}

/// (id, id of the process that started it, file name) of every process.
fn processes() -> Vec<(u32, u32, String)> {
    let mut out = Vec::new();
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    let Some(snapshot) = Owned::new(snapshot) else {
        return out;
    };
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while more != 0 {
        let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(0);
        let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
        out.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
        more = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    out
}

/// (id, id of the process it belongs to) of every thread.
fn threads() -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    let Some(snapshot) = Owned::new(snapshot) else {
        return out;
    };
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut more = unsafe { Thread32First(snapshot.0, &mut entry) };
    while more != 0 {
        out.push((entry.th32ThreadID, entry.th32OwnerProcessID));
        more = unsafe { Thread32Next(snapshot.0, &mut entry) };
    }
    out
}

fn start_time(pid: u32) -> Option<u64> {
    let process = Owned::process(pid)?;
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut start, mut a, mut b, mut c) = (zero, zero, zero, zero);
    let ok = unsafe { GetProcessTimes(process.0, &mut start, &mut a, &mut b, &mut c) };
    (ok != 0).then_some((start.dwHighDateTime as u64) << 32 | start.dwLowDateTime as u64)
}

/// Ends a process, without waiting for it to be gone.
fn end(pid: u32) -> Option<Owned> {
    let access = PROCESS_TERMINATE | PROCESS_SYNCHRONIZE;
    let process = Owned::new(unsafe { OpenProcess(access, 0, pid) })?;
    unsafe { TerminateProcess(process.0, 1) };
    Some(process)
}

/// Ends processes in the given order, then waits until they are gone.
fn end_and_wait(pids: Vec<u32>) {
    let ending: Vec<Owned> = pids.into_iter().filter_map(end).collect();
    let until = Instant::now() + Duration::from_secs(5);
    for process in ending {
        process.ends_within(until.saturating_duration_since(Instant::now()));
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// A handle that is closed when it goes out of scope.
struct Owned(HANDLE);

impl Owned {
    fn new(handle: HANDLE) -> Option<Self> {
        (!handle.is_null() && handle != INVALID_HANDLE_VALUE).then_some(Owned(handle))
    }

    fn process(pid: u32) -> Option<Self> {
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        Self::new(unsafe { OpenProcess(access, 0, pid) })
    }

    fn ends_within(&self, limit: Duration) -> bool {
        let done = windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        unsafe { WaitForSingleObject(self.0, limit.as_millis() as u32) == done }
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, ExitStatus, Stdio};
    use std::sync::mpsc;

    const SECOND: Duration = Duration::from_secs(1);

    /// A tiny window; `parent` 0 makes it top level.
    fn make_window(class: &str, title: &str, style: u32, parent: isize) -> isize {
        unsafe extern "system" fn proc(h: HWND, m: u32, w: usize, l: isize) -> isize {
            unsafe { DefWindowProcW(h, m, w, l) }
        }
        let class = wide(class);
        let title = wide(title);
        unsafe {
            let mut wc: WNDCLASSW = std::mem::zeroed();
            wc.lpfnWndProc = Some(proc);
            wc.lpszClassName = class.as_ptr();
            RegisterClassW(&wc);
            let none = std::ptr::null_mut();
            let ex = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            CreateWindowExW(
                ex, class.as_ptr(), title.as_ptr(), style, 0, 0, 1, 1, parent as _, none, none, std::ptr::null(),
            ) as isize
        }
    }

    /// Answers this thread's messages until `done` or the time is up.
    fn pump(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
        let end = Instant::now() + limit;
        loop {
            unsafe {
                let mut m: MSG = std::mem::zeroed();
                while PeekMessageW(&mut m, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    DispatchMessageW(&m);
                }
            }
            if done() {
                return true;
            }
            if Instant::now() > end {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Not a test: the body of a helper process, started by re-running this test
    /// binary. MDR_STUCK_HELPER says which part it plays.
    #[test]
    #[ignore = "body of a helper process, started by the other tests"]
    fn helper_process() {
        let Ok(part) = std::env::var("MDR_STUCK_HELPER") else {
            return;
        };
        let words: Vec<&str> = part.split(' ').collect();
        match words[0] {
            // the GPU process: owns a window inside a window of another process
            "child" => {
                make_window("mdr-test-child", "", WS_CHILD, words[1].parse().unwrap());
                println!("ready");
                pump(SECOND * 60, || false);
            }
            // the app: its GPU process gets frozen, then `words[1]` happens
            "app" => {
                let root = make_window("mdr-test-main", "", WS_POPUP, 0);
                let mut gpu = Helper::start(&format!("child {root}"));
                let patience = if words[1] == "on-demand" { SECOND * 60 } else { Duration::from_millis(300) };
                let guard = Guard::new(root as _, patience);
                println!("ready");
                match words[1] {
                    // left running: nothing may be ended
                    "healthy" => assert!(!pump(SECOND * 2, || !gpu.alive()), "ended a running process"),
                    // the window stays open: the frozen process must go
                    "open" => {
                        gpu.freeze();
                        assert!(pump(SECOND * 3, || !gpu.alive()), "still frozen");
                    }
                    // the window closes: destroying it must not hang
                    "closing" => {
                        gpu.freeze();
                        guard.closing(SECOND * 20);
                        unsafe { DestroyWindow(root as _) };
                    }
                    // checked only when something looks wrong
                    "on-demand" => {
                        let mut other = Helper::start(&format!("child {root}"));
                        assert!(!end_frozen(&[gpu.0.id(), other.0.id()]), "ended a running one");
                        gpu.freeze();
                        assert!(end_frozen(&[gpu.0.id(), other.0.id()]));
                        assert!(pump(SECOND * 2, || !gpu.alive()) && other.alive());
                    }
                    // something else blocks the way out
                    "blocked" => {
                        guard.closing(Duration::from_millis(500));
                        std::thread::sleep(SECOND * 60);
                    }
                    other => panic!("unknown case {other}"),
                }
                drop(gpu);
                std::process::exit(7);
            }
            // a running instance: its single-instance window and its main window
            "instance" => {
                make_window(&format!("{}-sic", words[1]), &format!("{}-siw", words[1]), WS_POPUP, 0);
                let shown = if words[2] == "shown" { WS_VISIBLE } else { 0 };
                let main = make_window("Tauri Window", "doc", WS_POPUP | shown, 0);
                println!("ready");
                if words[2] == "soon" {
                    pump(Duration::from_millis(600), || false);
                    unsafe { ShowWindow(main as _, SW_SHOWNOACTIVATE) };
                }
                if words[3] == "answering" {
                    pump(SECOND * 60, || false);
                } else {
                    std::thread::sleep(SECOND * 60);
                }
            }
            other => panic!("unknown part {other}"),
        }
    }

    struct Helper(Child);

    impl Helper {
        /// Starts a helper and answers messages until it is ready: creating a
        /// child window needs the thread of the parent window to answer.
        fn start(part: &str) -> Self {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "stuck::tests::helper_process", "--ignored", "--nocapture"])
                .env("MDR_STUCK_HELPER", part)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let out = BufReader::new(child.stdout.take().unwrap());
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                for line in out.lines().map_while(Result::ok) {
                    if line.contains("ready") {
                        let _ = tx.send(());
                    }
                }
            });
            let helper = Helper(child);
            assert!(pump(SECOND * 10, || rx.try_recv().is_ok()), "helper not ready");
            helper
        }

        /// What a crash handler leaves behind when it dies in the middle.
        fn freeze(&self) {
            for (thread, owner) in threads() {
                if owner == self.0.id() {
                    let thread = Owned(unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, thread) });
                    unsafe { SuspendThread(thread.0) };
                }
            }
        }

        fn alive(&mut self) -> bool {
            self.0.try_wait().unwrap().is_none()
        }

        fn ended(&mut self, limit: Duration) -> Option<ExitStatus> {
            pump(limit, || !self.alive());
            self.0.try_wait().unwrap()
        }
    }

    impl Drop for Helper {
        fn drop(&mut self) {
            // its own helpers too: a frozen one would outlive it, and keep the
            // output of this test run open
            let mut all = vec![self.0.id()];
            all.extend(descendants(self.0.id(), |_| true));
            end_and_wait(all);
            let _ = self.0.wait();
        }
    }

    fn unique(name: &str) -> String {
        format!("mdr-test-{name}-{}", std::process::id())
    }

    /// The app part ends with code 7 when it got all the way through by itself.
    fn app(case: &str, limit: Duration) -> Option<i32> {
        Helper::start(&format!("app {case}")).ended(limit).and_then(|s| s.code())
    }

    #[test]
    fn a_running_gpu_process_is_left_alone() {
        assert_eq!(app("healthy", SECOND * 6), Some(7));
    }

    #[test]
    fn a_frozen_gpu_process_is_ended_so_it_can_be_replaced() {
        assert_eq!(app("open", SECOND * 6), Some(7));
    }

    /// The hang of 2026-12-22 in miniature.
    #[test]
    fn closing_does_not_wait_for_a_frozen_gpu_process() {
        assert_eq!(app("closing", SECOND * 6), Some(7));
    }

    #[test]
    fn a_blocked_close_still_ends_the_process() {
        // ended from outside its main thread, so not with the code of a normal end
        assert_eq!(app("blocked", SECOND * 6), Some(1));
    }

    #[test]
    fn a_launch_leaves_an_answering_instance_alone() {
        let id = unique("answering");
        let mut other = Helper::start(&format!("instance {id} shown answering"));
        let launch = clear_stuck_instance(&id, Duration::from_millis(500), || panic!("asked"));
        assert_eq!(launch, Launch::Go);
        assert!(other.alive());
    }

    #[test]
    fn a_launch_ends_a_stuck_instance_whose_window_is_already_closed() {
        let id = unique("closed");
        let mut other = Helper::start(&format!("instance {id} hidden stuck"));
        let launch = clear_stuck_instance(&id, Duration::from_millis(500), || panic!("asked"));
        assert_eq!(launch, Launch::Go);
        assert!(!other.alive());
    }

    /// What the user's launches ran into on 2026-12-22: a thread that waits for a
    /// window to be destroyed still answers messages sent to its other windows.
    #[test]
    fn a_launch_ends_an_instance_that_answers_but_has_closed_its_window() {
        let id = unique("closed-answering");
        let mut other = Helper::start(&format!("instance {id} hidden answering"));
        let launch = clear_stuck_instance(&id, Duration::from_millis(500), || panic!("asked"));
        assert_eq!(launch, Launch::Go);
        assert!(!other.alive());
    }

    #[test]
    fn a_launch_waits_for_an_instance_that_is_still_starting() {
        let id = unique("starting");
        let mut other = Helper::start(&format!("instance {id} soon answering"));
        let launch = clear_stuck_instance(&id, SECOND * 5, || panic!("asked"));
        assert_eq!(launch, Launch::Go);
        assert!(other.alive());
    }

    #[test]
    fn frozen_helpers_are_ended_on_demand_and_running_ones_are_not() {
        assert_eq!(app("on-demand", SECOND * 8), Some(7));
    }

    #[test]
    fn a_launch_asks_before_ending_a_stuck_instance_with_a_window() {
        let id = unique("shown");
        let mut other = Helper::start(&format!("instance {id} shown stuck"));
        assert_eq!(clear_stuck_instance(&id, Duration::from_millis(500), || false), Launch::Stop);
        assert!(other.alive(), "ended although the user said no");
        assert_eq!(clear_stuck_instance(&id, Duration::from_millis(500), || true), Launch::Go);
        assert!(!other.alive());
    }

    #[test]
    fn a_launch_with_nothing_running_just_starts() {
        let t = Instant::now();
        assert_eq!(clear_stuck_instance(&unique("none"), SECOND * 5, || panic!("asked")), Launch::Go);
        assert!(t.elapsed() < Duration::from_millis(200));
    }
}
