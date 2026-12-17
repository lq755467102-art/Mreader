import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';

const isTauriEnv = typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);

let cachedPlatform = null;

export function isDesktopApp() {
  return isTauriEnv;
}

export async function getPlatformInfo() {
  if (cachedPlatform) return cachedPlatform;
  if (!isTauriEnv) {
    cachedPlatform = { os: 'web', arch: 'unknown', version: '1.0.0' };
    return cachedPlatform;
  }
  cachedPlatform = await invoke('get_platform_info');
  return cachedPlatform;
}

export function buildAssetUrl(absPath) {
  if (!absPath) return '';
  const encoded = encodeURIComponent(absPath);
  const isWin = cachedPlatform
    ? cachedPlatform.os === 'windows'
    : /windows/i.test(navigator.userAgent || '');
  if (isWin) {
    return `http://mreader-asset.localhost/file?path=${encoded}`;
  }
  return `mreader-asset://localhost/file?path=${encoded}`;
}

export async function getStartupActions() {
  if (!isTauriEnv) return [];
  return invoke('get_startup_actions');
}

export async function readTextFile(path) {
  return invoke('read_text_file', { path });
}

export async function writeTextFile(path, content, encoding = 'UTF-8') {
  return invoke('write_text_file', { path, content, encoding });
}

export async function removeFile(path) {
  return invoke('remove_file', { path });
}

export async function getFileMeta(path) {
  return invoke('get_file_meta', { path });
}

export async function readBinaryFile(path) {
  return invoke('read_binary_file', { path });
}

export async function readSpreadsheetFile(path) {
  return invoke('read_spreadsheet_file', { path });
}

export async function writeXlsxFile(path, sheets) {
  return invoke('write_xlsx_file', { path, sheets });
}

export async function writeDocxFile(path, doc) {
  return invoke('write_docx_file', { path, doc });
}

export async function listDirectoryFiles(dirPath) {
  return invoke('list_directory_files', { dirPath });
}

export async function suggestNewFilePath(dirPath, baseName, ext) {
  return invoke('suggest_new_file_path', { dirPath, baseName, ext });
}

export async function resolveRelativePath(baseFile, relPath) {
  return invoke('resolve_relative_path', { baseFile, relPath });
}

export async function watchPaths(paths) {
  if (!isTauriEnv) return;
  return invoke('watch_paths', { paths });
}

export async function revealInExplorer(path) {
  if (!isTauriEnv || !path) return;
  return invoke('reveal_in_explorer', { path });
}

export async function openWithDefaultApp(path) {
  if (!isTauriEnv || !path) return;
  return invoke('open_with_default_app', { path });
}

export async function openExternalUrl(url) {
  if (!url) return;
  if (isTauriEnv) {
    return openUrl(url);
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function openWindowsDefaultAppsSettings() {
  if (!isTauriEnv) return;
  return invoke('open_windows_default_apps_settings');
}

export async function getWindowsIntegration() {
  if (!isTauriEnv) {
    return {
      supported: false,
      exePath: '',
      dirContextNew: false,
      shellNewMd: false,
      fileContextOpen: false,
      associateMd: false,
    };
  }
  return invoke('get_windows_integration');
}

export async function setWindowsIntegration(options) {
  return invoke('set_windows_integration', { options });
}

export async function pickFilesToOpen() {
  if (!isTauriEnv) return [];
  const selected = await openDialog({
    multiple: true,
    directory: false,
    title: '选择要打开的文档',
    filters: [
      {
        name: '所有支持的工作文档',
        extensions: [
          'md', 'markdown', 'mdown', 'mkd', 'mkdn', 'mdx',
          'txt', 'log', 'json', 'yaml', 'yml', 'xml', 'toml', 'ini', 'conf',
          'csv', 'tsv', 'xlsx', 'xls', 'ods',
          'pdf', 'docx',
          'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
          'js', 'ts', 'jsx', 'tsx', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'cs', 'html', 'css', 'sql', 'sh', 'ps1',
        ],
      },
      { name: 'Markdown 文档', extensions: ['md', 'markdown', 'mdown', 'mkd', 'mdx'] },
      { name: '表格文件', extensions: ['csv', 'tsv', 'xlsx', 'xls', 'ods'] },
      { name: 'PDF 与 Word', extensions: ['pdf', 'docx'] },
      { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickFolderToOpen() {
  if (!isTauriEnv) return null;
  const selected = await openDialog({
    multiple: false,
    directory: true,
    title: '选择文档文件夹',
  });
  return typeof selected === 'string' ? selected : null;
}

export async function pickSaveFilePath({ defaultPath = '', title = '保存文档', filters = null } = {}) {
  if (!isTauriEnv) return null;
  const effectiveFilters = filters || [
    { name: 'Markdown 文档', extensions: ['md', 'markdown'] },
    { name: 'Word 文档', extensions: ['docx'] },
    { name: 'Excel 表格', extensions: ['xlsx'] },
    { name: '表格 CSV / TSV', extensions: ['csv', 'tsv'] },
    { name: '纯文本 / 代码', extensions: ['txt', 'json', 'yaml', 'yml', 'log'] },
    { name: '所有文件', extensions: ['*'] },
  ];
  const result = await saveDialog({
    title,
    defaultPath: defaultPath || undefined,
    filters: effectiveFilters,
  });
  return typeof result === 'string' ? result : null;
}

export async function setWindowTitle(title) {
  document.title = title;
  if (!isTauriEnv) return;
  try {
    await getCurrentWindow().setTitle(title);
  } catch {
    // ignore
  }
}

export async function onOpenActions(callback) {
  if (!isTauriEnv) return () => {};
  return listen('mreader:open-actions', (event) => {
    if (Array.isArray(event.payload)) {
      callback(event.payload);
    }
  });
}

export async function onFileChanged(callback) {
  if (!isTauriEnv) return () => {};
  return listen('mreader:file-changed', (event) => {
    if (event.payload) callback(event.payload);
  });
}

export async function onDragDrop(callback) {
  if (!isTauriEnv) return () => {};
  return getCurrentWebview().onDragDropEvent((event) => {
    callback(event.payload);
  });
}
