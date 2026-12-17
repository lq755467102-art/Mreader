use crate::docx::{write_docx, DocxDocument};
use crate::spreadsheet::{read_spreadsheet, write_xlsx, SheetData, SpreadsheetPayload};
use crate::watcher::FileWatcherManager;
use crate::win_integration::{self, WindowsIntegrationOptions, WindowsIntegrationStatus};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chardetng::EncodingDetector;
use encoding_rs::{UTF_16BE, UTF_16LE};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::State;

const MAX_TEXT_READ_BYTES: u64 = 32 * 1024 * 1024; // 32 MB
const MAX_BINARY_READ_BYTES: u64 = 64 * 1024 * 1024; // 64 MB
const MAX_TREE_DEPTH: usize = 5;
const MAX_TREE_ITEMS: usize = 2000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAction {
    pub kind: String, // "file" | "folder" | "new" | "newInDir" | "newAtPath"
    pub path: Option<String>,
}

pub struct AppState {
    pub pending_actions: Mutex<Vec<LaunchAction>>,
    pub allowed_roots: Mutex<HashSet<PathBuf>>,
    pub allowed_files: Mutex<HashSet<PathBuf>>,
    pub watcher: Mutex<Option<FileWatcherManager>>,
}

impl AppState {
    pub fn new(initial_actions: Vec<LaunchAction>) -> Self {
        Self {
            pending_actions: Mutex::new(initial_actions),
            allowed_roots: Mutex::new(HashSet::new()),
            allowed_files: Mutex::new(HashSet::new()),
            watcher: Mutex::new(None),
        }
    }

    pub fn allow_file_and_parent(&self, path: &Path) {
        let canon = canonicalize_loose(path);
        if let Ok(mut files) = self.allowed_files.lock() {
            files.insert(canon.clone());
        }
        if let Some(parent) = canon.parent() {
            if let Ok(mut roots) = self.allowed_roots.lock() {
                roots.insert(parent.to_path_buf());
            }
        }
    }

    pub fn allow_root(&self, dir: &Path) {
        let canon = canonicalize_loose(dir);
        if let Ok(mut roots) = self.allowed_roots.lock() {
            roots.insert(canon);
        }
    }

    pub fn is_path_allowed(&self, path: &Path) -> bool {
        let canon = canonicalize_loose(path);
        if let Ok(files) = self.allowed_files.lock() {
            if files.contains(&canon) {
                return true;
            }
        }
        if let Ok(roots) = self.allowed_roots.lock() {
            for root in roots.iter() {
                if canon.starts_with(root) {
                    return true;
                }
            }
        }
        false
    }
}

pub fn canonicalize_loose(path: &Path) -> PathBuf {
    if let Ok(p) = std::fs::canonicalize(path) {
        return strip_win_verbatim(p);
    }
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(windows)]
fn strip_win_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p
}

#[cfg(not(windows))]
fn strip_win_verbatim(p: PathBuf) -> PathBuf {
    p
}

