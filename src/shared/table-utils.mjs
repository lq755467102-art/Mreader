/**
 * Pure CSV / TSV / spreadsheet table utilities for Mreader.
 * Zero external dependencies — fast, RFC 4180 compliant, testable with node:test.
 */

export function detectDelimiter(text, fallback = ',') {
  if (!text) return fallback;
  const firstLines = text.replace(/\r\n?/g, '\n').split('\n').slice(0, 8).filter((l) => l.trim().length > 0);
  if (firstLines.length === 0) return fallback;

  const candidates = ['\t', ',', ';'];
  let best = fallback;
  let bestScore = -1;

  for (const delim of candidates) {
    const counts = firstLines.map((line) => {
      let inQuotes = false;
      let count = 0;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (!inQuotes && ch === delim) {
          count++;
        }
      }
      return count;
    });
    const minCount = Math.min(...counts);
    const maxCount = Math.max(...counts);
    const total = counts.reduce((a, b) => a + b, 0);
    if (total === 0) continue;
    // Prefer consistent column count across lines
    const consistencyBonus = minCount === maxCount ? 10 : 0;
    const score = total + consistencyBonus + (delim === fallback ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = delim;
    }
  }
  return best;
}

export function parseDelimitedText(rawText, delimiter = null) {
  let text = typeof rawText === 'string' ? rawText : '';
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const actualDelimiter = delimiter || detectDelimiter(text, ',');
  if (!text.trim()) {
    return {
      delimiter: actualDelimiter,
      rows: [
        ['列 1', '列 2', '列 3'],
        ['', '', ''],
      ],
    };
  }

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === actualDelimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  // Strip trailing completely empty row caused by final newline
  while (rows.length > 1 && rows[rows.length - 1].every((c) => c === '')) {
    rows.pop();
  }

  // Normalize rectangular column width
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  const normalized = rows.map((r) => {
    const copy = r.slice();
    while (copy.length < maxCols) copy.push('');
    return copy;
  });

  return {
    delimiter: actualDelimiter,
    rows: normalized,
  };
}

export function serializeDelimitedRows(rows, delimiter = ',') {
  const safeRows = Array.isArray(rows) ? rows : [];
  return safeRows
    .map((row) =>
      row
        .map((cell) => {
          const str = cell == null ? '' : String(cell);
          if (
            str.includes(delimiter) ||
            str.includes('"') ||
            str.includes('\n') ||
            str.includes('\r')
          ) {
            return `"${str.replace(/"/g, '""')}"`;
          }
          return str;
        })
        .join(delimiter)
    )
    .join('\n');
}

export function columnIndexToLabel(index) {
  let n = index;
  let label = '';
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
}

function parseSortableNumber(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/,/g, '').replace(/%$/, '');
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

/**
 * Filter and sort body rows (preserving original row indices so edits map back cleanly!).
 */
export function queryTableRows(allRows, { hasHeader = true, filter = '', sortCol = -1, sortDir = 'asc' } = {}) {
  const rows = Array.isArray(allRows) ? allRows : [];
  const startRow = hasHeader && rows.length > 0 ? 1 : 0;
  const header = hasHeader && rows.length > 0 ? rows[0] : [];
  const keyword = String(filter || '').trim().toLowerCase();

  let entries = [];
  for (let i = startRow; i < rows.length; i++) {
    const cells = rows[i];
    if (keyword) {
      const hit = cells.some((c) => String(c ?? '').toLowerCase().includes(keyword));
      if (!hit) continue;
    }
    entries.push({ rowIndex: i, cells });
  }

  if (sortCol >= 0) {
    const mult = sortDir === 'desc' ? -1 : 1;
    entries = entries.slice().sort((a, b) => {
      const av = String(a.cells[sortCol] ?? '');
      const bv = String(b.cells[sortCol] ?? '');
      if (av === '' && bv === '') return 0;
      if (av === '') return 1;
      if (bv === '') return -1;
      const an = parseSortableNumber(av);
      const bn = parseSortableNumber(bv);
      if (an !== null && bn !== null) {
        return (an - bn) * mult;
      }
      return av.localeCompare(bv, 'zh-CN', { numeric: true, sensitivity: 'base' }) * mult;
    });
  }

  return { header, entries, totalDataRows: Math.max(0, rows.length - startRow) };
}

/**
 * Visible row slice for a tall sheet. Callers render only this window,
 * so selecting or editing a cell does not rebuild tens of thousands of nodes.
 */
export function tableRowWindow(scrollTop, viewHeight, rowHeight, total, overscan = 8) {
  const count = Math.max(0, total | 0);
  const height = rowHeight > 0 ? rowHeight : 1;
  const start = Math.max(0, Math.floor(Math.max(0, scrollTop) / height) - overscan);
  if (count === 0) return { start: 0, end: 0 };
  const visible = Math.max(1, Math.ceil(Math.max(height, viewHeight) / height));
  const end = Math.min(count, Math.max(start + 1, start + visible + overscan * 2 + 2));
  return { start, end };
}

export function computeColumnSummary(entries, colIndex) {
  if (colIndex < 0 || !Array.isArray(entries)) return null;
  let nonEmpty = 0;
  let numCount = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;

  for (const entry of entries) {
    const raw = entry.cells[colIndex];
    const text = raw == null ? '' : String(raw).trim();
    if (!text) continue;
    nonEmpty++;
    const num = parseSortableNumber(text);
    if (num !== null) {
      numCount++;
      sum += num;
      if (num < min) min = num;
      if (num > max) max = num;
    }
  }

  return {
    nonEmpty,
    numCount,
    sum: numCount > 0 ? sum : null,
    avg: numCount > 0 ? sum / numCount : null,
    min: numCount > 0 ? min : null,
    max: numCount > 0 ? max : null,
  };
}

export function tableRowsToMarkdown(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const header = rows[0].slice();
  while (header.length < maxCols) header.push('');
  const lines = [
    `| ${header.map(esc).join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i].slice();
    while (r.length < maxCols) r.push('');
    lines.push(`| ${r.map(esc).join(' | ')} |`);
  }
  return lines.join('\n');
}
