use crate::files;
use notify::event::{EventKind, ModifyKind};
use notify::RecursiveMode;
use notify_debouncer_full::{new_debouncer_opt, Config, DebounceEventResult, Debouncer, NoCache};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long to wait before a folder that cannot be watched is tried again:
/// this at first, then twice as long each time, up to the second value.
const RETRY_FIRST: Duration = Duration::from_millis(250);
const RETRY_LAST: Duration = Duration::from_secs(2);
/// A watch that breaks sooner than this counts as another failed try: some
/// drives accept every watch and then answer it with an error.
const HELD: Duration = Duration::from_secs(10);

/// The default cache of file ids opens every file of a folder when the folder
/// is registered; over a network that takes seconds. It only pairs the two
/// halves of a rename, and nobody here needs that.
type FolderDebouncer = Debouncer<notify::RecommendedWatcher, NoCache>;

struct Folder {
    /// The path it was first given with. The library tells paths apart by
    /// letter case, so it has to get this one every time.
    path: PathBuf,
    /// calls of `watch` without their `unwatch`
    users: usize,
    /// when to register it again; None while it is watched
    due: Option<Instant>,
    /// how long to wait the next time it fails or breaks
    pause: Duration,
    /// when it was registered last
    since: Instant,
}

impl Folder {
    fn retry_later(&mut self) {
        self.due = Some(Instant::now() + self.pause);
        self.pause = (self.pause * 2).min(RETRY_LAST);
    }
}

/// The watched folders. They live on a thread of their own, since each of
/// these calls can wait for a drive.
pub struct Folders {
    debouncer: FolderDebouncer,
    /// norm(path) -> folder
    folders: HashMap<String, Folder>,
    /// the keys of `folders`, for the callback of the library
    keys: Arc<Mutex<HashSet<String>>>,
    on_touched: Arc<dyn Fn(HashSet<String>) + Send + Sync>,
}

impl Folders {
    /// Whether the folder is watched now. If not, it is tried again and
    /// reported as soon as it is.
    pub fn watch(&mut self, dir: &Path) -> bool {
        let key = norm(dir);
        if let Some(folder) = self.folders.get_mut(&key) {
            folder.users += 1;
            return folder.due.is_none();
        }
        let folder = Folder {
            path: dir.to_path_buf(),
            users: 1,
            due: None,
            pause: RETRY_FIRST,
            since: Instant::now(),
        };
        self.keys.lock().unwrap().insert(key.clone());
        self.folders.insert(key.clone(), folder);
        self.register(&key)
    }

    pub fn unwatch(&mut self, dir: &Path) {
        let key = norm(dir);
        let Some(folder) = self.folders.get_mut(&key) else {
            return;
        };
        folder.users -= 1;
        if folder.users == 0 {
            // fails when the system has dropped the watch already
            let _ = self.debouncer.unwatch(&folder.path);
            self.folders.remove(&key);
            self.keys.lock().unwrap().remove(&key);
        }
    }

    /// Has a watched folder registered again and reported.
    pub fn renew(&mut self, dir: &Path) {
        if let Some(folder) = self.folders.get_mut(&norm(dir)) {
            folder.due = Some(Instant::now());
        }
    }

    pub fn report(&self, key: String) {
        (self.on_touched)(HashSet::from([key]));
    }

    /// Notes that the system has dropped the watches of these folders.
    fn lose(&mut self, keys: &HashSet<String>) {
        for key in keys {
            match self.folders.get_mut(key) {
                Some(folder) if folder.due.is_none() => {
                    if folder.since.elapsed() < HELD {
                        folder.retry_later();
                    } else {
                        folder.pause = RETRY_FIRST;
                        folder.due = Some(Instant::now());
                    }
                }
                _ => {}
            }
        }
    }