pub fn parse_cli_args(args: &[String]) -> Vec<LaunchAction> {
    let mut actions = Vec::new();
    let mut i = 1; // skip executable path
    while i < args.len() {
        let arg = args[i].trim();
        if arg.is_empty() {
            i += 1;
            continue;
        }
        if arg == "--new" || arg == "-n" {
            actions.push(LaunchAction {
                kind: "new".to_string(),
                path: None,
            });
            i += 1;
            continue;
        }
        if arg == "--new-in" {
            if let Some(dir) = args.get(i + 1) {
                let mut cleaned = dir.trim().trim_matches('"').to_string();
                #[cfg(windows)]
                if cleaned.len() == 2 && cleaned.ends_with(':') {
                    cleaned.push('\\');
                }
                actions.push(LaunchAction {
                    kind: "newInDir".to_string(),
                    path: Some(cleaned),
                });
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }

        let cleaned = arg.trim_matches('"');
        let pb = PathBuf::from(cleaned);
        if pb.is_dir() {
            actions.push(LaunchAction {
                kind: "folder".to_string(),
                path: Some(canonicalize_loose(&pb).to_string_lossy().to_string()),
            });
        } else if pb.exists() {
            actions.push(LaunchAction {
                kind: "file".to_string(),
                path: Some(canonicalize_loose(&pb).to_string_lossy().to_string()),
            });
        } else if pb.extension().is_some() {
            actions.push(LaunchAction {
                kind: "newAtPath".to_string(),
                path: Some(canonicalize_loose(&pb).to_string_lossy().to_string()),
            });
        }
        i += 1;
    }
    actions
}

fn decode_text_bytes(bytes: &[u8]) -> (String, String) {
    if bytes.is_empty() {
        return (String::new(), "UTF-8".to_string());
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let content = String::from_utf8_lossy(&bytes[3..]).into_owned();
        return (content, "UTF-8 BOM".to_string());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = UTF_16LE.decode(&bytes[2..]);
        return (cow.into_owned(), "UTF-16 LE".to_string());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = UTF_16BE.decode(&bytes[2..]);
        return (cow.into_owned(), "UTF-16 BE".to_string());
    }
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return (utf8.to_string(), "UTF-8".to_string());
    }

    let mut detector = EncodingDetector::new();
    detector.feed(bytes, true);
    let encoding = detector.guess(Some(b"cn"), true);
    let (cow, _, _) = encoding.decode(bytes);
    (cow.into_owned(), encoding.name().to_uppercase())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFilePayload {
    pub path: String,
    pub dir_path: String,
    pub content: String,
    pub encoding: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub is_empty: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileResult {
    pub path: String,
    pub dir_path: String,
    pub size: u64,
    pub mtime_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMetaPayload {
    pub path: String,
    pub dir_path: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub exists: bool,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFilePayload {
    pub path: String,
    pub dir_path: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub kind: String, // "dir" | "file"
    pub name: String,
    pub path: String,
    pub children: Option<Vec<TreeNode>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub root_path: String,
    pub root_name: String,
    pub items: Vec<TreeNode>,
    pub truncated: bool,
}

#[tauri::command]
pub fn get_startup_actions(state: State<'_, AppState>) -> Vec<LaunchAction> {
    let Ok(mut guard) = state.pending_actions.lock() else {
        return Vec::new();
    };
    let actions = guard.clone();
    guard.clear();
    actions
}

#[tauri::command]
pub fn read_text_file(path: String, state: State<'_, AppState>) -> Result<TextFilePayload, String> {
    let pb = canonicalize_loose(Path::new(&path));
    let meta = std::fs::metadata(&pb).map_err(|e| format!("无法打开文件: {}", e))?;
    if !meta.is_file() {
        return Err("目标路径不是普通文件".to_string());
    }
    if meta.len() > MAX_TEXT_READ_BYTES {
        return Err(format!(
            "文件体积过大（{} MB），超过 32 MB 文本阅读上限",
            meta.len() / (1024 * 1024)
        ));
    }

    let bytes = std::fs::read(&pb).map_err(|e| format!("读取文件失败: {}", e))?;
    let (content, encoding) = decode_text_bytes(&bytes);
    let is_empty = bytes.is_empty() || content.trim().is_empty();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    state.allow_file_and_parent(&pb);

    Ok(TextFilePayload {
        path: pb.to_string_lossy().to_string(),
        dir_path: pb
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        content,
        encoding,
        size: meta.len(),
        mtime_ms,
        is_empty,
    })
}

pub fn encode_text_bytes(content: &str, encoding_label: &str) -> Result<Vec<u8>, String> {
    let label = encoding_label.trim();
    let upper = label.to_ascii_uppercase().replace('_', "-").replace(' ', "-");
    if label.is_empty() || upper == "UTF-8" || upper == "UTF8" {
        return Ok(content.as_bytes().to_vec());
    }
    if upper == "UTF-8-BOM" || upper == "UTF8-BOM" {
        let mut out = vec![0xEF, 0xBB, 0xBF];
        out.extend_from_slice(content.as_bytes());
        return Ok(out);
    }

    if upper.contains("UTF-16") {
        let be = upper.contains("BE");
        let mut out = Vec::with_capacity(2 + content.len() * 2);
        out.extend_from_slice(if be { &[0xFE, 0xFF] } else { &[0xFF, 0xFE] });
        for unit in content.encode_utf16() {
            out.extend_from_slice(&if be {
                unit.to_be_bytes()
            } else {
                unit.to_le_bytes()
            });
        }
        return Ok(out);
    }

    let encoding = encoding_rs::Encoding::for_label(label.as_bytes())
        .or_else(|| encoding_rs::Encoding::for_label(upper.as_bytes()))
        .ok_or_else(|| {
            format!(
                "无法按原来的 {} 编码保存，已停止写入，避免把文件改成别的编码",
                label
            )
        })?;

    let (bytes, _, had_errors) = encoding.encode(content);
    if had_errors {
        return Err(format!(
            "有字符无法用 {} 保存，已停止写入，避免写坏原文件",
            encoding.name()
        ));
    }
    Ok(bytes.into_owned())
}

#[tauri::command]
pub fn write_text_file(
    path: String,
    content: String,
    encoding: Option<String>,
    state: State<'_, AppState>,
) -> Result<SaveFileResult, String> {
    let pb = canonicalize_loose(Path::new(&path));
    if let Some(parent) = pb.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建父目录: {}", e))?;
    }

    if let Ok(guard) = state.watcher.lock() {
        if let Some(w) = guard.as_ref() {
            w.suppress_path(&pb);
        }
    }

    let encoded = encode_text_bytes(&content, encoding.as_deref().unwrap_or("UTF-8"))?;
    let tmp = crate::temp_sibling(&pb);
    if let Err(e) = std::fs::write(&tmp, &encoded) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("保存文件失败: {}", e));
    }
    crate::replace_with_temp(&tmp, &pb)?;
    state.allow_file_and_parent(&pb);

    let meta = std::fs::metadata(&pb).map_err(|e| format!("读取已保存文件信息失败: {}", e))?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    Ok(SaveFileResult {
        path: pb.to_string_lossy().to_string(),
        dir_path: pb
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        size: meta.len(),
        mtime_ms,
    })
}

#[tauri::command]
pub fn remove_file(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let pb = canonicalize_loose(Path::new(&path));
    let allowed = state
        .allowed_files
        .lock()
        .map(|files| files.contains(&pb))
        .unwrap_or(false);
    if !allowed {
        return Err("没有权限删除这个文件".to_string());
    }
    if !pb.is_file() {
        return Err("只能删除已经打开过的普通文件".to_string());
    }
    if let Ok(guard) = state.watcher.lock() {
        if let Some(watcher) = guard.as_ref() {
            watcher.suppress_path(&pb);
        }
    }
    std::fs::remove_file(&pb).map_err(|e| format!("无法删除原文件: {}", e))
}

#[tauri::command]
pub fn get_file_meta(path: String, state: State<'_, AppState>) -> Result<FileMetaPayload, String> {
    let pb = canonicalize_loose(Path::new(&path));
    if !pb.exists() {
        return Ok(FileMetaPayload {
            path: pb.to_string_lossy().to_string(),
            dir_path: pb
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            size: 0,
            mtime_ms: 0,
            exists: false,
            is_dir: false,
        });
    }
    let meta = std::fs::metadata(&pb).map_err(|e| format!("无法读取文件信息: {}", e))?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    state.allow_file_and_parent(&pb);

    Ok(FileMetaPayload {
        path: pb.to_string_lossy().to_string(),
        dir_path: pb
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        size: meta.len(),
        mtime_ms,
        exists: true,
        is_dir: meta.is_dir(),
    })
}

#[tauri::command]
pub fn read_binary_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<BinaryFilePayload, String> {
    let pb = canonicalize_loose(Path::new(&path));
    let meta = std::fs::metadata(&pb).map_err(|e| format!("无法打开文件: {}", e))?;
    if meta.len() > MAX_BINARY_READ_BYTES {
        return Err("文件超过 64 MB 预览上限，建议使用系统默认程序打开".to_string());
    }
    let bytes = std::fs::read(&pb).map_err(|e| format!("读取文件失败: {}", e))?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    state.allow_file_and_parent(&pb);

    Ok(BinaryFilePayload {
        path: pb.to_string_lossy().to_string(),
        dir_path: pb
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        size: meta.len(),
        mtime_ms,
        base64: BASE64.encode(bytes),
    })
}

#[tauri::command]
pub fn read_spreadsheet_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<SpreadsheetPayload, String> {
    let pb = canonicalize_loose(Path::new(&path));
    state.allow_file_and_parent(&pb);
    read_spreadsheet(&pb)
}

#[tauri::command]
pub fn write_xlsx_file(
    path: String,
    sheets: Vec<SheetData>,
    state: State<'_, AppState>,
) -> Result<SaveFileResult, String> {
    let pb = canonicalize_loose(Path::new(&path));
    if let Ok(guard) = state.watcher.lock() {
        if let Some(w) = guard.as_ref() {
            w.suppress_path(&pb);
        }
    }
    let (size, mtime_ms) = write_xlsx(&pb, &sheets)?;
    state.allow_file_and_parent(&pb);
    Ok(SaveFileResult {
        path: pb.to_string_lossy().to_string(),
        dir_path: pb
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        size,
        mtime_ms,
    })
}

#[tauri::command]
pub fn write_docx_file(
    path: String,
    doc: DocxDocument,
    state: State<'_, AppState>,
) -> Result<SaveFileResult, String> {
    let pb = canonicalize_loose(Path::new(&path));
    if let Ok(guard) = state.watcher.lock() {
        if let Some(w) = guard.as_ref() {
            w.suppress_path(&pb);
        }
    }
    let (size, mtime_ms) = write_docx(&pb, &doc)?;
    state.allow_file_and_parent(&pb);
    Ok(SaveFileResult {
        path: pb.to_string_lossy().to_string(),
        dir_path: pb
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        size,
        mtime_ms,
    })
}

fn should_skip_dir(name: &str) -> bool {
    matches!(
        name.to_lowercase().as_str(),
        ".git"
            | "node_modules"
            | "target"
            | ".svn"
            | ".hg"
            | "__pycache__"
            | ".next"
            | ".nuxt"
            | ".idea"
            | ".vscode"
    )
}

fn is_supported_tree_file(name: &str) -> bool {
    let lower = name.to_lowercase();
    if lower == "dockerfile" || lower == "makefile" || lower == "readme" || lower == "license" {
        return true;
    }
    let Some(ext) = Path::new(&lower).extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext,
        "md" | "markdown"
            | "mdown"
            | "mkd"
            | "mkdn"
            | "mdx"
            | "txt"
            | "log"
            | "json"
            | "jsonc"
            | "yaml"
            | "yml"
            | "xml"
            | "toml"
            | "ini"
            | "conf"
            | "cfg"
            | "env"
            | "csv"
            | "tsv"
            | "xlsx"
            | "xls"
            | "xlsm"
            | "ods"
            | "docx"
            | "pdf"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "svg"
            | "bmp"
            | "ico"
            | "js"
            | "mjs"
            | "cjs"
            | "ts"
            | "jsx"
            | "tsx"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "cs"
            | "html"
            | "htm"
            | "css"
            | "scss"
            | "sql"
            | "sh"
            | "ps1"
            | "bat"
            | "cmd"
            | "vue"
            | "svelte"
            | "pptx"
            | "ppt"
            | "doc"
    )
}

