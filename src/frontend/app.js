import { getCurrentWindow } from '@tauri-apps/api/window';
import * as bridge from './bridge.js';
import {
  classifyFileKind,
  formatFileSize,
  getDirName,
  getExtension,
  getFileName,
  getInitialViewMode,
  getKindBadge,
  getLanguageForFile,
  joinPath,
  planSaveDestination,
  sameFilePath,
  shouldAutoEnterEditMode,
} from '../shared/file-types.mjs';
import {
  computeStats,
  escapeHtml,
  highlightCodeText,
  renderMarkdown,
} from '../shared/markdown-pipeline.mjs';
import {
  columnIndexToLabel,
  computeColumnSummary,
  parseDelimitedText,
  queryTableRows,
  serializeDelimitedRows,
  tableRowWindow,
  tableRowsToMarkdown,
} from '../shared/table-utils.mjs';
import {
  handleSmartEnter,
  handleTabIndent,
  insertBlockTemplate,
  sanitizeSuggestedFilename,
  toggleLinePrefix,
  wrapSelection,
} from '../shared/editor-utils.mjs';
import { extractDocxDocumentFromDom, extractHeadingsFromDom } from '../shared/docx-utils.mjs';

const SETTINGS_KEY = 'mreader.settings.v1';
const RECENT_KEY = 'mreader.recent.v1';
const SAMPLE_MARKDOWN = `# 欢迎使用 Mreader

这是一份可以直接阅读、分栏编辑的 Markdown 示例。和纯文本编辑器不同，标题、表格、公式和代码会按排版显示。

## 阅读和编辑

- 双击已有文档：默认进入干净的**阅读**视图
- 新建文档，或打开空的 \`.md\`：直接进入**分栏**编辑
- 顶部可以在「阅读 / 分栏 / 编辑」之间切换

## 任务清单

- [x] 打开 Markdown 并看到排版
- [x] 新建文档直接开写
- [ ] 在 Windows 资源管理器右键新建

## 表格

| 功能 | 说明 |
| --- | --- |
| CSV / TSV | 可筛选、排序、改单元格，再存回文本 |
| Excel | 读取工作表，做基础编辑后另存为 xlsx |

## 公式与代码

行内公式 $E = mc^2$，独立公式：

$$
\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}
$$

\`\`\`js
function hello(name) {
  return \`你好，\${name}\`;
}
\`\`\`

\`\`\`mermaid
flowchart TD
  A["打开或新建"] --> B["阅读"]
  A --> C["分栏编辑"]
  C --> D["保存"]
\`\`\`

> [!NOTE]
> PDF、图片和 Word 只做轻量查看。PPT 这类需要整套办公生态的文件，请用系统默认程序打开。
`;

const SHORTCUTS = [
  ['Ctrl+N', '新建 Markdown 并进入分栏编辑'],
  ['Ctrl+O', '打开文件'],
  ['Ctrl+Shift+O', '打开文件夹'],
  ['Ctrl+S', '保存'],
  ['Ctrl+Shift+S', '另存为'],
  ['Ctrl+W', '关闭当前标签'],
  ['Ctrl+F', '查找'],
  ['Ctrl+\\', '显示或隐藏侧边栏'],
  ['Ctrl+1 / 2 / 3', '切换阅读、分栏或编辑'],
  ['Ctrl+B / I', '编辑时加粗或斜体'],
  ['Ctrl++ / Ctrl+-', '放大或缩小字号'],
  ['Esc', '关闭查找、灯箱或对话框'],
];

const WORKSPACES = [
  'welcome-view',
  'md-workspace',
  'code-workspace',
  'table-workspace',
  'image-workspace',
  'pdf-workspace',
  'docx-workspace',
  'external-workspace',
];

const state = {
  tabs: [],
  activeId: null,
  nextId: 1,
  settings: loadSettings(),
  recent: loadRecent(),
  folder: null,
  platform: { os: 'web', arch: 'unknown', version: '1.0.0' },
  find: { query: '', caseSensitive: false, index: 0, hits: [] },
  syncingScroll: false,
  unsavedResolver: null,
  pendingCloseAll: false,
};

const $ = (id) => document.getElementById(id);

function loadSettings() {
  const defaults = {
    theme: 'system',
    width: 'comfortable',
    fontSize: 16,
    autoReload: true,
    syncScroll: true,
    sidebarCollapsed: false,
    sidebarWidth: 248,
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
}

function loadRecent() {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((item) => item && item.path) : [];
  } catch {
    return [];
  }
}

function saveRecent() {
  localStorage.setItem(RECENT_KEY, JSON.stringify(state.recent.slice(0, 12)));
}