    fn register(&mut self, key: &str) -> bool {
        let Some(folder) = self.folders.get_mut(key) else {
            return false;
        };
        // asked first, as the library would watch a file of that name too
        let watched = folder.path.is_dir()
            && self.debouncer.watch(&folder.path, RecursiveMode::NonRecursive).is_ok();
        if watched {
            folder.due = None;
            folder.since = Instant::now();
        } else {
            folder.retry_later();
        }
        watched
    }

    /// Works through the jobs in their order. While there are none, folders
    /// that are due are registered again, one at a time.
    fn run(mut self, jobs: mpsc::Receiver<Job>) {
        loop {
            let due = self.folders.iter().filter_map(|(key, f)| Some((f.due?, key.clone()))).min();
            let job = match &due {
                Some((at, _)) => jobs.recv_timeout(at.saturating_duration_since(Instant::now())),
                None => jobs.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match job {
                Ok(Job::Call(call)) => call(&mut self),
                Ok(Job::Close) | Err(RecvTimeoutError::Disconnected) => return,
                // what happened in the folder meanwhile is unknown, so all of
                // it is reported
                Err(RecvTimeoutError::Timeout) => {
                    if let Some((_, key)) = due
                        && self.register(&key)
                    {
                        self.report(key);
                    }
                }
            }
        }
    }
}

enum Job {
    Call(Box<dyn FnOnce(&mut Folders) + Send>),
    Close,
}

/// Watches folders, not their subfolders. The system drops a watch when its
/// folder is deleted or the connection to its drive breaks, and a renamed
/// folder takes its watch along. Such a folder is registered again as soon as
/// it is back.
///
/// `on_touched` gets the normalized paths a batch of events was about. The
/// path of a watched folder stands for everything in it. It is called on two
/// threads: the library's, and the one all calls are carried out on. The calls
/// themselves return at once, and so does dropping the watcher.
pub struct FolderWatcher {
    jobs: mpsc::Sender<Job>,
}

impl FolderWatcher {
    pub fn new<F>(debounce: Duration, on_touched: F) -> notify::Result<Self>
    where
        F: Fn(HashSet<String>) + Send + Sync + 'static,
    {
        let (jobs, queue) = mpsc::channel();
        let on_touched = Arc::new(on_touched);
        let keys = Arc::new(Mutex::new(HashSet::new()));
        let debouncer = {
            let (jobs, keys, on_touched) = (jobs.clone(), keys.clone(), on_touched.clone());
            new_debouncer_opt(
                Config::default().with_timeout(debounce),
                move |res: DebounceEventResult| {
                    let (touched, lost) = sort_out(res, &keys.lock().unwrap());
                    if !lost.is_empty() {
                        let _ = jobs.send(Job::Call(Box::new(move |folders| folders.lose(&lost))));
                    }
                    if !touched.is_empty() {
                        on_touched(touched);
                    }
                },
                NoCache::new(),
            )?
        };
        let folders = Folders { debouncer, folders: HashMap::new(), keys, on_touched };
        std::thread::Builder::new()
            .name("folder watch".to_string())
            .spawn(move || folders.run(queue))?;
        Ok(Self { jobs })
    }

    pub fn call(&self, call: impl FnOnce(&mut Folders) + Send + 'static) {
        let _ = self.jobs.send(Job::Call(Box::new(call)));
    }