fn scan_dir(dir: &Path, depth: usize, count: &mut usize, truncated: &mut bool) -> Vec<TreeNode> {
    if depth > MAX_TREE_DEPTH || *count >= MAX_TREE_ITEMS {
        if *count >= MAX_TREE_ITEMS {
            *truncated = true;
        }
        return Vec::new();
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let mut files: Vec<(String, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".env" && name != ".gitignore" {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if !should_skip_dir(&name) {
                dirs.push((name, path));
            }
        } else if is_supported_tree_file(&name) {
            files.push((name, path));
        }
    }

    dirs.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    files.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));

    let mut result = Vec::new();
    for (name, path) in dirs {
        if *count >= MAX_TREE_ITEMS {
            *truncated = true;
            break;
        }
        let children = scan_dir(&path, depth + 1, count, truncated);
        if !children.is_empty() {
            *count += 1;
            result.push(TreeNode {
                kind: "dir".to_string(),
                name,
                path: path.to_string_lossy().to_string(),
                children: Some(children),
            });
        }
    }

    for (name, path) in files {
        if *count >= MAX_TREE_ITEMS {
            *truncated = true;
            break;
        }
        *count += 1;
        result.push(TreeNode {
            kind: "file".to_string(),
            name,
            path: path.to_string_lossy().to_string(),
            children: None,
        });
    }

    result
}

