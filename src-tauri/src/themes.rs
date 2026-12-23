use crate::watch::FolderWatcher;
use tauri::Manager;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const IMAGE_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "svg"];

const TEMPLATE: &str = include_str!("../../src/themes/template.css");

#[derive(serde::Serialize)]
pub struct ThemeFile {
    pub file: String,
    pub css: String,
}

pub fn themes_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(d) = std::env::var("MDR_THEMES_DIR") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("themes")
}

/// Creates the directory when first used and seeds template.css when missing.
pub fn ensure_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let template = dir.join("template.css");
    if !template.exists() {
        fs::write(&template, TEMPLATE).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn list(dir: &Path) -> Result<Vec<ThemeFile>, String> {
    ensure_dir(dir)?;
    let mut names: Vec<String> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.path()
                .extension()
                .map(|x| x.to_string_lossy().eq_ignore_ascii_case("css"))
                .unwrap_or(false)
        })
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    let mut out = Vec::new();
    for name in names {
        match fs::read_to_string(dir.join(&name)) {
            Ok(css) => out.push(ThemeFile {
                file: name,
                css: convert_urls(&css, dir),
            }),
            Err(_) => continue,
        }
    }
    Ok(out)
}

pub fn read_one(dir: &Path, file: &str) -> Result<ThemeFile, String> {
    ensure_dir(dir)?;
    if file.is_empty() || file.contains('/') || file.contains('\\') || file.contains("..") {
        return Err("主题文件名无效".to_string());
    }
    let path = dir.join(file);
    if path.extension().map(|x| x.to_string_lossy().eq_ignore_ascii_case("css")) != Some(true) {
        return Err("主题文件必须是 .css 文件".to_string());
    }
    let css = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(ThemeFile {
        file: file.to_string(),
        css: convert_urls(&css, dir),
    })
}

pub fn write_new(dir: &Path, name: &str, css: &str) -> Result<String, String> {
    ensure_dir(dir)?;
    let base: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_' || *c == ' ')
        .collect::<String>()
        .trim()
        .to_string();
    let base = if base.is_empty() { "主题".to_string() } else { base };
    for i in 1..1000 {
        let file = if i == 1 {
            format!("{base}.css")
        } else {
            format!("{base} {i}.css")
        };
        let path = dir.join(&file);
        if !path.exists() {
            fs::write(&path, css).map_err(|e| e.to_string())?;
            return Ok(file);
        }
    }
    Err("同名的主题文件太多".to_string())
}

/// Rewrites relative url(...) references to sibling image files as data URIs.
/// Remote addresses and data: URIs are passed through untouched; paths that
/// escape the theme directory, unsupported extensions, and files over 5MB are
/// also left as-is (CSP blocks whatever they resolve to).
fn convert_urls(css: &str, dir: &Path) -> String {
    // ASCII only: other letters can change their length in lower case, and
    // the positions found here are used in the original text
    let lower = css.to_ascii_lowercase();
    let mut out = String::with_capacity(css.len());
    let mut pos = 0;
    while let Some(off) = lower[pos..].find("url(") {
        let start = pos + off;
        out.push_str(&css[pos..start]);
        let open = start + 4;
        let Some((value, end)) = url_value(&css[open..]) else {
            out.push_str(&css[start..open]);
            pos = open;
            continue;
        };
        pos = open + end;
        match data_uri(value, dir) {
            Some(uri) => {
                out.push_str("url(\"");
                out.push_str(&uri);
                out.push_str("\")");
            }
            None => out.push_str(&css[start..pos]),
        }
    }
    out.push_str(&css[pos..]);
    out
}

/// The value of a url( and the position after its closing bracket, both seen
/// from behind the opening one. In quotes the value may contain brackets.
/// None when the quotes or the bracket are not closed.
fn url_value(rest: &str) -> Option<(&str, usize)> {
    let start = rest.len() - rest.trim_start().len();
    let quote = match rest.as_bytes().get(start) {
        Some(q @ (b'"' | b'\'')) => *q,
        _ => {
            let close = rest.find(')')?;
            return Some((rest[..close].trim(), close + 1));
        }
    };
    let mut i = start + 1;
    loop {
        match *rest.as_bytes().get(i)? {
            b if b == quote => break,
            b'\\' => i += 2,
            // a string ends with its line
            b'\n' | b'\r' => return None,
            _ => i += 1,
        }
    }
    let after = &rest[i + 1..];
    let close = after.len() - after.trim_start().len();
    after[close..].starts_with(')').then(|| (rest[start + 1..i].trim(), i + 1 + close + 1))
}

