import MarkdownIt from 'markdown-it';
import markdownItFootnote from 'markdown-it-footnote';
import markdownItMark from 'markdown-it-mark';
import markdownItTaskLists from 'markdown-it-task-lists';
import hljs from 'highlight.js';
import katex from 'katex';
import yaml from 'js-yaml';
import createDOMPurify from 'dompurify';

const ALERT_META = {
  NOTE: { cls: 'note', label: '提示 · Note' },
  TIP: { cls: 'tip', label: '技巧 · Tip' },
  IMPORTANT: { cls: 'important', label: '重要 · Important' },
  WARNING: { cls: 'warning', label: '警告 · Warning' },
  CAUTION: { cls: 'caution', label: '注意 · Caution' },
};

const ALLOWED_URI_REGEXP =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|mreader-asset|asset):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeMarkdownSource(raw) {
  let text = typeof raw === 'string' ? raw : '';
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  return text.replace(/\r\n?/g, '\n');
}

export function extractFrontmatter(source) {
  const match = source.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { frontmatter: null, body: source, frontmatterLines: 0 };
  }
  const rawYaml = match[1];
  try {
    const parsed = yaml.load(rawYaml);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { frontmatter: null, body: source, frontmatterLines: 0 };
    }
    const keys = Object.keys(parsed);
    if (keys.length === 0) {
      return { frontmatter: null, body: source, frontmatterLines: 0 };
    }
    const entries = keys.map((key) => {
      const val = parsed[key];
      if (Array.isArray(val)) {
        return {
          key,
          isArray: true,
          value: val.map((item) =>
            item instanceof Date ? item.toISOString().slice(0, 10) : String(item ?? '')
          ),
        };
      }
      if (val instanceof Date) {
        return { key, isArray: false, value: val.toISOString().slice(0, 10) };
      }
      if (val && typeof val === 'object') {
        return { key, isArray: false, value: JSON.stringify(val) };
      }
      return { key, isArray: false, value: val == null ? '' : String(val) };
    });
    const frontmatterLines = match[0].split('\n').length - 1;
    return {
      frontmatter: { entries, raw: parsed },
      body: source.slice(match[0].length),
      frontmatterLines,
    };
  } catch {
    return { frontmatter: null, body: source, frontmatterLines: 0 };
  }
}

