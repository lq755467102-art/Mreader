import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import createDOMPurify from 'dompurify';
import {
  classifyFileKind,
  getInitialViewMode,
  joinPath,
  planSaveDestination,
  sameFilePath,
  shouldAutoEnterEditMode,
} from '../src/shared/file-types.mjs';
import { sanitizeSuggestedFilename, wrapSelection } from '../src/shared/editor-utils.mjs';
import { parseDelimitedText, queryTableRows, serializeDelimitedRows, tableRowWindow } from '../src/shared/table-utils.mjs';
import { renderMarkdown } from '../src/shared/markdown-pipeline.mjs';
import { extractDocxDocumentFromDom } from '../src/shared/docx-utils.mjs';
import fs from 'node:fs';

test('existing markdown opens in read mode, new or empty opens in split edit', () => {
  assert.equal(classifyFileKind('笔记.md'), 'markdown');
  assert.equal(shouldAutoEnterEditMode({ kind: 'markdown', isNew: true }), true);
  assert.equal(shouldAutoEnterEditMode({ kind: 'markdown', isEmpty: true }), true);
  assert.equal(shouldAutoEnterEditMode({ kind: 'markdown', isNew: false, isEmpty: false }), false);
  assert.equal(getInitialViewMode({ kind: 'markdown', autoEdit: false }), 'read');
  assert.equal(getInitialViewMode({ kind: 'markdown', autoEdit: true }), 'split');
});

test('ppt stays external and csv is a basic editable table', () => {
  assert.equal(classifyFileKind('汇报.pptx'), 'external');
  assert.equal(classifyFileKind('数据.csv'), 'table-text');
  assert.equal(getInitialViewMode({ kind: 'table-text', autoEdit: true }), 'table');
});

test('csv round-trip keeps quoted commas', () => {
  const raw = '名称,备注\n"甲,乙","一行"\n丙,丁\n';
  const parsed = parseDelimitedText(raw);
  assert.equal(parsed.rows[1][0], '甲,乙');
  const back = serializeDelimitedRows(parsed.rows, parsed.delimiter);
  assert.equal(parseDelimitedText(back).rows[1][0], '甲,乙');
  const queried = queryTableRows(parsed.rows, { filter: '丙' });
  assert.equal(queried.entries.length, 1);
});

test('large sheet edit window stays small so double-click does not rebuild every row', () => {
  const top = tableRowWindow(0, 640, 32, 20000, 8);
  assert.equal(top.start, 0);
  assert.ok(top.end - top.start < 80);
  const mid = tableRowWindow(3200, 640, 32, 20000, 8);
  assert.ok(mid.start <= 100 && mid.end > 100);
  assert.ok(mid.end - mid.start < 80);
  assert.deepEqual(tableRowWindow(0, 640, 32, 0, 8), { start: 0, end: 0 });
  const source = fs.readFileSync(new URL('../src/frontend/app.js', import.meta.url), 'utf8');
  const selectStart = source.indexOf('function selectCell');
  const selectEnd = source.indexOf('function commitTableSource');
  assert.ok(selectStart > 0 && selectEnd > selectStart);
  assert.equal(source.slice(selectStart, selectEnd).includes('renderTableView'), false);
  assert.match(source, /selectCell\(tab, Number\(td\.parentElement\.dataset\.row\), Number\(td\.dataset\.col\), \{ edit: true \}\)/);
});

test('markdown sample renders headings, task and mermaid placeholder through DOMPurify', () => {
  const dom = new JSDOM('');
  const purifier = createDOMPurify(dom.window);
  const mermaidSrc = 'flowchart TD\n  A["打开或新建"] --> B["阅读"]';
  const source = `# 标题\n\n- [x] 完成\n\n\`\`\`mermaid\n${mermaidSrc}\n\`\`\`\n`;
  const rendered = renderMarkdown(source, { purifier });
  assert.equal(rendered.headings[0].text, '标题');
  assert.match(rendered.html, /mr-mermaid/);
  assert.equal(rendered.hasMermaid, true);
  assert.match(rendered.html, /<h1/);
  const doc = new JSDOM(rendered.html).window.document;
  const el = doc.querySelector('.mr-mermaid');
  assert.ok(el, 'mermaid placeholder should exist');
  const encoded = el.getAttribute('data-mermaid-source');
  assert.ok(encoded, 'data-mermaid-source must survive DOMPurify');
  assert.equal(decodeURIComponent(encoded), mermaidSrc);
});

