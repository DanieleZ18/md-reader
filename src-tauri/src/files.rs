use std::collections::VecDeque;
use std::fs;
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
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
        Ok(m) => stamp(&m).map(Some),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn stamp(m: &fs::Metadata) -> io::Result<FileStat> {
    Ok(FileStat {
        mtime_ms: mtime_ms(m)?,
        size: m.len(),
    })
}

/// Milliseconds since the Unix epoch, negative before it. The stamp decides
/// whether a file changed on disk, so there is no stand-in value: timestamps
/// before 1970 stay distinct from each other, and a file system that reports
/// no modification time at all is an error rather than "unchanged".
fn mtime_ms(m: &fs::Metadata) -> io::Result<f64> {
    let modified = m.modified()?;
    Ok(match modified.duration_since(std::time::UNIX_EPOCH) {
        Ok(since) => since.as_secs_f64() * 1000.0,
        Err(before) => -(before.duration().as_secs_f64() * 1000.0),
    })
}

/// Bytes before the file content in a `read_file_stamped` reply.
const READ_HEADER: usize = 16;
const MAX_DOCUMENT_BYTES: u64 = 5 * 1024 * 1024;

/// How often, and how far apart, a write is tried again while another program
/// has the file open in a way that forbids it.
const BUSY_RETRIES: u32 = 40;
const BUSY_PAUSE: Duration = Duration::from_millis(25);

/// The file's stamp and content in one reply: mtime in ms as f64, size as u64
/// (both little-endian), then the bytes. The stamp is taken from the open file
/// before reading, so it is never newer than the content: a write racing the
/// read leaves a stale stamp, which the next comparison notices.
pub fn read_file_stamped(path: &Path) -> io::Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    let too_large = || io::Error::new(io::ErrorKind::FileTooLarge, "文件超过 5MB，无法打开");
    if meta.len() > MAX_DOCUMENT_BYTES {
        return Err(too_large());
    }
    let mut out = Vec::with_capacity(READ_HEADER + meta.len() as usize);
    out.extend_from_slice(&mtime_ms(&meta)?.to_le_bytes());
    out.extend_from_slice(&meta.len().to_le_bytes());
    // A writer can grow the file after either metadata check.
    if file.take(MAX_DOCUMENT_BYTES + 1).read_to_end(&mut out)? as u64 > MAX_DOCUMENT_BYTES {
        return Err(too_large());
    }
    Ok(out)
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(untagged)]
pub enum WriteOutcome {
    Written(FileStat),
    /// the file on disk is no longer the version the caller had: "modified" or "removed"
    Conflict { conflict: &'static str, current: Option<FileStat> },
}

impl WriteOutcome {
    fn conflict(current: Option<FileStat>) -> Self {
        Self::Conflict {
            conflict: if current.is_some() { "modified" } else { "removed" },
            current,
        }
    }
}

fn staged_file(target: &Path, bytes: &[u8]) -> io::Result<tempfile::NamedTempFile> {
    let dir = target.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "路径没有上级文件夹")
    })?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| {
        // tempfile adds the internal path of its file to the system's text
        let text = e.to_string();
        let text = match e.kind() {
            io::ErrorKind::NotFound => "找不到文件所在的文件夹",
            _ => text.split(" at path ").next().unwrap_or(&text),
        };
        io::Error::new(e.kind(), text)
    })?;
    tmp.as_file_mut().write_all(bytes)?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

/// The file behind any links. For one that does not exist yet its folder is
/// resolved: tempfile hands the path to the system as it is, which refuses one
/// longer than 260 characters unless it is in the resolved form.
fn resolve(path: &Path) -> PathBuf {
    let in_folder = || Some(fs::canonicalize(path.parent()?).ok()?.join(path.file_name()?));
    fs::canonicalize(path).ok().or_else(in_folder).unwrap_or_else(|| path.to_path_buf())
}