fn data_uri(value: &str, dir: &Path) -> Option<String> {
    let low = value.to_lowercase();
    if low.starts_with("http:") || low.starts_with("https:") || low.starts_with("//") || low.starts_with("data:") {
        return None;
    }
    if value.is_empty() || value.starts_with('#') {
        return None;
    }
    // the name as written first: a file may really be called "50%25.png"
    let (path, mime) = image_file(value, dir).or_else(|| image_file(&percent_decode(value)?, dir))?;
    let bytes = fs::read(&path).ok()?;
    Some(format!("data:{mime};base64,{}", base64(&bytes)))
}

/// The image `name` stands for and its type, if it is one that may be used.
fn image_file(name: &str, dir: &Path) -> Option<(PathBuf, &'static str)> {
    let rel = Path::new(name);
    // reject absolute paths, prefixes (C:\), and .. components
    for c in rel.components() {
        match c {
            Component::Normal(_) | Component::CurDir => {}
            _ => return None,
        }
    }
    let ext = rel
        .extension()
        .map(|x| x.to_string_lossy().to_lowercase())?;
    if !IMAGE_EXTS.contains(&ext.as_str()) {
        return None;
    }
    let path = dir.join(rel);
    // the joined path must stay inside dir
    if !path.starts_with(dir) {
        return None;
    }
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/svg+xml",
    };
    Some((path, mime))
}

/// None when there is nothing to decode or the result is not valid UTF-8. A %
/// that starts no code stays as it is.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let hex = |i: usize| (*bytes.get(i)? as char).to_digit(16);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match (bytes[i], hex(i + 1), hex(i + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                i += 3;
            }
            (b, ..) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok().filter(|decoded| decoded != s)
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

/// Watches the theme directory non-recursively; any change fires the callback
/// once per debounced batch (150 ms).
pub struct ThemeWatcher {
    _folder: FolderWatcher,
}

impl ThemeWatcher {
    pub fn new<F>(dir: &Path, on_change: F) -> notify::Result<Self>
    where
        F: Fn() + Send + Sync + 'static,
    {
        let folder = FolderWatcher::new(Duration::from_millis(150), move |_| on_change())?;
        folder.watch(dir);
        Ok(Self { _folder: folder })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_reads_only_css_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.css"), "/* @name A\n@mode light */").unwrap();
        fs::write(dir.path().join("b.css"), "/* @name B\n@mode dark */").unwrap();
        fs::write(dir.path().join("c.txt"), "not a theme").unwrap();
        fs::write(dir.path().join("D.CSS"), "/* @name D\n@mode light */").unwrap();
        let files = list(dir.path()).unwrap();
        let names: Vec<&str> = files.iter().map(|f| f.file.as_str()).collect();
        assert!(names.contains(&"a.css"));
        assert!(names.contains(&"b.css"));
        assert!(names.contains(&"D.CSS"));
        assert!(!names.contains(&"c.txt"));
        // template.css was seeded
        assert!(names.contains(&"template.css"));
    }

    #[test]
    fn relative_png_becomes_data_uri() {
        let dir = tempfile::tempdir().unwrap();
        let png = [0x89u8, 0x50, 0x4e, 0x47, 1, 2, 3];
        fs::write(dir.path().join("bg.png"), png).unwrap();
        let css = ":root { --mdr-doc-pattern: url(./bg.png); }";
        let out = convert_urls(css, dir.path());
        assert!(out.contains("url(\"data:image/png;base64,"));
        assert!(!out.contains("bg.png"));
    }

