/**
 * Pure text manipulation helpers for the Mreader Markdown & text editor.
 */

export function wrapSelection(text, start, end, before, after = before, placeholder = '文本') {
  const selected = text.slice(start, end);
  const inner = selected || placeholder;
  const nextText = text.slice(0, start) + before + inner + after + text.slice(end);
  const nextStart = start + before.length;
  const nextEnd = nextStart + inner.length;
  return { text: nextText, selectionStart: nextStart, selectionEnd: nextEnd };
}

export function toggleLinePrefix(text, start, end, prefix) {
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  let lineEnd = text.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = text.length;

  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const allHave = lines.every((l) => l.startsWith(prefix));
  const transformed = lines.map((l) => (allHave ? l.slice(prefix.length) : prefix + l));
  const replacement = transformed.join('\n');
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);

  return {
    text: nextText,
    selectionStart: lineStart,
    selectionEnd: lineStart + replacement.length,
  };
}

export function insertBlockTemplate(text, start, end, template) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const needLeadingNl = before.length > 0 && !before.endsWith('\n') ? '\n\n' : before.endsWith('\n\n') || before.length === 0 ? '' : '\n';
  const needTrailingNl = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
  const inserted = needLeadingNl + template + needTrailingNl;
  const nextText = before + inserted + after;
  const cursor = before.length + inserted.length;
  return { text: nextText, selectionStart: cursor, selectionEnd: cursor };
}

export function handleTabIndent(text, start, end, outdent = false, indentStr = '  ') {
  if (start === end && !outdent) {
    const nextText = text.slice(0, start) + indentStr + text.slice(end);
    const pos = start + indentStr.length;
    return { text: nextText, selectionStart: pos, selectionEnd: pos };
  }

  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  let lineEnd = text.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = text.length;

  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const updated = lines.map((line) => {
    if (!outdent) return indentStr + line;
    if (line.startsWith(indentStr)) return line.slice(indentStr.length);
    if (line.startsWith('\t')) return line.slice(1);
    if (line.startsWith(' ')) return line.slice(1);
    return line;
  });
  const replacement = updated.join('\n');
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);
  return {
    text: nextText,
    selectionStart: lineStart,
    selectionEnd: lineStart + replacement.length,
  };
}

/**
 * Smart Markdown Enter continuation for bullet lists, task lists, and numbered lists.
 * Returns null if normal newline should proceed.
 */
export function handleSmartEnter(text, start, end) {
  if (start !== end) return null;
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const currentLine = text.slice(lineStart, start);

  // Task list: "- [ ] item" or "- [x] item"
  const taskMatch = currentLine.match(/^(\s*[-*+]\s+)\[[ xX]\]\s+(.*)$/);
  if (taskMatch) {
    if (!taskMatch[2].trim()) {
      // Empty task item -> clear marker and exit list
      const nextText = text.slice(0, lineStart) + text.slice(start);
      return { text: nextText, selectionStart: lineStart, selectionEnd: lineStart };
    }
    const insert = `\n${taskMatch[1]}[ ] `;
    const nextText = text.slice(0, start) + insert + text.slice(end);
    const pos = start + insert.length;
    return { text: nextText, selectionStart: pos, selectionEnd: pos };
  }

  // Unordered list: "- item", "* item", "+ item"
  const ulMatch = currentLine.match(/^(\s*[-*+]\s+)(.*)$/);
  if (ulMatch) {
    if (!ulMatch[2].trim()) {
      const nextText = text.slice(0, lineStart) + text.slice(start);
      return { text: nextText, selectionStart: lineStart, selectionEnd: lineStart };
    }
    const insert = `\n${ulMatch[1]}`;
    const nextText = text.slice(0, start) + insert + text.slice(end);
    const pos = start + insert.length;
    return { text: nextText, selectionStart: pos, selectionEnd: pos };
  }

  // Ordered list: "1. item"
  const olMatch = currentLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
  if (olMatch) {
    if (!olMatch[3].trim()) {
      const nextText = text.slice(0, lineStart) + text.slice(start);
      return { text: nextText, selectionStart: lineStart, selectionEnd: lineStart };
    }
    const nextNum = Number(olMatch[2]) + 1;
    const insert = `\n${olMatch[1]}${nextNum}. `;
    const nextText = text.slice(0, start) + insert + text.slice(end);
    const pos = start + insert.length;
    return { text: nextText, selectionStart: pos, selectionEnd: pos };
  }

  return null;
}

export function sanitizeSuggestedFilename(rawName, defaultExt = '.md') {
  let clean = String(rawName || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/, '');
  if (!clean) clean = '未命名文档';
  if (!/\.[a-z0-9]{1,8}$/i.test(clean) && defaultExt) {
    clean += defaultExt;
  }
  return clean;
}
