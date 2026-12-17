export const MARKDOWN_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.mdown',
  '.mkd',
  '.mkdn',
  '.mdx',
]);

export const SPREADSHEET_TEXT_EXTENSIONS = new Set(['.csv', '.tsv']);
export const SPREADSHEET_BINARY_EXTENSIONS = new Set(['.xlsx', '.xls', '.xlsm', '.ods']);
export const TABLE_EXTENSIONS = new Set([
  ...SPREADSHEET_TEXT_EXTENSIONS,
  ...SPREADSHEET_BINARY_EXTENSIONS,
]);

export const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.avif',
]);

export const PDF_EXTENSIONS = new Set(['.pdf']);
export const DOCX_EXTENSIONS = new Set(['.docx']);
export const EXTERNAL_OFFICE_EXTENSIONS = new Set(['.pptx', '.ppt', '.doc', '.key', '.pages']);

export const CODE_LANGUAGE_MAP = {
  '.txt': 'plaintext',
  '.log': 'plaintext',
  '.text': 'plaintext',
  '.json': 'json',
  '.jsonc': 'json',
  '.jsonl': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.xml': 'xml',
  '.svg': 'xml',
  '.toml': 'ini',
  '.ini': 'ini',
  '.conf': 'ini',
  '.cfg': 'ini',
  '.env': 'ini',
  '.properties': 'properties',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.php': 'php',
  '.rb': 'ruby',
  '.swift': 'swift',
  '.html': 'xml',
  '.htm': 'xml',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.sql': 'sql',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.bat': 'dos',
  '.cmd': 'dos',
  '.dockerfile': 'dockerfile',
  '.makefile': 'makefile',
  '.vue': 'xml',
  '.svelte': 'xml',
  '.lua': 'lua',
  '.r': 'r',
  '.diff': 'diff',
  '.patch': 'diff',
};

export function getExtension(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const base = filePath.split(/[\\/]/).pop() || '';
  const lower = base.toLowerCase();
  if (lower === 'dockerfile') return '.dockerfile';
  if (lower === 'makefile') return '.makefile';
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return '';
  return lower.slice(dot);
}

export function getFileName(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function getDirName(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const normalized = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (idx <= 0) return '';
  return normalized.slice(0, idx);
}

export function joinPath(dir, name) {
  if (!dir) return name;
  const driveOnly = /^[A-Za-z]:$/.test(dir);
  const sep = driveOnly || dir.includes('\\') ? '\\' : '/';
  const cleanDir = dir.replace(/[\\/]+$/, '');
  return `${cleanDir}${sep}${name}`;
}

export function sameFilePath(left, right, windows = false) {
  if (!left || !right) return false;
  const norm = (value) => String(value).replace(/[\\/]+/g, windows ? '\\' : '/').replace(/[\\/]$/, '');
  const a = norm(left);
  const b = norm(right);
  return windows ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function planSaveDestination({ path = '', name = '', saveAs = false, fallbackExt = '' } = {}) {
  const requested = String(name || '').trim();
  if (saveAs || !path) {
    return { mode: 'choose', previous: path || '', requestedName: requested };
  }
  const currentName = getFileName(path);
  if (requested && requested !== currentName) {
    const ext = getExtension(requested) || getExtension(path) || fallbackExt;
    const targetName = getExtension(requested) ? requested : `${requested}${ext}`;
    return {
      mode: 'rename',
      previous: path,
      target: joinPath(getDirName(path), targetName),
    };
  }
  return { mode: 'overwrite', previous: path, target: path };
}

export function classifyFileKind(filePath) {
  const ext = getExtension(filePath);
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown';
  if (SPREADSHEET_TEXT_EXTENSIONS.has(ext)) return 'table-text';
  if (SPREADSHEET_BINARY_EXTENSIONS.has(ext)) return 'table-binary';
  if (PDF_EXTENSIONS.has(ext)) return 'pdf';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (DOCX_EXTENSIONS.has(ext)) return 'docx';
  if (EXTERNAL_OFFICE_EXTENSIONS.has(ext)) return 'external';
  if (ext in CODE_LANGUAGE_MAP || ext === '') return 'code';
  return 'code';
}

export function getLanguageForFile(filePath) {
  const ext = getExtension(filePath);
  return CODE_LANGUAGE_MAP[ext] || 'plaintext';
}

export function isEditableKind(kind) {
  return (
    kind === 'markdown' ||
    kind === 'docx' ||
    kind === 'code' ||
    kind === 'table-text' ||
    kind === 'table-binary'
  );
}

export function getKindBadge(filePath) {
  const ext = getExtension(filePath);
  const kind = classifyFileKind(filePath);
  switch (kind) {
    case 'markdown':
      return { text: 'MD', cls: 'badge-md' };
    case 'table-text':
      return { text: ext === '.tsv' ? 'TSV' : 'CSV', cls: 'badge-table' };
    case 'table-binary':
      return { text: ext.replace('.', '').toUpperCase(), cls: 'badge-table' };
    case 'pdf':
      return { text: 'PDF', cls: 'badge-pdf' };
    case 'image':
      return { text: 'IMG', cls: 'badge-img' };
    case 'docx':
      return { text: 'DOCX', cls: 'badge-doc' };
    case 'external':
      return { text: ext.replace('.', '').toUpperCase(), cls: 'badge-ext' };
    default:
      if (ext === '.json' || ext === '.jsonc') return { text: 'JSON', cls: 'badge-code' };
      if (ext === '.txt' || ext === '.log') return { text: 'TXT', cls: 'badge-txt' };
      return { text: (ext.replace('.', '') || 'TXT').toUpperCase().slice(0, 4), cls: 'badge-code' };
  }
}

/**
 * Determine whether opening this document should immediately enter edit mode:
 * - New documents (Ctrl+N or Windows Explorer "New with Mreader") -> YES
 * - Empty existing editable files (e.g. Windows right-click New -> .md creates 0-byte file) -> YES
 * - Existing non-empty files -> NO (default clean reading mode)
 */
export function shouldAutoEnterEditMode({ kind, isNew = false, isEmpty = false, forceEdit = false }) {
  if (forceEdit) return true;
  if (isNew) return true;
  if (isEmpty && (kind === 'markdown' || kind === 'docx' || kind === 'code' || kind === 'table-text')) {
    return true;
  }
  return false;
}

/**
 * Resolve initial view mode for a tab.
 * Markdown uses direction 1: 'read' (clean reading) vs 'split' (editor + live preview) vs 'edit' (focus editor).
 */
export function getInitialViewMode({ kind, autoEdit = false }) {
  if (kind === 'markdown') {
    return autoEdit ? 'split' : 'read';
  }
  if (kind === 'docx' || kind === 'code') {
    return autoEdit ? 'edit' : 'read';
  }
  if (kind === 'table-text' || kind === 'table-binary') {
    return 'table';
  }
  return 'read';
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