#[tauri::command]
pub fn list_directory_files(
    dir_path: String,
    state: State<'_, AppState>,
) -> Result<DirectoryListing, String> {
    let pb = canonicalize_loose(Path::new(&dir_path));
    if !pb.is_dir() {
        return Err("所选路径不是有效文件夹".to_string());
    }
    state.allow_root(&pb);

    let mut count = 0usize;
    let mut truncated = false;
    let items = scan_dir(&pb, 0, &mut count, &mut truncated);
    let root_name = pb
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| pb.to_string_lossy().to_string());

    Ok(DirectoryListing {
        root_path: pb.to_string_lossy().to_string(),
        root_name,
        items,
        truncated,
    })
}

#[tauri::command]
pub fn suggest_new_file_path(dir_path: String, base_name: String, ext: String) -> String {
    let dir = canonicalize_loose(Path::new(&dir_path));
    let clean_ext = if ext.starts_with('.') {
        ext
    } else {
        format!(".{}", ext)
    };
    let candidate = dir.join(format!("{}{}", base_name, clean_ext));
    if !candidate.exists() {
        return candidate.to_string_lossy().to_string();
    }
    for n in 2..=999 {
        let next = dir.join(format!("{} {}{}", base_name, n, clean_ext));
        if !next.exists() {
            return next.to_string_lossy().to_string();
        }
    }
    dir.join(format!("{}_{}{}", base_name, 1000, clean_ext))
        .to_string_lossy()
        .to_string()
}