function errorText(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

function toast(message) {
  const el = $('global-toast') || $('status-toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

function resolvedTheme(pref) {
  if (pref === 'dark' || pref === 'light' || pref === 'sepia') return pref;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function isWindows() {
  return state.platform.os === 'windows' || (!bridge.isDesktopApp() && /windows/i.test(navigator.userAgent || ''));
}

function applyChromeSettings() {
  const theme = resolvedTheme(state.settings.theme);
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.width = state.settings.width || 'comfortable';
  document.documentElement.style.setProperty('--doc-font-size', `${state.settings.fontSize || 16}px`);
  const themeSelect = $('select-theme');
  if (themeSelect) themeSelect.value = state.settings.theme;
  const fontReadout = $('btn-font-reset');
  if (fontReadout) fontReadout.textContent = `${state.settings.fontSize || 16}px`;
  document.querySelectorAll('[data-width-opt]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.widthOpt === (state.settings.width || 'comfortable'));
  });
  const sidebar = $('sidebar');
  if (sidebar) sidebar.classList.toggle('collapsed', Boolean(state.settings.sidebarCollapsed));
  if (sidebar && state.settings.sidebarWidth) sidebar.style.width = `${state.settings.sidebarWidth}px`;
  const sync = $('chk-sync-scroll');
  if (sync) sync.checked = state.settings.syncScroll !== false;
  const autoBtn = $('status-autoreload');
  if (autoBtn) autoBtn.textContent = `自动刷新: ${state.settings.autoReload ? '开' : '关'}`;
  const winMenu = $('menu-win-integration');
  if (winMenu) winMenu.hidden = !isWindows();
  syncDocumentChrome(activeTab());
}

function activeTab() {
  return state.tabs.find((tab) => tab.id === state.activeId) || null;
}

function pushRecent(path, name) {
  if (!path) return;
  state.recent = [{ path, name: name || getFileName(path), at: Date.now() }, ...state.recent.filter((item) => item.path !== path)].slice(0, 12);
  saveRecent();
  renderRecent();
}

function renderRecent() {
  const section = $('recent-menu-section');
  const list = $('recent-menu-list');
  if (!section || !list) return;
  list.replaceChildren();
  if (!state.recent.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  for (const item of state.recent) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = item.name || getFileName(item.path);
    btn.title = item.path;
    btn.addEventListener('click', () => {
      hideDropdowns();
      openPath(item.path).catch((err) => toast(errorText(err)));
    });
    list.appendChild(btn);
  }
}

function hideDropdowns() {
  for (const id of ['new-dropdown', 'open-dropdown', 'more-dropdown', 'appearance-dropdown']) {
    const el = $(id);
    if (el) el.hidden = true;
  }
}

function defaultExtFor(tab) {
  if (!tab) return '.md';
  if (tab.kind === 'docx') return '.docx';
  if (tab.kind === 'table-binary') return '.xlsx';
  if (tab.kind === 'table-text') return tab.delimiter === '\t' ? '.tsv' : '.csv';
  if (tab.kind === 'code') return getExtension(tab.name) || '.txt';
  return getExtension(tab.name) || '.md';
}

function normalizeCreateKind(kind) {
  if (kind === 'docx') return 'docx';
  if (kind === 'xlsx' || kind === 'table-binary') return 'xlsx';
  if (kind === 'csv' || kind === 'table-text') return 'csv';
  if (kind === 'txt' || kind === 'code') return 'txt';
  return 'markdown';
}

function syncDocumentChrome(tab) {
  const home = !tab;
  const shell = $('app');
  if (shell) shell.classList.toggle('is-home', home);
  const status = $('statusbar');
  if (status) status.hidden = home;
  document.querySelectorAll('.doc-chrome').forEach((el) => {
    el.hidden = home;
  });
  const appearance = $('appearance-menu-wrap');
  if (appearance) appearance.hidden = home;
  const showSide = Boolean(tab) || Boolean(state.folder);
  const sidebar = $('sidebar');
  const resizer = $('sidebar-resizer');
  if (sidebar) sidebar.hidden = !showSide;
  if (resizer) resizer.hidden = !showSide;
  const moreDoc = $('more-doc-actions');
  if (moreDoc) moreDoc.hidden = home;
  const exportHtml = $('menu-export-html');
  if (exportHtml) exportHtml.hidden = !tab || tab.kind !== 'markdown';
  const tableMode = $('table-mode-switcher');
  if (tableMode) tableMode.hidden = !tab || tab.kind !== 'table-text';
  const syncWrap = $('sync-scroll-wrap');
  if (syncWrap) syncWrap.hidden = !tab || tab.kind !== 'markdown' || tab.viewMode !== 'split';
}

function docxSourceElement(tab) {
  const live = tab && tab.id === state.activeId ? $('docx-body') : null;
  const holder = document.createElement('div');
  holder.innerHTML = live ? live.innerHTML : (tab && tab.docxHtml) || '<p></p>';
  holder.querySelectorAll('mark.mr-find-hit').forEach((mark) => {
    mark.replaceWith(document.createTextNode(mark.textContent || ''));
  });
  return holder;
}

function commitDocx(tab) {
  if (!tab || tab.kind !== 'docx') return null;
  const source = docxSourceElement(tab);
  tab.docxHtml = source.innerHTML || '<p><br></p>';
  tab.headings = extractHeadingsFromDom(source);
  tab.docxDoc = extractDocxDocumentFromDom(source);
  return tab.docxDoc;
}

function plainDocxText(tab) {
  if (tab && tab.id === state.activeId) {
    const body = $('docx-body');
    if (body) return body.innerText || '';
  }
  const holder = document.createElement('div');
  holder.innerHTML = (tab && tab.docxHtml) || '';
  return holder.innerText || '';
}

function hasUnsavedWork(tab) {
  if (!tab) return false;
  if (tab.dirty) return true;
  if (!tab.isNew) return false;
  if (tab.kind === 'docx') return plainDocxText(tab).replace(/\u00a0/g, ' ').trim().length > 0;
  if (tab.kind === 'table-text' || tab.kind === 'table-binary') {
    const sheet = currentSheet(tab);
    if (!sheet) return false;
    return sheet.rows.some((row, index) => row.some((cell) => {
      const value = String(cell || '').trim();
      if (!value) return false;
      if (index === 0 && /^\u5217 \d+$/.test(value)) return false;
      return true;
    }));
  }
  return String(tab.content || '').trim().length > 0;
}

function toggleDropdown(id) {
  const menu = $(id);
  if (!menu) return;
  const willOpen = menu.hidden;
  hideDropdowns();
  menu.hidden = !willOpen;
}

function openFindBar() {
  const bar = $('find-bar');
  if (!bar) return;
  bar.hidden = false;
  const input = $('find-input');
  if (input) {
    input.focus();
    input.select();
  }
}

function clearFind() {
  state.find.query = '';
  state.find.index = 0;
  state.find.hits = [];
  const countEl = $('find-count');
  if (countEl) countEl.textContent = '0 / 0';
  const bar = $('find-bar');
  if (bar) bar.hidden = true;
  const tab = activeTab();
  if (!tab) return;
  if (tab.kind === 'markdown') renderMarkdownView(tab);
  else if (tab.kind === 'docx') renderDocxView(tab);
  else if (tab.kind === 'code') renderCodeView(tab);
}

function setWorkspace(name) {
  for (const id of WORKSPACES) {
    const el = $(id);
    if (el) el.hidden = id !== name;
  }
  syncDocumentChrome(activeTab());
}

function modesFor(tab) {
  if (!tab) return [];
  if (tab.kind === 'markdown') return ['read', 'split', 'edit'];
  if (tab.kind === 'docx' || tab.kind === 'code') return ['read', 'edit'];
  if (tab.kind === 'table-text') return ['table', 'source'];
  if (tab.kind === 'table-binary') return ['table'];
  return [];
}

function updateModeSwitcher(tab) {
  document.querySelectorAll('[data-mode-group] [data-mode]').forEach((btn) => {
    btn.classList.toggle('active', Boolean(tab) && tab.viewMode === btn.dataset.mode);
  });
  syncDocumentChrome(tab);
}

function renderTabs() {
  const bar = $('tabs-bar');
  if (!bar) return;
  bar.replaceChildren();
  for (const tab of state.tabs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `doc-tab${tab.id === state.activeId ? ' active' : ''}`;
    btn.title = tab.path || '未保存';
    const badge = getKindBadge(tab.path || tab.name || '');
    btn.innerHTML = `<span class="file-badge ${badge.cls}">${escapeHtml(badge.text)}</span><span class="doc-tab-title">${escapeHtml(tab.name || '未命名')}</span>${tab.dirty ? '<span class="doc-tab-dirty"></span>' : ''}`;
    const close = document.createElement('span');
    close.className = 'doc-tab-close';
    close.textContent = '×';
    close.title = '关闭';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closeTab(tab.id);
    });
    btn.appendChild(close);
    btn.addEventListener('click', () => activateTab(tab.id));
    bar.appendChild(btn);
  }
}

function renderToc(items) {
  const list = $('toc-list');
  const empty = $('toc-empty');
  if (!list || !empty) return;
  list.replaceChildren();
  if (!items || !items.length) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `toc-item level-${Math.min(item.level || 1, 4)}`;
    btn.textContent = item.text;
    btn.addEventListener('click', () => {
      const target = document.getElementById(item.id);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    list.appendChild(btn);
  }
}

function renderTreeNode(node) {
  if (node.kind === 'dir') {
    const details = document.createElement('details');
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = node.name;
    details.appendChild(summary);
    const box = document.createElement('div');
    box.className = 'tree-children';
    for (const child of node.children || []) box.appendChild(renderTreeNode(child));
    details.appendChild(box);
    return details;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tree-file-btn';
  const badge = getKindBadge(node.path || node.name);
  btn.innerHTML = `<span class="file-badge ${badge.cls}">${escapeHtml(badge.text)}</span><span class="tree-label">${escapeHtml(node.name)}</span>`;
  btn.addEventListener('click', () => {
    openPath(node.path).catch((err) => toast(errorText(err)));
  });
  return btn;
}

function renderFolder() {
  const nameEl = $('folder-name');
  const tree = $('file-tree');
  const empty = $('folder-empty');
  if (!tree || !empty || !nameEl) return;
  tree.replaceChildren();
  if (!state.folder) {
    nameEl.textContent = '未选择文件夹';
    nameEl.title = '';
    empty.hidden = false;
    return;
  }
  nameEl.textContent = state.folder.rootName || getFileName(state.folder.rootPath);
  nameEl.title = state.folder.rootPath;
  empty.hidden = Boolean(state.folder.items && state.folder.items.length);
  for (const item of state.folder.items || []) tree.appendChild(renderTreeNode(item));
}

async function refreshWatches() {
  if (!bridge.isDesktopApp()) return;
  const paths = state.tabs.map((tab) => tab.path).filter(Boolean);
  try {
    await bridge.watchPaths(paths);
  } catch {
    // watching is helpful, not required to keep editing
  }
}

function markDirty(tab, dirty = true) {
  if (!tab || tab.dirty === dirty) {
    if (tab) tab.dirty = dirty;
    return;
  }
  tab.dirty = dirty;
  renderTabs();
  updateStatus(tab);
}

function updateStatus(tab) {
  const pathBtn = $('status-path');
  const encoding = $('status-encoding');
  const stats = $('status-stats');
  if (pathBtn) {
    pathBtn.disabled = !tab || !tab.path;
    pathBtn.textContent = tab ? tab.path || '未保存的新文档' : '未打开文档';
    pathBtn.title = tab && tab.path ? '点击在文件夹中定位' : '';
  }
  if (encoding) {
    encoding.hidden = !tab || !tab.encoding;
    encoding.textContent = tab && tab.encoding ? tab.encoding : '';
  }
  if (!stats) return;
  if (!tab) {
    stats.textContent = '';
    return;
  }
  if (tab.kind === 'markdown' || tab.kind === 'code') {
    const info = computeStats(tab.content || '');
    stats.textContent = `${info.lines} 行 · ${info.words} 字 · ${info.chars} 字符`;
  } else if (tab.kind === 'table-text' || tab.kind === 'table-binary') {
    const sheet = currentSheet(tab);
    const rows = sheet ? sheet.rows.length : 0;
    const cols = sheet && sheet.rows[0] ? sheet.rows[0].length : 0;
    stats.textContent = `${rows} 行 × ${cols} 列`;
  } else if (tab.size) {
    stats.textContent = formatFileSize(tab.size);
  } else {
    stats.textContent = '';
  }
}

function updateTitle(tab) {
  const title = tab ? `${tab.dirty ? '• ' : ''}${tab.name} - Mreader` : 'Mreader';
  bridge.setWindowTitle(title);
}

function activateTab(id) {
  if (!state.tabs.some((tab) => tab.id === id)) return;
  const current = activeTab();
  if (current && current.id !== id) {
    if (current.kind === 'docx') commitDocx(current);
    if (current.kind === 'table-text') commitTableSource(current);
  }
  state.activeId = id;
  renderTabs();
  renderActive();
}

function makeTab(partial) {
  const tab = {
    id: state.nextId++,
    kind: 'markdown',
    path: '',
    dirPath: '',
    name: '未命名文档.md',
    content: '',
    encoding: 'UTF-8',
    size: 0,
    mtimeMs: 0,
    dirty: false,
    isNew: false,
    viewMode: 'read',
    sheets: null,
    activeSheet: 0,
    delimiter: ',',
    hasHeader: true,
    filter: '',
    sortCol: -1,
    sortDir: 'asc',
    selected: null,
    truncated: false,
    assetUrl: '',
    headings: [],
    ...partial,
  };
  state.tabs.push(tab);
  state.activeId = tab.id;
  return tab;
}

function currentSheet(tab) {
  if (!tab || !Array.isArray(tab.sheets) || !tab.sheets.length) return null;
  return tab.sheets[Math.min(tab.activeSheet || 0, tab.sheets.length - 1)];
}

function localAssetUrl(src, filePath) {
  if (!src || !filePath || !bridge.isDesktopApp()) return '';
  if (/^(?:https?:|data:|blob:|mreader-asset:|asset:)/i.test(src)) return src;
  const raw = src.split('#')[0].split('?')[0];
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/')) {
    return bridge.buildAssetUrl(raw);
  }
  const dir = getDirName(filePath);
  const sep = dir.includes('\\') ? '\\' : '/';
  const parts = dir.split(/[\\/]/).filter((part, index) => part || index === 0);
  for (const part of raw.split(/[\\/]/)) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  let abs = parts.join(sep);
  if (sep === '/' && dir.startsWith('/') && !abs.startsWith('/')) abs = `/${abs}`;
  return bridge.buildAssetUrl(abs);
}

async function renderMarkdownView(tab) {
  const seq = (renderMarkdownView.seq = (renderMarkdownView.seq || 0) + 1);
  const panes = $('md-panes');
  const editorPane = $('editor-pane');
  const resizer = $('split-resizer');
  const toolbar = $('editor-toolbar');
  const textarea = $('md-editor-textarea');
  const nameInput = $('editor-filename-input');
  const dirEl = $('editor-target-dir');
  if (panes) panes.className = `md-panes mode-${tab.viewMode}`;
  const showEditor = tab.viewMode === 'split' || tab.viewMode === 'edit';
  const showPreview = tab.viewMode === 'read' || tab.viewMode === 'split';
  if (editorPane) editorPane.hidden = !showEditor;
  if (resizer) resizer.hidden = tab.viewMode !== 'split';
  if (toolbar) toolbar.hidden = !showEditor;
  if (textarea && document.activeElement !== textarea) textarea.value = tab.content || '';
  if (nameInput && document.activeElement !== nameInput) nameInput.value = tab.name || '';
  if (dirEl) {
    dirEl.textContent = tab.dirPath || (tab.path ? getDirName(tab.path) : '保存时选择位置');
    dirEl.title = dirEl.textContent;
  }
  if (!showPreview) return;
  const rendered = renderMarkdown(tab.content || '', {
    filePath: tab.path || null,
    resolveAssetUrl: localAssetUrl,
  });
  tab.headings = rendered.headings || [];
  const body = $('markdown-body');
  const fm = $('frontmatter-host');
  if (body) body.innerHTML = rendered.html || '';
  if (fm) {
    const entries = rendered.frontmatter && rendered.frontmatter.entries;
    if (entries && entries.length) {
      fm.hidden = false;
      fm.innerHTML = `<details class="frontmatter-card" open><summary>文档信息</summary><div class="frontmatter-grid">${entries
        .map((entry) => {
          const value = entry.isArray ? entry.value.map((item) => `<span class="fm-tag">${escapeHtml(item)}</span>`).join('') : escapeHtml(entry.value);
          return `<span class="fm-key">${escapeHtml(entry.key)}</span><span class="fm-val">${value}</span>`;
        })
        .join('')}</div></details>`;
    } else {
      fm.hidden = true;
      fm.innerHTML = '';
    }
  }
  renderToc(tab.headings);
  if (rendered.hasMermaid) {
    const isDark = resolvedTheme(state.settings.theme) === 'dark';
    const { renderMermaidBlocks } = await import('./lazy-mermaid.js');
    const stillCurrent = () => renderMarkdownView.seq === seq && activeTab() && activeTab().id === tab.id;
    if (!stillCurrent()) return;
    await renderMermaidBlocks(body, isDark, stillCurrent);
    if (!stillCurrent()) return;
  }
  if (renderMarkdownView.seq !== seq) return;
  applyFindMarks();
}

function renderCodeView(tab) {
  const lang = getLanguageForFile(tab.path || tab.name);
  const pill = $('code-lang-pill');
  const nameInput = $('code-filename-input');
  const dirEl = $('code-target-dir');
  const readPane = $('code-read-pane');
  const textarea = $('code-editor-textarea');
  const jsonBtn = $('btn-json-format');
  if (pill) pill.textContent = lang.toUpperCase();
  if (nameInput && document.activeElement !== nameInput) nameInput.value = tab.name || '';
  if (dirEl) dirEl.textContent = tab.dirPath || (tab.path ? getDirName(tab.path) : '');
  const editing = tab.viewMode === 'edit';
  if (readPane) {
    readPane.hidden = editing;
    if (!editing) {
      readPane.innerHTML = `<pre class="code-read-pre"><code class="hljs">${highlightCodeText(tab.content || '', lang)}</code></pre>`;
    }
  }
  if (textarea) {
    textarea.hidden = !editing;
    if (document.activeElement !== textarea) textarea.value = tab.content || '';
  }
  if (jsonBtn) jsonBtn.hidden = lang !== 'json';
  renderToc([]);
}

const TABLE_ROW_HEIGHT = 32;
const TABLE_OVERSCAN = 6;
let inlineEdit = null;

function tableQuery(tab, sheet) {
  if (tab._tableQueryRows !== sheet.rows) {
    tab._tableQueryRows = sheet.rows;
    tab._tableEpoch = (tab._tableEpoch || 0) + 1;
  }
  const key = [
    tab._tableEpoch,
    tab.activeSheet || 0,
    tab.hasHeader !== false,
    tab.filter || '',
    tab.sortCol ?? -1,
    tab.sortDir || 'asc',
    sheet.rows.length,
    sheet.rows[0] ? sheet.rows[0].length : 0,
  ].join('|');
  if (tab._tableQueryKey === key && tab._tableQuery) return tab._tableQuery;
  tab._tableQuery = queryTableRows(sheet.rows, {
    hasHeader: tab.hasHeader !== false,
    filter: tab.filter || '',
    sortCol: tab.sortCol,
    sortDir: tab.sortDir,
  });
  tab._tableQueryKey = key;
  return tab._tableQuery;
}

function tableHeaderHeight() {
  const thead = document.querySelector('#table-grid thead');
  return thead && thead.offsetHeight ? thead.offsetHeight : TABLE_ROW_HEIGHT;
}

function tableColCount(sheet, queried) {
  return Math.max(sheet.rows[0] ? sheet.rows[0].length : 0, queried.header.length, 1);
}

function estimateCellWidth(text) {
  const value = String(text ?? '');
  const sample = value.length > 64 ? value.slice(0, 64) : value;
  let width = 0;
  for (let i = 0; i < sample.length; i++) width += sample.charCodeAt(i) > 255 ? 14 : 7.5;
  return Math.min(340, Math.max(96, Math.ceil(width) + 28));
}

function columnWidths(sheet, header, colCount) {
  const widths = Array.from({ length: colCount }, () => 96);
  const samples = [header];
  const step = Math.max(1, Math.floor(sheet.rows.length / 36));
  for (let i = 0; i < sheet.rows.length && samples.length < 40; i += step) samples.push(sheet.rows[i]);
  for (const row of samples) {
    for (let col = 0; col < colCount; col++) {
      const width = estimateCellWidth(row && row[col]);
      if (width > widths[col]) widths[col] = width;
    }
  }
  return widths;
}

function findTableCell(row, col) {
  const grid = $('table-grid');
  if (!grid) return null;
  const tr = grid.querySelector(`tbody tr[data-row="${row}"]`);
  return tr ? tr.querySelector(`td[data-col="${col}"]`) : null;
}

function applyTableSelection(tab) {
  const grid = $('table-grid');
  if (!grid) return;
  grid.querySelectorAll('.selected-cell').forEach((el) => el.classList.remove('selected-cell'));
  grid.querySelectorAll('tr.selected-row').forEach((el) => el.classList.remove('selected-row'));
  if (!tab.selected) return;
  const tr = grid.querySelector(`tbody tr[data-row="${tab.selected.row}"]`);
  if (!tr) return;
  tr.classList.add('selected-row');
  const td = tr.querySelector(`td[data-col="${tab.selected.col}"]`);
  if (td) td.classList.add('selected-cell');
}

function syncTableSelectionChrome(tab, { summary = true } = {}) {
  const sheet = currentSheet(tab);
  const ref = $('table-cell-ref');
  const input = $('table-cell-input');
  if (ref) ref.textContent = tab.selected ? `${columnIndexToLabel(tab.selected.col)}${tab.selected.row + 1}` : '-';
  if (input && document.activeElement !== input) {
    const live = inlineEdit && inlineEdit.tabId === tab.id ? inlineEdit.input.value : null;
    if (live != null) input.value = live;
    else input.value = tab.selected && sheet && sheet.rows[tab.selected.row] ? sheet.rows[tab.selected.row][tab.selected.col] || '' : '';
  }
  const delBtn = $('btn-tbl-del-row');
  if (delBtn) delBtn.disabled = !tab.selected;
  if (!summary) return;
  const token = `${tab.id}:${tab.selected ? tab.selected.col : -1}:${tab._tableQueryKey || ''}`;
  tab._summaryToken = token;
  requestAnimationFrame(() => {
    if (tab._summaryToken === token && activeTab() && activeTab().id === tab.id) updateTableSummary(tab);
  });
}

function updateTableSummary(tab) {
  const summary = $('table-summary');
  const sheet = currentSheet(tab);
  if (!summary || !sheet) return;
  const queried = tableQuery(tab, sheet);
  const col = tab.selected ? tab.selected.col : -1;
  const info = computeColumnSummary(queried.entries, col);
  summary.textContent = info && info.numCount
    ? `已显示 ${queried.entries.length} / ${queried.totalDataRows} 行 · 求和 ${formatNumber(info.sum)} · 平均 ${formatNumber(info.avg)}`
    : `已显示 ${queried.entries.length} / ${queried.totalDataRows} 行`;
}

function writeCellValue(tab, row, col, value) {
  const sheet = currentSheet(tab);
  if (!sheet) return;
  const line = sheet.rows[row];
  if (!line) return;
  while (line.length <= col) line.push('');
  const next = value == null ? '' : String(value);
  if ((line[col] || '') === next) return;
  line[col] = next;
  markDirty(tab, true);
}

function commitInlineEdit(keepValue) {
  const editing = inlineEdit;
  if (!editing) return;
  inlineEdit = null;
  const tab = state.tabs.find((item) => item.id === editing.tabId);
  const value = editing.input ? editing.input.value : editing.original;
  if (tab) {
    writeCellValue(tab, editing.row, editing.col, keepValue ? value : editing.original);
    if (!keepValue && !editing.wasDirty) markDirty(tab, false);
    const bar = $('table-cell-input');
    if (bar && activeTab() && activeTab().id === tab.id && document.activeElement !== bar) {
      bar.value = keepValue ? value : editing.original;
    }
  }
  const td = editing.input && editing.input.closest('td');
  if (td && td.isConnected) {
    td.classList.remove('is-editing');
    td.textContent = keepValue ? value : editing.original;
  }
}

function mountInlineEditor(td, tab, row, col, value) {
  const existing = td.querySelector('.cell-inline-editor');
  if (existing) {
    existing.focus();
    existing.select();
    return;
  }
  td.textContent = '';
  td.classList.add('is-editing');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cell-inline-editor';
  input.value = value;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', '编辑单元格');
  td.appendChild(input);
  inlineEdit = { tabId: tab.id, row, col, original: value, wasDirty: Boolean(tab.dirty), input, ignoreBlurUntil: Date.now() + 280 };
  const bar = $('table-cell-input');
  if (bar && document.activeElement !== bar) bar.value = value;
  input.addEventListener('input', () => {
    writeCellValue(tab, row, col, input.value);
    if (bar) bar.value = input.value;
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitInlineEdit(true);
      moveTableSelection(tab, 1, 0);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      commitInlineEdit(false);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      commitInlineEdit(true);
      moveTableSelection(tab, 0, event.shiftKey ? -1 : 1, { edit: true });
    }
  });
  input.addEventListener('blur', () => {
    setTimeout(() => {
      if (!inlineEdit || inlineEdit.input !== input) return;
      if (Date.now() < inlineEdit.ignoreBlurUntil) {
        input.focus();
        return;
      }
      if (document.activeElement !== input) commitInlineEdit(true);
    }, 0);
  });
  input.focus();
  input.select();
}

function beginInlineEdit(tab, row, col) {
  let td = findTableCell(row, col);
  if (!td) {
    revealTableRow(tab, row);
    td = findTableCell(row, col);
  }
  if (!td) return;
  const sheet = currentSheet(tab);
  const current = sheet && sheet.rows[row] && sheet.rows[row][col] != null ? String(sheet.rows[row][col]) : '';
  mountInlineEditor(td, tab, row, col, current);
}

function moveTableSelection(tab, dRow, dCol, options = {}) {
  const sheet = currentSheet(tab);
  if (!sheet || !tab.selected) return;
  const queried = tableQuery(tab, sheet);
  if (!queried.entries.length) return;
  const colCount = tableColCount(sheet, queried);
  let index = queried.entries.findIndex((entry) => entry.rowIndex === tab.selected.row);
  if (index < 0) index = 0;
  index = Math.max(0, Math.min(queried.entries.length - 1, index + dRow));
  const col = Math.max(0, Math.min(colCount - 1, tab.selected.col + dCol));
  selectCell(tab, queried.entries[index].rowIndex, col, { ...options, scroll: true });
}

function revealTableRow(tab, row) {
  const wrap = $('table-grid-wrap');
  const sheet = currentSheet(tab);
  if (!wrap || !sheet) return;
  const queried = tableQuery(tab, sheet);
  const index = queried.entries.findIndex((entry) => entry.rowIndex === row);
  if (index < 0) return;
  const headerH = tableHeaderHeight();
  const top = headerH + index * TABLE_ROW_HEIGHT;
  const bottom = top + TABLE_ROW_HEIGHT;
  const viewTop = wrap.scrollTop + headerH;
  const viewBottom = wrap.scrollTop + Math.max(headerH + TABLE_ROW_HEIGHT, wrap.clientHeight);
  if (top < viewTop) wrap.scrollTop = Math.max(0, top - headerH);
  else if (bottom > viewBottom) wrap.scrollTop = Math.max(0, bottom - wrap.clientHeight);
  paintTableRows(tab);
}

function makeSpacerRow(colSpan, height) {
  const tr = document.createElement('tr');
  tr.className = 'v-spacer';
  const td = document.createElement('td');
  td.colSpan = colSpan;
  td.style.height = `${height}px`;
  tr.style.height = `${height}px`;
  tr.appendChild(td);
  return tr;
}

function makeDataRow(tab, entry, colCount, visualIndex) {
  const tr = document.createElement('tr');
  tr.className = 'data-row';
  tr.dataset.row = String(entry.rowIndex);
  if (visualIndex % 2 === 1) tr.classList.add('stripe');
  if (tab.selected && tab.selected.row === entry.rowIndex) tr.classList.add('selected-row');
  const num = document.createElement('td');
  num.className = 'row-num-col';
  num.textContent = String(entry.rowIndex + (tab.hasHeader === false ? 1 : 0));
  tr.appendChild(num);
  for (let col = 0; col < colCount; col++) {
    const td = document.createElement('td');
    td.dataset.col = String(col);
    td.textContent = entry.cells[col] == null ? '' : String(entry.cells[col]);
    if (tab.selected && tab.selected.row === entry.rowIndex && tab.selected.col === col) td.classList.add('selected-cell');
    tr.appendChild(td);
  }
  return tr;
}

function paintTableRows(tab) {
  const grid = $('table-grid');
  const sheet = currentSheet(tab);
  const tbody = grid && grid.querySelector('tbody');
  if (!grid || !sheet || !tbody) return;
  const queried = tableQuery(tab, sheet);
  const colCount = tableColCount(sheet, queried);
  const wrap = $('table-grid-wrap');
  const scrollTop = wrap ? wrap.scrollTop : 0;
  const viewHeight = Math.max(TABLE_ROW_HEIGHT * 8, (wrap ? wrap.clientHeight : 480) - tableHeaderHeight());
  const overscan = colCount > 40 ? 2 : TABLE_OVERSCAN;
  const windowed = tableRowWindow(scrollTop, viewHeight, TABLE_ROW_HEIGHT, queried.entries.length, overscan);
  if (inlineEdit && inlineEdit.tabId === tab.id) {
    const editIndex = queried.entries.findIndex((entry) => entry.rowIndex === inlineEdit.row);
    const stillVisible = editIndex >= windowed.start && editIndex < windowed.end;
    if (stillVisible) return;
    commitInlineEdit(true);
  }
  const stamp = `${tab._tableQueryKey}|${windowed.start}|${windowed.end}|${colCount}|${viewHeight}`;
  if (tbody.dataset.paint === stamp) return;
  const top = windowed.start * TABLE_ROW_HEIGHT;
  const bottom = Math.max(0, (queried.entries.length - windowed.end) * TABLE_ROW_HEIGHT);
  const frag = document.createDocumentFragment();
  if (top > 0) frag.appendChild(makeSpacerRow(colCount + 1, top));
  for (let i = windowed.start; i < windowed.end; i++) frag.appendChild(makeDataRow(tab, queried.entries[i], colCount, i));
  if (bottom > 0) frag.appendChild(makeSpacerRow(colCount + 1, bottom));
  tbody.replaceChildren(frag);
  tbody.dataset.paint = stamp;
}

function buildTableHead(grid, tab, sheet, queried, colCount) {
  const structure = `${tab._tableQueryKey}|${colCount}|${tab.sortCol}|${tab.sortDir}`;
  if (grid.dataset.head === structure && grid.querySelector('thead')) return;
  const widths = columnWidths(sheet, queried.header, colCount);
  const colgroup = document.createElement('colgroup');
  const rowCol = document.createElement('col');
  rowCol.style.width = '48px';
  colgroup.appendChild(rowCol);
  for (let col = 0; col < colCount; col++) {
    const colEl = document.createElement('col');
    colEl.style.width = `${widths[col]}px`;
    colgroup.appendChild(colEl);
  }
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const corner = document.createElement('th');
  corner.className = 'row-num-col';
  corner.textContent = '#';
  headRow.appendChild(corner);
  for (let col = 0; col < colCount; col++) {
    const th = document.createElement('th');
    th.dataset.col = String(col);
    const label = tab.hasHeader !== false ? queried.header[col] || columnIndexToLabel(col) : columnIndexToLabel(col);
    const arrow = tab.sortCol === col ? (tab.sortDir === 'desc' ? ' ↓' : ' ↑') : '';
    th.textContent = `${label}${arrow}`;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  const tbody = grid.querySelector('tbody') || document.createElement('tbody');
  delete tbody.dataset.paint;
  grid.replaceChildren(colgroup, thead, tbody);
  grid.dataset.head = structure;
}

function ensureTableInteractions() {
  const grid = $('table-grid');
  const wrap = $('table-grid-wrap');
  if (grid && grid.dataset.bound !== '1') {
    grid.dataset.bound = '1';
    grid.addEventListener('click', (event) => {
      const tab = activeTab();
      if (!tab) return;
      const th = event.target.closest('thead th[data-col]');
      if (th) {
        const col = Number(th.dataset.col);
        if (tab.sortCol === col) tab.sortDir = tab.sortDir === 'asc' ? 'desc' : 'asc';
        else {
          tab.sortCol = col;
          tab.sortDir = 'asc';
        }
        renderTableView(tab);
        return;
      }
      if (event.target.closest('.cell-inline-editor')) return;
      const td = event.target.closest('tbody td[data-col]');
      if (!td || !td.parentElement) return;
      selectCell(tab, Number(td.parentElement.dataset.row), Number(td.dataset.col));
    });
    grid.addEventListener('dblclick', (event) => {
      if (event.target.closest('.cell-inline-editor')) return;
      const td = event.target.closest('tbody td[data-col]');
      if (!td || !td.parentElement) return;
      event.preventDefault();
      const tab = activeTab();
      if (!tab) return;
      selectCell(tab, Number(td.parentElement.dataset.row), Number(td.dataset.col), { edit: true });
    });
  }
  if (wrap && wrap.dataset.bound !== '1') {
    wrap.dataset.bound = '1';
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const tab = activeTab();
        if (!tab || !String(tab.kind || '').startsWith('table')) return;
        if (tab.kind === 'table-text' && tab.viewMode === 'source') return;
        paintTableRows(tab);
      });
    };
    wrap.addEventListener('scroll', schedule, { passive: true });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(schedule).observe(wrap);
  }
}

