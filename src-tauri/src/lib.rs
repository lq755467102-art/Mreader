mod commands;
mod docx;
mod spreadsheet;
mod watcher;
mod win_integration;

#[cfg(any(target_os = "macos", target_os = "ios"))]
use commands::LaunchAction;
use commands::{canonicalize_loose, parse_cli_args, AppState};
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};
use watcher::FileWatcherManager;

pub(crate) fn temp_sibling(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    parent.join(format!(".{}.{}.mreader-tmp", name, std::process::id()))
}

pub(crate) fn replace_with_temp(tmp: &Path, dest: &Path) -> Result<(), String> {
    if !dest.exists() {
        return std::fs::rename(tmp, dest).map_err(|e| format!("无法完成保存: {}", e));
    }
    let backup_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let backup = dest
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!(".{}.mreader-bak", backup_name));
    let _ = std::fs::remove_file(&backup);
    std::fs::rename(dest, &backup).map_err(|e| {
        let _ = std::fs::remove_file(tmp);
        format!("原文件正在被占用，没有改动它: {}", e)
    })?;
    if let Err(e) = std::fs::rename(tmp, dest) {
        let restored = std::fs::rename(&backup, dest);
        let _ = std::fs::remove_file(tmp);
        return Err(match restored {
            Ok(()) => format!("保存没有完成，原来的文件还在: {}", e),
            Err(restore_err) => format!(
                "保存没有完成。原文件暂存在 {}，请手动改回。替换失败: {}；恢复失败: {}",
                backup.display(),
                e,
                restore_err
            ),
        });
    }
    let _ = std::fs::remove_file(&backup);
    Ok(())
}

fn guess_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        "txt" | "md" | "markdown" | "csv" | "tsv" => "text/plain; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn extract_query_param(uri: &str, key: &str) -> Option<String> {
    let query = uri.split('?').nth(1)?;
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        let k = parts.next()?;
        let v = parts.next().unwrap_or("");
        if k == key {
            return Some(
                percent_encoding::percent_decode_str(v)
                    .decode_utf8_lossy()
                    .into_owned(),
            );
        }
    }
    None
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_args: Vec<String> = std::env::args().collect();
    let initial_actions = parse_cli_args(&initial_args);
    let app_state = AppState::new(initial_actions);

    let builder = tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let actions = parse_cli_args(&argv);
            if !actions.is_empty() {
                if let Some(state) = app.try_state::<AppState>() {
                    if let Ok(mut pending) = state.pending_actions.lock() {
                        pending.extend(actions.iter().cloned());
                    }
                    for act in &actions {
                        if let Some(ref p) = act.path {
                            let pb = Path::new(p);
                            if pb.is_dir() {
                                state.allow_root(pb);
                            } else {
                                state.allow_file_and_parent(pb);
                            }
                        }
                    }
                }
                let _ = app.emit("mreader:open-actions", &actions);
            }
            focus_main_window(app);
        }))
        .register_uri_scheme_protocol("mreader-asset", |ctx, request| {
            let uri_str = request.uri().to_string();
            let Some(raw_path) = extract_query_param(&uri_str, "path") else {
                return tauri::http::Response::builder()
                    .status(400)
                    .body(b"Missing path parameter".to_vec())
                    .unwrap();
            };

            let pb = canonicalize_loose(Path::new(&raw_path));
            let allowed = ctx
                .app_handle()
                .try_state::<AppState>()
                .map(|s| s.is_path_allowed(&pb))
                .unwrap_or(false);

            if !allowed {
                return tauri::http::Response::builder()
                    .status(403)
                    .body(b"Forbidden local asset path".to_vec())
                    .unwrap();
            }

            match std::fs::read(&pb) {
                Ok(bytes) => {
                    let mime = guess_mime_type(&pb);
                    tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Access-Control-Allow-Origin", "*")
                        .header("Cache-Control", "no-store")
                        .body(bytes)
                        .unwrap()
                }
                Err(_) => tauri::http::Response::builder()
                    .status(404)
                    .body(b"Asset not found".to_vec())
                    .unwrap(),
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let state = app.state::<AppState>();

            // Pre-authorize startup action paths
            if let Ok(actions) = state.pending_actions.lock() {
                for act in actions.iter() {
                    if let Some(ref p) = act.path {
                        let pb = Path::new(p);
                        if pb.is_dir() {
                            state.allow_root(pb);
                        } else {
                            state.allow_file_and_parent(pb);
                        }
                    }
                }
            }

            let watcher = FileWatcherManager::new(handle);
            if let Ok(mut guard) = state.watcher.lock() {
                *guard = Some(watcher);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_startup_actions,
            commands::read_text_file,
            commands::write_text_file,
            commands::remove_file,
            commands::get_file_meta,
            commands::read_binary_file,
            commands::read_spreadsheet_file,
            commands::write_xlsx_file,
            commands::write_docx_file,
            commands::list_directory_files,
            commands::suggest_new_file_path,
            commands::resolve_relative_path,
            commands::watch_paths,
            commands::reveal_in_explorer,
            commands::open_with_default_app,
            commands::open_windows_default_apps_settings,
            commands::get_windows_integration,
            commands::set_windows_integration,
            commands::get_platform_info,
        ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Mreader application");

    app.run(|app_handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = event {
            let mut actions = Vec::new();
            for url in urls {
                if let Ok(pb) = url.to_file_path() {
                    let canon = canonicalize_loose(&pb);
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        if canon.is_dir() {
                            state.allow_root(&canon);
                        } else {
                            state.allow_file_and_parent(&canon);
                        }
                    }
                    actions.push(LaunchAction {
                        kind: if canon.is_dir() {
                            "folder".to_string()
                        } else {
                            "file".to_string()
                        },
                        path: Some(canon.to_string_lossy().to_string()),
                    });
                }
            }
            if !actions.is_empty() {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    if let Ok(mut pending) = state.pending_actions.lock() {
                        pending.extend(actions.clone());
                    }
                }
                let _ = app_handle.emit("mreader:open-actions", &actions);
                focus_main_window(app_handle);
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        let _ = (app_handle, event);
    });
}