#[tauri::command]
pub fn resolve_relative_path(
    base_file: String,
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let decoded = percent_encoding::percent_decode_str(&rel_path)
        .decode_utf8_lossy()
        .into_owned();
    let without_hash = decoded.split('#').next().unwrap_or(&decoded);
    let without_query = without_hash.split('?').next().unwrap_or(without_hash);

    let base_dir = Path::new(&base_file)
        .parent()
        .ok_or_else(|| "无法定位基准目录".to_string())?;
    let joined = canonicalize_loose(&base_dir.join(without_query));
    state.allow_file_and_parent(&joined);
    Ok(joined.to_string_lossy().to_string())
}

#[tauri::command]
pub fn watch_paths(paths: Vec<String>, state: State<'_, AppState>) {
    if let Ok(mut guard) = state.watcher.lock() {
        if let Some(w) = guard.as_mut() {
            w.set_watched_paths(&paths);
        }
    }
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    let pb = PathBuf::from(&path);
    #[cfg(windows)]
    {
        if pb.is_file() {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", pb.to_string_lossy()))
                .spawn()
                .map_err(|e| format!("无法打开资源管理器: {}", e))?;
        } else {
            std::process::Command::new("explorer.exe")
                .arg(&pb)
                .spawn()
                .map_err(|e| format!("无法打开文件夹: {}", e))?;
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        if pb.is_file() {
            std::process::Command::new("open")
                .arg("-R")
                .arg(&pb)
                .spawn()
                .map_err(|e| format!("无法在访达中显示: {}", e))?;
        } else {
            std::process::Command::new("open")
                .arg(&pb)
                .spawn()
                .map_err(|e| format!("无法打开文件夹: {}", e))?;
        }
        return Ok(());
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let dir = if pb.is_file() {
            pb.parent().unwrap_or(&pb)
        } else {
            &pb
        };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器: {}", e))?;
        Ok(())
    }
}

#[tauri::command]
pub fn open_with_default_app(path: String) -> Result<(), String> {
    let pb = canonicalize_loose(Path::new(&path));
    if !pb.exists() {
        return Err("目标文件不存在".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let quoted = pb.to_string_lossy().replace('"', "");
        let command = format!("start \"\" \"{}\"", quoted);
        std::process::Command::new("cmd")
            .args(["/C", &command])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法调用系统默认程序打开: {}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&pb)
            .spawn()
            .map_err(|e| format!("无法调用系统默认程序打开: {}", e))?;
        return Ok(());
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&pb)
            .spawn()
            .map_err(|e| format!("无法调用系统默认程序打开: {}", e))?;
        Ok(())
    }
}