function renderTableView(tab) {
  if (inlineEdit && inlineEdit.tabId === tab.id) commitInlineEdit(true);
  const sheet = currentSheet(tab);
  const nameInput = $('table-filename-input');
  if (nameInput && document.activeElement !== nameInput) nameInput.value = tab.name || '';
  const grid = $('table-grid');
  const source = $('table-source-textarea');
  const wrap = $('table-grid-wrap');
  const note = $('table-truncated-note');
  const headerChk = $('chk-table-header');
  const filter = $('table-filter-input');
  const tabs = $('sheet-tabs');
  const sourceMode = tab.viewMode === 'source' && tab.kind === 'table-text';
  if (wrap) wrap.hidden = sourceMode;
  if (source) {
    source.hidden = !sourceMode;
    if (sourceMode && document.activeElement !== source) {
      source.value = serializeDelimitedRows(sheet ? sheet.rows : [], tab.delimiter || ',');
    }
  }
  if (note) note.hidden = !tab.truncated;
  if (headerChk) headerChk.checked = tab.hasHeader !== false;
  if (filter && document.activeElement !== filter) filter.value = tab.filter || '';
  if (tabs) {
    tabs.replaceChildren();
    (tab.sheets || []).forEach((item, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sheet-tab-btn${index === tab.activeSheet ? ' active' : ''}`;
      btn.textContent = item.name || `Sheet${index + 1}`;
      btn.addEventListener('click', () => {
        commitTableSource(tab);
        tab.activeSheet = index;
        tab.selected = null;
        renderTableView(tab);
        updateStatus(tab);
      });
      tabs.appendChild(btn);
    });
  }
  if (!grid || !sheet || sourceMode) {
    renderToc((tab.sheets || []).map((item, index) => ({ id: `sheet-${index}`, level: 1, text: item.name || `Sheet${index + 1}` })));
    return;
  }
  ensureTableInteractions();
  const queried = tableQuery(tab, sheet);
  const colCount = tableColCount(sheet, queried);
  const scrollKey = `${tab.activeSheet || 0}|${tab.filter || ''}|${tab.sortCol}|${tab.sortDir}|${tab.hasHeader !== false}`;
  if (wrap && grid.dataset.scrollKey && grid.dataset.scrollKey !== scrollKey) wrap.scrollTop = 0;
  grid.dataset.scrollKey = scrollKey;
  buildTableHead(grid, tab, sheet, queried, colCount);
  paintTableRows(tab);
  syncTableSelectionChrome(tab);
  renderToc((tab.sheets || []).map((item, index) => ({ id: `sheet-${index}`, level: 1, text: item.name || `Sheet${index + 1}` })));
}

function formatNumber(value) {
  if (value == null || Number.isNaN(value)) return '-';
  return Math.abs(value) >= 1000 ? value.toLocaleString('zh-CN', { maximumFractionDigits: 4 }) : String(Math.round(value * 10000) / 10000);
}

function selectCell(tab, row, col, options = {}) {
  if (!tab) return;
  const editingSame = inlineEdit && inlineEdit.tabId === tab.id && inlineEdit.row === row && inlineEdit.col === col;
  if (editingSame) {
    if (options.edit && inlineEdit.input) inlineEdit.input.focus();
    return;
  }
  if (inlineEdit) commitInlineEdit(true);
  const prev = tab.selected;
  const same = prev && prev.row === row && prev.col === col;
  tab.selected = { row, col };
  if (!same) {
    applyTableSelection(tab);
    syncTableSelectionChrome(tab, { summary: !prev || prev.col !== col });
  }
  if (options.scroll) revealTableRow(tab, row);
  if (options.edit) beginInlineEdit(tab, row, col);
}

function commitTableSource(tab) {
  if (!tab || tab.kind !== 'table-text' || tab.viewMode !== 'source') return;
  const source = $('table-source-textarea');
  if (!source) return;
  const parsed = parseDelimitedText(source.value, tab.delimiter || ',');
  const sheet = currentSheet(tab) || { name: 'Sheet1', rows: [] };
  sheet.rows = parsed.rows;
  tab.delimiter = parsed.delimiter;
  tab.sheets = [sheet];
  tab.content = source.value;
}

function renderImageView(tab) {
  const img = $('image-preview-el');
  const info = $('image-dim-info');
  if (!img) return;
  img.src = tab.assetUrl || '';
  img.style.transform = `scale(${tab.zoom || 1}) rotate(${tab.rotate || 0}deg)`;
  img.onload = () => {
    if (info) info.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
  };
  if (info && !img.complete) info.textContent = '图片';
  renderToc([]);
}

function renderPdfView(tab) {
  const frame = $('pdf-iframe');
  const info = $('pdf-info-text');
  if (frame && frame.dataset.src !== (tab.assetUrl || '')) {
    frame.dataset.src = tab.assetUrl || '';
    frame.src = tab.assetUrl || '';
  }
  if (info) info.textContent = tab.path || tab.name || '';
  renderToc([]);
}

async function renderDocxView(tab) {
  const body = $('docx-body');
  const nameInput = $('docx-filename-input');
  const dirEl = $('docx-target-dir');
  const toolbar = $('docx-toolbar');
  if (nameInput && document.activeElement !== nameInput) nameInput.value = tab.name || '';
  if (dirEl) {
    dirEl.textContent = tab.dirPath || (tab.path ? getDirName(tab.path) : '保存时选择位置');
    dirEl.title = dirEl.textContent;
  }
  const editing = tab.viewMode === 'edit';
  if (toolbar) toolbar.hidden = !editing;
  if (!body) return;
  if (!tab.docxHtml && tab.base64) {
    const loadSeq = (tab.docxLoadSeq = (tab.docxLoadSeq || 0) + 1);
    body.innerHTML = '<p>正在转换 Word 文档…</p>';
    const { renderDocxBase64 } = await import('./lazy-docx.js');
    const result = await renderDocxBase64(tab.base64 || '');
    if (tab.docxLoadSeq !== loadSeq || (tab.dirty && tab.docxHtml)) return;
    tab.docxHtml = result.html || '<p><br></p>';
    tab.headings = result.headings || [];
    if (result.warnings && result.warnings.length) toast('Word 已打开，复杂排版可能与 Office 不完全一致');
  }
  if (!tab.docxHtml) tab.docxHtml = '<p><br></p>';
  const stamp = `${tab.id}:${tab.docxHtml}`;
  if (body.dataset.renderStamp !== stamp && document.activeElement !== body) {
    body.innerHTML = tab.docxHtml;
    body.dataset.renderStamp = stamp;
  }
  body.contentEditable = editing ? 'true' : 'false';
  body.classList.toggle('is-empty', (body.innerText || '').replace(/\u00a0/g, '').trim().length === 0);
  if (!tab.headings || !tab.headings.length) tab.headings = extractHeadingsFromDom(body);
  renderToc(tab.headings || []);
}

function renderExternalView(tab) {
  const badge = $('external-badge');
  const name = $('external-filename');
  const desc = $('external-desc');
  const info = getKindBadge(tab.path || tab.name);
  if (badge) badge.textContent = info.text;
  if (name) name.textContent = tab.name || '未命名文件';
  if (desc) {
    desc.textContent = '为保持 Mreader 轻快启动，PPT 等需要专门办公套件的文件不在这里重绘。可以直接调用系统默认程序打开。';
  }
  renderToc([]);
}

async function renderActive() {
  const tab = activeTab();
  renderTabs();
  updateModeSwitcher(tab);
  updateStatus(tab);
  updateTitle(tab);
  if (tab && tab.externalWarning) showWarning(tab.externalWarning);
  else hideWarning();
  if (!tab) {
    setWorkspace('welcome-view');
    renderToc([]);
    renderRecent();
    return;
  }
  if (tab.kind === 'markdown') {
    setWorkspace('md-workspace');
    await renderMarkdownView(tab);
  } else if (tab.kind === 'code') {
    setWorkspace('code-workspace');
    renderCodeView(tab);
  } else if (tab.kind === 'table-text' || tab.kind === 'table-binary') {
    setWorkspace('table-workspace');
    renderTableView(tab);
  } else if (tab.kind === 'image') {
    setWorkspace('image-workspace');
    renderImageView(tab);
  } else if (tab.kind === 'pdf') {
    setWorkspace('pdf-workspace');
    renderPdfView(tab);
  } else if (tab.kind === 'docx') {
    setWorkspace('docx-workspace');
    await renderDocxView(tab);
  } else {
    setWorkspace('external-workspace');
    renderExternalView(tab);
  }
}

function hideWarning() {
  const tab = activeTab();
  if (tab) tab.externalWarning = '';
  const banner = $('file-warning-banner');
  if (banner) banner.hidden = true;
}

function showWarning(text, tab = activeTab()) {
  if (tab) tab.externalWarning = text;
  if (!tab || tab.id !== state.activeId) return;
  const banner = $('file-warning-banner');
  const label = $('file-warning-text');
  if (label) label.textContent = text;
  if (banner) banner.hidden = false;
}

function focusEditor(tab) {
  requestAnimationFrame(() => {
    let id = 'md-editor-textarea';
    if (tab && tab.kind === 'code') id = 'code-editor-textarea';
    else if (tab && tab.kind === 'docx') id = 'docx-body';
    else if (tab && String(tab.kind).startsWith('table')) id = 'table-cell-input';
    const el = $(id);
    if (el && !el.hidden) el.focus();
  });
}

async function openTextPayload(payload, { forceEdit = false } = {}) {
  const existing = state.tabs.find((tab) => tab.path && tab.path === payload.path);
  if (existing) {
    activateTab(existing.id);
    return existing;
  }
  const kind = classifyFileKind(payload.path);
  const autoEdit = shouldAutoEnterEditMode({
    kind,
    isNew: false,
    isEmpty: Boolean(payload.isEmpty) || !String(payload.content || '').trim(),
    forceEdit,
  });
  const tab = makeTab({
    kind: kind === 'markdown' || kind === 'table-text' || kind === 'code' ? kind : 'code',
    path: payload.path,
    dirPath: payload.dirPath,
    name: getFileName(payload.path),
    content: payload.content || '',
    encoding: payload.encoding || 'UTF-8',
    size: payload.size || 0,
    mtimeMs: payload.mtimeMs || 0,
    isNew: false,
    viewMode: getInitialViewMode({ kind, autoEdit }),
  });
  if (kind === 'table-text') {
    const parsed = parseDelimitedText(payload.content || '', getExtension(payload.path) === '.tsv' ? '\t' : null);
    tab.delimiter = parsed.delimiter;
    tab.sheets = [{ name: 'Sheet1', rows: parsed.rows }];
  }
  pushRecent(tab.path, tab.name);
  await renderActive();
  if (autoEdit) focusEditor(tab);
  await refreshWatches();
  return tab;
}

async function openBinaryPath(filePath) {
  const existing = state.tabs.find((tab) => tab.path === filePath);
  if (existing) {
    activateTab(existing.id);
    return existing;
  }
  const kind = classifyFileKind(filePath);
  if (kind === 'table-binary') {
    const payload = await bridge.readSpreadsheetFile(filePath);
    const tab = makeTab({
      kind,
      path: payload.path,
      dirPath: payload.dirPath,
      name: getFileName(payload.path),
      size: payload.size || 0,
      mtimeMs: payload.mtimeMs || 0,
      sheets: payload.sheets || [],
      truncated: (payload.sheets || []).some((sheet) => sheet.truncated),
      imported: true,
      viewMode: 'table',
    });
    pushRecent(tab.path, tab.name);
    await renderActive();
    await refreshWatches();
    return tab;
  }
  if (kind === 'docx') {
    const payload = await bridge.readBinaryFile(filePath);
    const isEmpty = !payload.size;
    const autoEdit = shouldAutoEnterEditMode({ kind, isNew: false, isEmpty, forceEdit: false });
    const tab = makeTab({
      kind,
      path: payload.path,
      dirPath: payload.dirPath,
      name: getFileName(payload.path),
      size: payload.size || 0,
      mtimeMs: payload.mtimeMs || 0,
      base64: isEmpty ? '' : payload.base64,
      docxHtml: isEmpty ? '<p><br></p>' : '',
      viewMode: getInitialViewMode({ kind, autoEdit }),
      imported: true,
      assetUrl: '',
    });
    pushRecent(tab.path, tab.name);
    await renderActive();
    await refreshWatches();
    return tab;
  }
  const meta = await bridge.getFileMeta(filePath);
  const resolvedPath = (meta && meta.path) || filePath;
  const tab = makeTab({
    kind,
    path: resolvedPath,
    dirPath: (meta && meta.dirPath) || getDirName(resolvedPath),
    name: getFileName(resolvedPath),
    size: (meta && meta.size) || 0,
    mtimeMs: (meta && meta.mtimeMs) || 0,
    viewMode: 'read',
    assetUrl: kind === 'image' || kind === 'pdf' ? bridge.buildAssetUrl(resolvedPath) : '',
  });
  pushRecent(tab.path, tab.name);
  await renderActive();
  await refreshWatches();
  return tab;
}

async function openPath(filePath) {
  if (!filePath) return;
  if (!bridge.isDesktopApp()) {
    toast('当前不是桌面版，请用安装包打开本地文件');
    return;
  }
  const meta = await bridge.getFileMeta(filePath);
  if (meta && meta.exists === false) {
    const kind = classifyFileKind(filePath);
    if (kind === 'markdown' || kind === 'code' || kind === 'table-text' || kind === 'docx' || kind === 'table-binary') {
      const createKind = kind === 'table-text' ? 'csv' : kind === 'table-binary' ? 'xlsx' : kind === 'code' ? 'txt' : kind;
      createNewDocument({ kind: createKind, path: filePath, dirPath: getDirName(filePath) });
      return;
    }
    throw new Error('文件不存在');
  }
  if (meta && meta.isDir) {
    await openFolder(filePath);
    return;
  }
  const kind = classifyFileKind(filePath);
  if (kind === 'image' || kind === 'pdf' || kind === 'docx' || kind === 'table-binary' || kind === 'external') {
    await openBinaryPath(filePath);
    return;
  }
  const payload = await bridge.readTextFile(filePath);
  await openTextPayload(payload);
}

async function openFolder(dirPath) {
  if (!bridge.isDesktopApp()) {
    toast('打开文件夹需要桌面版');
    return;
  }
  const listing = await bridge.listDirectoryFiles(dirPath);
  state.folder = listing;
  renderFolder();
  const filesTab = $('stab-files');
  if (filesTab) filesTab.click();
  if (state.settings.sidebarCollapsed) {
    state.settings.sidebarCollapsed = false;
    saveSettings();
    applyChromeSettings();
  }
  syncDocumentChrome(activeTab());
}

function blankTableSheet() {
  const parsed = parseDelimitedText('');
  return { name: 'Sheet1', rows: parsed.rows, delimiter: parsed.delimiter };
}

function createNewDocument({ kind = 'markdown', dirPath = '', path = '', name = '' } = {}) {
  const createKind = normalizeCreateKind(kind);
  const folderDir = dirPath || (path ? getDirName(path) : state.folder ? state.folder.rootPath : '');
  if (createKind === 'docx') {
    const tab = makeTab({
      kind: 'docx',
      path: path || '',
      dirPath: folderDir,
      name: path ? getFileName(path) : (name || '未命名文档.docx'),
      isNew: !path,
      dirty: false,
      viewMode: 'edit',
      docxHtml: '<p><br></p>',
      headings: [],
      encoding: 'UTF-8',
    });
    renderActive();
    focusEditor(tab);
    return tab;
  }
  if (createKind === 'xlsx' || createKind === 'csv') {
    const sheet = blankTableSheet();
    const isXlsx = createKind === 'xlsx';
    const tab = makeTab({
      kind: isXlsx ? 'table-binary' : 'table-text',
      path: path || '',
      dirPath: folderDir,
      name: path ? getFileName(path) : (name || (isXlsx ? '未命名表格.xlsx' : '未命名表格.csv')),
      content: '',
      isNew: !path,
      dirty: false,
      viewMode: 'table',
      sheets: [{ name: 'Sheet1', rows: sheet.rows }],
      delimiter: ',',
      encoding: 'UTF-8',
    });
    renderActive();
    focusEditor(tab);
    return tab;
  }
  const isTxt = createKind === 'txt';
  const fileKind = isTxt ? 'code' : 'markdown';
  const tab = makeTab({
    kind: fileKind,
    path: path || '',
    dirPath: folderDir,
    name: path ? getFileName(path) : (name || (isTxt ? '未命名文档.txt' : '未命名文档.md')),
    content: '',
    isNew: !path,
    dirty: false,
    viewMode: getInitialViewMode({ kind: fileKind, autoEdit: true }),
    encoding: 'UTF-8',
  });
  renderActive();
  focusEditor(tab);
  return tab;
}

async function handleLaunchActions(actions) {
  if (!Array.isArray(actions) || !actions.length) return;
  for (const action of actions) {
    const kind = action.kind;
    const target = action.path || '';
    if (kind === 'new') createNewDocument({ kind: 'markdown' });
    else if (kind === 'newInDir') {
      createNewDocument({ kind: 'markdown', dirPath: target });
      if (target) await openFolder(target).catch(() => {});
    } else if (kind === 'newAtPath') createNewDocument({ kind: classifyFileKind(target), path: target, dirPath: getDirName(target) });
    else if (kind === 'folder' && target) await openFolder(target);
    else if (target) await openPath(target);
  }
}

function sheetPayload(tab) {
  return (tab.sheets || []).map((sheet) => ({
    name: sheet.name || 'Sheet1',
    rows: sheet.rows || [],
    totalRows: (sheet.rows || []).length,
    totalCols: sheet.rows && sheet.rows[0] ? sheet.rows[0].length : 0,
    truncated: false,
  }));
}

async function writeTab(tab, targetPath) {
  if (tab.kind === 'docx') {
    return bridge.writeDocxFile(targetPath, commitDocx(tab));
  }
  if (tab.kind === 'table-binary' || (tab.kind === 'table-text' && getExtension(targetPath) === '.xlsx')) {
    return bridge.writeXlsxFile(targetPath, sheetPayload(tab));
  }
  let content = tab.content || '';
  if (tab.kind === 'table-text') {
    commitTableSource(tab);
    const sheet = currentSheet(tab);
    content = serializeDelimitedRows(sheet ? sheet.rows : [], tab.delimiter || ',');
    tab.content = content;
  }
  return bridge.writeTextFile(targetPath, content, tab.encoding || 'UTF-8');
}

async function saveTab(tab, { saveAs = false } = {}) {
  if (!tab || tab._saving) return false;
  tab._saving = true;
  try {
    return await saveTabNow(tab, { saveAs });
  } finally {
    tab._saving = false;
  }
}

async function saveTabNow(tab, { saveAs = false } = {}) {
  commitTableSource(tab);
  if (tab.kind === 'docx') commitDocx(tab);
  if (!bridge.isDesktopApp()) {
    if (tab.kind === 'docx' || tab.kind === 'table-binary') {
      toast('保存 Word 或 Excel 需要桌面版');
      return false;
    }
    downloadText(tab.name || '未命名.md', tab.kind === 'table-text' ? serializeDelimitedRows(currentSheet(tab).rows, tab.delimiter) : tab.content || '');
    tab.dirty = false;
    tab.isNew = false;
    renderTabs();
    toast('已下载到浏览器默认位置');
    return true;
  }
  const fallbackExt = defaultExtFor(tab);
  const cleanName = sanitizeSuggestedFilename(tab.name, getExtension(tab.name) || fallbackExt);
  if (cleanName && cleanName !== tab.name) tab.name = cleanName;
  const plan = planSaveDestination({
    path: tab.path,
    name: tab.name,
    saveAs,
    fallbackExt,
  });
  let target = plan.target || '';
  const previous = tab.path || '';
  if (!target) {
    const dir = tab.dirPath || (state.folder && state.folder.rootPath) || '';
    const suggested = sanitizeSuggestedFilename(tab.name, getExtension(tab.name) || fallbackExt);
    if (dir && !saveAs) {
      const ext = getExtension(suggested) || '.md';
      const base = suggested.slice(0, suggested.length - ext.length);
      target = await bridge.suggestNewFilePath(dir, base, ext);
    } else {
      target = await bridge.pickSaveFilePath({
        defaultPath: joinPath(dir, suggested),
        title: '保存文档',
      });
    }
  }
  if (!target) return false;
  if (tab.kind === 'table-binary' && getExtension(target) !== '.xlsx') {
    if (!target.toLowerCase().endsWith('.xlsx')) target = `${target.replace(/\.[^.]+$/, '')}.xlsx`;
  }
  if (tab.kind === 'docx' && getExtension(target) !== '.docx') {
    target = `${target.replace(/\.[^.]+$/, '')}.docx`;
  }
  const windows = isWindows();
  if (previous && sameFilePath(target, previous, windows)) target = previous;
  const replacingSame = Boolean(previous) && sameFilePath(target, previous, windows);
  if (!replacingSame) {
    const meta = await bridge.getFileMeta(target);
    if (meta && meta.isDir) {
      toast('这个名字是文件夹，不能保存成文件');
      return false;
    }
    if (meta && meta.exists && !saveAs) {
      toast('这个名字已经有文件了，没有覆盖。请换一个名字，或用「另存为」');
      return false;
    }
    if (meta && meta.exists && saveAs && !window.confirm(`「${getFileName(target)}」已经存在。要覆盖它吗？`)) {
      return false;
    }
  }
  if (tab.truncated && replacingSame) {
    toast('这个表格只加载了一部分。直接保存会裁掉后面的内容，请用「另存为」');
    return false;
  }
  if (tab.imported && replacingSame && !tab.rewriteConfirmed && (tab.kind === 'docx' || tab.kind === 'table-binary')) {
    const message = tab.kind === 'docx'
      ? '保存会按当前能编辑的内容重写这个 Word 文件，图片、页眉和复杂排版可能丢掉。要继续吗？'
      : '保存会把表格写成普通单元格，公式和原来的格式不会保留。要继续吗？';
    if (!window.confirm(message)) return false;
    tab.rewriteConfirmed = true;
  }
  const extensionChanged = Boolean(previous) && getExtension(previous) !== getExtension(target);
  const stampBeforeWrite = contentStamp(tab);
  const saved = await writeTab(tab, target);
  tab.path = saved.path || target;
  tab.dirPath = saved.dirPath || getDirName(tab.path);
  tab.name = getFileName(tab.path);
  tab.size = saved.size || tab.size;
  tab.mtimeMs = saved.mtimeMs || Date.now();
  tab.isNew = false;
  tab.dirty = contentStamp(tab) !== stampBeforeWrite;
  if (tab.kind === 'table-binary' || getExtension(tab.path) === '.xlsx') tab.kind = 'table-binary';
  let notice = '已保存';
  if (previous && !sameFilePath(previous, tab.path, windows) && getExtension(previous) === getExtension(tab.path)) {
    const oldMeta = await bridge.getFileMeta(previous);
    if (oldMeta && oldMeta.exists && !oldMeta.isDir) {
      try {
        await bridge.removeFile(previous);
        notice = '已改名并保存';
      } catch (err) {
        notice = `新文件已保存，原来的文件还在：${errorText(err)}`;
      }
    } else {
      notice = '已改名并保存';
    }
  } else if (extensionChanged) {
    notice = `已保存为新文件，原来的 ${getFileName(previous)} 还在`;
  } else if (tab.truncated && !replacingSame) {
    notice = '已另存为已加载的部分，原文件没有改';
  }
  pushRecent(tab.path, tab.name);
  await renderActive();
  await refreshWatches();
  if (state.folder && tab.dirPath && tab.dirPath.toLowerCase().startsWith(state.folder.rootPath.toLowerCase())) {
    bridge.listDirectoryFiles(state.folder.rootPath).then((listing) => {
      state.folder = listing;
      renderFolder();
    }).catch(() => {});
  }
  toast(notice);
  return true;
}

function downloadText(filename, content) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function askUnsaved(tab) {
  if (state.unsavedResolver) return Promise.resolve('cancel');
  return new Promise((resolve) => {
    state.unsavedResolver = resolve;
    const text = $('unsaved-modal-text');
    if (text) text.textContent = `「${tab.name || '未命名文档'}」有未保存的修改。`;
    const modal = $('unsaved-modal');
    if (modal) modal.hidden = false;
  });
}

function finishUnsaved(choice) {
  const modal = $('unsaved-modal');
  if (modal) modal.hidden = true;
  const resolve = state.unsavedResolver;
  state.unsavedResolver = null;
  if (resolve) resolve(choice);
}

async function closeTab(id) {
  const tab = state.tabs.find((item) => item.id === id);
  if (!tab) return true;
  if (hasUnsavedWork(tab)) {
    activateTab(tab.id);
    const choice = await askUnsaved(tab);
    if (choice === 'cancel') return false;
    if (choice === 'save') {
      const ok = await saveTab(tab).catch((err) => {
        toast(errorText(err));
        return false;
      });
      if (!ok) return false;
    }
  }
  if (tab.assetUrl && tab.assetUrl.startsWith('blob:')) URL.revokeObjectURL(tab.assetUrl);
  state.tabs = state.tabs.filter((item) => item.id !== id);
  if (state.activeId === id) state.activeId = state.tabs.length ? state.tabs[state.tabs.length - 1].id : null;
  await renderActive();
  await refreshWatches();
  return true;
}

function contentStamp(tab) {
  if (!tab) return '';
  if (tab.kind === 'docx') return tab.docxHtml || '';
  if (tab.kind === 'table-text' || tab.kind === 'table-binary') return JSON.stringify(tab.sheets || []);
  return tab.content || '';
}

async function reloadTab(tab) {
  if (!tab || !tab.path || !bridge.isDesktopApp()) return;
  const dirtyAtStart = Boolean(tab.dirty);
  const stamp = contentStamp(tab);
  const meta = await bridge.getFileMeta(tab.path);
  if (!meta || meta.exists === false || meta.isDir) {
    if (tab.id === state.activeId) {
      showWarning('磁盘上的文件已经不在了。当前内容还留着，可以另存为。');
    }
    return;
  }
  const kind = tab.kind;
  if (tab.dirty && (!dirtyAtStart || contentStamp(tab) !== stamp)) {
    showWarning('重新加载时你又改了内容，已保留你的修改。', tab);
    return;
  }
  if (kind === 'table-binary') {
    const payload = await bridge.readSpreadsheetFile(tab.path);
    if (!state.tabs.includes(tab) || (tab.dirty && contentStamp(tab) !== stamp)) return;
    tab.sheets = payload.sheets || [];
    tab.truncated = (payload.sheets || []).some((sheet) => sheet.truncated);
    tab.size = payload.size || 0;
    tab.mtimeMs = payload.mtimeMs || 0;
    tab.dirty = false;
  } else if (kind === 'docx') {
    const payload = await bridge.readBinaryFile(tab.path);
    if (!state.tabs.includes(tab) || (tab.dirty && contentStamp(tab) !== stamp)) {
      showWarning('重新加载时你又改了内容，已保留你的修改。', tab);
      return;
    }
    tab.base64 = payload.base64 || '';
    tab.docxHtml = '';
    tab.headings = [];
    tab.size = payload.size || 0;
    tab.mtimeMs = payload.mtimeMs || 0;
    tab.dirty = false;
    const body = $('docx-body');
    if (body) delete body.dataset.renderStamp;
  } else if (kind === 'image' || kind === 'pdf') {
    tab.assetUrl = `${bridge.buildAssetUrl(tab.path)}&reload=${Date.now()}`;
    tab.size = meta.size || tab.size;
    tab.mtimeMs = meta.mtimeMs || tab.mtimeMs;
    tab.dirty = false;
  } else {
    const payload = await bridge.readTextFile(tab.path);
    if (!state.tabs.includes(tab) || (tab.dirty && contentStamp(tab) !== stamp)) {
      showWarning('重新加载时你又改了内容，已保留你的修改。', tab);
      return;
    }
    tab.content = payload.content || '';
    tab.encoding = payload.encoding;
    tab.size = payload.size;
    tab.mtimeMs = payload.mtimeMs;
    tab.dirty = false;
    if (kind === 'table-text') {
      const parsed = parseDelimitedText(tab.content, tab.delimiter);
      tab.sheets = [{ name: 'Sheet1', rows: parsed.rows }];
      tab.delimiter = parsed.delimiter;
      tab.truncated = false;
    }
  }
  hideWarning();
  await renderActive();
  toast('已重新加载');
}

function applyEditorChange(textarea, next) {
  const tab = activeTab();
  if (!tab || !textarea || !next) return;
  tab.content = next.text;
  textarea.value = next.text;
  textarea.selectionStart = next.selectionStart;
  textarea.selectionEnd = next.selectionEnd;
  markDirty(tab, true);
  if (tab.kind === 'markdown' && (tab.viewMode === 'split' || tab.viewMode === 'read')) {
    renderMarkdownView(tab);
  }
}

function applyDocxCommand(cmd) {
  const tab = activeTab();
  const body = $('docx-body');
  if (!tab || tab.kind !== 'docx' || !body || !cmd) return;
  if (tab.viewMode !== 'edit') {
    tab.viewMode = 'edit';
    updateModeSwitcher(tab);
  }
  body.contentEditable = 'true';
  const toolbar = $('docx-toolbar');
  if (toolbar) toolbar.hidden = false;
  body.focus();
  if (cmd === 'p') document.execCommand('formatBlock', false, 'p');
  else if (cmd === 'h1') document.execCommand('formatBlock', false, 'h1');
  else if (cmd === 'h2') document.execCommand('formatBlock', false, 'h2');
  else if (cmd === 'h3') document.execCommand('formatBlock', false, 'h3');
  else if (cmd === 'bold') document.execCommand('bold');
  else if (cmd === 'italic') document.execCommand('italic');
  else if (cmd === 'underline') document.execCommand('underline');
  else if (cmd === 'strike') document.execCommand('strikeThrough');
  else if (cmd === 'alignLeft') document.execCommand('justifyLeft');
  else if (cmd === 'alignCenter') document.execCommand('justifyCenter');
  else if (cmd === 'alignRight') document.execCommand('justifyRight');
  else if (cmd === 'ul') document.execCommand('insertUnorderedList');
  else if (cmd === 'ol') document.execCommand('insertOrderedList');
  else if (cmd === 'quote') document.execCommand('formatBlock', false, 'blockquote');
  else if (cmd === 'clear') document.execCommand('removeFormat');
  else if (cmd === 'undo') document.execCommand('undo');
  else if (cmd === 'redo') document.execCommand('redo');
  else if (cmd === 'table') {
    document.execCommand('insertHTML', false, '<table><tbody><tr><th>列 1</th><th>列 2</th></tr><tr><td><br></td><td><br></td></tr></tbody></table><p><br></p>');
  }
  tab.docxHtml = body.innerHTML;
  body.dataset.renderStamp = `${tab.id}:${tab.docxHtml}`;
  body.classList.toggle('is-empty', (body.innerText || '').replace(/\u00a0/g, '').trim().length === 0);
  markDirty(tab, true);
  tab.headings = extractHeadingsFromDom(body);
  renderToc(tab.headings);
}

function applyFormat(fmt) {
  const tab = activeTab();
  const textarea = $('md-editor-textarea');
  if (!tab || !textarea || tab.kind !== 'markdown') return;
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const text = textarea.value;
  let next = null;
  if (fmt === 'bold') next = wrapSelection(text, start, end, '**', '**', '加粗');
  else if (fmt === 'italic') next = wrapSelection(text, start, end, '*', '*', '斜体');
  else if (fmt === 'strike') next = wrapSelection(text, start, end, '~~', '~~', '删除线');
  else if (fmt === 'code') next = wrapSelection(text, start, end, '`', '`', '代码');
  else if (fmt === 'h1') next = toggleLinePrefix(text, start, end, '# ');
  else if (fmt === 'h2') next = toggleLinePrefix(text, start, end, '## ');
  else if (fmt === 'h3') next = toggleLinePrefix(text, start, end, '### ');
  else if (fmt === 'quote') next = toggleLinePrefix(text, start, end, '> ');
  else if (fmt === 'ul') next = toggleLinePrefix(text, start, end, '- ');
  else if (fmt === 'task') next = toggleLinePrefix(text, start, end, '- [ ] ');
  else if (fmt === 'codeblock') next = insertBlockTemplate(text, start, end, '```\n\n```');
  else if (fmt === 'table') next = insertBlockTemplate(text, start, end, '| 列 1 | 列 2 |\n| --- | --- |\n|  |  |');
  else if (fmt === 'link') next = wrapSelection(text, start, end, '[', '](https://)', '链接文字');
  if (next) applyEditorChange(textarea, next);
}

function collectFindHits(text, query, caseSensitive) {
  if (!query) return [];
  const source = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const hits = [];
  let from = 0;
  while (from <= source.length) {
    const at = source.indexOf(needle, from);
    if (at < 0) break;
    hits.push(at);
    from = at + Math.max(needle.length, 1);
  }
  return hits;
}

function applyFindMarks(root) {
  const body = root || $('markdown-body');
  if (!body || !state.find.query) return;
  const query = state.find.query;
  const flags = state.find.caseSensitive ? 'g' : 'gi';
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let count = 0;
  for (const node of nodes) {
    const value = node.nodeValue || '';
    if (!value.trim()) continue;
    const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    if (!re.test(value)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    value.replace(re, (match, offset) => {
      frag.appendChild(document.createTextNode(value.slice(last, offset)));
      const mark = document.createElement('mark');
      mark.className = 'mr-find-hit';
      if (count === state.find.index) mark.classList.add('active');
      mark.textContent = match;
      frag.appendChild(mark);
      last = offset + match.length;
      count += 1;
      return match;
    });
    frag.appendChild(document.createTextNode(value.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
  state.find.hits = Array.from({ length: count });
  const current = body.querySelector('.mr-find-hit.active');
  if (current) current.scrollIntoView({ block: 'center' });
  const countEl = $('find-count');
  if (countEl) countEl.textContent = count ? `${state.find.index + 1} / ${count}` : '0 / 0';
}

function runFind(step = 0) {
  const tab = activeTab();
  const input = $('find-input');
  const countEl = $('find-count');
  const query = input ? input.value : '';
  state.find.query = query;
  state.find.caseSensitive = Boolean($('find-case') && $('find-case').classList.contains('active'));
  if (!tab || !query) {
    state.find.hits = [];
    state.find.index = 0;
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  if (tab.kind === 'table-text' || tab.kind === 'table-binary') {
    findInTable(tab, step);
    return;
  }
  if (tab.kind === 'docx' && tab.viewMode === 'edit') {
    const found = typeof window.find === 'function'
      && window.find(query, state.find.caseSensitive, step < 0, true, false, false, false);
    if (countEl) countEl.textContent = found ? '已定位' : '0 / 0';
    return;
  }
  const textarea = tab.kind === 'code' ? $('code-editor-textarea') : tab.kind === 'markdown' ? $('md-editor-textarea') : null;
  const inEditor = textarea && !textarea.hidden;
  if (inEditor) {
    const hits = collectFindHits(textarea.value, query, state.find.caseSensitive);
    state.find.hits = hits;
    if (!hits.length) {
      state.find.index = 0;
      if (countEl) countEl.textContent = '0 / 0';
      return;
    }
    state.find.index = (state.find.index + step + hits.length) % hits.length;
    const at = hits[state.find.index];
    textarea.focus();
    textarea.selectionStart = at;
    textarea.selectionEnd = at + query.length;
    const before = textarea.value.slice(0, at);
    const line = before.split('\n').length;
    textarea.scrollTop = Math.max(0, (line - 3) * 22);
    if (countEl) countEl.textContent = `${state.find.index + 1} / ${hits.length}`;
    return;
  }
  state.find.index = Math.max(0, state.find.index + step);
  if (tab.kind === 'markdown') renderMarkdownView(tab);
  else if (tab.kind === 'code') {
    renderCodeView(tab);
    applyFindMarks($('code-read-pane'));
  } else if (tab.kind === 'docx') {
    renderDocxView(tab).then(() => applyFindMarks($('docx-body')));
  }
}

function findInTable(tab, step) {
  const sheet = currentSheet(tab);
  const countEl = $('find-count');
  if (!sheet) {
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  const needle = state.find.caseSensitive ? state.find.query : state.find.query.toLowerCase();
  const hits = [];
  sheet.rows.forEach((row, rowIndex) => {
    row.forEach((cell, col) => {
      const value = state.find.caseSensitive ? String(cell || '') : String(cell || '').toLowerCase();
      if (needle && value.includes(needle)) hits.push({ row: rowIndex, col });
    });
  });
  state.find.hits = hits;
  if (!hits.length) {
    state.find.index = 0;
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  state.find.index = (Math.max(0, state.find.index) + step + hits.length) % hits.length;
  const hit = hits[state.find.index];
  selectCell(tab, hit.row, hit.col, { scroll: true });
  if (countEl) countEl.textContent = `${state.find.index + 1} / ${hits.length}`;
}

function exportHtml(tab) {
  const rendered = renderMarkdown(tab.content || '', { filePath: tab.path || null, resolveAssetUrl: () => '' });
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(tab.name || 'Mreader')}</title><style>body{font-family:Segoe UI,sans-serif;max-width:820px;margin:32px auto;line-height:1.7;padding:0 20px}pre{background:#f6f8fa;padding:12px;overflow:auto}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px 8px}</style></head><body>${rendered.html}</body></html>`;
}

async function openBrowserFiles(fileList) {
  for (const file of fileList) {
    const kind = classifyFileKind(file.name);
    if (kind === 'image' || kind === 'pdf') {
      const url = URL.createObjectURL(file);
      makeTab({ kind, name: file.name, path: '', assetUrl: url, size: file.size, viewMode: 'read' });
    } else if (kind === 'docx' || kind === 'table-binary') {
      if (kind === 'table-binary') {
        toast('Excel 预览需要安装后的桌面版');
        continue;
      }
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      makeTab({ kind, name: file.name, base64: btoa(binary), size: file.size, viewMode: 'read' });
    } else if (kind === 'external') {
      makeTab({ kind, name: file.name, viewMode: 'read' });
    } else {
      const text = await file.text();
      const fileKind = kind === 'markdown' || kind === 'table-text' ? kind : 'code';
      const tab = makeTab({
        kind: fileKind,
        name: file.name,
        content: text,
        size: file.size,
        viewMode: getInitialViewMode({ kind: fileKind, autoEdit: shouldAutoEnterEditMode({ kind: fileKind, isEmpty: !text.trim() }) }),
      });
      if (fileKind === 'table-text') {
        const parsed = parseDelimitedText(text);
        tab.sheets = [{ name: 'Sheet1', rows: parsed.rows }];
        tab.delimiter = parsed.delimiter;
      }
    }
  }
  await renderActive();
}

function ensureFileInput() {
  let input = $('browser-file-input');
  if (input) return input;
  input = document.createElement('input');
  input.id = 'browser-file-input';
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.addEventListener('change', () => {
    const files = Array.from(input.files || []);
    input.value = '';
    if (files.length) openBrowserFiles(files).catch((err) => toast(errorText(err)));
  });
  document.body.appendChild(input);
  return input;
}

async function pickOpen() {
  if (bridge.isDesktopApp()) {
    const files = await bridge.pickFilesToOpen();
    for (const file of files) await openPath(file);
    return;
  }
  ensureFileInput().click();
}

async function pickFolder() {
  if (!bridge.isDesktopApp()) {
    toast('打开文件夹需要桌面版');
    return;
  }
  const folder = await bridge.pickFolderToOpen();
  if (folder) await openFolder(folder);
}

function bindDrag() {
  const overlay = $('drop-overlay');
  const show = (visible) => {
    if (overlay) overlay.hidden = !visible;
  };
  if (bridge.isDesktopApp()) {
    bridge.onDragDrop((payload) => {
      const type = payload && payload.type;
      if (type === 'enter' || type === 'over') show(true);
      if (type === 'leave') show(false);
      if (type === 'drop') {
        show(false);
        const paths = payload.paths || [];
        Promise.all(paths.map((item) => openPath(String(item)))).catch((err) => toast(errorText(err)));
      }
    });
    return;
  }
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
    show(true);
  });
  window.addEventListener('dragleave', () => show(false));
  window.addEventListener('drop', (event) => {
    event.preventDefault();
    show(false);
    const files = Array.from(event.dataTransfer ? event.dataTransfer.files : []);
    if (files.length) openBrowserFiles(files).catch((err) => toast(errorText(err)));
  });
}

function bindEditorKeys(textarea, kind) {
  if (!textarea) return;
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      const next = handleTabIndent(textarea.value, textarea.selectionStart, textarea.selectionEnd, event.shiftKey);
      applyEditorChange(textarea, next);
      return;
    }
    if (event.key === 'Enter' && kind === 'markdown') {
      const next = handleSmartEnter(textarea.value, textarea.selectionStart, textarea.selectionEnd);
      if (next) {
        event.preventDefault();
        applyEditorChange(textarea, next);
      }
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && kind === 'markdown') {
      const pressed = event.key.toLowerCase();
      if (pressed === 'b' || pressed === 'i') {
        event.preventDefault();
        event.stopPropagation();
        applyFormat(pressed === 'b' ? 'bold' : 'italic');
      }
    }
  });
  textarea.addEventListener('input', () => {
    const tab = activeTab();
    if (!tab) return;
    tab.content = textarea.value;
    markDirty(tab, true);
    if (kind === 'markdown' && tab.viewMode === 'split') renderMarkdownView(tab);
    updateStatus(tab);
  });
  textarea.addEventListener('scroll', () => {
    if (kind !== 'markdown' || !state.settings.syncScroll || state.syncingScroll) return;
    const preview = $('doc-scroll');
    if (!preview || textarea.hidden) return;
    const ratio = textarea.scrollTop / Math.max(1, textarea.scrollHeight - textarea.clientHeight);
    state.syncingScroll = true;
    preview.scrollTop = ratio * Math.max(0, preview.scrollHeight - preview.clientHeight);
    state.syncingScroll = false;
  });
}

