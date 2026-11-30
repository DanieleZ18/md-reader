use std::fs;
use std::io::{self, Write};
use std::path::Path;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub mtime_ms: f64,
    pub size: u64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

pub fn stat_file(path: &Path) -> io::Result<Option<FileStat>> {
    match fs::metadata(path) {
        Ok(m) => Ok(Some(FileStat {
            mtime_ms: mtime_ms(&m),
            size: m.len(),
        })),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn mtime_ms(m: &fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn read_file(path: &Path) -> io::Result<Vec<u8>> {
    fs::read(path)
}

/// Write `bytes` to `path` atomically:
/// - symlinks are resolved first (the link stays a link, the target is replaced)
/// - a read-only target returns an error and is left unchanged
/// - a target with more than one hard link is truncated and written in place,
///   so all links keep seeing the same inode
/// - otherwise the content goes to a temp file in the same directory which is
///   then renamed over the target (atomic replace on the same volume)
pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> io::Result<FileStat> {
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Ok(m) = fs::metadata(&target) {
        if m.permissions().readonly() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("target is read-only: {}", target.display()),
            ));
        }
    }
    if hard_link_count(&target)? > 1 {
        let mut f = fs::File::create(&target)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    } else {
        let dir = target.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "path has no parent directory")
        })?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(bytes)?;
        tmp.as_file().sync_all()?;
        tmp.persist(&target).map_err(|e| e.error)?;
    }
    stat_file(&target)?.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            format!("file vanished after write: {}", target.display()),
        )
    })
}

#[cfg(windows)]
fn hard_link_count(path: &Path) -> io::Result<u64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    match fs::File::open(path) {
        Ok(f) => {
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            let ok = unsafe {
                GetFileInformationByHandle(f.as_raw_handle() as _, &mut info)
            };
            if ok == 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(info.nNumberOfLinks as u64)
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(1),
        Err(e) => Err(e),
    }
}

#[cfg(not(windows))]
fn hard_link_count(path: &Path) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    match fs::metadata(path) {
        Ok(m) => Ok(m.nlink()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(1),
        Err(e) => Err(e),
    }
}

const SKIP_DIRS: [&str; 4] = [".git", "node_modules", "target", "dist"];