test('word editor html becomes a saveable document with heading and bold text', () => {
  const dom = new JSDOM('<article id="body"><h1>周报</h1><p>这是<strong>重点</strong></p></article>');
  const doc = extractDocxDocumentFromDom(dom.window.document.getElementById('body'));
  assert.equal(doc.blocks[0].kind, 'heading');
  assert.equal(doc.blocks[0].level, 1);
  assert.equal(doc.blocks[0].runs.map((run) => run.text).join(''), '周报');
  assert.equal(doc.blocks[1].kind, 'paragraph');
  assert.equal(doc.blocks[1].runs.some((run) => run.bold && run.text === '重点'), true);
});

test('start screen only offers creatable document types and dark theme stays black', () => {
  const root = new URL('../src/frontend/', import.meta.url);
  const html = fs.readFileSync(new URL('index.html', root), 'utf8');
  const css = fs.readFileSync(new URL('styles.css', root), 'utf8');
  const app = fs.readFileSync(new URL('app.js', root), 'utf8');
  const welcome = html.slice(html.indexOf('id="welcome-view"'), html.indexOf('id="md-workspace"'));
  for (const kind of ['markdown', 'docx', 'xlsx', 'txt']) {
    assert.match(welcome, new RegExp(`data-create="${kind}"`));
  }
  assert.equal(welcome.includes('<svg'), false);
  assert.match(welcome, /Markdown 文档/);
  assert.match(welcome, /Word 文档/);
  assert.match(app, /data-create/);
  assert.match(app, /writeDocxFile/);
  assert.match(app, /normalizeCreateKind/);
  const darkStart = css.indexOf('[data-theme="dark"]');
  const dark = css.slice(darkStart, css.indexOf('[data-theme="sepia"]', darkStart));
  assert.match(dark, /--bg-app:\s*#0d0d0d/);
  assert.match(dark, /--accent:\s*#ededed/);
  assert.equal(/#(?:0d1117|1f6feb|58a6ff|0969da)/i.test(dark), false);
});

test('suggested filename keeps extension and strips illegal characters', () => {
  assert.equal(sanitizeSuggestedFilename('周报:一', '.md'), '周报_一.md');
  const wrapped = wrapSelection('你好', 0, 2, '**');
  assert.equal(wrapped.text, '**你好**');
});

test('renaming on save targets the new name and drive roots stay windows paths', () => {
  assert.equal(joinPath('C:', '笔记.md'), 'C:\\笔记.md');
  assert.equal(joinPath('C:\\docs', '笔记.md'), 'C:\\docs\\笔记.md');
  assert.equal(sameFilePath('C:\\Docs\\A.md', 'c:/docs/a.md', true), true);
  assert.equal(sameFilePath('/docs/A.md', '/docs/a.md', false), false);
  const renamed = planSaveDestination({ path: 'C:\\docs\\旧.md', name: '新.md' });
  assert.equal(renamed.mode, 'rename');
  assert.equal(renamed.target, 'C:\\docs\\新.md');
  assert.equal(renamed.previous, 'C:\\docs\\旧.md');
  const same = planSaveDestination({ path: 'C:\\docs\\旧.md', name: '旧.md' });
  assert.equal(same.mode, 'overwrite');
  assert.equal(same.target, 'C:\\docs\\旧.md');
  assert.equal(planSaveDestination({ path: 'C:\\docs\\旧.md', name: '新.md', saveAs: true }).mode, 'choose');
});

test('reloading a missing file keeps the open tab instead of wiping it', () => {
  const app = fs.readFileSync(new URL('../src/frontend/app.js', import.meta.url), 'utf8');
  const start = app.indexOf('async function reloadTab');
  const end = app.indexOf('function applyEditorChange');
  const body = app.slice(start, end);
  assert.equal(body.includes('state.tabs = state.tabs.filter'), false);
  assert.match(body, /磁盘上的文件已经不在了/);
  assert.match(body, /getFileMeta/);
});