#[tauri::command]
pub fn open_windows_default_apps_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:defaultapps"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法打开系统默认应用设置: {}", e))?;
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        Err("此快捷入口仅适用于 Windows 系统".to_string())
    }
}

#[tauri::command]
pub fn get_windows_integration() -> WindowsIntegrationStatus {
    win_integration::get_status()
}

#[tauri::command]
pub fn set_windows_integration(
    options: WindowsIntegrationOptions,
) -> Result<WindowsIntegrationStatus, String> {
    win_integration::apply(options)
}

#[tauri::command]
pub fn get_platform_info() -> serde_json::Value {
    serde_json::json!({
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_text_bytes_keeps_original_encoding() {
        assert_eq!(encode_text_bytes("你好", "UTF-8").unwrap(), "你好".as_bytes());
        let gbk = encode_text_bytes("中文", "GBK").unwrap();
        assert_eq!(gbk, vec![0xD6, 0xD0, 0xCE, 0xC4]);
        assert!(encode_text_bytes("😀", "GBK").unwrap_err().contains("停止写入"));
        let utf16 = encode_text_bytes("A", "UTF-16 LE").unwrap();
        assert_eq!(&utf16[..4], &[0xFF, 0xFE, b'A', 0x00]);
        let bom = encode_text_bytes("a", "UTF-8 BOM").unwrap();
        assert_eq!(bom, vec![0xEF, 0xBB, 0xBF, b'a']);
    }

    #[test]
    fn strip_win_verbatim_keeps_unc_and_drive_paths() {
        assert_eq!(
            strip_win_verbatim(PathBuf::from(r"\\?\UNC\server\share\笔记.md")),
            PathBuf::from(r"\\server\share\笔记.md")
        );
        assert_eq!(
            strip_win_verbatim(PathBuf::from(r"\\?\C:\docs\a.md")),
            PathBuf::from(r"C:\docs\a.md")
        );
    }

    #[test]
    fn parse_cli_args_handles_new_and_drive_root() {
        let args = vec![
            "Mreader.exe".to_string(),
            "--new".to_string(),
            "--new-in".to_string(),
            "C:\"".to_string(),
        ];
        let actions = parse_cli_args(&args);
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].kind, "new");
        assert_eq!(actions[1].kind, "newInDir");
        #[cfg(windows)]
        assert_eq!(actions[1].path.as_deref(), Some("C:\\"));
    }
}
