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

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Wdk::System::Threading::{
    NtQueryInformationProcess, NtQueryInformationThread, ProcessCommandLineInformation,
    ThreadSuspendCount,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_SHARING_VIOLATION, FILETIME, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM,
    UNICODE_STRING,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const WEBVIEW: &str = "msedgewebview2.exe";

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
/// `starting`: up to which age one without a window is taken to be starting.
/// `end_it` is asked only while that instance still shows a window, since
/// ending it then loses what was not saved.
pub fn clear_stuck_instance(
    identifier: &str,
    patience: Duration,
    starting: Duration,
    end_it: impl FnOnce() -> bool,
) -> Launch {
    clear_instance(identifier, WEBVIEW, patience, starting, end_it)
}

fn clear_instance(
    identifier: &str,
    program: &str,
    patience: Duration,
    starting: Duration,
    end_it: impl FnOnce() -> bool,
) -> Launch {
    let Some((window, pid)) = instance_window(identifier) else {
        return Launch::Go;
    };
    let Some(process) = Owned::process(pid) else {
        return Launch::Go;
    };
    let helpers = || descendants(pid, |name| name.eq_ignore_ascii_case(program));
    // That it answers is not enough. A thread that waits for its window to be
    // destroyed still does, so an instance that closed its window but never
    // ended would take our files and do nothing with them. One that shows no
    // window is starting or closing, and gets the time for either.
    let mut until = Instant::now() + patience;
    let grown_up = Instant::now() + starting.saturating_sub(older_than_us(pid));
    loop {
        let shown = shows_main_window(pid);
        if shown && answers(window) {
            return Launch::Go;
        }
        if process.ends_within(Duration::from_millis(100)) {
            return Launch::Go;
        }
        if Instant::now() < until {
            continue;
        }
        // When memory is short, a start can take longer than that. What hangs
        // on its way out hangs on a frozen process.
        let is_starting = !shown && Instant::now() < grown_up && frozen_for_good(&helpers()).is_empty();
        if !is_starting {
            break;
        }
        until = Instant::now() + patience;
    }
    if shows_main_window(pid) && !end_it() {
        return Launch::Stop;
    }
    // The app before its helpers: it must not see them go and act on that. The
    // helpers too, or our WebView2 would try to share theirs.
    let mut all = vec![pid];
    all.extend(helpers());
    end_and_wait(all);
    Launch::Go
}

/// Ends what an earlier run of this app left of WebView2. When the app itself is
/// ended from outside while one of its WebView2 processes is frozen, the others
/// stay, waiting for that one. A new app is sent to them for its page and waits
/// as well, without a window to show for it. `folder`: WebView2's data folder.
/// `patience`: how long an app that is still there gets to finish closing. A
/// WebView2 that none of its processes holds up gets four times that, since it
/// may be writing what was set last.
pub fn clear_leftover_webview(identifier: &str, folder: &Path, patience: Duration) {
    clear_leftovers(identifier, folder, WEBVIEW, patience);
}

fn clear_leftovers(identifier: &str, folder: &Path, program: &str, patience: Duration) {
    let lock = folder.join("lockfile");
    let start = Instant::now();
    // normally it is gone before the first look
    let mut look = start + Duration::from_secs(1);
    while is_held(&lock) {
        // Not left over but in use. An app that starts at the same time as we
        // do has this window before it has a WebView2.
        if instance_window(identifier).is_some() {
            return;
        }
        if Instant::now() >= look {
            let left = processes_on(folder, program);
            if left.is_empty() || starter_runs(&left) {
                // Not left over either. The window of an app in another session,
                // as over SSH, cannot be found from here.
                if start.elapsed() >= patience {
                    return;
                }
            } else if start.elapsed() >= patience * 4 || !frozen_for_good(&left).is_empty() {
                end_and_wait(left);
                return;
            }
            look = Instant::now() + Duration::from_secs(1);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Whether the app that started WebView2 still runs. `pids`: all processes of
/// that WebView2, which start each other.
fn starter_runs(pids: &[u32]) -> bool {
    let from_outside = |(pid, parent, _): &(u32, u32, String)| {
        pids.contains(pid) && !pids.contains(parent)
    };
    processes().iter().filter(|p| from_outside(p)).any(|(pid, parent, _)| {
        let runs = Owned::process(*parent).is_some_and(|p| !p.ends_within(Duration::ZERO));
        // see descendants()
        runs && start_time(*parent) <= start_time(*pid)
    })
}

/// Whether a running WebView2 has this lock file open: it lets nobody else
/// write. A file that a power cut left behind can be opened.
fn is_held(lock: &Path) -> bool {
    let opened = std::fs::OpenOptions::new().write(true).open(lock);
    opened.is_err_and(|e| e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32))
}

/// Processes of `program` that have `folder` on their command line, as all of
/// WebView2's have.
fn processes_on(folder: &Path, program: &str) -> Vec<u32> {
    let folder = folder.to_string_lossy().to_lowercase();
    let on_folder = |pid: &u32| {
        command_line(*pid).is_some_and(|line| line.to_lowercase().contains(&folder))
    };
    let all = processes().into_iter();
    all.filter(|(_, _, name)| name.eq_ignore_ascii_case(program))
        .map(|(pid, _, _)| pid)
        .filter(on_folder)
        .collect()
}

fn command_line(pid: u32) -> Option<String> {
    let process = Owned::process(pid)?;
    // a UNICODE_STRING followed by its text, 64 KB at the most
    let mut buffer = vec![0u64; 8200];
    let size = (buffer.len() * 8) as u32;
    let mut used = 0;
    unsafe {
        let out = buffer.as_mut_ptr().cast();
        let what = ProcessCommandLineInformation;
        if NtQueryInformationProcess(process.0, what, out, size, &mut used) < 0 {
            return None;
        }
        let text = &*buffer.as_ptr().cast::<UNICODE_STRING>();
        let chars = std::slice::from_raw_parts(text.Buffer, text.Length as usize / 2);
        Some(String::from_utf16_lossy(chars))
    }
}

/// Ends those of WebView2's processes behind this app that are frozen, whatever
/// they do, and tells whether there were any. The page process owns no window,
/// so `Guard` cannot see it. This looks through every thread on the machine:
/// only for when something is known to be wrong.
pub fn end_frozen_helpers() -> bool {
    end_frozen(&webview_processes(std::process::id()))
}

fn end_frozen(pids: &[u32]) -> bool {
    let frozen = frozen_for_good(pids);
    for pid in &frozen {
        end(*pid);
    }
    !frozen.is_empty()
}

/// Those of `pids` that are frozen at a second look too: a crash snapshot that
/// works is over by then.
fn frozen_for_good(pids: &[u32]) -> Vec<u32> {
    let suspects = frozen(pids);
    if suspects.is_empty() {
        return suspects;
    }
    std::thread::sleep(Duration::from_secs(1));
    frozen(&suspects)
}

/// Those of `pids` that have their first thread suspended. Not every thread has
/// to be: Windows goes on adding some to a frozen process, for work that comes in.
fn frozen(pids: &[u32]) -> Vec<u32> {
    let all = threads();
    let is_frozen = |pid: &u32| {
        let own = all.iter().filter(|(_, owner)| owner == pid);
        let first = own.filter_map(|(thread, _)| Some((thread_start(*thread)?, *thread))).min();
        first.is_some_and(|(_, thread)| is_suspended(thread))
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

/// The hidden window that tauri-plugin-single-instance gives a running instance,
/// and its process. With our identifier in the names, its owner is this app.
fn instance_window(identifier: &str) -> Option<(HWND, u32)> {
    let class = wide(&format!("{identifier}-sic"));
    let title = wide(&format!("{identifier}-siw"));
    let mut pid = 0;
    let window = unsafe {
        let window = FindWindowW(class.as_ptr(), title.as_ptr());
        GetWindowThreadProcessId(window, &mut pid);
        window
    };
    (!window.is_null() && pid != 0).then_some((window, pid))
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
    descendants(root, |name| name.eq_ignore_ascii_case(WEBVIEW))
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
    times(|start, a, b, c| unsafe { GetProcessTimes(process.0, start, a, b, c) })
}

/// The first of the four times that `ask` gets from Windows.
fn times(ask: impl FnOnce(&mut FILETIME, &mut FILETIME, &mut FILETIME, &mut FILETIME) -> i32) -> Option<u64> {
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut start, mut a, mut b, mut c) = (zero, zero, zero, zero);
    let ok = ask(&mut start, &mut a, &mut b, &mut c);
    (ok != 0).then_some((start.dwHighDateTime as u64) << 32 | start.dwLowDateTime as u64)
}

fn thread_start(thread: u32) -> Option<u64> {
    let thread = Owned::new(unsafe { OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, thread) })?;
    times(|start, a, b, c| unsafe { GetThreadTimes(thread.0, start, a, b, c) })
}

/// How much longer than this process, which has just been started, `pid` runs.
fn older_than_us(pid: u32) -> Duration {
    let (Some(us), Some(it)) = (start_time(std::process::id()), start_time(pid)) else {
        return Duration::MAX;
    };
    // in steps of 100 ns
    Duration::from_nanos(us.saturating_sub(it).saturating_mul(100))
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
        // the newest thread, see freeze()
        std::thread::spawn(|| std::thread::sleep(SECOND * 60));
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
                        freeze(gpu.0.id());
                        assert!(pump(SECOND * 3, || !gpu.alive()), "still frozen");
                    }
                    // the window closes: destroying it must not hang
                    "closing" => {
                        freeze(gpu.0.id());
                        guard.closing(SECOND * 20);
                        unsafe { DestroyWindow(root as _) };
                    }
                    // checked only when something looks wrong
                    "on-demand" => {
                        let mut other = Helper::start(&format!("child {root}"));
                        assert!(!end_frozen(&[gpu.0.id(), other.0.id()]), "ended a running one");
                        freeze(gpu.0.id());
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
            // WebView2's browser process: keeps the lock file of its folder open;
            // the folder is also on its command line
            "browser" => {
                use std::os::windows::fs::OpenOptionsExt;
                let folder = std::env::var("MDR_STUCK_FOLDER").unwrap();
                let lock = std::fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .share_mode(1) // FILE_SHARE_READ
                    .custom_flags(0x0400_0000) // FILE_FLAG_DELETE_ON_CLOSE
                    .open(Path::new(&folder).join("lockfile"))
                    .unwrap();
                println!("ready");
                std::thread::sleep(Duration::from_millis(words[1].parse().unwrap()));
                std::fs::write(Path::new(&folder).join("closed"), "").unwrap();
                drop(lock);
                std::process::exit(7);
            }
            // an app that ends before its WebView2 does
            "gone" => {
                let folder = std::env::var("MDR_STUCK_FOLDER").unwrap();
                std::mem::forget(Helper::start_in(&words[1..].join(" "), Path::new(&folder)));
                println!("ready");
                std::process::exit(7);
            }
            // a running instance: its single-instance window and its main window
            "instance" => {
                make_window(&format!("{}-sic", words[1]), &format!("{}-siw", words[1]), WS_POPUP, 0);
                let shown = if words[2] == "shown" { WS_VISIBLE } else { 0 };
                let main = make_window("Tauri Window", "doc", WS_POPUP | shown, 0);
                let gpu = (words[2] == "frozen").then(|| Helper::start(&format!("child {main}")));
                if let Some(gpu) = &gpu {
                    freeze(gpu.0.id());
                }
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

    /// What a crash handler leaves behind when it dies in the middle. A thread
    /// that Windows has added since then runs: seen in WebView2's GPU process
    /// 3.6 s after it was frozen.
    fn freeze(pid: u32) {
        let mut own: Vec<u32> = threads().into_iter().filter(|(_, o)| *o == pid).map(|(t, _)| t).collect();
        own.sort_by_key(|thread| thread_start(*thread));
        own.pop();
        for thread in own {
            let thread = Owned(unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, thread) });
            unsafe { SuspendThread(thread.0) };
        }
    }

    struct Helper(Child);

    impl Helper {
        /// Starts a helper and answers messages until it is ready: creating a
        /// child window needs the thread of the parent window to answer.
        fn start(part: &str) -> Self {
            Self::start_in(part, Path::new("-"))
        }

        /// `folder` is passed on, and put on the command line as WebView2 does.
        fn start_in(part: &str, folder: &Path) -> Self {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "stuck::tests::helper_process", "--ignored", "--nocapture"])
                .arg(folder)
                .env("MDR_STUCK_HELPER", part)
                .env("MDR_STUCK_FOLDER", folder)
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

    /// A launch beside an instance that has been running for a while.
    fn launch(identifier: &str, end_it: impl FnOnce() -> bool) -> Launch {
        clear_stuck_instance(identifier, SECOND / 2, Duration::ZERO, end_it)
    }

    #[test]
    fn a_launch_leaves_an_answering_instance_alone() {
        let id = unique("answering");
        let mut other = Helper::start(&format!("instance {id} shown answering"));
        assert_eq!(launch(&id, || panic!("asked")), Launch::Go);
        assert!(other.alive());
    }

    #[test]
    fn a_launch_ends_a_stuck_instance_whose_window_is_already_closed() {
        let id = unique("closed");
        let mut other = Helper::start(&format!("instance {id} hidden stuck"));
        assert_eq!(launch(&id, || panic!("asked")), Launch::Go);
        assert!(!other.alive());
    }

    /// What the user's launches ran into on 2026-12-22: a thread that waits for a
    /// window to be destroyed still answers messages sent to its other windows.
    #[test]
    fn a_launch_ends_an_instance_that_answers_but_has_closed_its_window() {
        let id = unique("closed-answering");
        let mut other = Helper::start(&format!("instance {id} hidden answering"));
        assert_eq!(launch(&id, || panic!("asked")), Launch::Go);
        assert!(!other.alive());
    }

    /// Here it takes longer to start than a running one gets to answer.
    #[test]
    fn a_launch_waits_for_an_instance_that_is_still_starting() {
        let id = unique("starting");
        let mut other = Helper::start(&format!("instance {id} soon answering"));
        let launch = clear_stuck_instance(&id, SECOND / 10, SECOND * 30, || panic!("asked"));
        assert_eq!(launch, Launch::Go);
        assert!(other.alive());
    }

    #[test]
    fn a_new_instance_that_hangs_on_a_frozen_process_is_not_waited_for() {
        let id = unique("frozen");
        let mut other = Helper::start(&format!("instance {id} frozen answering"));
        let t = Instant::now();
        let ask = || panic!("asked");
        let launch = clear_instance(&id, &this_program(), SECOND / 2, SECOND * 30, ask);
        assert_eq!(launch, Launch::Go);
        assert!(!other.alive());
        assert!(t.elapsed() < SECOND * 3);
    }

    #[test]
    fn frozen_helpers_are_ended_on_demand_and_running_ones_are_not() {
        assert_eq!(app("on-demand", SECOND * 8), Some(7));
    }

    #[test]
    fn a_launch_asks_before_ending_a_stuck_instance_with_a_window() {
        let id = unique("shown");
        let mut other = Helper::start(&format!("instance {id} shown stuck"));
        assert_eq!(launch(&id, || false), Launch::Stop);
        assert!(other.alive(), "ended although the user said no");
        assert_eq!(launch(&id, || true), Launch::Go);
        assert!(!other.alive());
    }

    fn this_program() -> String {
        let exe = std::env::current_exe().unwrap();
        exe.file_name().unwrap().to_string_lossy().into_owned()
    }

    /// A browser process on `folder` that lives for `ms`, and its app, which has
    /// ended. When the app goes out of scope, it takes the browser process along.
    fn left_behind(folder: &Path, ms: u32) -> (Helper, u32) {
        let mut app = Helper::start_in(&format!("gone browser {ms}"), folder);
        assert!(app.ended(SECOND * 5).is_some());
        let left = processes_on(folder, &this_program());
        assert_eq!(left.len(), 1);
        (app, left[0])
    }

    /// The app was ended from outside while its GPU process was frozen: the
    /// browser process stays, and would keep a new app waiting for its page.
    #[test]
    fn a_launch_ends_a_frozen_webview_left_behind_by_an_ended_app() {
        let dir = tempfile::tempdir().unwrap();
        let (_app, left) = left_behind(dir.path(), 60_000);
        freeze(left);
        let other = tempfile::tempdir().unwrap();
        let mut unrelated = Helper::start_in("browser 60000", other.path());
        freeze(unrelated.0.id());
        let t = Instant::now();
        clear_leftovers(&unique("left"), dir.path(), &this_program(), SECOND * 10);
        assert!(!dir.path().join("lockfile").exists());
        assert!(t.elapsed() < SECOND * 4);
        assert!(unrelated.alive(), "ended the WebView2 of another program");
    }

    #[test]
    fn a_webview_that_is_slow_to_close_gets_the_time_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let (_app, _) = left_behind(dir.path(), 2500);
        clear_leftovers(&unique("slow"), dir.path(), &this_program(), SECOND);
        assert!(!dir.path().join("lockfile").exists(), "did not wait for it");
        assert!(dir.path().join("closed").exists(), "ended by force");
    }

    #[test]
    fn a_webview_that_never_closes_is_ended_at_last() {
        let dir = tempfile::tempdir().unwrap();
        let (_app, _) = left_behind(dir.path(), 60_000);
        clear_leftovers(&unique("never"), dir.path(), &this_program(), SECOND / 4);
        assert!(!dir.path().join("lockfile").exists());
    }

    /// An app that cannot be seen from here, as it runs in another session.
    #[test]
    fn a_webview_whose_app_still_runs_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let mut browser = Helper::start_in("browser 60000", dir.path());
        freeze(browser.0.id());
        clear_leftovers(&unique("unseen"), dir.path(), &this_program(), SECOND / 2);
        assert!(browser.alive());
    }

    #[test]
    fn the_webview_of_a_running_instance_is_left_alone() {
        let id = unique("running");
        let dir = tempfile::tempdir().unwrap();
        let mut instance = Helper::start(&format!("instance {id} shown answering"));
        let mut browser = Helper::start_in("browser 60000", dir.path());
        let t = Instant::now();
        clear_leftovers(&id, dir.path(), &this_program(), SECOND * 2);
        assert!(t.elapsed() < SECOND, "waited for a running instance");
        assert!(browser.alive() && instance.alive());
    }

    #[test]
    fn a_lock_file_that_nobody_holds_does_not_delay_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let t = Instant::now();
        clear_leftovers(&unique("none"), dir.path(), &this_program(), SECOND * 3);
        // what a power cut leaves
        std::fs::write(dir.path().join("lockfile"), "").unwrap();
        clear_leftovers(&unique("stale"), dir.path(), &this_program(), SECOND * 3);
        assert!(t.elapsed() < SECOND / 2);
    }

    #[test]
    fn a_launch_with_nothing_running_just_starts() {
        let t = Instant::now();
        assert_eq!(launch(&unique("none"), || panic!("asked")), Launch::Go);
        assert!(t.elapsed() < Duration::from_millis(200));
    }
}
