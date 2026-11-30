use notify::RecursiveMode;
use tauri::Manager;
use notify_debouncer_full::{new_debouncer, DebounceEventResult, Debouncer, RecommendedCache};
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
        return Err("invalid theme file name".to_string());
    }
    let path = dir.join(file);
    if path.extension().map(|x| x.to_string_lossy().eq_ignore_ascii_case("css")) != Some(true) {
        return Err("not a css file".to_string());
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
    Err("too many theme files with this name".to_string())
}

/// Rewrites relative url(...) references to sibling image files as data URIs.
/// Remote addresses and data: URIs are passed through untouched; paths that
/// escape the theme directory, unsupported extensions, and files over 5MB are
/// also left as-is (CSP blocks whatever they resolve to).
fn convert_urls(css: &str, dir: &Path) -> String {
    let lower = css.to_lowercase();
    let mut out = String::with_capacity(css.len());
    let mut pos = 0;
    while let Some(off) = lower[pos..].find("url(") {
        let start = pos + off;
        out.push_str(&css[pos..start]);
        // find the closing paren; url() values here are simple, no nesting
        let open = start + 4;
        let Some(close) = css[open..].find(')').map(|i| open + i) else {
            out.push_str(&css[start..]);
            return out;
        };
        let raw = css[open..close].trim();
        let unquoted = raw.trim_matches(|c| c == '"' || c == '\'').trim();
        match data_uri(unquoted, dir) {
            Some(uri) => {
                out.push_str("url(\"");
                out.push_str(&uri);
                out.push_str("\")");
            }
            None => out.push_str(&css[start..=close]),
        }
        pos = close + 1;
    }
    out.push_str(&css[pos..]);
    out
}

fn data_uri(value: &str, dir: &Path) -> Option<String> {
    let low = value.to_lowercase();
    if low.starts_with("http:") || low.starts_with("https:") || low.starts_with("//") || low.starts_with("data:") {
        return None;
    }
    if value.is_empty() || value.starts_with('#') {
        return None;
    }
    let rel = Path::new(value);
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
    let bytes = fs::read(&path).ok()?;
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/svg+xml",
    };
    Some(format!("data:{mime};base64,{}", base64(&bytes)))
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
    _debouncer: Debouncer<notify::RecommendedWatcher, RecommendedCache>,
}

impl ThemeWatcher {
    pub fn new<F>(dir: &Path, on_change: F) -> notify::Result<Self>
    where
        F: Fn() + Send + Sync + 'static,
    {
        let mut debouncer = new_debouncer(
            Duration::from_millis(150),
            None,
            move |res: DebounceEventResult| {
                if res.is_ok() {
                    on_change();
                }
            },
        )?;
        debouncer.watch(dir, RecursiveMode::NonRecursive)?;
        Ok(Self {
            _debouncer: debouncer,
        })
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
}