/// The outcome of a finished write. Its stamp must belong to `bytes`: if
/// another program has written since, that stamp would pass for ours, and the
/// next save would replace the other text without asking. `own` is given then,
/// an earlier stamp, so that the next comparison finds the change. It is not
/// given every time, since a swap that carries named streams over changes the
/// file's time.
fn written(target: &Path, bytes: &[u8], own: FileStat) -> io::Result<WriteOutcome> {
    let read_back = || -> io::Result<Option<FileStat>> {
        let mut file = fs::File::open(target)?;
        let stamp = stamp(&file.metadata()?)?;
        if stamp.size != bytes.len() as u64 {
            return Ok(None);
        }
        let mut now = Vec::with_capacity(bytes.len());
        file.read_to_end(&mut now)?;
        Ok((now == bytes).then_some(stamp))
    };
    match read_back() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Err(io::Error::new(e.kind(), "写入后文件不见了"))
        }
        stamp => Ok(WriteOutcome::Written(stamp.ok().flatten().unwrap_or(own))),
    }
}

/// Repeats `work` for a moment while another program keeps us from the file.
fn while_busy<T>(work: impl Fn() -> io::Result<T>) -> io::Result<T> {
    // access denied, sharing violation, "unable to remove the file to be replaced"
    let busy = |e: &io::Error| matches!(e.raw_os_error(), Some(5 | 32 | 1175));
    for _ in 0..BUSY_RETRIES {
        match work() {
            Err(e) if busy(&e) => std::thread::sleep(BUSY_PAUSE),
            done => return done,
        }
    }
    work()
}

/// Recreate a removed document only if the path is still vacant at the move.
pub fn create_file_atomic(path: &Path, bytes: &[u8]) -> io::Result<WriteOutcome> {
    let target = resolve(path);
    let tmp = staged_file(&target, bytes)?;
    let own = stamp(&tmp.as_file().metadata()?)?;
    match tmp.persist_noclobber(&target) {
        Ok(file) => {
            drop(file);
            written(&target, bytes, own)
        }
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
            Ok(WriteOutcome::conflict(stat_file(&target)?))
        }
        Err(e) => Err(e.error),
    }
}

/// Write `bytes` to `path` atomically:
/// - symlinks are resolved first (the link stays a link, the target is replaced)
/// - a read-only target returns an error and is left unchanged
/// - with `expect`, nothing is written unless the file on disk still has that
///   stamp; the comparison is repeated right before every try to write
/// - a target with more than one hard link is written in place, so all links
///   keep seeing the same inode; a write that fails puts the old text back
/// - otherwise the content goes to a temp file in the same directory which
///   then takes the target's place; an existing target keeps its attributes,
///   permissions and named streams
pub fn write_file_atomic(
    path: &Path,
    bytes: &[u8],
    expect: Option<FileStat>,
) -> io::Result<WriteOutcome> {
    let target = resolve(path);
    if let Ok(m) = fs::metadata(&target) {
        if m.permissions().readonly() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "文件是只读的",
            ));
        }
    }
    let conflict = || -> io::Result<Option<WriteOutcome>> {
        let Some(expect) = expect else {
            return Ok(None);
        };
        let current = stat_file(&target)?;
        Ok((current != Some(expect)).then(|| WriteOutcome::conflict(current)))
    };
    // Both ways of writing compare the stamp as the last step before they
    // touch the target.
    let in_place = file_identity(&target)?.is_some_and(|(_, links)| links > 1);
    if let Some(c) = conflict()? {
        return Ok(c);
    }
    if in_place {
        return write_in_place(&target, bytes, conflict);
    }
    let tmp = staged_file(&target, bytes)?;
    let own = stamp(&tmp.as_file().metadata()?)?;
    // again, now that only the swap is left: another program may have
    // written while the temp file was being filled
    match put_in_place(tmp, &target, conflict)? {
        Some(c) => Ok(c),
        None => written(&target, bytes, own),
    }
}