    #[test]
    fn letters_that_change_length_in_lower_case_do_not_shift_the_url() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("纸纹.png"), [1u8; 4]).unwrap();
        fs::write(
            dir.path().join("a.css"),
            "/* @author İlker */ :root { --mdr-doc-pattern: url(纸纹.png); }",
        )
        .unwrap();
        let files = list(dir.path()).unwrap();
        let a = files.iter().find(|f| f.file == "a.css").unwrap();
        assert!(
            a.css.contains("İlker */ :root { --mdr-doc-pattern: url(\"data:image/png;base64,AQEBAQ==\"); }"),
            "{}",
            a.css
        );
    }

    #[test]
    fn quoted_names_with_brackets_and_encoded_names_are_found() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["paper (1).png", "my paper.png", "50%25.png", "纸.png"] {
            fs::write(dir.path().join(name), [1u8; 4]).unwrap();
        }
        for url in [
            "url(\"paper (1).png\")",
            "url( 'paper (1).png' )",
            "url(paper%20%281%29.png)",
            "url(my%20paper.png)",
            // a file with this very name comes before the decoded one
            "url(50%25.png)",
            "url(%E7%BA%B8.png)",
        ] {
            assert_eq!(
                convert_urls(&format!("a{{b:{url};c:d}}"), dir.path()),
                "a{b:url(\"data:image/png;base64,AQEBAQ==\");c:d}",
                "{url}"
            );
        }
    }

    #[test]
    fn encoded_names_cannot_leave_the_folder() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("themes");
        fs::create_dir(&dir).unwrap();
        fs::write(root.path().join("x.png"), [1u8; 4]).unwrap();
        fs::write(dir.join("x.txt"), "text").unwrap();
        let absolute = root.path().join("x.png").to_string_lossy().replace(':', "%3A");
        for value in [
            "%2e%2e%2fx.png",
            "%2e%2e/x.png",
            "..%5Cx.png",
            "x%2Etxt",
            "%ff.png",
            "x%2",
            "x%zz.png",
            &absolute,
            &absolute.replace('\\', "/"),
        ] {
            let css = format!("a{{b:url(\"{value}\")}}");
            assert_eq!(convert_urls(&css, &dir), css);
        }
    }

    #[test]
    fn odd_urls_are_copied_as_they_are() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("bg.png"), [1u8; 4]).unwrap();
        let image = "url(\"data:image/png;base64,AQEBAQ==\")";
        // the inner url( belongs to the picture, the last one is a real one
        let svg = "url(\"data:image/svg+xml,<svg><g fill='url(bg.png)'/></svg>\")";
        assert_eq!(convert_urls(&format!("{svg} url(bg.png)"), dir.path()), format!("{svg} {image}"));
        // no closing quote on the line
        let open = "/* url(\"bg.png) */\n";
        assert_eq!(convert_urls(&format!("{open}url(bg.png)"), dir.path()), format!("{open}{image}"));
    }

    #[test]
    fn escape_remote_and_big_files_untouched() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub").join("x.png"), [1u8; 8]).unwrap();
        fs::write(dir.path().join("big.png"), vec![0u8; (MAX_IMAGE_BYTES + 1) as usize]).unwrap();
        let css = concat!(
            "a{background:url(../sub/x.png)}",
            "b{background:url(big.png)}",
            "c{background:url(https://example.com/x.png)}",
            "d{background:url(\"//example.com/x.png\")}",
            "e{background:url(data:image/png;base64,AA==)}",
            "f{background:url(noext)}",
        );
        let out = convert_urls(css, dir.path());
        for bad in ["../sub/x.png", "big.png", "https://example.com", "//example.com", "noext"] {
            assert!(out.contains(bad), "expected untouched: {bad}");
        }
        assert!(out.contains("data:image/png;base64,AA=="));
        // no conversion happened
        assert_eq!(out.matches("base64,").count(), 1);
    }

    #[test]
    fn write_sanitizes_name_and_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let f1 = write_new(dir.path(), " 我的:主题*? ", "css1").unwrap();
        assert_eq!(f1, "我的主题.css");
        let f2 = write_new(dir.path(), "我的主题", "css2").unwrap();
        assert_eq!(f2, "我的主题 2.css");
        let f3 = write_new(dir.path(), "我的主题", "css3").unwrap();
        assert_eq!(f3, "我的主题 3.css");
        assert_eq!(fs::read_to_string(dir.path().join(&f1)).unwrap(), "css1");
        assert_eq!(fs::read_to_string(dir.path().join(&f2)).unwrap(), "css2");
    }

    #[test]
    fn template_written_only_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        ensure_dir(dir.path()).unwrap();
        let template = dir.path().join("template.css");
        assert!(template.exists());
        fs::write(&template, "custom").unwrap();
        ensure_dir(dir.path()).unwrap();
        assert_eq!(fs::read_to_string(&template).unwrap(), "custom");
    }

    #[test]
    fn read_one_rejects_traversal() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_one(dir.path(), "../x.css").is_err());
        assert!(read_one(dir.path(), "sub/x.css").is_err());
        assert!(read_one(dir.path(), "x.txt").is_err());
        fs::write(dir.path().join("ok.css"), "/* @name ok\n@mode light */").unwrap();
        assert!(read_one(dir.path(), "ok.css").is_ok());
    }

    #[test]
    fn a_theme_folder_created_again_stays_watched() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("themes");
        fs::create_dir(&dir).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let _watcher = ThemeWatcher::new(&dir, move || {
            let _ = tx.send(());
        })
        .unwrap();
        let settle = || std::iter::from_fn(|| rx.recv_timeout(Duration::from_secs(3)).ok()).count();

        fs::remove_dir_all(&dir).unwrap();
        fs::create_dir(&dir).unwrap();
        settle();
        fs::write(dir.join("a.css"), "x").unwrap();
        rx.recv_timeout(Duration::from_secs(10)).expect("edit in the new folder not noticed");
    }
}
