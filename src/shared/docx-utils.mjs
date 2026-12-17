import { createSlugger } from './markdown-pipeline.mjs';

const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'UL',
  'OL',
  'LI',
  'BLOCKQUOTE',
  'TABLE',
  'HR',
  'PRE',
  'SECTION',
  'ARTICLE',
]);

function readAlign(el) {
  if (!el || el.nodeType !== 1) return '';
  const align =
    (el.style && el.style.textAlign) ||
    el.getAttribute('align') ||
    '';
  const norm = String(align).trim().toLowerCase();
  if (norm === 'center' || norm === 'right' || norm === 'justify' || norm === 'left') {
    return norm;
  }
  return '';
}

function mergeStyleFlags(el, flags) {
  const next = { ...flags };
  const tag = el.tagName;
  if (tag === 'B' || tag === 'STRONG') next.bold = true;
  if (tag === 'I' || tag === 'EM') next.italic = true;
  if (tag === 'U' || tag === 'INS') next.underline = true;
  if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') next.strike = true;
  if (tag === 'CODE' || tag === 'KBD') next.code = true;

  if (el.style) {
    const fw = String(el.style.fontWeight || '').toLowerCase();
    if (fw === 'bold' || fw === 'bolder' || Number(fw) >= 600) next.bold = true;
    if (String(el.style.fontStyle || '').toLowerCase() === 'italic') next.italic = true;
    const td = String(el.style.textDecoration || el.style.textDecorationLine || '').toLowerCase();
    if (td.includes('underline')) next.underline = true;
    if (td.includes('line-through')) next.strike = true;
  }
  return next;
}

function collectRuns(node, flags = { bold: false, italic: false, underline: false, strike: false, code: false }, out = []) {
  if (!node) return out;
  if (node.nodeType === 3) {
    const raw = (node.nodeValue || '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ');
    if (raw.length > 0) {
      const prev = out[out.length - 1];
      if (
        prev &&
        !prev.lineBreak &&
        prev.bold === flags.bold &&
        prev.italic === flags.italic &&
        prev.underline === flags.underline &&
        prev.strike === flags.strike &&
        prev.code === flags.code
      ) {
        prev.text += raw;
      } else {
        out.push({
          text: raw,
          bold: Boolean(flags.bold),
          italic: Boolean(flags.italic),
          underline: Boolean(flags.underline),
          strike: Boolean(flags.strike),
          code: Boolean(flags.code),
          lineBreak: false,
        });
      }
    }
    return out;
  }
  if (node.nodeType !== 1) return out;

  const tag = node.tagName;
  if (tag === 'BR') {
    out.push({
      text: '',
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      code: false,
      lineBreak: true,
    });
    return out;
  }
  if (tag === 'SCRIPT' || tag === 'STYLE') return out;

  const nextFlags = mergeStyleFlags(node, flags);
  for (const child of node.childNodes) {
    collectRuns(child, nextFlags, out);
  }
  return out;
}

function trimTrailingSingleBreak(runs) {
  // contenteditable often inserts a trailing placeholder <br> inside an otherwise empty or normal paragraph
  const copy = [...runs];
  if (copy.length > 0 && copy[copy.length - 1].lineBreak) {
    copy.pop();
  }
  return copy;
}

function hasBlockChild(el) {
  for (const child of el.childNodes) {
    if (child.nodeType === 1 && BLOCK_TAGS.has(child.tagName)) {
      return true;
    }
  }
  return false;
}

function extractTableBlock(tableEl) {
  const rows = [];
  const trs = tableEl.querySelectorAll('tr');
  for (const tr of trs) {
    // Only take rows belonging directly to this table (avoid nested tables duplicating cells)
    if (tr.closest('table') !== tableEl) continue;
    const rowCells = [];
    for (const cell of tr.children) {
      if (cell.tagName !== 'TD' && cell.tagName !== 'TH') continue;
      const runs = trimTrailingSingleBreak(collectRuns(cell));
      rowCells.push({
        runs,
        header: cell.tagName === 'TH',
      });
    }
    if (rowCells.length > 0) rows.push(rowCells);
  }
  return {
    kind: 'table',
    level: 0,
    align: '',
    runs: [],
    rows,
  };
}