/// Replaces the content of `target` and keeps the file object. This is the
/// only way of writing that touches the user's only copy, so the new text is
/// put down beside it first, and a failure puts the old text back. `conflict`
/// is asked last, right before the first change.
fn write_in_place(
    target: &Path,
    bytes: &[u8],
    conflict: impl Fn() -> io::Result<Option<WriteOutcome>>,
) -> io::Result<WriteOutcome> {
    // best effort: a folder that takes no new files must not block the save
    let copy = staged_file(target, bytes).ok();
    let mut f = while_busy(|| fs::OpenOptions::new().read(true).write(true).open(target))?;
    let before = f.metadata()?;
    let mut old = Vec::new();
    f.read_to_end(&mut old)?;
    if let Some(c) = conflict()? {
        return Ok(c);
    }
    let Err(e) = overwrite(&mut f, bytes, old.len()) else {
        drop(f);
        // the time from before: one asked for now could be that of another
        // program's write
        let own = FileStat { size: bytes.len() as u64, ..stamp(&before)? };
        return written(target, bytes, own);
    };
    if restore(&mut f, &old, before.modified()?).is_ok() {
        return Err(e);
    }
    // The file is damaged and cannot be repaired, a drive that went away for
    // example: the copy stays, and the user is told its name.
    let Some(mut copy) = copy else {
        return Err(e);
    };
    copy.disable_cleanup(true);
    let name = copy.path().file_name().unwrap_or_default().to_string_lossy().into_owned();
    let _ = copy.keep();
    Err(io::Error::new(
        e.kind(),
        format!("写入中断，新内容留在同一文件夹的 {name} 里（{e}）"),
    ))
}

fn overwrite(f: &mut fs::File, bytes: &[u8], old_len: usize) -> io::Result<()> {
    // room first: a full disk then fails while the old text is untouched
    if bytes.len() > old_len {
        f.set_len(bytes.len() as u64)?;
    }
    f.rewind()?;
    f.write_all(bytes)?;
    f.set_len(bytes.len() as u64)?;
    f.sync_all()
}

/// Undoes a failed `overwrite`, the time stamp included: with another one the
/// app would take the file for changed by another program.
fn restore(f: &mut fs::File, old: &[u8], modified: std::time::SystemTime) -> io::Result<()> {
    f.set_len(old.len() as u64)?;
    let mut now = Vec::new();
    f.rewind()?;
    f.read_to_end(&mut now)?;
    if now != old {
        f.rewind()?;
        f.write_all(old)?;
    }
    f.sync_all()?;
    f.set_modified(modified)
}

/// Moves the finished temp file to `target`. `conflict` is asked right before
/// every try.
fn put_in_place(
    tmp: tempfile::NamedTempFile,
    target: &Path,
    conflict: impl Fn() -> io::Result<Option<WriteOutcome>>,
) -> io::Result<Option<WriteOutcome>> {
    #[cfg(windows)]
    if target.exists() {
        let (file, tmp) = tmp.keep().map_err(|e| e.error)?;
        drop(file);
        let out = replace_existing(&tmp, target, conflict);
        // a failed replace can leave the target missing; the temp file is
        // then the only copy and must stay
        if matches!(out, Ok(Some(_))) || out.is_err() && target.exists() {
            let _ = fs::remove_file(&tmp);
        }
        return out;
    }
    if let Some(c) = conflict()? {
        return Ok(Some(c));
    }
    tmp.persist(target).map(|_| None).map_err(|e| e.error)
}