function changeFont(delta) {
  const next = delta === 0 ? 16 : Math.min(28, Math.max(12, (state.settings.fontSize || 16) + delta));
  state.settings.fontSize = next;
  saveSettings();
  applyChromeSettings();
}

function bindUi() {
  const click = (id, handler) => {
    const el = $(id);
    if (el) el.addEventListener('click', handler);
  };
  click('btn-new-doc', () => createNewDocument({ kind: 'markdown' }));
  click('btn-welcome-new', () => createNewDocument({ kind: 'markdown' }));
  click('btn-welcome-new-csv', () => createNewDocument({ kind: 'csv' }));
  click('btn-new-in-folder', () => createNewDocument({ kind: 'markdown', dirPath: state.folder ? state.folder.rootPath : '' }));
  click('btn-new-menu', (event) => {
    event.stopPropagation();
    toggleDropdown('new-dropdown');
  });
  document.querySelectorAll('#new-dropdown [data-new], [data-create]').forEach((btn) => {
    btn.addEventListener('click', () => {
      hideDropdowns();
      createNewDocument({
        kind: btn.dataset.new || btn.dataset.create,
        dirPath: state.folder ? state.folder.rootPath : '',
      });
    });
  });
  click('btn-open-menu', (event) => {
    event.stopPropagation();
    toggleDropdown('open-dropdown');
  });
  document.querySelectorAll('#open-dropdown [data-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      hideDropdowns();
      const action = btn.dataset.open === 'folder' ? pickFolder() : pickOpen();
      action.catch((err) => toast(errorText(err)));
    });
  });
  click('btn-appearance-menu', (event) => {
    event.stopPropagation();
    toggleDropdown('appearance-dropdown');
  });
  document.querySelectorAll('[data-width-opt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.width = btn.dataset.widthOpt;
      saveSettings();
      applyChromeSettings();
    });
  });
  document.querySelectorAll('[data-save-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = activeTab();
      if (tab) saveTab(tab).catch((err) => toast(errorText(err)));
    });
  });
  document.querySelectorAll('[data-open-find]').forEach((btn) => {
    btn.addEventListener('click', () => openFindBar());
  });
  click('btn-open-file', () => pickOpen().catch((err) => toast(errorText(err))));
  click('btn-welcome-open', () => pickOpen().catch((err) => toast(errorText(err))));
  click('btn-open-folder', () => pickFolder().catch((err) => toast(errorText(err))));
  click('btn-welcome-folder', () => pickFolder().catch((err) => toast(errorText(err))));
  click('btn-choose-folder-side', () => pickFolder().catch((err) => toast(errorText(err))));
  click('btn-refresh-folder', () => {
    if (state.folder) openFolder(state.folder.rootPath).catch((err) => toast(errorText(err)));
  });
  click('btn-welcome-sample', async () => {
    try {
      const response = await fetch('./samples/welcome.md');
      const text = response.ok ? await response.text() : SAMPLE_MARKDOWN;
      const tab = makeTab({
        kind: 'markdown',
        name: '欢迎使用 Mreader.md',
        content: text,
        isNew: true,
        viewMode: 'read',
      });
      await renderActive();
      if (tab) renderToc(tab.headings);
    } catch {
      makeTab({ kind: 'markdown', name: '欢迎使用 Mreader.md', content: SAMPLE_MARKDOWN, isNew: true, viewMode: 'read' });
      await renderActive();
    }
  });
  click('btn-clear-recent', () => {
    state.recent = [];
    saveRecent();
    renderRecent();
  });
  click('btn-toggle-sidebar', () => {
    state.settings.sidebarCollapsed = !state.settings.sidebarCollapsed;
    saveSettings();
    applyChromeSettings();
  });
  click('btn-save', () => {
    const tab = activeTab();
    if (tab) saveTab(tab).catch((err) => toast(errorText(err)));
  });
  click('find-close', () => clearFind());
  click('find-next', () => runFind(1));
  click('find-prev', () => runFind(-1));
  click('find-case', (event) => {
    event.currentTarget.classList.toggle('active');
    state.find.index = 0;
    runFind(0);
  });
  const findInput = $('find-input');
  if (findInput) {
    findInput.addEventListener('input', () => {
      state.find.index = 0;
      runFind(0);
    });
    findInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runFind(event.shiftKey ? -1 : 1);
      }
    });
  }
  click('btn-font-dec', () => changeFont(-1));
  click('btn-font-inc', () => changeFont(1));
  click('btn-font-reset', () => changeFont(0));
  const themeSelect = $('select-theme');
  if (themeSelect) {
    themeSelect.addEventListener('change', () => {
      state.settings.theme = themeSelect.value;
      saveSettings();
      applyChromeSettings();
      const tab = activeTab();
      if (tab && tab.kind === 'markdown') renderMarkdownView(tab);
    });
  }
  click('btn-more-menu', (event) => {
    event.stopPropagation();
    toggleDropdown('more-dropdown');
  });
  document.querySelectorAll('#more-dropdown [data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      hideDropdowns();
      runMoreAction(btn.dataset.action).catch((err) => toast(errorText(err)));
    });
  });
  document.querySelectorAll('[data-mode-group] [data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setViewMode(btn.dataset.mode));
  });
  document.querySelectorAll('#editor-fmt-bar [data-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => applyFormat(btn.dataset.fmt));
  });
  document.querySelectorAll('#docx-fmt-bar [data-docx-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => applyDocxCommand(btn.dataset.docxCmd));
  });
  const docxBody = $('docx-body');
  if (docxBody) {
    docxBody.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab || tab.kind !== 'docx') return;
      tab.docxHtml = docxBody.innerHTML;
      docxBody.dataset.renderStamp = `${tab.id}:${tab.docxHtml}`;
      docxBody.classList.toggle('is-empty', (docxBody.innerText || '').replace(/\u00a0/g, '').trim().length === 0);
      markDirty(tab, true);
      tab.headings = extractHeadingsFromDom(docxBody);
      renderToc(tab.headings);
    });
    docxBody.addEventListener('keydown', (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey) return;
      const pressed = event.key.toLowerCase();
      if (pressed === 'b') {
        event.preventDefault();
        event.stopPropagation();
        applyDocxCommand('bold');
      } else if (pressed === 'i') {
        event.preventDefault();
        event.stopPropagation();
        applyDocxCommand('italic');
      } else if (pressed === 'u') {
        event.preventDefault();
        event.stopPropagation();
        applyDocxCommand('underline');
      }
    });
  }
  const nameInput = $('editor-filename-input');
  if (nameInput) {
    nameInput.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.name = sanitizeSuggestedFilename(nameInput.value, getExtension(tab.name) || '.md');
      markDirty(tab, true);
      renderTabs();
    });
  }
  const codeName = $('code-filename-input');
  if (codeName) {
    codeName.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.name = sanitizeSuggestedFilename(codeName.value, getExtension(tab.name) || '.txt');
      markDirty(tab, true);
      renderTabs();
    });
  }
  const docxName = $('docx-filename-input');
  if (docxName) {
    docxName.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.name = sanitizeSuggestedFilename(docxName.value, '.docx');
      markDirty(tab, true);
      renderTabs();
    });
  }
  const tableName = $('table-filename-input');
  if (tableName) {
    tableName.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.name = sanitizeSuggestedFilename(tableName.value, defaultExtFor(tab));
      markDirty(tab, true);
      renderTabs();
    });
  }
  click('btn-json-format', () => {
    const tab = activeTab();
    if (!tab) return;
    try {
      tab.content = JSON.stringify(JSON.parse(tab.content || ''), null, 2);
      markDirty(tab, true);
      renderCodeView(tab);
      toast('已格式化 JSON');
    } catch (err) {
      toast(`JSON 无法解析：${errorText(err)}`);
    }
  });
  click('btn-copy-code-all', async () => {
    const tab = activeTab();
    if (!tab) return;
    await navigator.clipboard.writeText(tab.content || '');
    toast('已复制全文');
  });
  click('btn-tbl-add-row', () => mutateTable((sheet) => {
    const cols = Math.max(1, sheet.rows[0] ? sheet.rows[0].length : 1);
    sheet.rows.push(Array.from({ length: cols }, () => ''));
  }));
  click('btn-tbl-add-col', () => mutateTable((sheet) => {
    if (!sheet.rows.length) sheet.rows.push(['']);
    else sheet.rows.forEach((row) => row.push(''));
  }));
  click('btn-tbl-del-row', () => mutateTable((sheet, tab) => {
    if (!tab.selected) return;
    sheet.rows.splice(tab.selected.row, 1);
    tab.selected = null;
  }));
  click('btn-tbl-copy-md', async () => {
    const tab = activeTab();
    const sheet = currentSheet(tab);
    if (!sheet) return;
    await navigator.clipboard.writeText(tableRowsToMarkdown(sheet.rows));
    toast('已复制为 Markdown 表格');
  });
  click('btn-tbl-export-csv', () => exportTable('csv').catch((err) => toast(errorText(err))));
  click('btn-tbl-export-xlsx', () => exportTable('xlsx').catch((err) => toast(errorText(err))));
  const filter = $('table-filter-input');
  if (filter) {
    filter.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.filter = filter.value;
      renderTableView(tab);
    });
  }
  const headerChk = $('chk-table-header');
  if (headerChk) {
    headerChk.addEventListener('change', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.hasHeader = headerChk.checked;
      renderTableView(tab);
    });
  }
  const cellInput = $('table-cell-input');
  if (cellInput) {
    cellInput.addEventListener('input', () => {
      const tab = activeTab();
      const sheet = currentSheet(tab);
      if (!tab || !sheet || !tab.selected) return;
      writeCellValue(tab, tab.selected.row, tab.selected.col, cellInput.value);
      const cell = findTableCell(tab.selected.row, tab.selected.col);
      if (!cell) return;
      const editor = cell.querySelector('.cell-inline-editor');
      if (editor) {
        if (editor.value !== cellInput.value) editor.value = cellInput.value;
        return;
      }
      cell.textContent = cellInput.value;
    });
  }
  const sourceArea = $('table-source-textarea');
  if (sourceArea) {
    sourceArea.addEventListener('input', () => {
      const tab = activeTab();
      if (!tab) return;
      tab.content = sourceArea.value;
      markDirty(tab, true);
    });
  }
  click('status-autoreload', () => {
    state.settings.autoReload = !state.settings.autoReload;
    saveSettings();
    applyChromeSettings();
  });
  click('status-path', () => {
    const tab = activeTab();
    if (tab && tab.path) bridge.revealInExplorer(tab.path).catch((err) => toast(errorText(err)));
  });
  click('btn-warning-reload', () => {
    const tab = activeTab();
    if (tab) reloadTab(tab).catch((err) => toast(errorText(err)));
  });
  click('btn-warning-dismiss', hideWarning);
  click('btn-unsaved-cancel', () => finishUnsaved('cancel'));
  click('btn-unsaved-keep', () => finishUnsaved('cancel'));
  click('btn-unsaved-discard', () => finishUnsaved('discard'));
  click('btn-unsaved-save', () => finishUnsaved('save'));
  click('btn-close-shortcuts', () => {
    const modal = $('shortcuts-modal');
    if (modal) modal.hidden = true;
  });
  click('btn-close-win-modal', () => {
    const modal = $('win-modal');
    if (modal) modal.hidden = true;
  });
  click('btn-welcome-win-setup', () => openWindowsModal().catch((err) => toast(errorText(err))));
  click('btn-open-win-default-apps', () => bridge.openWindowsDefaultAppsSettings().catch((err) => toast(errorText(err))));
  click('btn-apply-win-integration', () => applyWindowsIntegration().catch((err) => toast(errorText(err))));
  click('lb-close', closeLightbox);
  click('lb-zoom-in', () => setLightboxZoom(0.2));
  click('lb-zoom-out', () => setLightboxZoom(-0.2));
  click('lb-zoom-reset', () => setLightboxZoom(0));
  click('btn-img-zoom-in', () => bumpImageZoom(0.2));
  click('btn-img-zoom-out', () => bumpImageZoom(-0.2));
  click('btn-img-zoom-100', () => setImageZoom(1));
  click('btn-img-zoom-fit', () => setImageZoom(1));
  click('btn-img-rotate', () => {
    const tab = activeTab();
    if (!tab) return;
    tab.rotate = ((tab.rotate || 0) + 90) % 360;
    renderImageView(tab);
  });
  click('btn-pdf-open-ext', () => openCurrentExternal());
  click('btn-docx-open-ext', () => openCurrentExternal());
  click('btn-ext-open-default', () => openCurrentExternal());
  click('btn-ext-reveal', () => {
    const tab = activeTab();
    if (tab && tab.path) bridge.revealInExplorer(tab.path);
  });
  const mdBody = $('markdown-body');
  if (mdBody) {
    mdBody.addEventListener('click', (event) => {
      const copyBtn = event.target.closest('[data-copy-code]');
      if (copyBtn) {
        const code = copyBtn.closest('.mr-code-block')?.querySelector('code');
        navigator.clipboard.writeText(code ? code.innerText : '').then(() => toast('已复制代码'));
        return;
      }
      const link = event.target.closest('a');
      if (link) {
        event.preventDefault();
        const kind = link.dataset.linkKind;
        const href = link.dataset.rawHref || link.getAttribute('href') || '';
        if (kind === 'anchor' && href.startsWith('#')) {
          const target = document.getElementById(decodeURIComponent(href.slice(1)));
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        if (kind === 'external') {
          bridge.openExternalUrl(href).catch((err) => toast(errorText(err)));
          return;
        }
        if (kind === 'local') {
          const tab = activeTab();
          const url = localAssetUrl(href, tab && tab.path);
          const abs = decodeURIComponent((url.split('path=')[1] || '').split('&')[0] || href);
          openPath(abs).catch((err) => toast(errorText(err)));
        }
      }
      const img = event.target.closest('img');
      if (img && img.src) openLightbox(img.src, img.alt || '');
    });
  }
  document.querySelectorAll('.sidebar-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.sidebar-tab').forEach((item) => item.classList.toggle('active', item === btn));
      const which = btn.dataset.stab;
      const toc = $('panel-toc');
      const files = $('panel-files');
      if (toc) toc.hidden = which !== 'toc';
      if (files) files.hidden = which !== 'files';
    });
  });
  bindEditorKeys($('md-editor-textarea'), 'markdown');
  bindEditorKeys($('code-editor-textarea'), 'code');
  bindResizer('sidebar-resizer', 'sidebar', 'sidebarWidth', 180, 480);
  bindResizer('split-resizer', 'editor-pane', null, 220, 900);
  document.addEventListener('click', hideDropdowns);
  document.addEventListener('keydown', onGlobalKey);
  window.addEventListener('beforeunload', (event) => {
    if (state.tabs.some((tab) => hasUnsavedWork(tab))) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.settings.theme === 'system') applyChromeSettings();
  });
}