    pub fn watch(&self, dir: &Path) {
        let dir = dir.to_path_buf();
        self.call(move |folders| {
            folders.watch(&dir);
        });
    }
}

impl Drop for FolderWatcher {
    fn drop(&mut self) {
        let _ = self.jobs.send(Job::Close);
    }
}

/// What a batch of events was about, and which of the watched folders have
/// lost their watch.
fn sort_out(
    res: DebounceEventResult,
    folders: &HashSet<String>,
) -> (HashSet<String>, HashSet<String>) {
    let (mut touched, mut lost) = (HashSet::new(), HashSet::new());
    match res {
        Ok(events) => {
            for ev in &events {
                // events were dropped, and nobody knows which
                if ev.need_rescan() {
                    touched.extend(folders.iter().cloned());
                }
                for key in ev.paths.iter().map(|p| norm(p)) {
                    if folders.contains(&key) {
                        match ev.kind {
                            EventKind::Modify(ModifyKind::Name(_)) => {}
                            // the watch on the parent folder tells that
                            // something happened in this one; its own
                            // watch tells what
                            EventKind::Modify(_) => continue,
                            _ => {}
                        }
                        lost.insert(key.clone());
                    }
                    touched.insert(key);
                }
            }
        }
        // Nothing is reported yet: the folder is as soon as it is watched again.
        Err(errors) => {
            for e in &errors {
                if e.paths.is_empty() {
                    lost.extend(folders.iter().cloned());
                }
                lost.extend(e.paths.iter().map(|p| norm(p)).filter(|k| folders.contains(k)));
            }
        }
    }
    (touched, lost)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Modified,
    Removed,
}

#[derive(Clone)]
struct WatchedFile {
    /// Canonical path used for filesystem checks and event matching.
    canonical: PathBuf,
    /// The paths passed to `watch` that lead to this file, reported back in
    /// events. A link and its target, or a file seen through a junction, are
    /// separate documents in the app.
    displays: Vec<PathBuf>,
}

impl WatchedFile {
    fn parent(&self) -> &Path {
        self.canonical.parent().unwrap_or(&self.canonical)
    }
}

#[derive(Default)]
struct Watched {
    /// norm(canonical path) -> entry
    files: HashMap<String, WatchedFile>,
    /// norm(path as passed to `watch`) -> its key in `files`. A deleted file
    /// can no longer be canonicalized, so `unwatch` looks the key up here.
    by_given: HashMap<String, String>,
}

/// Watches individual files by watching their parent directory non-recursively
/// and matching event paths by file name. That survives editors that save via
/// temp-file + rename, which replaces the watched file object. Events are
/// debounced (200 ms); after a batch, each touched file reports `modified` if
/// it exists on disk and `removed` if it does not.
pub struct FileWatcher {
    folders: FolderWatcher,
    watched: Arc<Mutex<Watched>>,
}

impl FileWatcher {
    pub fn new<F>(on_change: F) -> notify::Result<Self>
    where
        F: Fn(PathBuf, ChangeKind) + Send + Sync + 'static,
    {
        let watched = Arc::new(Mutex::new(Watched::default()));
        let w = watched.clone();
        // Two threads report. One at a time, or an outdated "removed" could
        // come after the "modified" of a file that is back.
        let reporting = Mutex::new(());
        let folders = FolderWatcher::new(Duration::from_millis(200), move |touched| {
            let _one_at_a_time = reporting.lock().unwrap();
            let (mut affected, others): (Vec<WatchedFile>, Vec<WatchedFile>) = {
                let guard = w.lock().unwrap();
                guard.files.values().cloned().partition(|f| {
                    touched.contains(&norm(&f.canonical)) || touched.contains(&norm(f.parent()))
                })
            };
            affected.extend(other_names(&affected, others));
            for f in affected {
                let kind = if f.canonical.exists() {
                    ChangeKind::Modified
                } else {
                    ChangeKind::Removed
                };
                for display in f.displays {
                    on_change(display, kind);
                }
            }
        })?;
        Ok(Self { folders, watched })
    }

    /// The file is reported once as soon as it is watched: it may have changed
    /// since the caller read it. Watching a path again follows a link anew and
    /// registers the folder again: the caller has seen a change that was not
    /// reported, so something else may have taken the old place.
    pub fn watch(&self, path: &Path) {
        let (watched, path) = (self.watched.clone(), path.to_path_buf());
        self.folders.call(move |folders| watch_file(&watched, folders, &path));
    }

