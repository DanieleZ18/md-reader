use notify::RecursiveMode;
use notify_debouncer_full::{new_debouncer, DebounceEventResult, Debouncer, RecommendedCache};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Modified,
    Removed,
}

#[derive(Clone)]
struct WatchedFile {
    /// Canonical path used for filesystem checks and event matching.
    canonical: PathBuf,
    /// Path as passed to `watch`, reported back in events.
    display: PathBuf,
}

struct Watched {
    /// norm(canonical path) -> entry
    files: HashMap<String, WatchedFile>,
    /// norm(path as passed to `watch`) -> its key in `files`. A deleted file
    /// can no longer be canonicalized, so `unwatch` looks the key up here.
    by_given: HashMap<String, String>,
    /// parent dir -> number of watched files inside
    dirs: HashMap<PathBuf, usize>,
}

/// Watches individual files by watching their parent directory non-recursively
/// and matching event paths by file name. That survives editors that save via
/// temp-file + rename, which replaces the watched file object. Events are
/// debounced (200 ms); after a batch, each touched file reports `modified` if
/// it exists on disk and `removed` if it does not.
pub struct FileWatcher {
    debouncer: Debouncer<notify::RecommendedWatcher, RecommendedCache>,
    watched: Arc<Mutex<Watched>>,
}

impl FileWatcher {
    pub fn new<F>(on_change: F) -> notify::Result<Self>
    where
        F: Fn(PathBuf, ChangeKind) + Send + Sync + 'static,
    {
        let watched = Arc::new(Mutex::new(Watched {
            files: HashMap::new(),
            by_given: HashMap::new(),
            dirs: HashMap::new(),
        }));
        let w = watched.clone();
        let debouncer = new_debouncer(
            Duration::from_millis(200),
            None,
            move |res: DebounceEventResult| {
                let Ok(events) = res else { return };
                let affected: Vec<WatchedFile> = {
                    let guard = w.lock().unwrap();
                    let mut keys = HashSet::new();
                    for ev in &events {
                        for p in &ev.paths {
                            keys.insert(norm(p));
                        }
                    }
                    keys.into_iter()
                        .filter_map(|k| guard.files.get(&k).cloned())
                        .collect()
                };
                for f in affected {
                    let kind = if f.canonical.exists() {
                        ChangeKind::Modified
                    } else {
                        ChangeKind::Removed
                    };
                    on_change(f.display, kind);
                }
            },
        )?;
        Ok(Self {
            debouncer,
            watched,
        })
    }

    pub fn watch(&mut self, path: &Path) -> notify::Result<()> {
        let canonical = path
            .canonicalize()
            .unwrap_or_else(|_| path.to_path_buf());
        let Some(parent) = canonical.parent().map(|p| p.to_path_buf()) else {
            return Err(notify::Error::generic("path has no parent directory"));
        };
        let mut w = self.watched.lock().unwrap();
        let key = norm(&canonical);
        w.by_given.insert(norm(path), key.clone());
        if w.files.contains_key(&key) {
            return Ok(());
        }
        let count = w.dirs.entry(parent.clone()).or_insert(0);
        if *count == 0 {
            self.debouncer.watch(&parent, RecursiveMode::NonRecursive)?;
        }
        *count += 1;
        w.files.insert(
            key,
            WatchedFile {
                canonical,
                display: path.to_path_buf(),
            },
        );
        Ok(())
    }

    pub fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        let mut w = self.watched.lock().unwrap();
        let key = w.by_given.remove(&norm(path)).unwrap_or_else(|| {
            norm(&path.canonicalize().unwrap_or_else(|_| path.to_path_buf()))
        });
        let Some(entry) = w.files.remove(&key) else {
            return Ok(());
        };
        if let Some(parent) = entry.canonical.parent().map(|p| p.to_path_buf()) {
            if let Some(count) = w.dirs.get_mut(&parent) {
                *count -= 1;
                if *count == 0 {
                    w.dirs.remove(&parent);
                    self.debouncer.unwatch(&parent)?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
fn norm(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

#[cfg(not(windows))]
fn norm(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn unwatch_after_the_file_is_gone_still_forgets_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("gone.md");
        std::fs::write(&file, "x").unwrap();
        let mut watcher = FileWatcher::new(|_, _| {}).unwrap();
        watcher.watch(&file).unwrap();

        // the document is closed after its file was deleted
        std::fs::remove_file(&file).unwrap();
        watcher.unwatch(&file).unwrap();

        let w = watcher.watched.lock().unwrap();
        assert!(w.files.is_empty(), "file entry left behind");
        assert!(w.dirs.is_empty(), "directory watch left behind");
    }

    #[test]
    fn replace_via_rename_reports_modified_then_removed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("watched.md");
        std::fs::write(&file, "one").unwrap();

        let (tx, rx) = mpsc::channel();
        let mut watcher = FileWatcher::new(move |p, kind| {
            tx.send((p, kind)).unwrap();
        })
        .unwrap();
        watcher.watch(&file).unwrap();
        // give the watcher thread a beat to register the directory watch
        std::thread::sleep(Duration::from_millis(300));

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
}