function bindResizer(id, targetId, settingKey, min, max) {
  const handle = $(id);
  const target = $(targetId);
  if (!handle || !target) return;
  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = target.getBoundingClientRect().width;
    const move = (ev) => {
      const next = Math.min(max, Math.max(min, startWidth + ev.clientX - startX));
      target.style.width = `${next}px`;
      target.style.flex = 'none';
      if (settingKey) state.settings[settingKey] = next;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (settingKey) saveSettings();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

function setViewMode(mode) {
  const tab = activeTab();
  if (!tab || !modesFor(tab).includes(mode)) return;
  if (tab.kind === 'table-text' && tab.viewMode === 'source' && mode !== 'source') commitTableSource(tab);
  if (tab.kind === 'docx') commitDocx(tab);
  tab.viewMode = mode;
  renderActive();
  if (mode === 'edit' || mode === 'split') focusEditor(tab);
}

function mutateTable(mutator) {
  const tab = activeTab();
  const sheet = currentSheet(tab);
  if (!tab || !sheet) return;
  mutator(sheet, tab);
  markDirty(tab, true);
  renderTableView(tab);
  updateStatus(tab);
}

async function exportTable(format) {
  const tab = activeTab();
  const sheet = currentSheet(tab);
  if (!tab || !sheet) return;
  if (!bridge.isDesktopApp()) {
    downloadText('表格.csv', serializeDelimitedRows(sheet.rows, ','));
    return;
  }
  if (format === 'csv') {
    const target = await bridge.pickSaveFilePath({
      title: '导出 CSV',
      defaultPath: '表格.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (!target) return;
    await bridge.writeTextFile(target, serializeDelimitedRows(sheet.rows, ','));
    toast('已导出 CSV');
    return;
  }
  const target = await bridge.pickSaveFilePath({
    title: '另存为 Excel',
    defaultPath: '表格.xlsx',
    filters: [{ name: 'Excel', extensions: ['xlsx'] }],
  });
  if (!target) return;
  await bridge.writeXlsxFile(target, sheetPayload(tab));
  toast('已另存为 xlsx');
}

async function runMoreAction(action) {
  const tab = activeTab();
  if (action === 'save-as') {
    if (tab) await saveTab(tab, { saveAs: true });
    return;
  }
  if (action === 'export-html') {
    if (!tab || tab.kind !== 'markdown') {
      toast('请先打开 Markdown 文档');
      return;
    }
    const html = exportHtml(tab);
    if (!bridge.isDesktopApp()) {
      downloadText('导出.html', html);
      return;
    }
    const target = await bridge.pickSaveFilePath({
      title: '导出 HTML',
      defaultPath: `${(tab.name || '文档').replace(/\.md$/i, '')}.html`,
      filters: [{ name: 'HTML', extensions: ['html'] }],
    });
    if (target) {
      await bridge.writeTextFile(target, html);
      toast('已导出 HTML');
    }
    return;
  }
  if (action === 'print-pdf') {
    window.print();
    return;
  }
  if (action === 'reveal-in-folder' && tab && tab.path) {
    await bridge.revealInExplorer(tab.path);
    return;
  }
  if (action === 'open-default-app') {
    await openCurrentExternal();
    return;
  }
  if (action === 'win-integration') {
    await openWindowsModal();
    return;
  }
  if (action === 'show-shortcuts') {
    const list = $('shortcuts-list');
    const modal = $('shortcuts-modal');
    if (list) {
      list.innerHTML = SHORTCUTS.map(([key, label]) => `<span class="shortcut-desc">${escapeHtml(label)}</span><span class="shortcut-key">${escapeHtml(key)}</span>`).join('');
    }
    if (modal) modal.hidden = false;
  }
}

async function openCurrentExternal() {
  const tab = activeTab();
  if (!tab || !tab.path) {
    toast('当前文档还没有保存到磁盘');
    return;
  }
  await bridge.openWithDefaultApp(tab.path);
}

async function openWindowsModal() {
  if (!isWindows()) {
    toast('右键菜单只在 Windows 上提供');
    return;
  }
  const status = await bridge.getWindowsIntegration();
  const map = [
    ['chk-win-dir-new', status.dirContextNew],
    ['chk-win-shell-new', status.shellNewMd],
    ['chk-win-file-open', status.fileContextOpen],
    ['chk-win-assoc-md', status.associateMd],
  ];
  for (const [id, checked] of map) {
    const input = $(id);
    if (input) input.checked = Boolean(checked);
  }
  const note = $('win-exe-note');
  if (note) note.textContent = status.exePath ? `当前程序：${status.exePath}` : '安装后再保存，右键菜单会指向 Mreader。';
  const modal = $('win-modal');
  if (modal) modal.hidden = false;
}

async function applyWindowsIntegration() {
  const options = {
    dirContextNew: Boolean($('chk-win-dir-new') && $('chk-win-dir-new').checked),
    shellNewMd: Boolean($('chk-win-shell-new') && $('chk-win-shell-new').checked),
    fileContextOpen: Boolean($('chk-win-file-open') && $('chk-win-file-open').checked),
    associateMd: Boolean($('chk-win-assoc-md') && $('chk-win-assoc-md').checked),
  };
  await bridge.setWindowsIntegration(options);
  toast('Windows 右键菜单已更新');
  const modal = $('win-modal');
  if (modal) modal.hidden = true;
}

let lightboxZoom = 1;
function openLightbox(src, caption) {
  const box = $('lightbox');
  const img = $('lightbox-img');
  const cap = $('lightbox-caption');
  lightboxZoom = 1;
  if (img) {
    img.src = src;
    img.style.transform = 'scale(1)';
  }
  if (cap) cap.textContent = caption || '';
  if (box) box.hidden = false;
}
function closeLightbox() {
  const box = $('lightbox');
  if (box) box.hidden = true;
}
function setLightboxZoom(delta) {
  lightboxZoom = delta === 0 ? 1 : Math.min(4, Math.max(0.4, lightboxZoom + delta));
  const img = $('lightbox-img');
  const label = $('lb-zoom-reset');
  if (img) img.style.transform = `scale(${lightboxZoom})`;
  if (label) label.textContent = `${Math.round(lightboxZoom * 100)}%`;
}
function bumpImageZoom(delta) {
  const tab = activeTab();
  if (!tab) return;
  tab.zoom = Math.min(4, Math.max(0.2, (tab.zoom || 1) + delta));
  renderImageView(tab);
}
function setImageZoom(value) {
  const tab = activeTab();
  if (!tab) return;
  tab.zoom = value;
  renderImageView(tab);
}

function onGlobalKey(event) {
  const key = event.key.toLowerCase();
  const mod = event.ctrlKey || event.metaKey;
  if (event.key === 'Escape') {
    closeLightbox();
    hideDropdowns();
    if ($('find-bar') && !$('find-bar').hidden) clearFind();
    for (const id of ['win-modal', 'shortcuts-modal', 'unsaved-modal']) {
      const el = $(id);
      if (el && !el.hidden && id === 'unsaved-modal') finishUnsaved('cancel');
      else if (el) el.hidden = true;
    }
    return;
  }
  if (!mod) return;
  if (key === 'n') {
    event.preventDefault();
    createNewDocument({ kind: 'markdown', dirPath: state.folder ? state.folder.rootPath : '' });
  } else if (key === 'o' && event.shiftKey) {
    event.preventDefault();
    pickFolder().catch((err) => toast(errorText(err)));
  } else if (key === 'o') {
    event.preventDefault();
    pickOpen().catch((err) => toast(errorText(err)));
  } else if (key === 's' && event.shiftKey) {
    event.preventDefault();
    const tab = activeTab();
    if (tab) saveTab(tab, { saveAs: true }).catch((err) => toast(errorText(err)));
  } else if (key === 's') {
    event.preventDefault();
    const tab = activeTab();
    if (tab) saveTab(tab).catch((err) => toast(errorText(err)));
  } else if (key === 'w') {
    event.preventDefault();
    if (state.activeId) closeTab(state.activeId);
  } else if (key === 'f') {
    event.preventDefault();
    openFindBar();
  } else if (event.key === '\\') {
    event.preventDefault();
    state.settings.sidebarCollapsed = !state.settings.sidebarCollapsed;
    saveSettings();
    applyChromeSettings();
  } else if (key === '1' || key === '2' || key === '3') {
    const tab = activeTab();
    const modes = modesFor(tab);
    const nextMode = modes[Number(key) - 1];
    if (nextMode) {
      event.preventDefault();
      setViewMode(nextMode);
    }
  } else if (event.key === '=' || event.key === '+') {
    event.preventDefault();
    changeFont(1);
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault();
    changeFont(-1);
  } else if (event.key === '0') {
    event.preventDefault();
    changeFont(0);
  } else if (event.key === 'Tab') {
    event.preventDefault();
    if (state.tabs.length < 2) return;
    const index = state.tabs.findIndex((tab) => tab.id === state.activeId);
    const next = state.tabs[(index + (event.shiftKey ? -1 : 1) + state.tabs.length) % state.tabs.length];
    activateTab(next.id);
  }
}

async function onExternalChange(payload) {
  const path = payload && payload.path;
  if (!path) return;
  const tab = state.tabs.find((item) => item.path && item.path.toLowerCase() === String(path).toLowerCase());
  if (!tab) return;
  if (payload.kind === 'unlink') {
    showWarning('这个文件在磁盘上已被删除或移走。你可以保留当前内容，或重新加载。', tab);
    return;
  }
  if (!tab.dirty && state.settings.autoReload) {
    await reloadTab(tab);
    return;
  }
  showWarning('文件在外部被修改了。正在编辑时不会自动覆盖你的内容。', tab);
}

async function boot() {
  applyChromeSettings();
  bindUi();
  bindDrag();
  renderRecent();
  renderActive();
  try {
    state.platform = await bridge.getPlatformInfo();
  } catch {
    state.platform = { os: /windows/i.test(navigator.userAgent || '') ? 'windows' : 'web', arch: 'unknown', version: '1.0.0' };
  }
  applyChromeSettings();
  if (bridge.isDesktopApp()) {
    try {
      const win = getCurrentWindow();
      await win.onCloseRequested(async (event) => {
        const dirty = state.tabs.filter((tab) => hasUnsavedWork(tab));
        if (!dirty.length) return;
        event.preventDefault();
        for (const tab of dirty) {
          activateTab(tab.id);
          const choice = await askUnsaved(tab);
          if (choice === 'cancel') return;
          if (choice === 'save') {
            const ok = await saveTab(tab);
            if (!ok) return;
          }
        }
        await win.destroy();
      });
    } catch {
      // close protection still exists via the per-tab dialog
    }
    bridge.onOpenActions((actions) => {
      handleLaunchActions(actions).catch((err) => toast(errorText(err)));
    });
    bridge.onFileChanged((payload) => {
      onExternalChange(payload).catch((err) => toast(errorText(err)));
    });
    try {
      const actions = await bridge.getStartupActions();
      await handleLaunchActions(actions);
    } catch (err) {
      toast(errorText(err));
    }
  }
}

boot();
