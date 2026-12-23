//! The pictures of a document. The page asks for them at
//! `http://asset.localhost/<path>`.
//!
//! Tauri has a protocol of its own for that, but it goes to a path before it
//! decides whether that one is allowed. For `\\host\share\x.png` this is too
//! late: Windows connects to the host and signs in by itself, so a document or
//! a theme from anywhere could have a hash of the user's password sent to a
//! stranger. Here only the text of the path decides.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::Mutex;
use tauri::http::{header::CONTENT_TYPE, Response, StatusCode};

/// The computers on which the user has opened or saved documents, in lower
/// case. Those documents may show the pictures they find there.
#[derive(Default)]
pub struct Hosts(Mutex<HashSet<String>>);

impl Hosts {
    pub fn note(&self, document: &Path) {
        if let Some(Component::Prefix(prefix)) = document.components().next()
            && let Prefix::UNC(host, _) | Prefix::VerbatimUNC(host, _) = prefix.kind()
        {
            self.0.lock().unwrap().insert(host.to_string_lossy().to_lowercase());
        }
    }

    fn knows(&self, host: &str) -> bool {
        self.0.lock().unwrap().contains(&host.to_lowercase())
    }
}

/// The file behind a requested path, and its type, if it may be shown.
fn picture(path: &str, hosts: &Hosts) -> Option<(PathBuf, &'static str)> {
    let path = PathBuf::from(path);
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    let near = match prefix.kind() {
        Prefix::Disk(_) => path.is_absolute(),
        Prefix::UNC(host, _) => hosts.knows(&host.to_string_lossy()),
        // `\\?\` and `\\.\` are other ways to the same places
        _ => false,
    };
    let kind = match path.extension()?.to_string_lossy().to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    near.then_some((path, kind))
}

/// `path` is the one of the address, with its first slash.
pub fn answer(path: &str, hosts: &Hosts) -> Response<Vec<u8>> {
    let path = crate::percent_decode(path.strip_prefix('/').unwrap_or(path));
    let empty = |status| Response::builder().status(status).body(Vec::new());
    match path.ok().and_then(|path| picture(&path, hosts)) {
        None => empty(StatusCode::FORBIDDEN),
        Some((file, kind)) => match std::fs::read(file) {
            Ok(bytes) => Response::builder().header(CONTENT_TYPE, kind).body(bytes),
            Err(_) => empty(StatusCode::NOT_FOUND),
        },
    }
    .expect("a status and a known type make a valid response")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(path: &str, hosts: &Hosts) -> bool {
        picture(path, hosts).is_some()
    }

    #[test]
    fn only_pictures_on_this_computer_are_read() {
        let hosts = Hosts::default();
        for ok in [r"D:\notes\x.png", "D:/notes/x.PNG", r"C:\a b\图.jpeg", r"D:\x.svg"] {
            assert!(allowed(ok, &hosts), "{ok}");
        }
        for bad in [
            r"\\evil\share\x.png",
            "//evil/share/x.png",
            r"\/evil\share\x.png",
            r"\\evil@SSL\DavWWWRoot\x.png",
            r"\\?\UNC\evil\share\x.png",
            r"\\?\C:\x.png",
            r"\\.\C:\x.png",
            r"\\.\pipe\x.png",
            r"\x.png",
            r"C:x.png",
            "x.png",
            "",
            r"C:\x.txt",
            r"C:\png",
        ] {
            assert!(!allowed(bad, &hosts), "{bad}");
        }
    }

    #[test]
    fn a_document_on_a_network_drive_shows_the_pictures_from_there() {
        let hosts = Hosts::default();
        hosts.note(Path::new(r"D:\notes\a.md"));
        hosts.note(Path::new(r"\\NAS\docs\a.md"));
        assert!(allowed(r"\\nas\docs\img\x.png", &hosts));
        assert!(!allowed(r"\\nas2\docs\img\x.png", &hosts));
    }

    #[test]
    fn a_picture_is_sent_with_its_type() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a b#图.png");
        std::fs::write(&file, b"picture").unwrap();
        let ask = |path: &Path| {
            // the page encodes everything but letters and digits
            let encoded: String = path.to_str().unwrap().bytes().map(|b| format!("%{b:02X}")).collect();
            answer(&format!("/{encoded}"), &Hosts::default())
        };
        let found = ask(&file);
        assert_eq!((found.status(), found.body().as_slice()), (StatusCode::OK, &b"picture"[..]));
        assert_eq!(found.headers()[CONTENT_TYPE], "image/png");
        assert_eq!(ask(&dir.path().join("none.png")).status(), StatusCode::NOT_FOUND);
        assert_eq!(ask(Path::new(r"\\evil\share\x.png")).status(), StatusCode::FORBIDDEN);
    }
}