function extractListBlocks(listEl, listKind, level, blocks) {
  for (const child of listEl.children) {
    if (child.tagName !== 'LI') continue;
    const inlineNodes = [];
    const nestedLists = [];
    for (const sub of child.childNodes) {
      if (sub.nodeType === 1 && (sub.tagName === 'UL' || sub.tagName === 'OL')) {
        nestedLists.push(sub);
      } else {
        inlineNodes.push(sub);
      }
    }
    const runs = [];
    for (const n of inlineNodes) {
      collectRuns(n, { bold: false, italic: false, underline: false, strike: false, code: false }, runs);
    }
    blocks.push({
      kind: listKind,
      level: Math.min(level, 4),
      align: readAlign(child),
      runs: trimTrailingSingleBreak(runs),
      rows: [],
    });
    for (const nested of nestedLists) {
      extractListBlocks(nested, nested.tagName === 'OL' ? 'ordered' : 'bullet', level + 1, blocks);
    }
  }
}

function walkContainer(container, blocks, defaultKind = 'paragraph') {
  let pendingInline = [];

  const flushInline = () => {
    if (!pendingInline.length) return;
    const runs = [];
    for (const n of pendingInline) {
      collectRuns(n, { bold: false, italic: false, underline: false, strike: false, code: false }, runs);
    }
    pendingInline = [];
    const cleaned = trimTrailingSingleBreak(runs);
    const hasContent = cleaned.some((r) => r.lineBreak || r.text.trim().length > 0);
    if (hasContent) {
      blocks.push({
        kind: defaultKind,
        level: 0,
        align: '',
        runs: cleaned,
        rows: [],
      });
    }
  };

  for (const child of container.childNodes) {
    if (child.nodeType === 3) {
      if ((child.nodeValue || '').trim().length > 0 || pendingInline.length > 0) {
        pendingInline.push(child);
      }
      continue;
    }
    if (child.nodeType !== 1) continue;

    const tag = child.tagName;
    if (!BLOCK_TAGS.has(tag)) {
      pendingInline.push(child);
      continue;
    }

    flushInline();

    if (/^H[1-6]$/.test(tag)) {
      const level = Math.min(4, Math.max(1, Number(tag.slice(1)) || 1));
      blocks.push({
        kind: 'heading',
        level,
        align: readAlign(child),
        runs: trimTrailingSingleBreak(collectRuns(child)),
        rows: [],
      });
    } else if (tag === 'UL') {
      extractListBlocks(child, 'bullet', 0, blocks);
    } else if (tag === 'OL') {
      extractListBlocks(child, 'ordered', 0, blocks);
    } else if (tag === 'TABLE') {
      const tbl = extractTableBlock(child);
      if (tbl.rows.length > 0) blocks.push(tbl);
    } else if (tag === 'HR') {
      blocks.push({ kind: 'hr', level: 0, align: '', runs: [], rows: [] });
    } else if (tag === 'BLOCKQUOTE') {
      if (hasBlockChild(child)) {
        walkContainer(child, blocks, 'quote');
      } else {
        blocks.push({
          kind: 'quote',
          level: 0,
          align: readAlign(child),
          runs: trimTrailingSingleBreak(collectRuns(child)),
          rows: [],
        });
      }
    } else if (tag === 'PRE') {
      blocks.push({
        kind: 'paragraph',
        level: 0,
        align: '',
        runs: [{
          text: child.textContent || '',
          bold: false,
          italic: false,
          underline: false,
          strike: false,
          code: true,
          lineBreak: false,
        }],
        rows: [],
      });
    } else if ((tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') && hasBlockChild(child)) {
      walkContainer(child, blocks, defaultKind);
    } else {
      const runs = trimTrailingSingleBreak(collectRuns(child));
      blocks.push({
        kind: defaultKind,
        level: 0,
        align: readAlign(child),
        runs,
        rows: [],
      });
    }
  }

  flushInline();
}

export function extractDocxDocumentFromDom(rootEl) {
  const blocks = [];
  if (rootEl) {
    walkContainer(rootEl, blocks, 'paragraph');
  }
  if (!blocks.length) {
    blocks.push({ kind: 'paragraph', level: 0, align: '', runs: [], rows: [] });
  }
  return { blocks };
}

export function extractHeadingsFromDom(rootEl) {
  if (!rootEl) return [];
  const slugify = createSlugger();
  const headings = [];
  rootEl.querySelectorAll('h1, h2, h3, h4').forEach((h) => {
    const text = (h.textContent || '').trim();
    if (!text) return;
    const id = slugify(text);
    h.setAttribute('id', id);
    headings.push({
      id,
      level: Number(h.tagName.slice(1)) || 1,
      text,
    });
  });
  return headings;
}