    pub fn unwatch(&self, path: &Path) {
        let (watched, path) = (self.watched.clone(), path.to_path_buf());
        self.folders.call(move |folders| unwatch_file(&watched, folders, &path));
    }
}

fn watch_file(watched: &Mutex<Watched>, folders: &mut Folders, path: &Path) {
    let given = norm(path);
    let resolved = path.canonicalize();
    let known = {
        let w = watched.lock().unwrap();
        let key = w.by_given.get(&given);
        key.and_then(|key| Some((key.clone(), w.files.get(key)?.parent().to_path_buf())))
    };
    if let Some((key, parent)) = known {
        // a path that leads nowhere now keeps its old place, or the return of
        // a deleted file would be missed
        if !resolved.as_ref().is_ok_and(|now| norm(now) != key) {
            return folders.renew(&parent);
        }
        unwatch_file(watched, folders, path);
    }
    let canonical = resolved.unwrap_or_else(|_| path.to_path_buf());
    let Some(parent) = canonical.parent().map(Path::to_path_buf) else {
        return;
    };
    let key = norm(&canonical);
    {
        let mut w = watched.lock().unwrap();
        w.by_given.insert(given, key.clone());
        let new = || WatchedFile { canonical, displays: Vec::new() };
        let file = w.files.entry(key.clone()).or_insert_with(new);
        file.displays.push(path.to_path_buf());
    }
    if folders.watch(&parent) {
        folders.report(key);
    }
}

fn unwatch_file(watched: &Mutex<Watched>, folders: &mut Folders, path: &Path) {
    let given = norm(path);
    let parent = {
        let mut guard = watched.lock().unwrap();
        let w = &mut *guard;
        let Some(key) = w.by_given.remove(&given) else {
            return;
        };
        let Some(file) = w.files.get_mut(&key) else {
            return;
        };
        file.displays.retain(|d| norm(d) != given);
        let parent = file.parent().to_path_buf();
        if file.displays.is_empty() {
            w.files.remove(&key);
        }
        parent
    };
    folders.unwatch(&parent);
}

/// Those of `others` that are hard links to one of `affected`: a write is only
/// reported for the name it went through.
fn other_names(affected: &[WatchedFile], others: Vec<WatchedFile>) -> Vec<WatchedFile> {
    if others.is_empty() {
        return others;
    }
    let linked: Vec<_> = affected
        .iter()
        .filter_map(|f| files::file_identity(&f.canonical).ok()?)
        .filter(|(_, links)| *links > 1)
        .collect();
    if linked.is_empty() {
        return Vec::new();
    }
    let is_linked = |f: &WatchedFile| {
        matches!(files::file_identity(&f.canonical), Ok(Some(id)) if linked.contains(&id))
    };
    others.into_iter().filter(is_linked).collect()
}

#[cfg(windows)]
fn norm(path: &Path) -> String {
    path.to_string_lossy().replace('/', "\\").to_lowercase()
}

#[cfg(not(windows))]
fn norm(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify_debouncer_full::DebouncedEvent;

    #[test]
    fn unwatch_after_the_file_is_gone_still_forgets_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("gone.md");
        std::fs::write(&file, "x").unwrap();
        let (watcher, rx) = reporting();
        watcher.watch(&file);
        expect(&rx, &file, ChangeKind::Modified, "registered");

        // the document is closed after its file was deleted
        std::fs::remove_file(&file).unwrap();
        watcher.unwatch(&file);

        let (tx, left) = mpsc::channel();
        watcher.folders.call(move |folders| tx.send(folders.folders.len()).unwrap());
        assert_eq!(left.recv().unwrap(), 0, "directory watch left behind");
        assert!(watcher.watched.lock().unwrap().files.is_empty(), "file entry left behind");
    }

    #[test]
    fn replace_via_rename_reports_modified_then_removed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("watched.md");
        std::fs::write(&file, "one").unwrap();

        let (watcher, rx) = reporting();
        watcher.watch(&file);
        expect(&rx, &file, ChangeKind::Modified, "registered");

        // simulate an atomic save by another tool: temp + rename over the file
        let tmp = dir.path().join("watched.md.tmp");
        std::fs::write(&tmp, "two").unwrap();
        std::fs::rename(&tmp, &file).unwrap();