export function createSlugger() {
  const counts = new Map();
  return function slugify(text) {
    const base =
      String(text || '')
        .trim()
        .toLowerCase()
        .replace(/[`~!@#$%^&*()+=\[\]{}\\|;:'",.<>/?！￥…（）—【】、；：‘’“”，。《》？]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '') || 'section';

    const count = counts.get(base) || 0;
    counts.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

export function computeStats(source) {
  const normalized = normalizeMarkdownSource(source);
  const lines = normalized.length === 0 ? 0 : normalized.split('\n').length;
  const cjkMatches = normalized.match(/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const withoutCjk = normalized.replace(
    /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g,
    ' '
  );
  const latinMatches = withoutCjk.match(/[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*/g);
  const latinWordCount = latinMatches ? latinMatches.length : 0;
  const totalWords = cjkCount + latinWordCount;
  const chars = normalized.replace(/\s/g, '').length;
  const readingMinutes = Math.max(1, Math.ceil(cjkCount / 320 + latinWordCount / 220));
  return {
    lines,
    chars,
    words: totalWords,
    cjkCount,
    latinWordCount,
    readingMinutes: totalWords === 0 ? 0 : readingMinutes,
  };
}

function mathPlugin(md) {
  function isValidDelim(state, pos) {
    const max = state.posMax;
    const prevChar = pos > 0 ? state.src.charCodeAt(pos - 1) : -1;
    const nextChar = pos + 1 <= max ? state.src.charCodeAt(pos + 1) : -1;

    let canOpen = true;
    let canClose = true;

    if (
      prevChar === 0x20 ||
      prevChar === 0x09 ||
      prevChar === 0x0a ||
      (nextChar >= 0x30 && nextChar <= 0x39)
    ) {
      canClose = false;
    }
    if (nextChar === 0x20 || nextChar === 0x09 || nextChar === 0x0a) {
      canOpen = false;
    }

    return { canOpen, canClose };
  }

  function mathInline(state, silent) {
    if (state.src[state.pos] !== '$') return false;

    const startPos = state.pos;
    if (state.src[startPos + 1] === '$') {
      const start = startPos + 2;
      let match = start;
      while ((match = state.src.indexOf('$$', match)) !== -1) {
        let backslashes = 0;
        let p = match - 1;
        while (p >= start && state.src[p] === '\\') {
          backslashes++;
          p--;
        }
        if (backslashes % 2 === 0) break;
        match += 2;
      }
      if (match === -1) return false;
      const content = state.src.slice(start, match).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push('math_inline_display', 'math', 0);
        token.markup = '$$';
        token.content = content;
      }
      state.pos = match + 2;
      return true;
    }

    const openCheck = isValidDelim(state, startPos);
    if (!openCheck.canOpen) return false;

    const start = startPos + 1;
    let match = start;
    let foundClose = -1;
    while ((match = state.src.indexOf('$', match)) !== -1) {
      if (state.src.slice(start, match).includes('\n\n')) return false;
      let backslashes = 0;
      let p = match - 1;
      while (p >= start && state.src[p] === '\\') {
        backslashes++;
        p--;
      }
      if (backslashes % 2 === 0) {
        const closeCheck = isValidDelim(state, match);
        if (closeCheck.canClose) {
          foundClose = match;
        }
        break;
      }
      match += 1;
    }

    if (foundClose === -1 || foundClose === start) return false;
    const content = state.src.slice(start, foundClose);
    if (!content.trim()) return false;

    if (!silent) {
      const token = state.push('math_inline', 'math', 0);
      token.markup = '$';
      token.content = content;
    }
    state.pos = foundClose + 1;
    return true;
  }

  function mathBlock(state, startLine, endLine, silent) {
    let pos = state.bMarks[startLine] + state.tShift[startLine];
    let max = state.eMarks[startLine];

    if (pos + 2 > max) return false;
    if (state.src.slice(pos, pos + 2) !== '$$') return false;

    pos += 2;
    let firstLine = state.src.slice(pos, max);
    if (silent) return true;

    if (firstLine.trim().endsWith('$$')) {
      const trimmed = firstLine.trim();
      const content = trimmed.slice(0, -2).trim();
      const token = state.push('math_block', 'math', 0);
      token.block = true;
      token.content = content;
      token.map = [startLine, startLine + 1];
      token.markup = '$$';
      state.line = startLine + 1;
      return true;
    }

    let nextLine = startLine;
    let found = false;
    let lastLine = '';

    while (nextLine + 1 < endLine) {
      nextLine++;
      const linePos = state.bMarks[nextLine] + state.tShift[nextLine];
      const lineMax = state.eMarks[nextLine];

      if (linePos < lineMax && state.tShift[nextLine] < state.blkIndent) {
        break;
      }
      const lineText = state.src.slice(linePos, lineMax);
      if (lineText.trim().endsWith('$$')) {
        const idx = lineText.lastIndexOf('$$');
        lastLine = lineText.slice(0, idx);
        found = true;
        break;
      }
    }

    if (!found) return false;

    const middleLines =
      nextLine > startLine + 1
        ? state.getLines(startLine + 1, nextLine, state.tShift[startLine], true)
        : '';

    const parts = [];
    if (firstLine.trim()) parts.push(firstLine);
    if (middleLines) parts.push(middleLines.replace(/\n$/, ''));
    if (lastLine.trim()) parts.push(lastLine);

    const token = state.push('math_block', 'math', 0);
    token.block = true;
    token.content = parts.join('\n').trim();
    token.map = [startLine, nextLine + 1];
    token.markup = '$$';
    state.line = nextLine + 1;
    return true;
  }

  function renderKatex(tex, displayMode) {
    try {
      const rendered = katex.renderToString(tex, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
      });
      return displayMode ? `<div class="mr-math-block">${rendered}</div>` : rendered;
    } catch {
      return displayMode
        ? `<pre class="mr-math-error"><code>${escapeHtml(tex)}</code></pre>`
        : `<code class="mr-math-error">${escapeHtml(tex)}</code>`;
    }
  }

  md.inline.ruler.after('escape', 'math_inline', mathInline);
  md.block.ruler.after('blockquote', 'math_block', mathBlock, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });

  md.renderer.rules.math_inline = (tokens, idx) => renderKatex(tokens[idx].content, false);
  md.renderer.rules.math_inline_display = (tokens, idx) => renderKatex(tokens[idx].content, true);
  md.renderer.rules.math_block = (tokens, idx) => renderKatex(tokens[idx].content, true);
}

function githubAlertsPlugin(md) {
  md.core.ruler.after('inline', 'github_alerts', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'blockquote_open') continue;

      let depth = 0;
      let closeIdx = -1;
      for (let j = i; j < tokens.length; j++) {
        if (tokens[j].type === 'blockquote_open') depth++;
        else if (tokens[j].type === 'blockquote_close') {
          depth--;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx === -1) continue;

      const pOpen = tokens[i + 1];
      const inlineTok = tokens[i + 2];
      if (!pOpen || pOpen.type !== 'paragraph_open' || !inlineTok || inlineTok.type !== 'inline') {
        continue;
      }

      const match = inlineTok.content.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s*\n|$)/i);
      if (!match) continue;

      const kind = match[1].toUpperCase();
      const meta = ALERT_META[kind];
      if (!meta) continue;

      const children = inlineTok.children || [];
      if (children.length > 0 && children[0].type === 'text') {
        const replaced = children[0].content.replace(
          /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i,
          ''
        );
        if (replaced.length > 0) {
          children[0].content = replaced;
        } else {
          children.shift();
          if (children.length > 0 && children[0].type === 'softbreak') {
            children.shift();
          }
        }
      }
      inlineTok.content = inlineTok.content.replace(
        /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s*\n|$)/i,
        ''
      );

      tokens[i].type = 'mr_alert_open';
      tokens[i].tag = 'div';
      tokens[i].meta = meta;
      tokens[closeIdx].type = 'mr_alert_close';
      tokens[closeIdx].tag = 'div';
    }
  });

  md.renderer.rules.mr_alert_open = (tokens, idx) => {
    const { cls, label } = tokens[idx].meta;
    return `<div class="mr-alert mr-alert-${cls}"><div class="mr-alert-title">${escapeHtml(label)}</div><div class="mr-alert-body">`;
  };
  md.renderer.rules.mr_alert_close = () => '</div></div>\n';
}

function classifyHref(rawHref) {
  if (!rawHref) return 'empty';
  const trimmed = rawHref.trim();
  if (trimmed.startsWith('#')) return 'anchor';
  if (/^(?:https?:|mailto:|tel:)/i.test(trimmed)) return 'external';
  if (/^(?:javascript:|vbscript:|data:)/i.test(trimmed)) return 'unsafe';
  return 'local';
}

function isRemoteOrSpecialSrc(src) {
  return /^(?:https?:|data:|blob:|mreader-asset:|asset:|#)/i.test(src.trim());
}

function rewriteHtmlImageSrcs(html, filePath, resolveAssetUrl) {
  if (!resolveAssetUrl || !html.includes('<img')) return html;
  return html.replace(/<img\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi, (full, pre, quote, src, post) => {
    if (!src || isRemoteOrSpecialSrc(src)) return full;
    const resolved = resolveAssetUrl(src, filePath);
    if (!resolved) return full;
    return `<img${pre}src=${quote}${escapeHtml(resolved)}${quote} data-original-src=${quote}${escapeHtml(src)}${quote}${post}>`;
  });
}

let cachedPurifier = null;
function getDefaultPurifier() {
  if (cachedPurifier) return cachedPurifier;
  if (typeof window !== 'undefined' && window.document) {
    cachedPurifier = createDOMPurify(window);
    return cachedPurifier;
  }
  return null;
}

export function sanitizeRenderedHtml(html, customPurifier = null) {
  const purifier = customPurifier || getDefaultPurifier();
  if (!purifier) return html;
  return purifier.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true, svg: true, svgFilters: true },
    ALLOWED_URI_REGEXP,
    ADD_ATTR: [
      'target',
      'rel',
      'open',
      'align',
      'width',
      'height',
      'hidden',
      'checked',
      'disabled',
      'type',
      'data-mermaid-source',
      'data-copy-code',
      'data-link-kind',
      'data-raw-href',
      'data-original-src',
      'data-line',
      'data-lang',
    ],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'style', 'form', 'base', 'meta', 'link'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  });
}

export function highlightCodeText(rawCode, language = 'plaintext') {
  const code = typeof rawCode === 'string' ? rawCode : '';
  const lang = String(language || '').toLowerCase();
  try {
    if (lang && lang !== 'plaintext' && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
    return escapeHtml(code);
  } catch {
    return escapeHtml(code);
  }
}

export function renderMarkdown(rawText, options = {}) {
  const { filePath = null, resolveAssetUrl = null, purifier = null } = options;

  const normalized = normalizeMarkdownSource(rawText);
  const stats = computeStats(normalized);
  const { frontmatter, body, frontmatterLines } = extractFrontmatter(normalized);

  const headings = [];
  const slugify = createSlugger();

  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false,
  });

  md.use(markdownItTaskLists, { enabled: false, label: true, labelAfter: true });
  md.use(markdownItFootnote);
  md.use(markdownItMark);
  md.use(mathPlugin);
  md.use(githubAlertsPlugin);

  let mermaidCount = 0;

  // Headings with stable slug IDs and source line attributes
  md.renderer.rules.heading_open = (tokens, idx, opts, env, self) => {
    const token = tokens[idx];
    const level = Number(token.tag.slice(1)) || 1;
    const inlineToken = tokens[idx + 1];
    const titleText = inlineToken ? inlineToken.content.trim() : '';
    const id = slugify(titleText);
    const line = token.map ? token.map[0] + frontmatterLines + 1 : null;
    headings.push({ id, level, text: titleText, line });
    token.attrSet('id', id);
    if (line !== null) token.attrSet('data-line', String(line));
    return self.renderToken(tokens, idx, opts);
  };

  // Paragraphs/blocks line annotations for scroll sync in split mode
  const defaultParaOpen =
    md.renderer.rules.paragraph_open ||
    ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
  md.renderer.rules.paragraph_open = (tokens, idx, opts, env, self) => {
    const token = tokens[idx];
    if (token.map) {
      token.attrSet('data-line', String(token.map[0] + frontmatterLines + 1));
    }
    return defaultParaOpen(tokens, idx, opts, env, self);
  };

  // Tables wrapped in scrollable container
  const defaultTableOpen =
    md.renderer.rules.table_open ||
    ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
  const defaultTableClose =
    md.renderer.rules.table_close ||
    ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
  md.renderer.rules.table_open = (tokens, idx, opts, env, self) =>
    `<div class="mr-table-wrap">${defaultTableOpen(tokens, idx, opts, env, self)}`;
  md.renderer.rules.table_close = (tokens, idx, opts, env, self) =>
    `${defaultTableClose(tokens, idx, opts, env, self)}</div>`;

  // Links classified for safe handling
  const defaultLinkOpen =
    md.renderer.rules.link_open ||
    ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
  md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
    const token = tokens[idx];
    const rawHref = token.attrGet('href') || '';
    const kind = classifyHref(rawHref);
    if (kind === 'unsafe') {
      token.attrSet('href', '#');
    }
    token.attrSet('data-link-kind', kind);
    token.attrSet('data-raw-href', rawHref);
    if (kind === 'external') {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
    return defaultLinkOpen(tokens, idx, opts, env, self);
  };

  // Images with local relative asset URL rewriting
  const defaultImage =
    md.renderer.rules.image ||
    ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
  md.renderer.rules.image = (tokens, idx, opts, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet('src') || '';
    if (src && resolveAssetUrl && !isRemoteOrSpecialSrc(src)) {
      const resolved = resolveAssetUrl(src, filePath);
      if (resolved) {
        token.attrSet('data-original-src', src);
        token.attrSet('src', resolved);
      }
    }
    return defaultImage(tokens, idx, opts, env, self);
  };

  // Fenced code blocks: Mermaid placeholder + Highlight.js with language badge & copy button
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const info = (token.info || '').trim();
    const lang = info.split(/\s+/)[0].toLowerCase();
    const rawCode = token.content || '';
    const lineAttr = token.map ? ` data-line="${token.map[0] + frontmatterLines + 1}"` : '';

    if (lang === 'mermaid') {
      mermaidCount++;
      const trimmed = rawCode.trim();
      const encodedDisplay = escapeHtml(trimmed);
      const encodedAttr = encodeURIComponent(trimmed);
      return `<div class="mr-mermaid-block"${lineAttr}><div class="mr-mermaid" data-mermaid-source="${encodedAttr}"><pre><code>${encodedDisplay}</code></pre></div></div>\n`;
    }

    let highlighted;
    let displayLang = lang || 'text';
    try {
      if (lang && hljs.getLanguage(lang)) {
        highlighted = hljs.highlight(rawCode, { language: lang, ignoreIllegals: true }).value;
      } else {
        highlighted = escapeHtml(rawCode);
      }
    } catch {
      highlighted = escapeHtml(rawCode);
    }

    return (
      `<div class="mr-code-block" data-lang="${escapeHtml(displayLang)}"${lineAttr}>` +
      `<div class="mr-code-header">` +
      `<span class="mr-code-lang">${escapeHtml(displayLang)}</span>` +
      `<button type="button" class="mr-copy-btn" data-copy-code="1">复制</button>` +
      `</div>` +
      `<pre><code class="hljs language-${escapeHtml(displayLang)}">${highlighted}</code></pre>` +
      `</div>\n`
    );
  };

  let rawHtml = md.render(body);
  rawHtml = rewriteHtmlImageSrcs(rawHtml, filePath, resolveAssetUrl);
  const html = sanitizeRenderedHtml(rawHtml, purifier);

  return {
    html,
    headings,
    frontmatter,
    stats,
    hasMermaid: mermaidCount > 0,
  };
}
