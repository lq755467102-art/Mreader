import mammoth from 'mammoth/mammoth.browser';
import { sanitizeRenderedHtml, createSlugger } from '../shared/markdown-pipeline.mjs';

function base64ToArrayBuffer(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function renderDocxBase64(base64Data) {
  if (!base64Data) {
    return { html: '<p><br></p>', headings: [], warnings: [] };
  }
  const arrayBuffer = base64ToArrayBuffer(base64Data);
  const result = await mammoth.convertToHtml(
    { arrayBuffer },
    {
      includeDefaultStyleMap: true,
      styleMap: [
        "p[style-name='Quote'] => blockquote:fresh",
        'u => u',
        'strike => s',
      ],
    }
  );
  const safeHtml = sanitizeRenderedHtml(result.value || '');

  // Extract heading outline for sidebar TOC
  const parser = new DOMParser();
  const doc = parser.parseFromString(safeHtml, 'text/html');
  const slugify = createSlugger();
  const headings = [];
  doc.querySelectorAll('h1, h2, h3, h4').forEach((h) => {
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

  return {
    html: doc.body.innerHTML || '<p><br></p>',
    headings,
    warnings: (result.messages || []).map((m) => m.message),
  };
}