        let (path, kind) = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("no watch event after rename-replace");
        assert_eq!(kind, ChangeKind::Modified);
        assert!(path.ends_with("watched.md"));

        std::fs::remove_file(&file).unwrap();
        let (_path, kind) = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("no watch event after delete");
        assert_eq!(kind, ChangeKind::Removed);
    }

    type Reports = mpsc::Receiver<(PathBuf, ChangeKind)>;

    fn reporting() -> (FileWatcher, Reports) {
        let (tx, rx) = mpsc::channel();
        let watcher = FileWatcher::new(move |p, kind| {
            let _ = tx.send((p, kind));
        })
        .unwrap();
        (watcher, rx)
    }

    /// Waits until `path` is reported as `kind`, whatever is reported before it.
    fn expect(rx: &Reports, path: &Path, kind: ChangeKind, what: &str) {
        let end = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let left = end.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left) {
                Ok((p, k)) if p == path && k == kind => return,
                Ok(_) => {}
                Err(_) => panic!("{what}: {kind:?} not reported for {}", path.display()),
            }
        }
    }

    /// A link to a folder that needs no special rights.
    fn junction(link: &Path, to: &Path) {
        let made = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .args([link, to])
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
    }

    /// Everything reported until it has been quiet for a second.
    fn settle(rx: &Reports) -> Vec<(PathBuf, ChangeKind)> {
        std::iter::from_fn(|| rx.recv_timeout(Duration::from_secs(1)).ok()).collect()
    }

    /// The same where a report must come, which can take long on a busy machine.
    fn reports(rx: &Reports) -> Vec<(PathBuf, ChangeKind)> {
        let first = rx.recv_timeout(Duration::from_secs(10)).ok();
        first.into_iter().chain(settle(rx)).collect()
    }

    #[test]
    fn a_folder_that_is_deleted_and_created_again_stays_watched() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("skill");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("SKILL.md");
        std::fs::write(&file, "one").unwrap();
        let (watcher, rx) = reporting();
        watcher.watch(&file);
        expect(&rx, &file, ChangeKind::Modified, "registered");

        std::fs::remove_dir_all(&dir).unwrap();
        expect(&rx, &file, ChangeKind::Removed, "folder deleted");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&file, "two").unwrap();
        expect(&rx, &file, ChangeKind::Modified, "folder created again");
        settle(&rx);
        std::fs::write(&file, "three").unwrap();
        expect(&rx, &file, ChangeKind::Modified, "edit after that");
    }

    #[test]
    fn watching_a_file_again_registers_the_folder_that_took_the_old_place() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("skill");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("SKILL.md");
        std::fs::write(&file, "one").unwrap();
        let (watcher, rx) = reporting();
        watcher.watch(&file);
        expect(&rx, &file, ChangeKind::Modified, "registered");

        // the old watch follows the renamed folder and says nothing
        std::fs::rename(&dir, root.path().join("old")).unwrap();
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&file, "two").unwrap();
        watcher.watch(&file);
        settle(&rx);
        std::fs::write(&file, "three").unwrap();
        expect(&rx, &file, ChangeKind::Modified, "edit in the new folder");

        // still one entry: closing the document once is enough
        watcher.unwatch(&file);
        settle(&rx);
        std::fs::write(&file, "four").unwrap();
        assert_eq!(settle(&rx), vec![]);
    }

    #[test]
    fn a_file_open_under_several_paths_is_reported_under_each() {
        let root = tempfile::tempdir().unwrap();
        let real = root.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = root.path().join("link");
        junction(&link, &real);
        let a = real.join("a.md");
        let through_link = link.join("a.md");
        let hard_link = root.path().join("b.md");
        std::fs::write(&a, "one").unwrap();
        std::fs::hard_link(&a, &hard_link).unwrap();
        let (watcher, rx) = reporting();
        for p in [&a, &through_link, &hard_link] {
            watcher.watch(p);
        }
        settle(&rx);

        let reported = || {
            let mut paths: Vec<PathBuf> = reports(&rx).into_iter().map(|(p, _)| p).collect();
            paths.sort();
            paths.dedup();
            paths
        };
        std::fs::write(&a, "two").unwrap();
        assert_eq!(reported(), vec![hard_link.clone(), through_link.clone(), a.clone()]);
        watcher.unwatch(&a);
        std::fs::write(&a, "three").unwrap();
        assert_eq!(reported(), vec![hard_link.clone(), through_link.clone()]);
        watcher.unwatch(&through_link);
        std::fs::write(&a, "four").unwrap();
        assert_eq!(settle(&rx), vec![], "nobody has that folder open");
    }

    #[test]
    fn a_broken_watch_and_lost_events_are_made_up_for() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.md");
        std::fs::write(&file, "one").unwrap();
        let (watcher, rx) = reporting();
        watcher.watch(&file);
        settle(&rx);
        let parent = file.canonicalize().unwrap().parent().unwrap().to_path_buf();
        let all = HashSet::from([norm(&parent)]);

        // what the system says when a network drive goes away; the real watch
        // is taken off too, as the library does
        let gone = notify::Error::generic("network name gone").add_path(parent.clone());
        let (touched, lost) = sort_out(Err(vec![gone]), &all);
        assert!(touched.is_empty());
        watcher.folders.call(move |folders| {
            folders.debouncer.unwatch(&parent).unwrap();
            folders.lose(&lost);
        });
        expect(&rx, &file, ChangeKind::Modified, "watched again");
        settle(&rx);
        std::fs::write(&file, "two").unwrap();
        expect(&rx, &file, ChangeKind::Modified, "edit after that");

        // too many changes at once: the system only says that there were some
        let rescan = notify::Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan);
        let rescan = DebouncedEvent::new(rescan, Instant::now());
        assert_eq!(sort_out(Ok(vec![rescan]), &all), (all.clone(), HashSet::new()));
    }

    #[test]
    fn a_file_is_reported_once_as_soon_as_it_is_watched() {
        let dir = tempfile::tempdir().unwrap();
        let [a, b, gone] = ["a.md", "b.md", "gone.md"].map(|name| dir.path().join(name));
        std::fs::write(&a, "x").unwrap();
        std::fs::write(&b, "x").unwrap();
        let (watcher, rx) = reporting();
        watcher.watch(&a);
        assert_eq!(reports(&rx), vec![(a, ChangeKind::Modified)]);
        // the second one in the same folder too, and one that is gone by now
        watcher.watch(&b);
        assert_eq!(reports(&rx), vec![(b, ChangeKind::Modified)]);
        watcher.watch(&gone);
        assert_eq!(reports(&rx), vec![(gone, ChangeKind::Removed)]);
    }

    #[test]
    fn a_link_that_leads_elsewhere_is_followed_when_watched_again() {
        let root = tempfile::tempdir().unwrap();
        let [one, two, link] = ["one", "two", "link"].map(|name| root.path().join(name));
        for dir in [&one, &two] {
            std::fs::create_dir(dir).unwrap();
            std::fs::write(dir.join("a.md"), "x").unwrap();
        }
        junction(&link, &one);
        let file = link.join("a.md");
        let (watcher, rx) = reporting();
        watcher.watch(&file);
        settle(&rx);

        std::fs::remove_dir(&link).unwrap();
        // leads nowhere for now: the old place counts until there is a new one
        watcher.watch(&file);
        settle(&rx);
        junction(&link, &two);
        watcher.watch(&file);
        expect(&rx, &file, ChangeKind::Modified, "registered in the new place");
        settle(&rx);
        std::fs::write(one.join("a.md"), "y").unwrap();
        assert_eq!(settle(&rx), vec![], "the old place is left alone");
        std::fs::write(two.join("a.md"), "y").unwrap();
        expect(&rx, &file, ChangeKind::Modified, "edit in the new place");
    }

    #[test]
    fn a_folder_renamed_in_letter_case_only_stays_one_folder() {
        let root = tempfile::tempdir().unwrap();
        let (old, new) = (root.path().join("Docs"), root.path().join("docs"));
        std::fs::create_dir(&old).unwrap();
        let (a, b) = (old.join("a.md"), new.join("b.md"));
        std::fs::write(&a, "x").unwrap();
        std::fs::write(&b, "x").unwrap();
        let (watcher, rx) = reporting();
        watcher.watch(&a);
        expect(&rx, &a, ChangeKind::Modified, "registered");
        std::fs::rename(&old, &new).unwrap();
        watcher.watch(&b);
        watcher.unwatch(&b);
        settle(&rx);

        std::fs::remove_dir_all(&new).unwrap();
        expect(&rx, &a, ChangeKind::Removed, "folder deleted");
        std::fs::create_dir(&new).unwrap();
        std::fs::write(&a, "back").unwrap();
        expect(&rx, &a, ChangeKind::Modified, "folder created again");

        // the library gets the path it knows, or its watch would stay
        watcher.unwatch(&a);
        let (tx, left) = mpsc::channel();
        watcher.folders.call(move |folders| {
            tx.send(folders.debouncer.watched_paths().unwrap().len()).unwrap();
        });
        assert_eq!(left.recv().unwrap(), 0);
    }

    #[test]
    fn a_watch_that_always_breaks_at_once_is_renewed_ever_more_slowly() {
        let root = tempfile::tempdir().unwrap();
        let [bad, good] = ["bad", "good"].map(|name| root.path().join(name).join("a.md"));
        let (watcher, rx) = reporting();
        for file in [&bad, &good] {
            std::fs::create_dir(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
            watcher.watch(file);
            expect(&rx, file, ChangeKind::Modified, "registered");
        }
        settle(&rx);
        let breaks = |file: &Path| {
            let folder = norm(file.canonicalize().unwrap().parent().unwrap());
            watcher.folders.call(move |folders| folders.lose(&HashSet::from([folder])));
        };

        let (mut bads, mut goods) = (0, 0);
        breaks(&bad);
        let end = Instant::now() + Duration::from_secs(4);
        while let Ok((file, _)) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
            if file == good {
                goods += 1;
                continue;
            }
            bads += 1;
            breaks(&bad);
            // another folder does not have to wait as long as this one
            if bads == 3 {
                breaks(&good);
            }
        }
        assert!((3..=5).contains(&bads), "{bads} reports in 4 s");
        assert_eq!(goods, 1);
    }

    #[test]
    fn calls_keep_their_order_and_do_not_wait_for_a_drive() {
        let dir = tempfile::tempdir().unwrap();
        let [open, closed] = ["open.md", "closed.md"].map(|name| dir.path().join(name));
        let (watcher, rx) = reporting();
        let (answer, drive) = mpsc::channel::<()>();
        let (_never, dead_drive) = mpsc::channel::<()>();
        let start = Instant::now();
        watcher.folders.call(move |_| {
            let _ = drive.recv_timeout(Duration::from_secs(20));
        });
        watcher.watch(&closed);
        watcher.unwatch(&closed);
        watcher.watch(&open);
        watcher.unwatch(&open);
        watcher.watch(&open);
        assert!(start.elapsed() < Duration::from_secs(5));
        answer.send(()).unwrap();
        expect(&rx, &open, ChangeKind::Removed, "registered");
        settle(&rx);
        std::fs::write(&closed, "x").unwrap();
        std::fs::write(&open, "x").unwrap();
        let reports = reports(&rx);
        assert!(!reports.is_empty() && reports.iter().all(|(p, _)| *p == open), "{reports:?}");

        // the app closes
        let start = Instant::now();
        watcher.folders.call(move |_| {
            let _ = dead_drive.recv_timeout(Duration::from_secs(20));
        });
        drop(watcher);
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