/// One level of `dir`: all subdirectories (except .git/node_modules/target/dist)
/// and files ending in .md/.markdown (case-insensitive). Directories first,
/// each group sorted by name, case-insensitive.
pub fn list_markdown_dir(dir: &Path) -> io::Result<Vec<DirEntry>> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if path.is_dir() {
            if SKIP_DIRS.iter().any(|s| name.eq_ignore_ascii_case(s)) {
                continue;
            }
        } else {
            let is_md = Path::new(&name)
                .extension()
                .map(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
                .unwrap_or(false);
            if !is_md {
                continue;
            }
        }
        out.push(DirEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            is_dir: path.is_dir(),
        });
    }
    out.sort_by(|a, b| {
        (b.is_dir as u8)
            .cmp(&(a.is_dir as u8))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

pub fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .map(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
        .unwrap_or(false)
}

/// "file" for a regular file, "dir" for a directory, None when missing.
/// Follows symlinks: a link to a directory reports "dir".
pub fn path_kind(path: &Path) -> Option<&'static str> {
    let ft = fs::metadata(path).ok()?.file_type();
    if ft.is_dir() {
        Some("dir")
    } else if ft.is_file() {
        Some("file")
    } else {
        None
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeFile {
    pub name: String,
    pub path: String,
}

/// All .md/.markdown files under `dir`, depth-first. Skips SKIP_DIRS, never
/// follows directory symlinks/junctions (`entry.file_type` sees the link
/// itself), stops after `max_files`, and only descends `max_depth` levels
/// (a file directly under `dir` is depth 1). Unreadable subdirectories are
/// skipped silently.
pub fn list_markdown_tree(dir: &Path, max_files: usize, max_depth: usize) -> Vec<TreeFile> {
    let mut out = Vec::new();
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(dir.to_path_buf(), 0)];
    while let Some((d, depth)) = stack.pop() {
        if depth >= max_depth {
            continue;
        }
        let Ok(rd) = fs::read_dir(&d) else {
            continue;
        };
        for entry in rd.flatten() {
            let ft = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            // `file_type` sees the link itself, not the target: links to
            // files count as files, links to directories are never followed
            // (cycle safety), broken links are skipped.
            let is_file = if ft.is_symlink() {
                fs::metadata(entry.path()).map(|m| m.is_file()).unwrap_or(false)
            } else {
                ft.is_file()
            };
            if ft.is_dir() {
                if SKIP_DIRS.iter().any(|s| name.eq_ignore_ascii_case(s)) {
                    continue;
                }
                stack.push((entry.path(), depth + 1));
            } else if is_file && is_markdown_path(Path::new(&name)) {
                out.push(TreeFile {
                    name,
                    path: entry.path().to_string_lossy().into_owned(),
                });
                if out.len() >= max_files {
                    out.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
                    return out;
                }
            }
        }
    }
    out.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_dir_filters_and_sorts() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "a").unwrap();
        fs::write(dir.path().join("B.MARKDOWN"), "b").unwrap();
        fs::write(dir.path().join("c.txt"), "c").unwrap();
        fs::create_dir(dir.path().join(".claude")).unwrap();
        fs::create_dir(dir.path().join(".git")).unwrap();
        fs::create_dir(dir.path().join("node_modules")).unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();

        let names: Vec<String> = list_markdown_dir(dir.path())
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec![".claude", "sub", "a.md", "B.MARKDOWN"]);
    }

    #[test]
    fn unicode_path_read_write() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("中文 目录");
        fs::create_dir(&sub).unwrap();
        let p = sub.join("笔 记.md");
        write_file_atomic(&p, "你好".as_bytes()).unwrap();
        assert_eq!(read_file(&p).unwrap(), "你好".as_bytes());
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        write_file_atomic(&p, "new content".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new content");
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != "a.md")
            .collect();
        assert_eq!(leftovers, Vec::<String>::new());
    }

    #[test]
    fn readonly_target_errors_and_stays_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("ro.md");
        fs::write(&p, "original").unwrap();
        let mut perm = fs::metadata(&p).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(&p, perm).unwrap();

        assert!(write_file_atomic(&p, "changed".as_bytes()).is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "original");
        let mut perm = fs::metadata(&p).unwrap().permissions();
        perm.set_readonly(false);
        fs::set_permissions(&p, perm).unwrap();
    }

    #[test]
    fn symlink_write_updates_target_keeps_link() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("real.md");
        let link = dir.path().join("link.md");
        fs::write(&target, "old").unwrap();
        if let Err(e) = std::os::windows::fs::symlink_file(&target, &link) {
            eprintln!(
                "SKIP symlink case: creating a symlink failed (needs Developer Mode or admin): {e}"
            );
            return;
        }
        write_file_atomic(&link, "via link".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "via link");
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn hardlinked_write_updates_all_links() {
        let dir = tempfile::tempdir().unwrap();
        let p1 = dir.path().join("one.md");
        let p2 = dir.path().join("two.md");
        fs::write(&p1, "old").unwrap();
        fs::hard_link(&p1, &p2).unwrap();

        write_file_atomic(&p1, "shared new".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&p2).unwrap(), "shared new");
    }

    #[test]
    fn stat_missing_returns_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(stat_file(&dir.path().join("nope.md")).unwrap().is_none());
        let p = dir.path().join("yes.md");
        fs::write(&p, "x").unwrap();
        let s = stat_file(&p).unwrap().unwrap();
        assert_eq!(s.size, 1);
        assert!(s.mtime_ms > 0.0);
    }

    #[test]
    fn write_creates_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("new.md");
        let st = write_file_atomic(&p, b"hello").unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"hello");
        assert_eq!(st.size, 5);
        assert!(st.mtime_ms > 0.0);
    }

    #[test]
    fn path_kind_file_dir_missing() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "x").unwrap();
        assert_eq!(path_kind(&p), Some("file"));
        assert_eq!(path_kind(dir.path()), Some("dir"));
        assert_eq!(path_kind(&dir.path().join("nope")), None);
    }

    #[test]
    fn tree_skips_dirs_and_returns_only_md() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "a").unwrap();
        fs::write(dir.path().join("b.txt"), "b").unwrap();
        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("c.markdown"), "c").unwrap();
        let git = dir.path().join(".git");
        fs::create_dir(&git).unwrap();
        fs::write(git.join("hidden.md"), "h").unwrap();
        let nm = dir.path().join("node_modules");
        fs::create_dir(&nm).unwrap();
        fs::write(nm.join("lib.md"), "l").unwrap();
        let dot = dir.path().join(".claude");
        fs::create_dir(&dot).unwrap();
        fs::write(dot.join("CLAUDE.md"), "cl").unwrap();

        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 8)
            .into_iter()
            .map(|f| f.name)
            .collect();
        assert_eq!(names, vec!["CLAUDE.md", "a.md", "c.markdown"]);
    }

    #[test]
    fn tree_respects_max_files_and_depth() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..10 {
            fs::write(dir.path().join(format!("f{i}.md")), "x").unwrap();
        }
        assert_eq!(list_markdown_tree(dir.path(), 3, 8).len(), 3);

        let d1 = dir.path().join("d1");
        let d2 = d1.join("d2");
        fs::create_dir_all(&d2).unwrap();
        fs::write(d1.join("shallow.md"), "s").unwrap();
        fs::write(d2.join("deep.md"), "d").unwrap();
        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 1)
            .into_iter()
            .map(|f| f.name)
            .collect();
        assert!(!names.contains(&"shallow.md".to_string()));
        assert_eq!(list_markdown_tree(dir.path(), 5000, 2).len(), 11);
        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 3)
            .into_iter()
            .map(|f| f.name)
            .collect();
        assert!(names.contains(&"deep.md".to_string()));
    }

    #[test]
    fn tree_includes_file_symlinks_not_dir_links() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("real.md"), "x").unwrap();
        let link_dir = dir.path().join("linkdir");
        fs::create_dir(&link_dir).unwrap();
        fs::write(link_dir.join("inside.md"), "y").unwrap();

        // Symlink creation needs developer mode or elevated rights on
        // Windows; skip when unavailable.
        let file_link = dir.path().join("linked.md");
        let dir_link = dir.path().join("linked_dir");
        let file_ok = std::os::windows::fs::symlink_file(dir.path().join("real.md"), &file_link).is_ok();
        let dir_ok = std::os::windows::fs::symlink_dir(&link_dir, &dir_link).is_ok();
        if !file_ok && !dir_ok {
            return;
        }

        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 8)
            .into_iter()
            .map(|f| f.name)
            .collect();
        if file_ok {
            assert!(names.contains(&"linked.md".to_string()));
        }
        if dir_ok {
            // Directory links are not followed: their contents never appear.
            assert_eq!(names.iter().filter(|n| *n == "inside.md").count(), 1);
            assert!(!names.iter().any(|n| n == "linked_dir.md"));
        }
    }
}