/// ReplaceFileW gives the new content the old file's identity: attributes,
/// permissions, named streams and creation time stay. A plain rename over the
/// target would drop all of them.
#[cfg(windows)]
fn replace_existing(
    tmp: &Path,
    target: &Path,
    conflict: impl Fn() -> io::Result<Option<WriteOutcome>>,
) -> io::Result<Option<WriteOutcome>> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        ERROR_UNABLE_TO_MOVE_REPLACEMENT, ERROR_UNABLE_TO_MOVE_REPLACEMENT_2,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        ReplaceFileW, REPLACEFILE_IGNORE_ACL_ERRORS, REPLACEFILE_IGNORE_MERGE_ERRORS,
    };
    let wide = |p: &Path| -> Vec<u16> {
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    };
    let replaced = while_busy(|| {
        if let Some(c) = conflict()? {
            return Ok(Some(c));
        }
        let done = unsafe {
            ReplaceFileW(
                wide(target).as_ptr(),
                wide(tmp).as_ptr(),
                std::ptr::null(),
                REPLACEFILE_IGNORE_MERGE_ERRORS | REPLACEFILE_IGNORE_ACL_ERRORS,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if done == 0 { Err(io::Error::last_os_error()) } else { Ok(None) }
    });
    let Err(e) = replaced else {
        return replaced;
    };
    // With these errors the old file is no longer at its place, and by our own
    // hand: it was deleted, or it has got another name.
    let half_done = [ERROR_UNABLE_TO_MOVE_REPLACEMENT, ERROR_UNABLE_TO_MOVE_REPLACEMENT_2]
        .iter()
        .any(|code| e.raw_os_error() == Some(*code as i32));
    if !half_done && let Some(c) = conflict()? {
        return Ok(Some(c));
    }
    // File systems without ReplaceFile support: rename over the target.
    fs::rename(tmp, target).map(|_| None)
}

/// What is the same for every name of one file (volume and file number), and
/// how many names it has. None when the file is missing.
#[cfg(windows)]
pub fn file_identity(path: &Path) -> io::Result<Option<((u64, u64), u64)>> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    // access 0 is granted even while another program lets nobody read the file
    match fs::OpenOptions::new().access_mode(0).open(path) {
        Ok(f) => {
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            let ok = unsafe {
                GetFileInformationByHandle(f.as_raw_handle() as _, &mut info)
            };
            if ok == 0 {
                Err(io::Error::last_os_error())
            } else {
                let number = (info.nFileIndexHigh as u64) << 32 | info.nFileIndexLow as u64;
                Ok(Some((
                    (info.dwVolumeSerialNumber as u64, number),
                    info.nNumberOfLinks as u64,
                )))
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(not(windows))]
pub fn file_identity(path: &Path) -> io::Result<Option<((u64, u64), u64)>> {
    use std::os::unix::fs::MetadataExt;
    match fs::metadata(path) {
        Ok(m) => Ok(Some(((m.dev(), m.ino()), m.nlink()))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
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

/// All .md/.markdown files under `dir`, level by level, so that a walk cut
/// short by a limit has the files nearest the root. Skips SKIP_DIRS, never
/// follows directory symlinks/junctions (`entry.file_type` sees the link
/// itself), stops after `max_files` files or `max_dirs` directories, and only
/// descends `max_depth` levels (a file directly under `dir` is depth 1).
/// `max_dirs` is what bounds a root with many folders and few Markdown files.
/// Unreadable subdirectories are skipped silently.
pub fn list_markdown_tree(
    dir: &Path,
    max_files: usize,
    max_depth: usize,
    max_dirs: usize,
) -> Vec<TreeFile> {
    let mut out = Vec::new();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::from([(dir.to_path_buf(), 0)]);
    let mut dirs_read = 0;
    while let Some((d, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        if dirs_read >= max_dirs {
            break;
        }
        dirs_read += 1;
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
                queue.push_back((entry.path(), depth + 1));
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
        write_file_atomic(&p, "你好".as_bytes(), None).unwrap();
        assert_eq!(fs::read(&p).unwrap(), "你好".as_bytes());
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        write_file_atomic(&p, "new content".as_bytes(), None).unwrap();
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

        assert!(write_file_atomic(&p, "changed".as_bytes(), None).is_err());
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
        write_file_atomic(&link, "via link".as_bytes(), None).unwrap();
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

        write_file_atomic(&p1, "shared new".as_bytes(), None).unwrap();
        assert_eq!(fs::read_to_string(&p2).unwrap(), "shared new");
        // shorter: nothing of the old text may stay at the end
        write_file_atomic(&p2, "short".as_bytes(), None).unwrap();
        assert_eq!(fs::read_to_string(&p1).unwrap(), "short");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2, "a copy was left behind");
    }

    /// Makes every write to the 10 bytes from `offset` on fail while the
    /// returned file is open.
    fn block_writes(path: &Path, offset: u32) -> fs::File {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::LockFile;
        let f = fs::File::open(path).unwrap();
        assert_ne!(unsafe { LockFile(f.as_raw_handle() as _, offset, 0, 10, 0) }, 0);
        f
    }

    #[test]
    fn failed_write_leaves_a_hard_linked_file_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let p1 = dir.path().join("one.md");
        let p2 = dir.path().join("two.md");
        fs::write(&p1, "the old text").unwrap();
        fs::hard_link(&p1, &p2).unwrap();
        let st = stat_file(&p1).unwrap().unwrap();

        let block = block_writes(&p1, 100_000);
        assert!(write_file_atomic(&p1, &vec![b'x'; 200_000], Some(st)).is_err());
        drop(block);

        assert_eq!(fs::read_to_string(&p2).unwrap(), "the old text");
        // the same stamp too, or the app reports a change by another program
        assert_eq!(stat_file(&p1).unwrap(), Some(st));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2, "a copy was left behind");
    }

    #[test]
    fn copy_stays_when_the_old_text_cannot_be_put_back() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("one.md");
        fs::write(&p, "the old text").unwrap();
        let block = std::cell::RefCell::new(None);

        // blocked right after the last check: neither the new text nor the
        // old one can be written
        let e = write_in_place(&p, b"the new text, longer", || {
            *block.borrow_mut() = Some(block_writes(&p, 0));
            Ok(None)
        })
        .unwrap_err();
        drop(block);

        let copy = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|c| *c != p)
            .expect("no copy left");
        assert_eq!(fs::read_to_string(&copy).unwrap(), "the new text, longer");
        let name = copy.file_name().unwrap().to_string_lossy().into_owned();
        assert!(e.to_string().contains(&name), "{e}");
        assert!(!e.to_string().contains('\\'), "{e}");
    }

    #[test]
    fn errors_name_the_reason_in_chinese_and_no_internal_path() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("ro.md");
        fs::write(&p, "original").unwrap();
        let mut perm = fs::metadata(&p).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(&p, perm.clone()).unwrap();
        let e = write_file_atomic(&p, b"changed", None).unwrap_err();
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(false);
        fs::set_permissions(&p, perm).unwrap();
        assert_eq!(e.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(e.to_string(), "文件是只读的");

        let gone = dir.path().join("gone").join("a.md");
        let e = create_file_atomic(&gone, b"mine").unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::NotFound);
        assert_eq!(e.to_string(), "找不到文件所在的文件夹");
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
        let WriteOutcome::Written(st) = write_file_atomic(&p, b"hello", None).unwrap() else {
            panic!("an unconditional write never reports a conflict");
        };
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

        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 8, 20000)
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
        assert_eq!(list_markdown_tree(dir.path(), 3, 8, 20000).len(), 3);

        let d1 = dir.path().join("d1");
        let d2 = d1.join("d2");
        fs::create_dir_all(&d2).unwrap();
        fs::write(d1.join("shallow.md"), "s").unwrap();
        fs::write(d2.join("deep.md"), "d").unwrap();
        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 1, 20000)
            .into_iter()
            .map(|f| f.name)
            .collect();
        assert!(!names.contains(&"shallow.md".to_string()));
        assert_eq!(list_markdown_tree(dir.path(), 5000, 2, 20000).len(), 11);
        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 3, 20000)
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

        let names: Vec<String> = list_markdown_tree(dir.path(), 5000, 8, 20000)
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

    #[test]
    fn read_reply_is_stamp_then_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "hello").unwrap();
        let st = stat_file(&p).unwrap().unwrap();

        let reply = read_file_stamped(&p).unwrap();
        assert_eq!(f64::from_le_bytes(reply[0..8].try_into().unwrap()), st.mtime_ms);
        assert_eq!(u64::from_le_bytes(reply[8..16].try_into().unwrap()), 5);
        assert_eq!(&reply[16..], b"hello");

        assert!(read_file_stamped(&dir.path().join("nope.md")).is_err());
    }

    #[test]
    fn oversized_document_read_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("large.md");
        fs::File::create(&p).unwrap().set_len(MAX_DOCUMENT_BYTES + 1).unwrap();
        assert_eq!(read_file_stamped(&p).unwrap_err().kind(), io::ErrorKind::FileTooLarge);
    }

    #[test]
    fn recreation_never_replaces_another_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        let first = create_file_atomic(&p, b"theirs").unwrap();
        let current = stat_file(&p).unwrap().unwrap();
        assert_eq!(first, WriteOutcome::Written(current));
        assert_eq!(
            create_file_atomic(&p, b"mine").unwrap(),
            WriteOutcome::Conflict { conflict: "modified", current: Some(current) }
        );
        assert_eq!(fs::read(&p).unwrap(), b"theirs");
    }

    #[test]
    fn guarded_write_goes_through_while_the_file_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "one").unwrap();
        let st = stat_file(&p).unwrap().unwrap();

        let out = write_file_atomic(&p, b"mine!", Some(st)).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "mine!");
        assert_eq!(out, WriteOutcome::Written(stat_file(&p).unwrap().unwrap()));
    }

    #[test]
    fn guarded_write_leaves_a_file_someone_else_changed() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "one").unwrap();
        let st = stat_file(&p).unwrap().unwrap();
        fs::write(&p, "theirs, longer").unwrap();

        let out = write_file_atomic(&p, b"mine", Some(st)).unwrap();
        assert_eq!(out, WriteOutcome::conflict(stat_file(&p).unwrap()));
        assert_eq!(fs::read_to_string(&p).unwrap(), "theirs, longer");
        let names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1, "no temp file left behind: {names:?}");
    }

    #[test]
    fn guarded_write_does_not_recreate_a_removed_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "one").unwrap();
        let st = stat_file(&p).unwrap().unwrap();
        fs::remove_file(&p).unwrap();

        let out = write_file_atomic(&p, b"mine", Some(st)).unwrap();
        assert_eq!(out, WriteOutcome::Conflict { conflict: "removed", current: None });
        assert!(!p.exists());
    }

    #[test]
    fn guarded_write_checks_a_hard_linked_file_too() {
        let dir = tempfile::tempdir().unwrap();
        let p1 = dir.path().join("one.md");
        let p2 = dir.path().join("two.md");
        fs::write(&p1, "old").unwrap();
        fs::hard_link(&p1, &p2).unwrap();
        let st = stat_file(&p1).unwrap().unwrap();
        fs::write(&p2, "theirs, longer").unwrap();

        let out = write_file_atomic(&p1, b"mine", Some(st)).unwrap();
        assert_eq!(out, WriteOutcome::conflict(stat_file(&p1).unwrap()));
        assert_eq!(fs::read_to_string(&p1).unwrap(), "theirs, longer");
    }

    #[test]
    fn a_write_right_after_ours_is_not_taken_for_ours() {
        use std::sync::atomic::{AtomicBool, Ordering};
        // a hard link: written in place; a named stream: the swap changes the time
        for kind in ["plain", "linked", "stream"] {
            let dir = tempfile::tempdir().unwrap();
            let p = dir.path().join("a.md");
            fs::write(&p, "one").unwrap();
            match kind {
                "linked" => fs::hard_link(&p, dir.path().join("b.md")).unwrap(),
                "stream" => fs::write(dir.path().join("a.md:note"), "kept").unwrap(),
                _ => {}
            }
            let mut foreign = 0;
            for i in 0..40 {
                fs::write(&p, "a longer text to begin with, so that ours makes it shorter").unwrap();
                let ours = format!("ours, number {i:02}");
                let done = AtomicBool::new(false);
                let (out, wrote) = std::thread::scope(|s| {
                    // a program that answers at once, like a formatter
                    let other = s.spawn(|| {
                        while !done.load(Ordering::SeqCst) {
                            if fs::metadata(&p).is_ok_and(|m| m.len() == ours.len() as u64) {
                                return fs::write(&p, "theirs").is_ok();
                            }
                        }
                        false
                    });
                    let out = write_file_atomic(&p, ours.as_bytes(), None);
                    std::thread::sleep(std::time::Duration::from_millis(2));
                    done.store(true, Ordering::SeqCst);
                    (out, other.join().unwrap())
                });
                let Ok(WriteOutcome::Written(stamp)) = out else { continue };
                foreign += wrote as u32;
                if stat_file(&p).unwrap() == Some(stamp) {
                    assert_eq!(fs::read_to_string(&p).unwrap(), ours, "{kind}, round {i}");
                }
            }
            assert!(foreign > 0, "{kind}: the other program never came to write");

            // left alone, the stamp is the one on disk
            let out = write_file_atomic(&p, b"quiet", None).unwrap();
            assert_eq!(out, WriteOutcome::Written(stat_file(&p).unwrap().unwrap()), "{kind}");
        }
    }

    #[test]
    fn a_new_file_can_be_saved_under_a_long_path() {
        let root = tempfile::tempdir().unwrap();
        let mut dir = root.path().to_path_buf();
        while dir.as_os_str().len() < 300 {
            dir = dir.join("a-folder-with-a-rather-long-name");
        }
        fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.md"), dir.join("b.md"));
        for out in [create_file_atomic(&a, b"text"), write_file_atomic(&b, b"text", None)] {
            assert!(matches!(out, Ok(WriteOutcome::Written(_))), "{out:?}");
        }
        assert_eq!(fs::read(&a).unwrap(), b"text");
        assert_eq!(fs::read(&b).unwrap(), b"text");
    }

    #[test]
    fn a_save_outlasts_a_program_that_has_the_file_open_for_a_moment() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::sync::mpsc::channel;
        use std::time::Duration;
        // what the other program lets us do meanwhile: 1 read, 2 write, 4 delete
        for (linked, share) in [(false, 3), (false, 0), (true, 1)] {
            // it has the file for so many ms, or until the save has given up
            for (held_for, writes) in [(Some(60), false), (Some(60), true), (None, false)] {
                let what = format!("linked {linked}, share {share}, {held_for:?} ms, writes {writes}");
                let dir = tempfile::tempdir().unwrap();
                let p = dir.path().join("a.md");
                fs::write(&p, "old").unwrap();
                if linked {
                    fs::hard_link(&p, dir.path().join("b.md")).unwrap();
                }
                let before = fs::read_dir(dir.path()).unwrap().count();
                let st = stat_file(&p).unwrap().unwrap();
                let mut other = fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .share_mode(share)
                    .open(&p)
                    .unwrap();
                let (saving, saved) = channel::<()>();
                let out = std::thread::scope(|s| {
                    s.spawn(move || {
                        let limit = Duration::from_millis(held_for.unwrap_or(60_000));
                        let _ = saved.recv_timeout(limit);
                        if writes {
                            other.write_all(b"theirs, longer").unwrap();
                        }
                    });
                    let out = write_file_atomic(&p, b"mine", Some(st));
                    drop(saving);
                    out
                });
                let text = fs::read_to_string(&p).unwrap();
                match (held_for, writes) {
                    (Some(_), false) => {
                        assert!(matches!(out, Ok(WriteOutcome::Written(_))), "{what}: {out:?}");
                        assert_eq!(text, "mine", "{what}");
                    }
                    (Some(_), true) => {
                        let theirs = WriteOutcome::conflict(stat_file(&p).unwrap());
                        assert_eq!(out.unwrap(), theirs, "{what}");
                        assert_eq!(text, "theirs, longer", "{what}");
                    }
                    _ => {
                        assert!(out.is_err(), "{what}: {out:?}");
                        assert_eq!(text, "old", "{what}");
                    }
                }
                assert_eq!(fs::read_dir(dir.path()).unwrap().count(), before, "{what}: temp file left");
            }
        }
    }

    #[test]
    fn stamps_before_1970_stay_distinct() {
        use std::time::{Duration, UNIX_EPOCH};
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("old.md");
        let set_days_before_epoch = |days: u64| {
            let f = fs::OpenOptions::new().write(true).open(&p).unwrap();
            f.set_modified(UNIX_EPOCH - Duration::from_secs(days * 86_400))
                .unwrap();
        };
        fs::write(&p, "one").unwrap();
        set_days_before_epoch(2);
        let st = stat_file(&p).unwrap().unwrap();
        assert!(st.mtime_ms < 0.0, "{}", st.mtime_ms);

        // another program rewrites it: same size, another old timestamp
        fs::write(&p, "two").unwrap();
        set_days_before_epoch(1);

        let out = write_file_atomic(&p, b"mine", Some(st)).unwrap();
        assert_eq!(out, WriteOutcome::conflict(stat_file(&p).unwrap()));
        assert_eq!(fs::read_to_string(&p).unwrap(), "two");
    }

    #[test]
    fn replacing_a_file_keeps_its_attributes_and_named_streams() {
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN};

        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        // a named stream, like the ones other tools hang their own data on
        let stream = dir.path().join("a.md:note");
        fs::write(&stream, "kept").unwrap();
        let wide: Vec<u16> = p.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        assert_ne!(unsafe { SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_HIDDEN) }, 0);

        write_file_atomic(&p, b"new content", None).unwrap();

        assert_eq!(fs::read_to_string(&p).unwrap(), "new content");
        let attrs = fs::metadata(&p).unwrap().file_attributes();
        assert_ne!(attrs & FILE_ATTRIBUTE_HIDDEN, 0, "hidden attribute lost");
        assert_eq!(fs::read_to_string(&stream).unwrap(), "kept");
    }

    #[test]
    fn tree_stops_after_max_dirs() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("root.md"), "x").unwrap();
        for i in 0..10 {
            let d = dir.path().join(format!("d{i}"));
            fs::create_dir(&d).unwrap();
            fs::write(d.join("f.md"), "x").unwrap();
        }
        // every directory holds exactly one file, so files found = directories read
        assert_eq!(list_markdown_tree(dir.path(), 5000, 8, 1).len(), 1);
        assert_eq!(list_markdown_tree(dir.path(), 5000, 8, 4).len(), 4);
        assert_eq!(list_markdown_tree(dir.path(), 5000, 8, 20000).len(), 11);
    }

    #[test]
    fn tree_keeps_the_files_nearest_the_root_when_capped() {
        // one layout with the deep files under the first directory, one with
        // them under the last: whichever a walk visits first, the shallow
        // file must not be crowded out by the deep ones
        for (deep, shallow) in [("a", "b"), ("b", "a")] {
            let dir = tempfile::tempdir().unwrap();
            let sub = dir.path().join(deep).join("sub");
            fs::create_dir_all(&sub).unwrap();
            for i in 0..5 {
                fs::write(sub.join(format!("deep{i}.md")), "x").unwrap();
            }
            fs::create_dir(dir.path().join(shallow)).unwrap();
            fs::write(dir.path().join(shallow).join("shallow.md"), "x").unwrap();

            let names: Vec<String> = list_markdown_tree(dir.path(), 3, 8, 20000)
                .into_iter()
                .map(|f| f.name)
                .collect();
            assert_eq!(names.len(), 3);
            assert!(names.contains(&"shallow.md".to_string()), "{deep}: {names:?}");
        }
    }
}
