use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangedEvent {
    pub path: String,
    pub kind: String,
}

#[derive(Default)]
struct WatcherInner {
    watched_files: HashMap<String, String>, // normalized_key -> original_path
    watched_dirs: HashSet<PathBuf>,
    suppressed_until: HashMap<String, Instant>,
    last_emit: HashMap<String, Instant>,
}

pub fn normalize_path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        raw.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw
    }
}

pub struct FileWatcherManager {
    watcher: Option<RecommendedWatcher>,
    inner: Arc<Mutex<WatcherInner>>,
}

impl FileWatcherManager {
    pub fn new(app_handle: AppHandle) -> Self {
        let inner = Arc::new(Mutex::new(WatcherInner::default()));
        let inner_cb = Arc::clone(&inner);

        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else { return };
            let kind_str = match event.kind {
                EventKind::Modify(_) | EventKind::Create(_) => "change",
                EventKind::Remove(_) => "unlink",
                _ => return,
            };

            let now = Instant::now();
            let mut to_emit: Vec<FileChangedEvent> = Vec::new();

            if let Ok(mut guard) = inner_cb.lock() {
                for path in event.paths {
                    let key = normalize_path_key(&path);
                    let Some(original_path) = guard.watched_files.get(&key).cloned() else {
                        continue;
                    };

                    if let Some(until) = guard.suppressed_until.get(&key) {
                        if now < *until {
                            continue;
                        }
                    }

                    if let Some(prev) = guard.last_emit.get(&key) {
                        if now.duration_since(*prev) < Duration::from_millis(180) {
                            continue;
                        }
                    }
                    guard.last_emit.insert(key, now);

                    let effective_kind = if kind_str == "unlink" && Path::new(&original_path).exists() {
                        "change"
                    } else {
                        kind_str
                    };

                    to_emit.push(FileChangedEvent {
                        path: original_path,
                        kind: effective_kind.to_string(),
                    });
                }
            }

            for payload in to_emit {
                let _ = app_handle.emit("mreader:file-changed", payload);
            }
        })
        .ok();

        Self { watcher, inner }
    }

    pub fn suppress_path(&self, path: &Path) {
        if let Ok(mut guard) = self.inner.lock() {
            let key = normalize_path_key(path);
            guard
                .suppressed_until
                .insert(key, Instant::now() + Duration::from_millis(1400));
        }
    }

    pub fn set_watched_paths(&mut self, paths: &[String]) {
        let mut new_files: HashMap<String, String> = HashMap::new();
        let mut target_dirs: HashSet<PathBuf> = HashSet::new();

        for p in paths {
            let pb = PathBuf::from(p);
            if let Some(parent) = pb.parent() {
                if parent.exists() {
                    target_dirs.insert(parent.to_path_buf());
                }
            }
            new_files.insert(normalize_path_key(&pb), p.clone());
        }

        let (to_unwatch, to_watch): (Vec<PathBuf>, Vec<PathBuf>) = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.watched_files = new_files;

            let remove_dirs: Vec<PathBuf> = guard
                .watched_dirs
                .difference(&target_dirs)
                .cloned()
                .collect();
            let add_dirs: Vec<PathBuf> = target_dirs
                .difference(&guard.watched_dirs)
                .cloned()
                .collect();

            guard.watched_dirs = target_dirs;
            (remove_dirs, add_dirs)
        };

        if let Some(watcher) = self.watcher.as_mut() {
            for dir in to_unwatch {
                let _ = watcher.unwatch(&dir);
            }
            for dir in to_watch {
                let _ = watcher.watch(&dir, RecursiveMode::NonRecursive);
            }
        }
    }
}
